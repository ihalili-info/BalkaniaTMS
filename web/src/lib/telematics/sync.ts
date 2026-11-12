"use server";

import { revalidatePath } from "next/cache";

import { requireAccess } from "@/lib/auth/guard";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";

import { fetchDevices, readGeotabConfig, GEOTAB_MISSING_MESSAGE } from "./geotab";
import { sessionStore } from "./geotab-poll";

/**
 * Bringing the Geotab fleet into `trucks`.
 *
 * Three rules make this safe to run repeatedly:
 *
 *  · **Match on the Geotab device id**, stored in `trucks.gps_device_id` —
 *    the key the position poll matches on, so a truck synced here gets a
 *    position on the next poll.
 *  · **Adopt before creating.** A truck that predates Geotab (its
 *    `gps_device_id` still a Reveal Vehicle Number) is matched on the device
 *    serial, then on its plate, and *re-keyed* — never duplicated — so its
 *    load history stays on one row. The preview calls this out as "relink".
 *  · **Never delete.** A vehicle gone from MyGeotab may carry load history,
 *    notifications and driver messages. It is reported, not acted on.
 *
 * Admin only: it reads provider credentials and writes fleet rows.
 */

export interface SyncPlanRow {
  /** Geotab device id. */
  deviceId: string;
  serial: string | null;
  plate: string;
  label: string | null;
  action: "create" | "relink" | "update" | "unchanged";
  /** The existing truck row this applies to. Null on create. */
  truckId: string | null;
  /** For a relink: what tied the Geotab vehicle to the existing truck. */
  matchedBy: "serial" | "plate" | null;
}

export interface SyncPlan {
  ok: boolean;
  message: string | null;
  rows: SyncPlanRow[];
  /** Plates in our fleet that no Geotab vehicle matched. Reported only. */
  missingFromGeotab: string[];
  /** Archived in MyGeotab — left out. */
  inactive: number;
  /** No tracker fitted — left out, there will never be a position. */
  untracked: number;
  /** First raw record from Geotab, so the field mapping can be checked. */
  sample: Record<string, unknown> | null;
}

const EMPTY: SyncPlan = {
  ok: false,
  message: null,
  rows: [],
  missingFromGeotab: [],
  inactive: 0,
  untracked: 0,
  sample: null,
};

/** "232 D 26017" / "232-D-26017" / "232D26017" all collapse to one key. */
const fold = (v: string | null | undefined) =>
  (v ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();

/** Fetches from Geotab and works out what a sync would do. Writes nothing. */
export async function planVehicleSync(): Promise<SyncPlan> {
  try {
    await requireAccess("/integration-settings");

    const config = readGeotabConfig();
    if (!config) return { ...EMPTY, message: GEOTAB_MISSING_MESSAGE };

    // A human pressed the button, so the failed-login backoff does not apply.
    const { devices, inactive, untracked, sample } = await fetchDevices(
      config,
      sessionStore(createServiceClient()),
      { force: true },
    );

    const supabase = await createClient();
    const { data: existing, error } = await supabase
      .from("trucks")
      .select("id, gps_device_id, gps_esn, license_plate, label, archived_at");
    if (error) return { ...EMPTY, message: error.message };

    const trucks = existing ?? [];
    const claimed = new Set<string>();

    const rows: SyncPlanRow[] = [];
    // Exact device-id matches first, so a fuzzier match can never steal a
    // truck that another vehicle is already keyed to.
    const pending: typeof devices = [];
    for (const d of devices) {
      const current = trucks.find((t) => t.gps_device_id === d.id);
      if (!current) {
        pending.push(d);
        continue;
      }
      claimed.add(current.id);
      // Geotab only overwrites the plate when it actually holds one; the
      // vehicle name is a label, not a registration.
      const plate = d.licensePlate ?? current.license_plate;
      const changed =
        current.license_plate !== plate ||
        (current.label ?? null) !== (d.name ?? null) ||
        (current.gps_esn ?? null) !== (d.serialNumber ?? null);
      rows.push({
        deviceId: d.id,
        serial: d.serialNumber,
        plate,
        label: d.name,
        action: changed ? "update" : "unchanged",
        truckId: current.id,
        matchedBy: null,
      });
    }

    for (const d of pending) {
      const free = trucks.filter((t) => !claimed.has(t.id));
      const serial = fold(d.serialNumber);
      const names = [fold(d.licensePlate), fold(d.name)].filter((k) => k !== "");

      const bySerial =
        serial !== "" ? free.find((t) => fold(t.gps_esn) === serial) : undefined;
      const byPlate = free.find((t) => names.includes(fold(t.license_plate)));
      const adopt = bySerial ?? byPlate;

      if (adopt) {
        claimed.add(adopt.id);
        rows.push({
          deviceId: d.id,
          serial: d.serialNumber,
          plate: d.licensePlate ?? adopt.license_plate,
          label: d.name,
          action: "relink",
          truckId: adopt.id,
          matchedBy: bySerial ? "serial" : "plate",
        });
        continue;
      }

      rows.push({
        deviceId: d.id,
        serial: d.serialNumber,
        // A row always needs something a dispatcher can recognise.
        plate: d.licensePlate ?? d.name ?? d.id,
        label: d.name,
        action: "create",
        truckId: null,
        matchedBy: null,
      });
    }

    return {
      ok: true,
      message: null,
      rows,
      // An archived truck is expected to be gone from Geotab; not news.
      // It still takes part in matching above, so its old device id can
      // never come back as a duplicate row.
      missingFromGeotab: trucks
        .filter((t) => !claimed.has(t.id) && !t.archived_at)
        .map((t) => t.license_plate),
      inactive,
      untracked,
      sample,
    };
  } catch (e) {
    return { ...EMPTY, message: (e as Error).message };
  }
}

export interface SyncResult {
  ok: boolean;
  created: number;
  updated: number;
  message: string | null;
}

/** Applies the plan. Creates, relinks and updates only. */
export async function applyVehicleSync(): Promise<SyncResult> {
  try {
    await requireAccess("/integration-settings");

    const plan = await planVehicleSync();
    if (!plan.ok) {
      return { ok: false, created: 0, updated: 0, message: plan.message };
    }

    const supabase = await createClient();
    let created = 0;
    let updated = 0;

    for (const row of plan.rows) {
      if (row.action === "unchanged") continue;

      if (row.action === "create" || row.truckId === null) {
        const { error } = await supabase.from("trucks").insert({
          license_plate: row.plate,
          gps_device_id: row.deviceId,
          gps_esn: row.serial,
          label: row.label,
        });
        if (error) {
          return {
            ok: false,
            created,
            updated,
            message: `${row.plate}: ${error.message}`,
          };
        }
        created += 1;
        continue;
      }

      // Only the fields Geotab owns. Capacity, equipment, availability, make /
      // model and every dimension are dispatcher-owned and survive untouched.
      const { error } = await supabase
        .from("trucks")
        .update({
          license_plate: row.plate,
          label: row.label,
          gps_device_id: row.deviceId,
          gps_esn: row.serial,
        })
        .eq("id", row.truckId);
      if (error) {
        return {
          ok: false,
          created,
          updated,
          message: `${row.plate}: ${error.message}`,
        };
      }
      updated += 1;
    }

    revalidatePath("/fleet");
    revalidatePath("/live-fleet-map");
    return { ok: true, created, updated, message: null };
  } catch (e) {
    return { ok: false, created: 0, updated: 0, message: (e as Error).message };
  }
}
