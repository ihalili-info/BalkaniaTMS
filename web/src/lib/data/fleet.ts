import { cache } from "react";

import { selectInChunks } from "@/lib/data/in-chunks";
import { haversineMeters } from "@/lib/format";
import { routeLeg, routingConfigured, type RouteLeg } from "@/lib/routing/here";
import { vehicleForTruck } from "@/lib/routing/vehicle";
import { createClient } from "@/lib/supabase/server";
import { customsRegime, HOME_COUNTRY, type CountryCode } from "@/lib/regions";
import type {
  Driver,
  LatLng,
  LoadView,
  NotificationType,
  Order,
  Stop,
  Truck,
} from "@/lib/types";

/**
 * Real reads, replacing the demo fixtures.
 *
 * Server-only by construction — `lib/supabase/server` imports `next/headers`,
 * which is a build error inside a client component.
 *
 * Returns exactly the view-model shapes the pages already render, so switching
 * a page over was an import change rather than a rewrite. Coordinates come
 * from the `*_geo` views (migration 0008) because PostgREST serialises
 * GEOGRAPHY as WKB hex, which is useless in a browser.
 *
 * Every function tolerates an empty database. A new deployment has no trucks,
 * no drivers and no loads, and the screens have to say so rather than break.
 */

type GeoRow = { lat: number | null; lng: number | null };

const point = (row: GeoRow): LatLng | null =>
  row.lat === null || row.lng === null ? null : { lat: row.lat, lng: row.lng };

/* --- trucks ----------------------------------------------------------------- */

/**
 * Every truck, archived ones included (migration 0026).
 *
 * Only for resolving history — a load still names the truck it ran in after
 * that truck is retired — and for the Fleet page's archive list. Anything
 * that offers a truck for work, or draws the fleet, uses `getTrucks()`.
 */
export const getAllTrucks = cache(async (): Promise<Truck[]> => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("trucks_geo")
    .select("*")
    .order("license_plate");

  if (error) throw new Error(`Could not load trucks: ${error.message}`);

  return (data ?? []).map((row) => ({
    id: row.id,
    license_plate: row.license_plate,
    gps_device_id: row.gps_device_id,
    gps_esn: row.gps_esn ?? null,
    // Anything unrecognised is an HGV — the fleet was modelled as one until 0022.
    vehicle_type: row.vehicle_type === "van" ? "van" : "truck",
    current_location: point(row),
    location_updated_at: row.location_updated_at,
    label: row.label,
    make_model: row.make_model,
    capacity_kg: row.capacity_kg,
    capacity_m3: row.capacity_m3 === null ? null : Number(row.capacity_m3),
    pallet_slots: row.pallet_slots,
    features: row.features ?? [],
    availability: row.availability,
    availability_note: row.availability_note,
    unavailable_until: row.unavailable_until,
    details_updated_at: row.details_updated_at,
    gross_weight_kg: row.gross_weight_kg,
    height_m: row.height_m === null ? null : Number(row.height_m),
    length_m: row.length_m === null ? null : Number(row.length_m),
    euro_emission_class: row.euro_emission_class,
    adr_classes: row.adr_classes ?? [],
    gps_sequence_id: row.gps_sequence_id,
    last_known_address: row.last_known_address,
    archived_at: row.archived_at ?? null,
  }));
});

/** Trucks in service. Archived ones are left out. */
export const getTrucks = cache(async (): Promise<Truck[]> =>
  (await getAllTrucks()).filter((t) => t.archived_at === null),
);

/* --- drivers ---------------------------------------------------------------- */

/** Every driver, archived ones included — see `getAllTrucks`. */
export const getAllDrivers = cache(async (): Promise<Driver[]> => {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("drivers")
    .select("*")
    .order("full_name");

  if (error) throw new Error(`Could not load drivers: ${error.message}`);
  return ((data ?? []) as Driver[]).map((d) => ({
    ...d,
    archived_at: d.archived_at ?? null,
  }));
});

/** Drivers still working. Archived ones are left out. */
export const getDrivers = cache(async (): Promise<Driver[]> =>
  (await getAllDrivers()).filter((d) => d.archived_at === null),
);

/** Latest tachograph poll (migration 0025). */
export interface TachoPollRun {
  ran_at: string;
  trigger: "cron" | "manual";
  ok: boolean;
  error: string | null;
  statuses: number;
  updated: number;
  unmatched: number;
}

/**
 * The most recent tachograph poll, or null. Never throws: this is a status
 * line, and the Fleet page must render before migration 0025 is applied.
 */
export async function getLatestTachoRun(): Promise<TachoPollRun | null> {
  try {
    const supabase = await createClient();
    const { data } = await supabase
      .from("tacho_poll_runs")
      .select("ran_at, trigger, ok, error, statuses, updated, unmatched")
      .order("ran_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    return (data as TachoPollRun | null) ?? null;
  } catch {
    return null;
  }
}

/* --- orders ----------------------------------------------------------------- */

/** Shape of a row from the `orders_geo` view. */
interface OrderGeoRow extends GeoRow {
  id: string;
  crm_order_id: string;
  customer_name: string;
  customer_phone: string;
  delivery_address: string;
  status: Order["status"];
  created_at: string;
  updated_at: string;
  delivery_country: CountryCode | null;
  delivery_postcode: string | null;
  notifications_opt_out: boolean;
  opted_out_at: string | null;
  crm_vehicle: string | null;
  delivery_city: string | null;
}

function toOrder(row: OrderGeoRow): Order {
  return {
    id: row.id,
    crm_order_id: row.crm_order_id,
    customer_name: row.customer_name,
    customer_phone: row.customer_phone,
    delivery_address: row.delivery_address,
    delivery_location: point(row),
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    delivery_country: row.delivery_country ?? HOME_COUNTRY,
    delivery_postcode: row.delivery_postcode,
    notifications_opt_out: row.notifications_opt_out,
    opted_out_at: row.opted_out_at,
    crm_vehicle: row.crm_vehicle,
    delivery_city: row.delivery_city,
  };
}

/** PostgREST silently truncates at its `max-rows` (1000 on Supabase). */
const ORDERS_PAGE = 1000;

/**
 * Wrapped in `cache()`, like the other readers here, because the dashboard
 * layout and the page both read orders (and `getLoads()` reads them again):
 * without it the Orders Queue pulled the whole table four times per render.
 */
export const getOrders = cache(async (): Promise<Order[]> => {
  const supabase = await createClient();
  const rows: OrderGeoRow[] = [];

  // Paged, because a bare select stops at 1000 rows without saying so — the
  // queue's counts and its per-day filter would then quietly leave out every
  // older order.
  for (let offset = 0; ; offset += ORDERS_PAGE) {
    const { data, error } = await supabase
      .from("orders_geo")
      .select("*")
      // `id` breaks ties so a page boundary can neither skip nor repeat a row.
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + ORDERS_PAGE - 1);

    if (error) throw new Error(`Could not load orders: ${error.message}`);
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < ORDERS_PAGE) break;
  }

  return rows.map(toOrder);
});

/* --- loads ------------------------------------------------------------------ */

/** Which regime governs a load — the most demanding of its destinations. */
const REGIME_RANK: Record<string, number> = {
  domestic: 0,
  intra_eu: 1,
  windsor_green: 2,
  windsor_red: 3,
  gb_import: 4,
  third_country: 5,
};

/**
 * How far back a completed load still gets its alerts and arrival visits read.
 *
 * Mirrors the default window of `recentlyCompletedOf()`, which is what decides
 * whether Active Loads still renders the card at all.
 */
const STOP_DETAIL_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a load's stops need `notifications` and `visit` filled in.
 *
 * Only Active Loads reads either field, and it renders exactly the active,
 * planned and recently-completed loads — so hydrating the rest buys nothing
 * and costs everything: every stop of every load ever run went into one
 * `.in()` filter, and at ~1,500 stops that query string passed 60 KB and
 * started timing out the whole dashboard. Keep this in step with
 * `activeOf` / `plannedOf` / `recentlyCompletedOf` in `fleet-selectors.ts`.
 */
function needsStopDetail(row: {
  status: string;
  load_items?: { delivered_at: string | null }[] | null;
}): boolean {
  if (row.status === "active" || row.status === "planned") return true;
  if (row.status !== "completed") return false;
  const cutoff = Date.now() - STOP_DETAIL_WINDOW_MS;
  return (row.load_items ?? []).some(
    (i) => i.delivered_at !== null && Date.parse(i.delivered_at) >= cutoff,
  );
}

/**
 * Loads with their stops, truck, driver and per-stop distances.
 *
 * One query with nested selects rather than a query per load — a dispatch
 * board with twenty loads would otherwise make sixty round trips.
 *
 * `routedEtas` adds a real road drive-time for each active load's next stop —
 * one HERE routing call apiece. Off by default because `getLoads()` runs in
 * the dashboard layout on every navigation; only Active Loads and the Live
 * Fleet Map, which actually show an ETA, ask for it.
 */
export function getLoads(
  { routedEtas = false }: { routedEtas?: boolean } = {},
): Promise<LoadView[]> {
  return loadsFor(routedEtas);
}

/**
 * Keyed on the flag rather than the options object, so the layout's
 * `getLoads()` and a page's `getLoads()` share one read per request.
 */
const loadsFor = cache(async (routedEtas: boolean): Promise<LoadView[]> => {
  const supabase = await createClient();

  const [{ data: loadRows, error }, trucks, drivers, orders] = await Promise.all(
    [
      supabase
        .from("loads")
        .select(
          "id, truck_id, status, created_at, driver_id, origin_country, cmr_number, load_items(id, load_id, order_id, stop_sequence, delivered_at)",
        )
        .order("created_at", { ascending: false }),
      // All, archived included: a past load still names what it ran in.
      getAllTrucks(),
      getAllDrivers(),
      getOrders(),
    ],
  );

  if (error) throw new Error(`Could not load loads: ${error.message}`);

  const truckById = new Map(trucks.map((t) => [t.id, t]));
  const driverById = new Map(drivers.map((d) => [d.id, d]));
  const orderById = new Map(orders.map((o) => [o.id, o]));

  // Alerts and arrival-ring visits are read only for the stops that can
  // actually display them — see `needsStopDetail`.
  const stopIds = (loadRows ?? [])
    .filter(needsStopDetail)
    .flatMap((l) => (l.load_items ?? []).map((i: { id: string }) => i.id));

  // Which alerts have fired, so the UI does not have to guess.
  const sentByStop = new Map<string, NotificationType[]>();
  {
    const { data: notes, error: noteError } = await selectInChunks<
      { load_item_id: string; type: string }
    >(stopIds, (batch) =>
      supabase
        .from("notifications")
        .select("load_item_id, type")
        .in("load_item_id", batch),
    );
    // Not swallowed. `load-menu` refuses to delete a load whose stops have
    // alerts against them, so an error read as "no alerts" would offer to
    // destroy the record of messages already sent to a customer.
    if (noteError) {
      throw new Error(`Could not load notifications: ${noteError.message}`);
    }
    for (const n of notes ?? []) {
      const list = sentByStop.get(n.load_item_id) ?? [];
      list.push(n.type as NotificationType);
      sentByStop.set(n.load_item_id, list);
    }
  }

  // The truck's most recent visit to each stop's arrival ring (migration 0014).
  // Ordered newest-first so the first row seen per stop is the one to keep.
  const visitByStop = new Map<string, Stop["visit"]>();
  {
    const { data: visits, error: visitError } = await selectInChunks<{
      load_item_id: string;
      entered_at: string;
      last_seen_at: string;
      exited_at: string | null;
      min_distance_m: number | string;
      auto_delivered: boolean;
    }>(stopIds, (batch) =>
      supabase
        .from("stop_visits")
        .select(
          "load_item_id, entered_at, last_seen_at, exited_at, min_distance_m, auto_delivered",
        )
        .in("load_item_id", batch)
        // Sorted per batch; `newest` below re-establishes the ordering across
        // batches, which a per-request sort cannot do on its own.
        .order("entered_at", { ascending: false }),
    );
    if (visitError) {
      throw new Error(`Could not load stop visits: ${visitError.message}`);
    }
    for (const v of visits ?? []) {
      const seen = visitByStop.get(v.load_item_id);
      if (seen && Date.parse(seen.entered_at) >= Date.parse(v.entered_at)) continue;
      visitByStop.set(v.load_item_id, {
        entered_at: v.entered_at,
        last_seen_at: v.last_seen_at,
        exited_at: v.exited_at,
        min_distance_m: Number(v.min_distance_m),
        auto_delivered: v.auto_delivered,
      });
    }
  }

  const views: LoadView[] = (loadRows ?? []).map((row) => {
    const truck = truckById.get(row.truck_id ?? "") ?? null;
    const driver = driverById.get(row.driver_id ?? "") ?? null;

    const stops: Stop[] = (row.load_items ?? [])
      .map((item: {
        id: string;
        load_id: string;
        order_id: string;
        stop_sequence: number;
        delivered_at: string | null;
      }): Stop | null => {
        const order = orderById.get(item.order_id);
        if (!order) return null;
        const distance_m =
          truck?.current_location && order.delivery_location
            ? haversineMeters(truck.current_location, order.delivery_location)
            : null;
        return {
          ...item,
          order,
          distance_m,
          // Filled in below for the next stop of an active load only.
          drive_seconds: null,
          eta_source: "straight_line",
          notifications: sentByStop.get(item.id) ?? [],
          visit: visitByStop.get(item.id) ?? null,
        };
      })
      .filter((s): s is Stop => s !== null)
      .sort((a, b) => a.stop_sequence - b.stop_sequence);

    const destination_countries = [
      ...new Set(stops.map((s) => s.order.delivery_country)),
    ];

    const customs_regime =
      destination_countries
        .map((c) => customsRegime(row.origin_country ?? HOME_COUNTRY, c))
        .sort((a, b) => REGIME_RANK[b] - REGIME_RANK[a])[0] ?? "domestic";

    return {
      id: row.id,
      truck_id: row.truck_id,
      status: row.status,
      created_at: row.created_at,
      driver_id: row.driver_id,
      origin_country: row.origin_country ?? HOME_COUNTRY,
      cmr_number: row.cmr_number,
      // Human reference. Derived from the id until the schema carries one.
      reference: `LOAD-${row.id.slice(0, 8).toUpperCase()}`,
      truck,
      driver,
      customs_regime,
      destination_countries,
      stops,
    };
  });

  if (routedEtas) await attachRoutedEtas(views);
  return views;
});

/**
 * How long a routed ETA is reused before asking the provider again, keyed on
 * `truck_id:stop_id`. Bounded below by the GPS push cadence (one fix per
 * vehicle every 3-5 minutes, see the telematics note in the architecture
 * doc) — a routed ETA cannot be fresher than the position it was computed
 * from, so re-billing on every board render between fixes buys no real
 * freshness.
 *
 * The key includes the truck, which also keeps the cache correct now that a
 * leg is routed against that vehicle's height, weight and ADR class: a leg
 * computed for one truck can never be served to another.
 */
const ROUTED_ETA_TTL_MS = 4 * 60 * 1000;

/**
 * Two levels, because one was not enough.
 *
 * `routedEtaMemo` is process-local: it saves a database round trip when the
 * same serverless instance renders the board twice inside the TTL, and that is
 * all it is good for. On Vercel each instance keeps its own copy and a cold
 * start begins empty, so on its own it barely throttles anything — the board is
 * rendered far more often than it is looked at.
 *
 * `routed_eta_cache` (migration 0020) is the level that actually bounds the
 * spend, because every instance shares it. Both are pure caches: a miss costs a
 * routing call, never a wrong answer, and the table may be truncated at will.
 */
const routedEtaMemo = new Map<string, { leg: RouteLeg; expiresAt: number }>();

interface EtaTarget {
  truckId: string;
  /** The whole row, not just the id — routing needs its height and weight. */
  truck: Truck;
  from: LatLng;
  stop: Stop;
}

const etaKey = (t: EtaTarget) => `${t.truckId}:${t.stop.id}`;

/** A routed leg is the one thing that lets a stop claim `eta_source: "routed"`. */
function applyLeg(target: EtaTarget, leg: RouteLeg): void {
  target.stop.drive_seconds = leg.durationSeconds;
  target.stop.eta_source = "routed";
}

/**
 * Replaces the straight-line ETA with a real road drive-time for the one stop
 * that matters: the next undelivered stop of each *active* load, from where its
 * truck is right now.
 *
 * Deliberately narrow. Routing every stop of every load would be a routing call
 * per stop on every board render; the only ETA a dispatcher acts on is the
 * next one, and only while the truck is actually moving. Planned loads and
 * downstream stops keep the `estimateMinutes()` figure, clearly labelled.
 *
 * Traffic-aware, because this is a live position, and routed on the **truck's
 * own dimensions** — this is the one caller that knows which vehicle is
 * running, so it is the one place the number accounts for the 4.0 m bridge and
 * the weight limit rather than assuming a fleet default. Fails soft — any
 * error just leaves `eta_source: "straight_line"`.
 *
 * `distance_m` is left alone — it stays the straight-line figure the Live Fleet
 * Map draws its 5 km ring from. Only `drive_seconds` is added.
 */
async function attachRoutedEtas(views: LoadView[]): Promise<void> {
  if (!routingConfigured()) return;

  const targets: EtaTarget[] = views
    .filter((v) => v.status === "active" && v.truck?.current_location)
    .map((v) => ({
      truckId: v.truck!.id,
      truck: v.truck!,
      from: v.truck!.current_location!,
      stop: v.stops.find(
        (s) => s.delivered_at === null && s.order.delivery_location,
      ),
    }))
    .filter(
      (t): t is EtaTarget => t.stop !== undefined,
    );
  if (targets.length === 0) return;

  const now = Date.now();

  /* --- level 1: this instance's memory --- */
  const unmemoised = targets.filter((t) => {
    const hit = routedEtaMemo.get(etaKey(t));
    if (!hit || hit.expiresAt <= now) return true;
    applyLeg(t, hit.leg);
    return false;
  });
  if (unmemoised.length === 0) return;

  const supabase = await createClient();

  /* --- level 2: the shared table, one query for the whole board --- */
  const shared = new Map<string, RouteLeg>();
  try {
    const { data } = await supabase
      .from("routed_eta_cache")
      .select("truck_id, load_item_id, distance_m, duration_s")
      // Filtering both columns is a cross-product, not a list of pairs, so this
      // can return legs for combinations nobody asked about. Harmless: the map
      // is read by exact key and the extras are dropped.
      .in("truck_id", [...new Set(unmemoised.map((t) => t.truckId))])
      .in("load_item_id", unmemoised.map((t) => t.stop.id))
      .gt("computed_at", new Date(now - ROUTED_ETA_TTL_MS).toISOString());

    for (const row of data ?? []) {
      shared.set(`${row.truck_id}:${row.load_item_id}`, {
        distanceMeters: Number(row.distance_m),
        durationSeconds: Number(row.duration_s),
      });
    }
  } catch {
    // The cache is an optimisation. If it is unreachable the board still
    // renders — it just costs a routing call, which is the old behaviour.
  }

  const uncached = unmemoised.filter((t) => {
    const leg = shared.get(etaKey(t));
    if (!leg) return true;
    applyLeg(t, leg);
    routedEtaMemo.set(etaKey(t), { leg, expiresAt: now + ROUTED_ETA_TTL_MS });
    return false;
  });
  if (uncached.length === 0) return;

  /* --- level 3: HERE, and only now --- */
  const fresh: {
    truck_id: string;
    load_item_id: string;
    distance_m: number;
    duration_s: number;
    from_lat: number;
    from_lng: number;
    computed_at: string;
  }[] = [];

  await Promise.all(
    uncached.map(async (target) => {
      const { leg } = await routeLeg(
        target.from,
        target.stop.order.delivery_location!,
        // This truck's own gross weight, height, length and ADR class — the
        // one place in the app where a routed number is for the actual
        // vehicle rather than a fleet default.
        { trafficAware: true, vehicle: vehicleForTruck(target.truck) },
      );
      if (!leg) return;

      applyLeg(target, leg);
      routedEtaMemo.set(etaKey(target), {
        leg,
        expiresAt: now + ROUTED_ETA_TTL_MS,
      });
      fresh.push({
        truck_id: target.truckId,
        load_item_id: target.stop.id,
        distance_m: leg.distanceMeters,
        duration_s: leg.durationSeconds,
        from_lat: target.from.lat,
        from_lng: target.from.lng,
        computed_at: new Date().toISOString(),
      });
    }),
  );

  if (fresh.length === 0) return;

  try {
    // Best-effort. The ETAs are already on the board; failing to save them
    // costs the next render a routing call, nothing more.
    await supabase
      .from("routed_eta_cache")
      .upsert(fresh, { onConflict: "truck_id,load_item_id" });
  } catch {
    // Deliberately swallowed — see above.
  }
}

/* --- pure selectors ---------------------------------------------------------
   Re-exported so server callers need one import; the definitions live in
   `lib/fleet-selectors` because client components need them too and cannot
   pull in the server Supabase client. */

export {
  GEOFENCE_RADIUS_M,
  GEOFENCE_ARRIVAL_RADIUS_M,
  GEOFENCE_MIN_DWELL_SECONDS,
  APPROACH_ETA_MINUTES,
  activeOf,
  plannedOf,
  recentlyCompletedOf,
  loadRefByOrderId,
  loadForTruck,
  loadForDriver,
  nextStop,
  loadProgress,
  stopsInGeofence,
  stopEtaMinutes,
  isApproaching,
  onSiteSeconds,
} from "../fleet-selectors";

/* --- alert log --------------------------------------------------------------- */

export interface AlertEvent {
  id: string;
  type: NotificationType;
  sent_at: string;
  load_reference: string;
  license_plate: string | null;
  order: Order;
}

export async function getRecentAlerts(
  loads: LoadView[],
  limit = 20,
): Promise<AlertEvent[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("notifications")
    .select("id, load_item_id, type, sent_at")
    .order("sent_at", { ascending: false })
    .limit(limit);

  if (error) return [];

  const stopIndex = new Map(
    loads.flatMap((l) => l.stops.map((s) => [s.id, { load: l, stop: s }])),
  );

  return (data ?? []).flatMap((n) => {
    const found = stopIndex.get(n.load_item_id);
    if (!found) return [];
    return [
      {
        id: n.id,
        type: n.type as NotificationType,
        sent_at: n.sent_at,
        load_reference: found.load.reference,
        license_plate: found.load.truck?.license_plate ?? null,
        order: found.stop.order,
      },
    ];
  });
}
