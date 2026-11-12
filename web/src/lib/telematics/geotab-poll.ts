import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import { evaluateGeofence } from "./geofence";
import {
  GEOTAB_MISSING_MESSAGE,
  fetchDeviceStatus,
  fetchDevices,
  normaliseStatus,
  readGeotabConfig,
  reverseGeocode,
  type GeotabFix,
  type GeotabSessionRecord,
  type GeotabSessionStore,
} from "./geotab";

/**
 * The position poll — the one path by which a truck's location is written.
 *
 * Called by the cron route every minute and by the "Sync GPS" button. Both run
 * exactly this, so a manual sync is a real test of the feed rather than a
 * parallel path that can work while the feed is broken.
 *
 * Takes the **service-role** client: the session row in `telematics_sessions`
 * has no RLS policy, and the cron has no user. Callers authenticate first.
 */

/* --- session store ---------------------------------------------------------- */

const PROVIDER = "geotab";

/** `telematics_sessions` (migration 0024). Never throws — see the interface. */
export function sessionStore(supabase: SupabaseClient): GeotabSessionStore {
  return {
    async load(): Promise<GeotabSessionRecord | null> {
      try {
        const { data } = await supabase
          .from("telematics_sessions")
          .select(
            "fingerprint, session_id, server, obtained_at, auth_failed_at, auth_error",
          )
          .eq("provider", PROVIDER)
          .maybeSingle();
        if (!data) return null;
        return {
          fingerprint: data.fingerprint,
          sessionId: data.session_id,
          server: data.server,
          obtainedAt: data.obtained_at,
          authFailedAt: data.auth_failed_at,
          authError: data.auth_error,
        };
      } catch {
        return null;
      }
    },
    async save(record: GeotabSessionRecord): Promise<void> {
      try {
        await supabase.from("telematics_sessions").upsert(
          {
            provider: PROVIDER,
            fingerprint: record.fingerprint,
            session_id: record.sessionId,
            server: record.server,
            obtained_at: record.obtainedAt,
            auth_failed_at: record.authFailedAt,
            auth_error: record.authError,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "provider" },
        );
      } catch {
        // A session that could not be saved costs one extra login next time.
      }
    },
  };
}

/* --- result shape ----------------------------------------------------------- */

export interface PollLine {
  /** Stable React key — the truck id. */
  key: string;
  plate: string;
  outcome: "updated" | "unchanged" | "failed";
  detail: string;
}

export interface PollSummary {
  ok: boolean;
  /** Why the poll as a whole failed. Null when it ran. */
  message: string | null;
  updated: number;
  unchanged: number;
  rejected: number;
  /** Geotab vehicles reporting a position that match no truck. */
  unmatched: string[];
  lines: PollLine[];
  /** A stop was auto-delivered — the board needs revalidating. */
  autoDelivered: boolean;
}

const EMPTY: PollSummary = {
  ok: false,
  message: null,
  updated: 0,
  unchanged: 0,
  rejected: 0,
  unmatched: [],
  lines: [],
  autoDelivered: false,
};

export type PollTrigger = "cron" | "manual";

/** "232 D 26017" / "232-D-26017" / "232D26017" all collapse to one key. */
const fold = (v: string | null | undefined) =>
  (v ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();

const LOG_RETENTION_MS = 14 * 24 * 60 * 60_000;

interface TruckRow {
  id: string;
  license_plate: string;
  gps_device_id: string;
  gps_esn: string | null;
  lat: number | null;
  lng: number | null;
  location_updated_at: string;
}

/* --- the poll --------------------------------------------------------------- */

export async function pollGeotabPositions(
  supabase: SupabaseClient,
  trigger: PollTrigger,
): Promise<PollSummary> {
  const started = Date.now();
  const now = new Date();
  let devicesSeen = 0;
  const rejections: string[] = [];

  /** Records the run, then hands the summary back. Logging never fails a poll. */
  const finish = async (summary: PollSummary): Promise<PollSummary> => {
    try {
      await supabase.from("gps_poll_runs").insert({
        trigger,
        ok: summary.ok,
        error: summary.message,
        devices: devicesSeen,
        updated: summary.updated,
        unchanged: summary.unchanged,
        rejected: summary.rejected,
        unmatched: summary.unmatched.slice(0, 50),
        rejections: rejections.slice(0, 10),
        duration_ms: Date.now() - started,
      });
      // Hourly is plenty for a table that grows by one row a minute.
      if (trigger === "cron" && now.getUTCMinutes() === 0) {
        await supabase
          .from("gps_poll_runs")
          .delete()
          .lt("ran_at", new Date(started - LOG_RETENTION_MS).toISOString());
      }
    } catch {
      // Deliberately swallowed.
    }
    return summary;
  };

  const config = readGeotabConfig();
  if (!config) return finish({ ...EMPTY, message: GEOTAB_MISSING_MESSAGE });

  try {
    const store = sessionStore(supabase);

    const [statusRows, trucksRes, activeRes] = await Promise.all([
      fetchDeviceStatus(config, store),
      // `*` rather than a column list so the poll keeps running if it is
      // deployed before migration 0026 adds `archived_at`.
      supabase.from("trucks_geo").select("*"),
      supabase.from("loads").select("truck_id").eq("status", "active"),
    ]);
    devicesSeen = statusRows.length;

    if (trucksRes.error) {
      return finish({ ...EMPTY, message: trucksRes.error.message });
    }
    // Archived trucks (0026) are retired: no position, no geofence, no line.
    const trucks = ((trucksRes.data ?? []) as (TruckRow & {
      archived_at?: string | null;
    })[]).filter((t) => !t.archived_at);
    if (trucks.length === 0) {
      return finish({
        ...EMPTY,
        message: "No trucks yet — run Sync from Geotab on the Fleet page first.",
      });
    }

    // Only a truck on an active load has stops to arrive at, so only those
    // are worth a geofence evaluation.
    const onActiveLoad = new Set(
      (activeRes.data ?? [])
        .map((l) => l.truck_id as string | null)
        .filter((id): id is string => id !== null),
    );

    const byDeviceId = new Map(trucks.map((t) => [t.gps_device_id, t]));

    const fixFor = new Map<string, GeotabFix>(); // truck id → fix
    const rejectFor = new Map<string, string>(); // truck id → reason
    const strays: GeotabFix[] = []; // valid fixes with no truck on device id

    for (const row of statusRows) {
      const result = normaliseStatus(row, now);
      if (result.ok) {
        const truck = byDeviceId.get(result.fix.deviceId);
        if (truck) fixFor.set(truck.id, result.fix);
        else strays.push(result.fix);
      } else if (result.deviceId) {
        // A rejection only matters for a device that is one of ours — a spare
        // tracker on a shelf reporting 0,0 is not a fault.
        const truck = byDeviceId.get(result.deviceId);
        if (truck) rejectFor.set(truck.id, result.reason);
      }
    }

    // Strays cost one more call, made only when there are any: it names them
    // for the report, drops archived and tracker-less assets, and lets the
    // serial number rescue a truck whose device id was never synced.
    const unmatched: string[] = [];
    if (strays.length > 0) {
      try {
        const { devices } = await fetchDevices(config, store);
        const deviceById = new Map(devices.map((d) => [d.id, d]));
        const bySerial = new Map(
          trucks
            .filter((t) => t.gps_esn && !fixFor.has(t.id) && !rejectFor.has(t.id))
            .map((t) => [fold(t.gps_esn), t]),
        );
        for (const fix of strays) {
          const device = deviceById.get(fix.deviceId);
          if (!device) continue; // archived or untracked in MyGeotab
          const truck = bySerial.get(fold(device.serialNumber));
          if (truck && !fixFor.has(truck.id)) fixFor.set(truck.id, fix);
          else unmatched.push(device.name ?? device.licensePlate ?? device.id);
        }
      } catch {
        for (const fix of strays) unmatched.push(fix.deviceId);
      }
    }

    // Split into positions to write and positions already held.
    const toWrite: { truck: TruckRow; fix: GeotabFix }[] = [];
    const held: { truck: TruckRow; fix: GeotabFix }[] = [];
    const lines: PollLine[] = [];

    for (const truck of trucks) {
      const base = { key: truck.id, plate: truck.license_plate };
      const fix = fixFor.get(truck.id);
      if (!fix) {
        const reason = rejectFor.get(truck.id);
        if (reason) rejections.push(`${truck.license_plate}: ${reason}`);
        lines.push({
          ...base,
          outcome: "failed",
          detail:
            reason ??
            "Geotab reports no vehicle for this truck's GPS device id — run Sync from Geotab.",
        });
        continue;
      }

      // A truck with no position takes whatever Geotab has, however old:
      // `location_updated_at` is NOT NULL and starts at row creation, so
      // comparing against it would refuse a parked truck's only fix forever.
      // Otherwise never move a truck backwards.
      const newer =
        truck.lat === null ||
        new Date(fix.recordedAt).getTime() >
          new Date(truck.location_updated_at).getTime();
      (newer ? toWrite : held).push({ truck, fix });
    }

    const addresses = await reverseGeocode(
      config,
      store,
      toWrite.map(({ fix }) => ({ lat: fix.lat, lng: fix.lng })),
    );

    let updated = 0;
    let autoDelivered = false;

    for (const [i, { truck, fix }] of toWrite.entries()) {
      const base = { key: truck.id, plate: truck.license_plate };
      const { error } = await supabase
        .from("trucks")
        .update({
          // PostGIS takes lng, lat — in that order.
          current_location: `SRID=4326;POINT(${fix.lng} ${fix.lat})`,
          location_updated_at: fix.recordedAt,
          gps_sequence_id: null,
          // Null when the lookup failed: an old address beside a new
          // coordinate is worse than none.
          last_known_address: addresses[i],
        })
        .eq("id", truck.id);

      if (error) {
        lines.push({ ...base, outcome: "failed", detail: error.message });
        continue;
      }
      updated += 1;
      lines.push({
        ...base,
        outcome: "updated",
        detail:
          addresses[i] ?? `${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)}`,
      });

      if (onActiveLoad.has(truck.id)) {
        const geo = await evaluateGeofence(supabase, {
          truckId: truck.id,
          lat: fix.lat,
          lng: fix.lng,
          at: fix.recordedAt,
        });
        if (geo.autoDelivered.length > 0) autoDelivered = true;
      }
    }

    for (const { truck, fix } of held) {
      lines.push({
        key: truck.id,
        plate: truck.license_plate,
        outcome: "unchanged",
        detail: fix.isCommunicating
          ? "no newer position than the one already stored"
          : "device is not communicating — position is its last report",
      });

      // A parked GO device stops logging, so "no newer fix" from a device that
      // is still communicating means the truck is where we last saw it. Tell
      // the geofence so: without this a truck that sits at a drop for twenty
      // minutes shows a dwell of zero and never auto-delivers. A silent device
      // proves nothing, so it does not extend a visit.
      if (
        fix.isCommunicating &&
        onActiveLoad.has(truck.id) &&
        truck.lat !== null &&
        truck.lng !== null
      ) {
        const geo = await evaluateGeofence(supabase, {
          truckId: truck.id,
          lat: truck.lat,
          lng: truck.lng,
          at: now.toISOString(),
        });
        if (geo.autoDelivered.length > 0) autoDelivered = true;
      }
    }

    return finish({
      ok: true,
      message: null,
      updated,
      unchanged: held.length,
      rejected: rejectFor.size,
      unmatched,
      lines,
      autoDelivered,
    });
  } catch (e) {
    return finish({ ...EMPTY, message: (e as Error).message });
  }
}
