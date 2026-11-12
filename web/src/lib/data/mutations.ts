"use server";

import { revalidatePath } from "next/cache";

import { getCurrentUser } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";
import { normalisePostcode, type CountryCode } from "@/lib/regions";
import type { LatLng, Order, RouteLeg, Truck } from "@/lib/types";
import {
  GEOCODE_MESSAGE,
  geocodeAddress,
  geocodingConfigured,
} from "@/lib/geocoding/here";
import {
  cacheSourceForPrecision,
  isStrongCacheHit,
  lookupGeocodeCache,
  saveGeocodeCache,
} from "@/lib/geocoding/cache";
import {
  ROUTING_MESSAGE,
  matrixProfileKey,
  matrixRegionFor,
  MAX_VIA_POINTS,
  routeMatrix,
  routeThrough,
  routingConfigured,
  type MatrixRegion,
} from "@/lib/routing/here";
import {
  readLegCache,
  writeLegCache,
  type CachedLeg,
} from "@/lib/routing/leg-cache";
import { DEFAULT_FLEET_VEHICLE, vehicleForTruck } from "@/lib/routing/vehicle";
import { getAllTrucks } from "@/lib/data/fleet";
import { coordKey } from "@/lib/format";
import { DEPOT } from "@/lib/geo/reference";
import { isVehicleType } from "@/lib/vehicle-types";
import { settleStopDelivered, syncLoadCompletion } from "@/lib/data/stop-delivery";
import { mutateInChunks, selectInChunks } from "@/lib/data/in-chunks";

/**
 * Writes.
 *
 * Server actions are public HTTP endpoints, so each one re-checks the session
 * rather than trusting that the page rendered for someone allowed to be there.
 * RLS is the backstop underneath: a caller who gets past these still has to
 * satisfy the policies in migration 0004.
 */

/**
 * How many addresses one call will resolve.
 *
 * Bounded by the server action's wall clock, not by the provider's quota — each
 * lookup is a round trip, and an unbounded batch would time out mid-run with
 * some rows written and no report of which.
 */
const GEOCODE_BATCH_LIMIT = 60;

export interface WriteResult {
  ok: boolean;
  message: string | null;
}

async function requireSession() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Not signed in.");
  return user;
}

/* --- trucks ----------------------------------------------------------------- */

/**
 * Fields a dispatcher owns. `current_location` / `location_updated_at` are
 * deliberately absent — those belong to the telematics feed. `gps_device_id`
 * and `gps_esn` are normally filled by Sync from Geotab, but stay editable:
 * they are how a truck is tied to its tracker, and a swapped device has to be
 * correctable by hand.
 */
const TRUCK_FIELDS = [
  "label",
  "make_model",
  "gps_device_id",
  "gps_esn",
  "vehicle_type",
  "capacity_kg",
  "capacity_m3",
  "pallet_slots",
  "features",
  "availability",
  "availability_note",
  "unavailable_until",
  "gross_weight_kg",
  "height_m",
  "length_m",
  "euro_emission_class",
  "adr_classes",
] as const;

export async function updateTruck(
  id: string,
  patch: Partial<Truck>,
): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    // Allow-list. Without it a crafted call could set `current_location` or
    // `location_updated_at`, making a stale GPS fix look fresh on the map —
    // exactly the ownership split migration 0002 exists to protect.
    const update: Record<string, unknown> = {};
    for (const key of TRUCK_FIELDS) {
      if (key in patch) update[key] = patch[key];
    }
    // The CHECK would reject it too, but with a constraint name for a message.
    if ("vehicle_type" in update && !isVehicleType(update.vehicle_type)) {
      return { ok: false, message: "Vehicle type must be truck or van." };
    }
    if (Object.keys(update).length === 0) {
      return { ok: true, message: null };
    }
    update.details_updated_at = new Date().toISOString();

    const { error } = await supabase.from("trucks").update(update).eq("id", id);
    if (error) return { ok: false, message: error.message };

    revalidatePath("/fleet");
    revalidatePath("/live-fleet-map");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/**
 * Removes a truck.
 *
 * `loads.truck_id` is `ON DELETE SET NULL`, so the database would let this
 * through — but the truck named on a load is what the CMR and the driver's
 * duty counters actually ran in. Nulling that out, even on a completed load,
 * would erase what the job was done in. So a truck with any load recorded
 * against it, past or present, is not deletable; reassign or clear the load
 * first. (`drivers.assigned_truck_id` is a different story — it is only a
 * planning default and is fine to lose, which is exactly what its
 * `ON DELETE SET NULL` does.)
 *
 * The common trigger for this is a vehicle re-created in MyGeotab: sync
 * matches on `gps_device_id` and never deletes, so a vehicle with a new
 * device id can show up as a new truck and leave the old row behind.
 */
export async function deleteTruck(truckId: string): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { count, error } = await supabase
      .from("loads")
      .select("id", { count: "exact", head: true })
      .eq("truck_id", truckId);
    if (error) return { ok: false, message: error.message };
    if ((count ?? 0) > 0) {
      const plural = count !== 1;
      return {
        ok: false,
        message: `${count} load${plural ? "s are" : " is"} recorded against this truck. Reassign or clear the truck on ${plural ? "them" : "it"} first — deleting would erase what ${plural ? "they were" : "it was"} run in.`,
      };
    }

    const { error: deleteError } = await supabase
      .from("trucks")
      .delete()
      .eq("id", truckId);
    if (deleteError) return { ok: false, message: deleteError.message };

    revalidatePath("/fleet");
    revalidatePath("/live-fleet-map");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/* --- archiving (migration 0026) --------------------------------------------- */

/**
 * Retires a truck or driver without deleting it.
 *
 * The answer to "this one has loads, so it cannot be deleted, but it is gone":
 * the row stays so every past load still names what it ran in and who drove,
 * and `getTrucks()` / `getDrivers()` stop offering it. Refused while it is on a
 * planned or active load — that work has to be reassigned first, or a live
 * load would point at something no screen shows.
 */
async function setArchived(
  table: "trucks" | "drivers",
  id: string,
  archive: boolean,
): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();
    const column = table === "trucks" ? "truck_id" : "driver_id";

    if (archive) {
      const { data: live, error } = await supabase
        .from("loads")
        .select("id, status")
        .eq(column, id)
        .in("status", ["planned", "active"]);
      if (error) return { ok: false, message: error.message };
      if ((live ?? []).length > 0) {
        const n = live!.length;
        const what = table === "trucks" ? "truck" : "driver";
        return {
          ok: false,
          message: `This ${what} is on ${n} planned or active load${n === 1 ? "" : "s"}. Reassign ${n === 1 ? "it" : "them"} first — an archived ${what} is hidden from the board.`,
        };
      }
    }

    const { error } = await supabase
      .from(table)
      .update({ archived_at: archive ? new Date().toISOString() : null })
      .eq("id", id);
    if (error) return { ok: false, message: error.message };

    // A retired truck is nobody's planning default any more.
    if (archive && table === "trucks") {
      await supabase
        .from("drivers")
        .update({ assigned_truck_id: null })
        .eq("assigned_truck_id", id);
    }

    revalidatePath("/fleet");
    revalidatePath("/live-fleet-map");
    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

export async function archiveTruck(truckId: string): Promise<WriteResult> {
  return setArchived("trucks", truckId, true);
}
export async function restoreTruck(truckId: string): Promise<WriteResult> {
  return setArchived("trucks", truckId, false);
}
export async function archiveDriver(driverId: string): Promise<WriteResult> {
  return setArchived("drivers", driverId, true);
}
export async function restoreDriver(driverId: string): Promise<WriteResult> {
  return setArchived("drivers", driverId, false);
}

/**
 * Refuses putting new work on an archived truck or driver. The pickers never
 * offer one, but a stale page can still post its id.
 */
async function archivedRefusal(
  supabase: Awaited<ReturnType<typeof createClient>>,
  truckId: string | null,
  driverId: string | null,
): Promise<string | null> {
  if (truckId) {
    const { data } = await supabase
      .from("trucks")
      .select("license_plate, archived_at")
      .eq("id", truckId)
      .maybeSingle();
    if (data?.archived_at) {
      return `${data.license_plate} is archived and cannot be given work. Restore it on the Fleet page first.`;
    }
  }
  if (driverId) {
    const { data } = await supabase
      .from("drivers")
      .select("full_name, archived_at")
      .eq("id", driverId)
      .maybeSingle();
    if (data?.archived_at) {
      return `${data.full_name} is archived and cannot be given work. Restore them on the Fleet page first.`;
    }
  }
  return null;
}

/* --- orders ------------------------------------------------------------------ */

export interface ImportOrdersResult extends WriteResult {
  /**
   * `crm_order_id` → the real database id the insert assigned. The caller
   * imported these rows under the client-invented `imp-…` placeholder from
   * `orders-import.ts` (not a UUID); it must swap that for the real id here,
   * or the next action on the row — Fix address, delete, auto-plan — sends a
   * non-UUID id to Postgres and fails with "invalid input syntax for type
   * uuid".
   */
  ids: Record<string, string>;
}

export async function importOrders(orders: Order[]): Promise<ImportOrdersResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    // `id` is left to the database default — the CSV path invents `imp-…`
    // placeholders that are not UUIDs.
    const rows = orders.map((o) => ({
      crm_order_id: o.crm_order_id,
      customer_name: o.customer_name,
      customer_phone: o.customer_phone,
      delivery_address: o.delivery_address,
      status: o.status,
      delivery_country: o.delivery_country,
      delivery_postcode: o.delivery_postcode,
      notifications_opt_out: o.notifications_opt_out,
      opted_out_at: o.opted_out_at,
      crm_vehicle: o.crm_vehicle,
      delivery_city: o.delivery_city,
    }));

    const { data, error } = await supabase
      .from("orders")
      .insert(rows)
      .select("id, crm_order_id");

    if (error) return { ok: false, message: error.message, ids: {} };

    // Coordinates go through the RPC, because PostgREST cannot write a
    // GEOGRAPHY column directly.
    const byRef = new Map((data ?? []).map((r) => [r.crm_order_id, r.id]));
    let fromCache = 0;
    for (const o of orders) {
      const id = byRef.get(o.crm_order_id);
      if (!id) continue;

      // A coordinate in the file wins — it was supplied deliberately.
      let point = o.delivery_location;

      // Otherwise, an address we have resolved before. A weak
      // (`geometric_center`) cache entry is still better than queuing the order
      // for a geocode that will likely land on the same street centroid.
      if (!point) {
        const cached = await lookupGeocodeCache(
          supabase,
          o.delivery_country,
          o.delivery_postcode,
          o.delivery_address,
        );
        if (cached) {
          point = cached.point;
          fromCache += 1;
        }
      }

      if (!point) continue;
      await supabase.rpc("set_order_location", {
        p_order_id: id,
        p_lat: point.lat,
        p_lng: point.lng,
      });
    }

    revalidatePath("/orders-queue");
    return {
      ok: true,
      message:
        fromCache > 0
          ? `Imported ${rows.length} orders. ${fromCache} placed from previously saved locations.`
          : `Imported ${rows.length} orders.`,
      ids: Object.fromEntries(byRef),
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message, ids: {} };
  }
}

export async function fixOrderAddress(
  orderId: string,
  patch: {
    delivery_address: string;
    delivery_postcode: string | null;
    delivery_country: CountryCode;
    delivery_location: LatLng;
  },
): Promise<WriteResult> {
  try {
    const user = await requireSession();
    const supabase = await createClient();

    // The dialog refuses this too; a server action is a public endpoint. A 0, 0
    // pin saved here would be cached as `manual` and outrank every geocode.
    if (patch.delivery_location.lat === 0 && patch.delivery_location.lng === 0) {
      return { ok: false, message: "0, 0 is not a location — place the pin on the address." };
    }

    // A delivered stop records where the goods actually went. Redirecting it
    // afterwards would rewrite that; the queue lets you change the address only
    // while the order is still in flight.
    const { data: doneItems, error: doneError } = await supabase
      .from("load_items")
      .select("id")
      .eq("order_id", orderId)
      .not("delivered_at", "is", null)
      .limit(1);
    if (doneError) return { ok: false, message: doneError.message };
    if (doneItems && doneItems.length > 0) {
      return {
        ok: false,
        message:
          "This order has already been delivered — its address is the record of where it went and can't be changed.",
      };
    }

    const postcode = normalisePostcode(
      patch.delivery_country,
      patch.delivery_postcode,
    );

    const { error } = await supabase
      .from("orders")
      .update({
        delivery_address: patch.delivery_address,
        delivery_postcode: postcode,
        delivery_country: patch.delivery_country,
        updated_at: new Date().toISOString(),
      })
      .eq("id", orderId);

    if (error) return { ok: false, message: error.message };

    const { error: geoError } = await supabase.rpc("set_order_location", {
      p_order_id: orderId,
      p_lat: patch.delivery_location.lat,
      p_lng: patch.delivery_location.lng,
    });
    if (geoError) return { ok: false, message: geoError.message };

    // Remember it as a human-verified point, so the next import of this address
    // reuses it instead of asking someone to place it again. `manual` outranks
    // any automatic geocode and the DB will not let one overwrite it.
    await saveGeocodeCache(supabase, {
      countryCode: patch.delivery_country,
      postcode,
      address: patch.delivery_address,
      point: patch.delivery_location,
      source: "manual",
      verifiedBy: user.id,
    });

    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");
    // A redirected order may be a stop on an active load — the board shows the
    // address and routes the next-stop ETA from it.
    revalidatePath("/active-loads");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

export interface AddressGeocodePreview {
  ok: boolean;
  point: LatLng | null;
  /** The provider's normalised address, shown back so a wrong match is catchable. */
  formatted: string | null;
  matchedBy: "eircode" | "address" | null;
  partial: boolean;
  message: string | null;
}

/**
 * Geocode a typed address **without writing anything** — for the "Change
 * delivery address" dialog, where the dispatcher is still editing and just
 * wants the pin filled in.
 *
 * Same precision bar as the import path: a town- or district-level match is
 * refused (`too_coarse`), because a town-centre point sits inside the 5 km
 * geofence and would fire the customer alert while the driver is streets away.
 * When it comes back empty the dialog falls back to the manual paste field.
 */
export async function previewOrderGeocode(
  address: string,
  countryCode: CountryCode,
  postcode: string | null,
): Promise<AddressGeocodePreview> {
  const empty: AddressGeocodePreview = {
    ok: false,
    point: null,
    formatted: null,
    matchedBy: null,
    partial: false,
    message: null,
  };
  try {
    await requireSession();
    if (!geocodingConfigured()) {
      return { ...empty, message: GEOCODE_MESSAGE.not_configured };
    }
    if (address.trim() === "" && (postcode ?? "").trim() === "") {
      return { ...empty, message: "Type an address or postcode to look up." };
    }

    const result = await geocodeAddress(address, countryCode, postcode);
    if (!result.point) {
      return {
        ...empty,
        formatted: result.formatted,
        message: GEOCODE_MESSAGE[result.failure ?? "no_result"],
      };
    }

    return {
      ok: true,
      point: result.point,
      formatted: result.formatted,
      matchedBy: result.matchedBy,
      partial: result.partial,
      message: result.partial
        ? "HERE scored this as a loose match — check the address it returned."
        : null,
    };
  } catch (e) {
    return { ...empty, message: (e as Error).message };
  }
}

/* --- drivers ----------------------------------------------------------------- */

export interface DriverInput {
  full_name: string;
  phone: string | null;
  home_country: CountryCode;
  tachograph_card_no: string | null;
  cpc_expires_on: string | null;
  driving_licence_no: string | null;
  /** The truck this driver normally runs. null = none. */
  assigned_truck_id: string | null;
}

/**
 * Fields a dispatcher owns.
 *
 * The Reg. 561/2006 duty counters are deliberately absent. They are written by
 * the tachograph sync and nothing else: a hand-typed "hours driven today" would
 * look identical to a real reading while carrying none of its authority, and
 * the tachograph is the legal record.
 */
function driverFields(input: DriverInput) {
  return {
    full_name: input.full_name.trim(),
    phone: input.phone?.trim() || null,
    home_country: input.home_country,
    tachograph_card_no: input.tachograph_card_no?.trim() || null,
    cpc_expires_on: input.cpc_expires_on || null,
    driving_licence_no: input.driving_licence_no?.trim() || null,
    // `assigned_at` is stamped by a trigger, not here — see migration 0011.
    // Doing it in the app would make an unchanged pairing look freshly set on
    // every unrelated edit.
    assigned_truck_id: input.assigned_truck_id || null,
  };
}

export async function createDriver(input: DriverInput): Promise<WriteResult> {
  try {
    await requireSession();
    if (input.full_name.trim() === "") {
      return { ok: false, message: "A driver needs a name." };
    }
    const supabase = await createClient();
    const { error } = await supabase.from("drivers").insert(driverFields(input));
    if (error) {
      // The tachograph card is UNIQUE — two drivers cannot share one, and the
      // duplicate is worth naming rather than showing a raw constraint error.
      return {
        ok: false,
        message: error.message.includes("tachograph_card_no")
          ? "That tachograph card number is already assigned to another driver."
          : error.message,
      };
    }
    revalidatePath("/fleet");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

export async function updateDriver(
  id: string,
  input: DriverInput,
): Promise<WriteResult> {
  try {
    await requireSession();
    if (input.full_name.trim() === "") {
      return { ok: false, message: "A driver needs a name." };
    }
    const supabase = await createClient();
    const { error } = await supabase
      .from("drivers")
      .update(driverFields(input))
      .eq("id", id);
    if (error) {
      return {
        ok: false,
        message: error.message.includes("tachograph_card_no")
          ? "That tachograph card number is already assigned to another driver."
          : error.message,
      };
    }
    revalidatePath("/fleet");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/**
 * Removes a driver.
 *
 * `loads.driver_id` and `driver_messages.driver_id` are both
 * `ON DELETE SET NULL`, so the database would happily let this through — but
 * a load's driver is who is named on the CMR and who the Reg. 561/2006
 * counters belong to. Nulling that out, even on a completed load, would
 * erase who actually ran it. So a driver with any load recorded against
 * them, past or present, is not deletable; reassign or clear the load first.
 */
export async function deleteDriver(driverId: string): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { count, error } = await supabase
      .from("loads")
      .select("id", { count: "exact", head: true })
      .eq("driver_id", driverId);
    if (error) return { ok: false, message: error.message };
    if ((count ?? 0) > 0) {
      const plural = count !== 1;
      return {
        ok: false,
        message: `${count} load${plural ? "s are" : " is"} recorded against this driver. Reassign or clear the driver on ${plural ? "them" : "it"} first — deleting would erase who ran ${plural ? "them" : "it"}.`,
      };
    }

    const { error: deleteError } = await supabase
      .from("drivers")
      .delete()
      .eq("id", driverId);
    if (deleteError) return { ok: false, message: deleteError.message };

    revalidatePath("/fleet");
    revalidatePath("/active-loads");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/* --- loads ------------------------------------------------------------------- */

export interface CreateLoadInput {
  truckId: string;
  driverId: string | null;
  /** Order ids in the sequence they are to be delivered. */
  orderIds: string[];
  cmrNumber: string | null;
}

/**
 * Creates a load from unassigned orders.
 *
 * Order matters literally: the array index becomes `stop_sequence`, which is
 * what the driver's route follows and what the geofence engine walks. It is
 * not a set.
 *
 * Orders move to `assigned` here, which is the first of the three points the
 * architecture doc says owns `orders.status` — the other two being the
 * dispatch alert and `delivered_at`.
 */
export async function createLoad(
  input: CreateLoadInput,
): Promise<WriteResult & { loadId: string | null }> {
  try {
    await requireSession();

    if (input.orderIds.length === 0) {
      return { ok: false, message: "Pick at least one order.", loadId: null };
    }

    const supabase = await createClient();

    // Refuse a truck the dispatcher has taken out of service. The UI filters
    // these out, but a stale page could still post one.
    const { data: truck, error: truckError } = await supabase
      .from("trucks")
      .select("id, license_plate, availability")
      .eq("id", input.truckId)
      .maybeSingle();

    if (truckError) return { ok: false, message: truckError.message, loadId: null };
    if (!truck) return { ok: false, message: "That truck no longer exists.", loadId: null };
    if (truck.availability !== "available") {
      return {
        ok: false,
        message: `${truck.license_plate} is marked ${truck.availability} and cannot be given work.`,
        loadId: null,
      };
    }
    const archived = await archivedRefusal(supabase, input.truckId, input.driverId);
    if (archived) return { ok: false, message: archived, loadId: null };

    // Guard against two dispatchers planning the same order into two loads.
    const { data: alreadyOn, error: clashError } = await selectInChunks<
      { order_id: string }
    >(input.orderIds, (batch) =>
      supabase.from("load_items").select("order_id").in("order_id", batch),
    );

    if (clashError) return { ok: false, message: clashError.message, loadId: null };
    if (alreadyOn && alreadyOn.length > 0) {
      return {
        ok: false,
        message: `${alreadyOn.length} of those orders are already on a load. Refresh and try again.`,
        loadId: null,
      };
    }

    const { data: load, error: loadError } = await supabase
      .from("loads")
      .insert({
        truck_id: input.truckId,
        driver_id: input.driverId,
        status: "planned",
        cmr_number: input.cmrNumber,
      })
      .select("id")
      .single();

    if (loadError || !load) {
      return { ok: false, message: loadError?.message ?? "Could not create the load.", loadId: null };
    }

    const { error: itemsError } = await supabase.from("load_items").insert(
      input.orderIds.map((orderId, index) => ({
        load_id: load.id,
        order_id: orderId,
        stop_sequence: index + 1,
      })),
    );

    if (itemsError) {
      // Roll back rather than leave a load with no stops on the board.
      await supabase.from("loads").delete().eq("id", load.id);
      return { ok: false, message: itemsError.message, loadId: null };
    }

    // Idempotent — setting the same status twice is a no-op — so chunking
    // without a transaction is safe here.
    const { error: statusError } = await mutateInChunks(input.orderIds, (batch) =>
      supabase
        .from("orders")
        .update({ status: "assigned", updated_at: new Date().toISOString() })
        .in("id", batch),
    );

    if (statusError) {
      return { ok: false, message: statusError.message, loadId: load.id };
    }

    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");
    return { ok: true, message: null, loadId: load.id };
  } catch (e) {
    return { ok: false, message: (e as Error).message, loadId: null };
  }
}

/**
 * Moves a planned load onto the road.
 *
 * A truck or driver can only physically be running one load at a time.
 * Several *planned* loads queued up behind each other on the same truck is
 * normal — a dispatcher plans a whole day ahead — but two loads both
 * `active` on the same truck or driver is a state nothing downstream expects:
 * `loadForTruck`/`loadForDriver` (the live map, the Units list, the duty
 * counters) each just `.find()` the active load for a truck or driver and
 * silently drop the other one rather than erroring, so the second load would
 * quietly vanish from most of the app while still claiming to be running.
 */
export async function startLoad(loadId: string): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { data: load, error: loadError } = await supabase
      .from("loads")
      .select("id, truck_id, driver_id")
      .eq("id", loadId)
      .maybeSingle();
    if (loadError) return { ok: false, message: loadError.message };
    if (!load) return { ok: false, message: "That load no longer exists." };

    if (load.truck_id) {
      const { data, error } = await supabase
        .from("loads")
        .select("id")
        .eq("truck_id", load.truck_id)
        .eq("status", "active")
        .neq("id", loadId)
        .limit(1);
      if (error) return { ok: false, message: error.message };
      if (data && data.length > 0) {
        return {
          ok: false,
          message: `This truck is already running LOAD-${data[0].id.slice(0, 8).toUpperCase()}. Complete or remove that one first — it can't be on two active loads at once.`,
        };
      }
    }

    if (load.driver_id) {
      const { data, error } = await supabase
        .from("loads")
        .select("id")
        .eq("driver_id", load.driver_id)
        .eq("status", "active")
        .neq("id", loadId)
        .limit(1);
      if (error) return { ok: false, message: error.message };
      if (data && data.length > 0) {
        return {
          ok: false,
          message: `This driver is already running LOAD-${data[0].id.slice(0, 8).toUpperCase()}. Complete or remove that one first — they can't be on two active loads at once.`,
        };
      }
    }

    const { error } = await supabase
      .from("loads")
      .update({ status: "active" })
      .eq("id", loadId);
    if (error) return { ok: false, message: error.message };

    // `en_route` is owned by the dispatch alert in the architecture doc, but
    // nothing sends those yet; setting it here keeps the board truthful and is
    // the line to revisit when the alert engine lands.
    const { data: items } = await supabase
      .from("load_items")
      .select("order_id")
      .eq("load_id", loadId);

    if (items && items.length > 0) {
      await supabase
        .from("orders")
        .update({ status: "en_route", updated_at: new Date().toISOString() })
        .in("id", items.map((i) => i.order_id));
    }

    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/**
 * Reverses `startLoad` — moves an active load back to planned.
 *
 * The escape hatch for starting the wrong load, or starting a second one on a
 * truck or driver that was already running the first (what `startLoad`'s
 * clash check above now prevents going forward, but does not undo on its
 * own). Only allowed while nothing on the load has actually happened: no
 * delivered stop, no alert sent. Past that point the load has genuinely left
 * the yard, and "un-starting" it would misrepresent history — the same
 * threshold `deleteLoad` already uses for the same reason.
 */
export async function unstartLoad(loadId: string): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { data: items, error: itemsError } = await supabase
      .from("load_items")
      .select("id, order_id, delivered_at")
      .eq("load_id", loadId);
    if (itemsError) return { ok: false, message: itemsError.message };

    const delivered = (items ?? []).filter((i) => i.delivered_at !== null);
    if (delivered.length > 0) {
      return {
        ok: false,
        message: `${delivered.length} stop${delivered.length === 1 ? " has" : "s have"} already been delivered — this load has actually left the yard and can't be un-started.`,
      };
    }

    if (items && items.length > 0) {
      const { count, error: notifError } = await supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .in("load_item_id", items.map((i) => i.id));
      if (notifError) return { ok: false, message: notifError.message };
      if ((count ?? 0) > 0) {
        return {
          ok: false,
          message: "A customer alert has already been sent for this load and can't be un-started.",
        };
      }
    }

    const { error } = await supabase
      .from("loads")
      .update({ status: "planned" })
      .eq("id", loadId)
      .eq("status", "active");
    if (error) return { ok: false, message: error.message };

    if (items && items.length > 0) {
      await supabase
        .from("orders")
        .update({ status: "assigned", updated_at: new Date().toISOString() })
        .in("id", items.map((i) => i.order_id));
    }

    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    return { ok: true, message: null };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/**
 * Marks one stop delivered — the manual counterpart to the geofence webhook.
 *
 * `stop_visits` + the GPS webhook now stamp `load_items.delivered_at` on their
 * own when a truck dwells at a stop and leaves (migration 0014). This is the
 * same operation by hand: the override for a GPS gap, a phoned-in delivery, or
 * a drop where the truck parks and never "leaves" the ring.
 *
 * The cascade (`orders.status` → `delivered`, `loads.status` → `completed`
 * once every stop is done, open visit closed) lives in `settleStopDelivered`
 * so this path and the webhook can never diverge. It deliberately does **not**
 * send the customer alert — that is the still-unbuilt alert engine's job.
 */
export async function markStopDelivered(
  loadItemId: string,
): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { data: item, error: itemError } = await supabase
      .from("load_items")
      .select("id, load_id, order_id, delivered_at")
      .eq("id", loadItemId)
      .maybeSingle();
    if (itemError) return { ok: false, message: itemError.message };
    if (!item) return { ok: false, message: "That stop no longer exists." };
    if (item.delivered_at !== null) return { ok: true, message: null };

    const { data: load, error: loadError } = await supabase
      .from("loads")
      .select("status")
      .eq("id", item.load_id)
      .maybeSingle();
    if (loadError) return { ok: false, message: loadError.message };
    if (load?.status !== "active") {
      return {
        ok: false,
        message:
          "Start the load first — a stop can only be delivered once the truck is on the road.",
      };
    }

    const settled = await settleStopDelivered(
      supabase,
      { id: item.id, load_id: item.load_id, order_id: item.order_id },
      new Date().toISOString(),
    );
    if (!settled.ok) return { ok: false, message: settled.message };

    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");
    revalidatePath("/");
    return {
      ok: true,
      message: settled.loadCompleted
        ? "Load complete — every stop delivered."
        : null,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/**
 * Reverses `markStopDelivered`.
 *
 * The escape hatch for the wrong stop, or one marked delivered early. Refused
 * once the customer's delivery-complete alert has gone out for that stop — past
 * that point un-delivering it would contradict a message the customer has
 * already received, the same threshold `unstartLoad` and `deleteLoad` use.
 *
 * Reopens the load if delivering this stop is what completed it — unless the
 * truck or driver has since been given another active load, the clash
 * `startLoad` exists to prevent. In that case the stop is still un-delivered
 * but the load stays `completed`, and the result says so.
 */
export async function undeliverStop(loadItemId: string): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { data: item, error: itemError } = await supabase
      .from("load_items")
      .select("id, load_id, order_id, delivered_at")
      .eq("id", loadItemId)
      .maybeSingle();
    if (itemError) return { ok: false, message: itemError.message };
    if (!item) return { ok: false, message: "That stop no longer exists." };
    if (item.delivered_at === null) return { ok: true, message: null };

    const { count, error: notifError } = await supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("load_item_id", loadItemId)
      .eq("type", "delivery_complete");
    if (notifError) return { ok: false, message: notifError.message };
    if ((count ?? 0) > 0) {
      return {
        ok: false,
        message:
          "The delivery-complete alert has already been sent for this stop — it can't be un-delivered.",
      };
    }

    const now = new Date().toISOString();
    const { error: stopError } = await supabase
      .from("load_items")
      .update({ delivered_at: null })
      .eq("id", loadItemId);
    if (stopError) return { ok: false, message: stopError.message };

    // The load is active again — `startLoad` put its orders at `en_route`.
    await supabase
      .from("orders")
      .update({ status: "en_route", updated_at: now })
      .eq("id", item.order_id);

    // Reopen the load if this stop is what completed it — unless its truck or
    // driver has since been given another active load, the clash `startLoad`
    // exists to prevent. `syncLoadCompletion` owns that decision.
    const sync = await syncLoadCompletion(supabase, item.load_id);
    if (!sync.ok) return { ok: false, message: sync.message };
    const reopenBlocked = sync.reopenBlocked;

    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");
    revalidatePath("/");
    return {
      ok: true,
      message: reopenBlocked
        ? "Stop un-delivered, but the load stays marked complete — its truck or driver is already running another active load. Edit the load to reassign it."
        : null,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/* --- editing and removing a load --------------------------------------------- */

export interface EditLoadInput {
  truckId: string;
  driverId: string | null;
  cmrNumber: string | null;
  /** Order ids in their new sequence. Delivered stops must all still be present. */
  orderIds: string[];
}

export async function updateLoad(
  loadId: string,
  input: EditLoadInput,
): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { data: existing, error: readError } = await supabase
      .from("load_items")
      .select("id, order_id, delivered_at")
      .eq("load_id", loadId);
    if (readError) return { ok: false, message: readError.message };

    const delivered = (existing ?? []).filter((i) => i.delivered_at !== null);
    const keeping = new Set(input.orderIds);

    // A delivered stop is a record of something that happened. Dropping it
    // would erase the delivery and orphan its notification rows — the evidence
    // that a customer was told.
    const droppedDelivered = delivered.filter((i) => !keeping.has(i.order_id));
    if (droppedDelivered.length > 0) {
      return {
        ok: false,
        message: `${droppedDelivered.length} of those stops have already been delivered and cannot be removed.`,
      };
    }
    if (input.orderIds.length === 0) {
      return { ok: false, message: "A load needs at least one stop." };
    }

    // Moving a load *onto* an archived truck or driver is refused; a past load
    // that already names one can still be edited as it is.
    const { data: current } = await supabase
      .from("loads")
      .select("truck_id, driver_id")
      .eq("id", loadId)
      .maybeSingle();
    const archived = await archivedRefusal(
      supabase,
      input.truckId !== current?.truck_id ? input.truckId : null,
      input.driverId !== current?.driver_id ? input.driverId : null,
    );
    if (archived) return { ok: false, message: archived };

    // Orders being added must not already sit on another load.
    const currentOrderIds = new Set((existing ?? []).map((i) => i.order_id));
    const added = input.orderIds.filter((id) => !currentOrderIds.has(id));
    if (added.length > 0) {
      const { data: clash } = await supabase
        .from("load_items")
        .select("order_id")
        .in("order_id", added);
      if (clash && clash.length > 0) {
        return {
          ok: false,
          message: `${clash.length} of those orders are already on another load.`,
        };
      }
    }

    const { error: loadError } = await supabase
      .from("loads")
      .update({
        truck_id: input.truckId,
        driver_id: input.driverId,
        cmr_number: input.cmrNumber,
      })
      .eq("id", loadId);
    if (loadError) return { ok: false, message: loadError.message };

    // Removed stops: delete the item and put the order back in the queue.
    const removed = (existing ?? []).filter((i) => !keeping.has(i.order_id));
    if (removed.length > 0) {
      await supabase
        .from("load_items")
        .delete()
        .in("id", removed.map((i) => i.id));
      await supabase
        .from("orders")
        .update({ status: "pending", updated_at: new Date().toISOString() })
        .in("id", removed.map((i) => i.order_id));
    }

    // Resequence everything that remains, and insert anything new.
    const byOrder = new Map((existing ?? []).map((i) => [i.order_id, i]));
    for (const [index, orderId] of input.orderIds.entries()) {
      const item = byOrder.get(orderId);
      if (item) {
        await supabase
          .from("load_items")
          .update({ stop_sequence: index + 1 })
          .eq("id", item.id);
      } else {
        await supabase.from("load_items").insert({
          load_id: loadId,
          order_id: orderId,
          stop_sequence: index + 1,
        });
        await supabase
          .from("orders")
          .update({ status: "assigned", updated_at: new Date().toISOString() })
          .eq("id", orderId);
      }
    }

    // Editing the stop set can finish a load (the last outstanding stop was
    // removed) or reopen a completed one (a fresh stop was added). Nothing
    // above touches `loads.status`, so reconcile it now.
    const sync = await syncLoadCompletion(supabase, loadId);
    if (!sync.ok) return { ok: false, message: sync.message };

    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");
    return {
      ok: true,
      message:
        sync.changed && sync.status === "completed"
          ? "Every remaining stop is already delivered — load marked complete."
          : null,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/**
 * Removes a load and returns its orders to the queue.
 *
 * Refused once anything has actually happened on it. `load_items` cascades
 * from `loads`, and `notifications` cascades from `load_items`, so deleting a
 * load that has delivered stops or sent alerts would silently destroy the
 * record that a delivery was made and that a customer was told. That is
 * evidence, not clutter.
 */
export async function deleteLoad(loadId: string): Promise<WriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();

    const { data: items, error } = await supabase
      .from("load_items")
      .select("id, order_id, delivered_at")
      .eq("load_id", loadId);
    if (error) return { ok: false, message: error.message };

    const delivered = (items ?? []).filter((i) => i.delivered_at !== null);
    if (delivered.length > 0) {
      return {
        ok: false,
        message: `This load has ${delivered.length} delivered stop${delivered.length === 1 ? "" : "s"}. Deleting it would erase that delivery history — complete the load instead.`,
      };
    }

    const stopIds = (items ?? []).map((i) => i.id);
    if (stopIds.length > 0) {
      const { count } = await supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .in("load_item_id", stopIds);
      if ((count ?? 0) > 0) {
        return {
          ok: false,
          message: `${count} customer alert${count === 1 ? " has" : "s have"} already been sent for this load. Deleting it would destroy the record of those messages.`,
        };
      }
    }

    // Back to the queue, so the work is not lost with the plan.
    const orderIds = (items ?? []).map((i) => i.order_id);
    if (orderIds.length > 0) {
      await supabase
        .from("orders")
        .update({ status: "pending", updated_at: new Date().toISOString() })
        .in("id", orderIds);
    }

    const { error: deleteError } = await supabase
      .from("loads")
      .delete()
      .eq("id", loadId);
    if (deleteError) return { ok: false, message: deleteError.message };

    revalidatePath("/active-loads");
    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");
    return {
      ok: true,
      message: `Load deleted. ${orderIds.length} order${orderIds.length === 1 ? "" : "s"} returned to the queue.`,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

/* --- deleting orders --------------------------------------------------------- */

export interface DeleteOrdersResult extends WriteResult {
  deleted: number;
  /** The real ids actually removed, so the caller can drop them from its own list. */
  deletedIds: string[];
  /** Orders left alone, with the reason, so nothing disappears silently. */
  blocked: { id: string; reason: string }[];
}

/**
 * Removes orders from the queue permanently.
 *
 * **The FK would happily do more than asked.** `load_items.order_id` is
 * `ON DELETE CASCADE`, and `notifications.load_item_id` cascades from *that* —
 * so a plain `DELETE FROM orders` takes the stop and every alert ever sent for
 * it with it. That is the record of a delivery having happened and of a
 * customer having been told about it, and it is not ours to erase as a side
 * effect of tidying a queue.
 *
 * So only an order that is **pending and on no load** is deletable. Anything
 * else comes back in `blocked` with the reason; the caller shows that before
 * asking for confirmation, so a partial delete is a stated outcome rather than
 * a surprise. Take the order off its load first if you really mean it — that
 * path already refuses to drop a delivered stop.
 */
export async function deleteOrders(ids: string[]): Promise<DeleteOrdersResult> {
  const empty = {
    deleted: 0,
    deletedIds: [] as string[],
    blocked: [] as { id: string; reason: string }[],
  };
  try {
    await requireSession();
    if (ids.length === 0) {
      return { ok: false, message: "Nothing selected.", ...empty };
    }

    const supabase = await createClient();

    // Batched: "select all" in the Orders Queue is thousands of ids, and a
    // single `.in()` that wide is a query string Cloudflare rejects outright.
    const { data: orders, error: readError } = await selectInChunks<
      { id: string; crm_order_id: string | null; status: string }
    >(ids, (batch) =>
      supabase.from("orders").select("id, crm_order_id, status").in("id", batch),
    );
    if (readError) return { ok: false, message: readError.message, ...empty };

    // One query per batch rather than one per order: which of these are on a
    // load at all.
    const { data: items, error: itemError } = await selectInChunks<
      { order_id: string }
    >(ids, (batch) =>
      supabase.from("load_items").select("order_id").in("order_id", batch),
    );
    if (itemError) return { ok: false, message: itemError.message, ...empty };

    const onALoad = new Set((items ?? []).map((i) => i.order_id as string));

    const blocked: { id: string; reason: string }[] = [];
    const deletable: string[] = [];

    for (const order of orders ?? []) {
      const label = order.crm_order_id ?? order.id;
      if (order.status === "delivered") {
        blocked.push({ id: label, reason: "already delivered" });
      } else if (onALoad.has(order.id)) {
        blocked.push({ id: label, reason: "on a load — remove it from the load first" });
      } else {
        deletable.push(order.id);
      }
    }

    if (deletable.length === 0) {
      return {
        ok: false,
        message: "Nothing here can be deleted.",
        deleted: 0,
        deletedIds: [],
        blocked,
      };
    }

    // Chunked, and safe to be non-atomic: re-deleting an order already gone is
    // a no-op, so a failure part-way through settles on retry.
    const { error } = await mutateInChunks(deletable, (batch) =>
      supabase.from("orders").delete().in("id", batch),
    );
    if (error) {
      return { ok: false, message: error.message, deleted: 0, deletedIds: [], blocked };
    }

    revalidatePath("/orders-queue");
    revalidatePath("/active-loads");

    return {
      ok: true,
      message:
        blocked.length === 0
          ? `${deletable.length} order${deletable.length === 1 ? "" : "s"} deleted.`
          : `${deletable.length} deleted, ${blocked.length} kept.`,
      deleted: deletable.length,
      deletedIds: deletable,
      blocked,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message, ...empty };
  }
}

/* --- geocoding --------------------------------------------------------------- */

export interface GeocodeLine {
  orderId: string;
  reference: string;
  outcome: "located" | "failed";
  detail: string;
  /**
   * The address string and postcode the lookup actually used — shown back so a
   * failure is diagnosable. "HERE found no match" against a blank or junk
   * address is a CRM/CSV mapping problem, not a geocoder problem, and the two
   * are indistinguishable without seeing what was searched.
   */
  queried: string;
  postcode: string | null;
}

export interface GeocodeBatchResult extends WriteResult {
  located: number;
  lines: GeocodeLine[];
}

/**
 * Resolves delivery addresses to coordinates.
 *
 * Capped and sequential. HERE's per-second limit is generous but real, and a
 * server action has a wall-clock budget — firing eighty parallel requests is
 * the reliable way to turn a working batch into a partial one with no record
 * of where it stopped. One at a time, reported per row, is slower and always
 * legible.
 *
 * Coarse matches are **not** written. `lib/geocoding/here.ts` explains why at
 * length; the short version is that a town-centre coordinate is invisible once
 * stored and fires customer alerts from the wrong place.
 *
 * The geocode cache (migration 0012) sits in front of the provider: a strong
 * hit — a `manual` fix or a rooftop match seen before — is reused without a
 * lookup; a weak (`geometric_center`) hit is kept only as a fallback if the
 * lookup fails; every fresh success is written back for next time.
 */
export async function geocodeOrders(ids: string[]): Promise<GeocodeBatchResult> {
  const empty = { located: 0, lines: [] as GeocodeLine[] };
  try {
    await requireSession();
    if (!geocodingConfigured()) {
      return { ok: false, message: GEOCODE_MESSAGE.not_configured, ...empty };
    }
    if (ids.length === 0) {
      return { ok: false, message: "Nothing selected.", ...empty };
    }

    const capped = ids.slice(0, GEOCODE_BATCH_LIMIT);
    const supabase = await createClient();

    const { data: orders, error } = await supabase
      .from("orders")
      .select("id, crm_order_id, delivery_address, delivery_postcode, delivery_country")
      .in("id", capped);
    if (error) return { ok: false, message: error.message, ...empty };

    const lines: GeocodeLine[] = [];
    let located = 0;

    for (const order of orders ?? []) {
      const base = {
        orderId: order.id as string,
        reference: order.crm_order_id as string,
        queried: (order.delivery_address as string) ?? "",
        postcode: (order.delivery_postcode as string | null) ?? null,
      };

      // A blank address with no postcode is not something a geocoder can be
      // asked about — it means the order arrived without a delivery location,
      // which is a field-mapping problem upstream (CRM connector or CSV
      // import), not a geocoding one. Say that plainly rather than "no match".
      if (base.queried.trim() === "" && (base.postcode ?? "").trim() === "") {
        lines.push({
          ...base,
          outcome: "failed",
          detail:
            "No address or postcode stored on this order — check the CRM/CSV field mapping.",
        });
        continue;
      }

      const cached = await lookupGeocodeCache(
        supabase,
        order.delivery_country,
        order.delivery_postcode,
        order.delivery_address,
      );

      let point = null as { lat: number; lng: number } | null;
      let detail = "";

      if (cached && isStrongCacheHit(cached.source)) {
        point = cached.point;
        detail = `${cached.formatted ?? "matched"} · from a saved ${
          cached.source === "manual" ? "manual fix" : "location"
        }`;
      } else {
        const result = await geocodeAddress(
          order.delivery_address,
          order.delivery_country,
          order.delivery_postcode,
        );
        if (result.point) {
          point = result.point;
          detail = `${result.formatted ?? "matched"}${
            result.matchedBy === "eircode" ? " · via Eircode" : ""
          }${result.partial ? " · partial match — check it" : ""}`;
          // Write it back — including the precision, so a later reuse knows
          // how much to trust it.
          const source = cacheSourceForPrecision(result.precision);
          if (source) {
            await saveGeocodeCache(supabase, {
              countryCode: order.delivery_country,
              postcode: order.delivery_postcode,
              address: order.delivery_address,
              point: result.point,
              source,
              formatted: result.formatted,
            });
          }
        } else if (cached) {
          // The lookup gave nothing usable, but we have a weak cached point.
          // Better a known street centroid than leaving the order blank.
          point = cached.point;
          detail = `${cached.formatted ?? "matched"} · from a saved approximate location — check it`;
        } else {
          lines.push({
            ...base,
            outcome: "failed",
            detail: GEOCODE_MESSAGE[result.failure ?? "no_result"],
          });
          continue;
        }
      }

      if (!point) continue;
      const { error: writeError } = await supabase.rpc("set_order_location", {
        p_order_id: order.id,
        p_lat: point.lat,
        p_lng: point.lng,
      });

      if (writeError) {
        lines.push({ ...base, outcome: "failed", detail: writeError.message });
        continue;
      }

      located += 1;
      lines.push({
        ...base,
        outcome: "located",
        // The normalised address is shown back deliberately: a match that
        // silently landed on the wrong Station Road is only catchable by
        // reading what HERE actually resolved to.
        detail,
      });
    }

    revalidatePath("/orders-queue");
    revalidatePath("/live-fleet-map");

    return {
      ok: true,
      message:
        ids.length > capped.length
          ? `${located} of ${capped.length} located. ${ids.length - capped.length} were left for a second run — batches are capped at ${GEOCODE_BATCH_LIMIT}.`
          : null,
      located,
      lines,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message, ...empty };
  }
}

/* --- road geometry for the planner ---------------------------------------- */

export interface RoadMatrixResult {
  /**
   * Whether road distances are available. `false` is not an error — the dialog
   * plans on straight lines and says so. `message` explains why when it helps.
   */
  routed: boolean;
  message: string | null;
  /**
   * Road legs keyed `"{fromKey}|{toKey}"` (see `coordKey`). Missing pair = not
   * bought or no route found; the planner falls back to a straight line for it.
   */
  legs: Record<string, RouteLeg>;
}

/**
 * Buys road legs for the auto-planner — cache first, and only the pairs that
 * are actually missing.
 *
 * **Only the pairs the planner reads.** `cluster()` groups on great-circle
 * distance against a moving centroid, so grouping needs no road data at all;
 * `sequence()` and `routeStats()` then read depot→stop and stop→stop pairs
 * *within* a group. A cross-group pair — a Cork drop against a Belfast one —
 * is never looked at. Asking for the full N×N matrix billed roughly six
 * elements for every one consumed, which is what put €174 of route matrix on a
 * single month's bill.
 *
 * **Then: cached legs cost nothing.** `route_leg_cache` (migration 0021) is
 * shared across instances, sessions and dispatchers, and these legs never
 * expire — see the note there. Before it, the only thing holding a bought leg
 * was a module-level object in one browser tab, so a refresh re-bought the
 * lot. Re-planning orders that have been planned before now spends nothing.
 *
 * **Then: only the missing rectangle.** Even a group with one new drop in it
 * used to re-buy its whole square, because the caller's gate keyed on the
 * group's order set while the legs keyed on coordinates. `missingRequests()`
 * decomposes what is left into the smallest rectangles that cover it, so
 * adding a ninth drop to a group of eight costs 17 elements instead of 81.
 *
 * Traffic is not considered: a plan is built well before the truck rolls.
 * That is also what makes the cache sound.
 *
 * **The truck is not known yet.** Grouping and sequencing happen before any
 * vehicle is assigned — the planner picks trucks longest-run-first, afterwards
 * — so the matrix routes against `DEFAULT_FLEET_VEHICLE`, a standard artic at
 * the legal maximum. The live ETA in `lib/data/fleet.ts` does have a truck and
 * uses its real dimensions; the two are deliberately not the same.
 *
 * Degrades quietly. No key, spent quota or a network blip returns
 * `routed: false` and the planner carries on with straight lines.
 */
export async function roadLegsForGroups(
  groups: string[][],
): Promise<RoadMatrixResult> {
  try {
    await requireSession();
    if (!routingConfigured()) {
      return { routed: false, message: null, legs: {} };
    }

    const ids = [...new Set(groups.flat())].slice(0, GEOCODE_BATCH_LIMIT);
    if (ids.length === 0) {
      return { routed: false, message: "Nothing to route.", legs: {} };
    }

    const supabase = await createClient();
    const { data: rows, error } = await supabase
      .from("orders_geo")
      .select("id, lat, lng")
      .in("id", ids);
    if (error) return { routed: false, message: error.message, legs: {} };

    const byId = new Map<string, LatLng>();
    for (const r of rows ?? []) {
      if (typeof r.lat === "number" && typeof r.lng === "number") {
        byId.set(r.id, { lat: r.lat, lng: r.lng });
      }
    }

    const depot: LatLng = { lat: DEPOT.lat, lng: DEPOT.lng };

    // Resolve every group's geometry first, because the cache is read per
    // routing profile and a wide group routes under a different one than a
    // tight one — see `matrixProfileKey`.
    const planned: {
      points: LatLng[];
      region: MatrixRegion;
      profile: string;
    }[] = [];
    for (const group of groups) {
      const points: LatLng[] = [depot];
      for (const id of group) {
        const p = byId.get(id);
        if (p) points.push(p);
      }
      // Depot plus one drop is the smallest run there is — it still needs the
      // out-and-back legs for the round-trip figure.
      if (points.length < 2) continue;
      // Measured over the whole group, then forced on every sub-request below.
      // A single row of a mainland-Europe group fits a bounded region on its
      // own; letting it route that way would file it under a profile the
      // group's next cache read never asks for.
      const region = matrixRegionFor(points);
      planned.push({
        points,
        region,
        profile: matrixProfileKey(DEFAULT_FLEET_VEHICLE, region),
      });
    }
    if (planned.length === 0) {
      return { routed: false, message: "Nothing to route.", legs: {} };
    }

    /* --- the cache, one read per profile ---------------------------------- */

    const cached = new Map<string, Map<string, RouteLeg>>();
    for (const profile of new Set(planned.map((g) => g.profile))) {
      const pairs: { from: LatLng; to: LatLng }[] = [];
      for (const group of planned) {
        if (group.profile !== profile) continue;
        for (let i = 0; i < group.points.length; i += 1) {
          for (let j = 0; j < group.points.length; j += 1) {
            if (i !== j) {
              pairs.push({ from: group.points[i], to: group.points[j] });
            }
          }
        }
      }
      cached.set(profile, await readLegCache(pairs, profile));
    }

    /* --- whatever is left, from HERE -------------------------------------- */

    const legs: Record<string, RouteLeg> = {};
    const fresh = new Map<string, CachedLeg[]>();
    let message: string | null = null;

    for (const { points, region, profile } of planned) {
      const hits = cached.get(profile) ?? new Map<string, RouteLeg>();
      const keys = points.map(coordKey);

      // Cache hits go straight into the answer. A pair may already be present
      // from an earlier group in this same call — two groups either side of a
      // regroup usually share most of their drops.
      for (let i = 0; i < points.length; i += 1) {
        for (let j = 0; j < points.length; j += 1) {
          if (i === j) continue;
          const key = `${keys[i]}|${keys[j]}`;
          const hit = hits.get(key);
          if (hit && legs[key] === undefined) legs[key] = hit;
        }
      }

      const has = (i: number, j: number) =>
        legs[`${keys[i]}|${keys[j]}`] !== undefined;

      for (const request of missingRequests(points.length, has)) {
        const { matrix, failure } = await routeMatrix(
          request.origins.map((i) => points[i]),
          request.destinations.map((j) => points[j]),
          { vehicle: DEFAULT_FLEET_VEHICLE, region },
        );
        // One group failing must not throw away the groups that succeeded; the
        // planner straight-lines whatever is missing and the dialog says so.
        if (failure) {
          message ??= ROUTING_MESSAGE[failure];
          continue;
        }

        for (let a = 0; a < request.origins.length; a += 1) {
          for (let b = 0; b < request.destinations.length; b += 1) {
            const i = request.origins[a];
            const j = request.destinations[b];
            if (i === j) continue;
            const leg = matrix[a]?.[b];
            if (!leg) continue;
            const key = `${keys[i]}|${keys[j]}`;
            if (legs[key] !== undefined) continue;
            legs[key] = leg;
            // Filed under the group's profile, which is exactly what the
            // request was forced to use — so the next read finds it.
            const batch = fresh.get(profile) ?? [];
            batch.push({ fromKey: keys[i], toKey: keys[j], leg });
            fresh.set(profile, batch);
          }
        }
      }
    }

    // After the answer is assembled, never before: a slow write must not delay
    // the plan, and a failed one must not lose it.
    for (const [storedProfile, batch] of fresh) {
      await writeLegCache(batch, storedProfile);
    }

    return { routed: Object.keys(legs).length > 0, message, legs };
  } catch (e) {
    return { routed: false, message: (e as Error).message, legs: {} };
  }
}

/** A rectangular slice of a group's matrix, as indices into its points. */
interface MatrixRequest {
  origins: number[];
  destinations: number[];
}

/**
 * The smallest set of rectangles covering every pair `has()` says is missing.
 *
 * HERE's matrix endpoint only takes rectangles — origins × destinations — so a
 * scattering of missing pairs cannot be asked for directly. The shape that
 * matters in practice is one new drop joining a group that is otherwise
 * cached, and that is a row and a column, not a square.
 *
 * Three rectangles, in order:
 *
 * 1. `new × all` — points with no known pair in either direction. On a group
 *    nothing is cached for, this is every point and the result is the full
 *    square, exactly as before.
 * 2. `old × new` — the returning half of those pairs.
 * 3. whatever is still missing, as one rectangle over its origins and its
 *    destinations. This catches the gaps an earlier partial failure left.
 *
 * Steps 1 and 2 over-buy only the diagonal, which the caller discards. If the
 * three together would cost more than simply asking for the whole square, the
 * whole square is returned instead — a decomposition that loses is worse than
 * no decomposition.
 */
function missingRequests(
  size: number,
  has: (i: number, j: number) => boolean,
): MatrixRequest[] {
  const all = Array.from({ length: size }, (_, i) => i);
  const missing = new Set<string>();
  for (let i = 0; i < size; i += 1) {
    for (let j = 0; j < size; j += 1) {
      if (i !== j && !has(i, j)) missing.add(`${i}|${j}`);
    }
  }
  if (missing.size === 0) return [];

  const isNew = (p: number) =>
    all.every(
      (q) => q === p || (missing.has(`${p}|${q}`) && missing.has(`${q}|${p}`)),
    );
  const unseen = all.filter(isNew);
  const known = all.filter((p) => !isNew(p));

  const requests: MatrixRequest[] = [];
  const covered = new Set<string>();
  const cover = (origins: number[], destinations: number[]) => {
    if (origins.length === 0 || destinations.length === 0) return;
    requests.push({ origins, destinations });
    for (const i of origins) {
      for (const j of destinations) if (i !== j) covered.add(`${i}|${j}`);
    }
  };

  cover(unseen, all);
  cover(known, unseen);

  const rest = [...missing].filter((k) => !covered.has(k));
  if (rest.length > 0) {
    const origins = new Set<number>();
    const destinations = new Set<number>();
    for (const k of rest) {
      const [i, j] = k.split("|").map(Number);
      origins.add(i);
      destinations.add(j);
    }
    const asc = (a: number, b: number) => a - b;
    cover([...origins].sort(asc), [...destinations].sort(asc));
  }

  const cost = requests.reduce(
    (sum, r) => sum + r.origins.length * r.destinations.length,
    0,
  );
  return cost < size * size ? requests : [{ origins: all, destinations: all }];
}

/* --- committing an auto-plan -------------------------------------------------- */

export interface CommitPlanResult extends WriteResult {
  created: number;
}

/**
 * Turns accepted proposals from the planner into real loads.
 *
 * Each one goes through `createLoad`, not a bulk insert, so an auto-planned
 * load is subject to exactly the same checks as one built by hand — the order
 * must still be unassigned, the truck must still exist. Nothing about being
 * machine-generated earns it a shortcut.
 *
 * Partial success is reported rather than rolled back: if the fourth load
 * fails because someone else grabbed an order thirty seconds ago, the three
 * that worked are real and undoing them would be the surprising outcome.
 */
export async function commitPlan(
  plan: { truckId: string; orderIds: string[]; cmrNumber: string | null }[],
): Promise<CommitPlanResult> {
  try {
    await requireSession();
    if (plan.length === 0) {
      return { ok: false, message: "Nothing to create.", created: 0 };
    }

    let created = 0;
    const failures: string[] = [];

    for (const proposal of plan) {
      const result = await createLoad({
        truckId: proposal.truckId,
        driverId: null,
        orderIds: proposal.orderIds,
        cmrNumber: proposal.cmrNumber,
      });
      if (result.ok) created += 1;
      else failures.push(result.message ?? "unknown error");
    }

    revalidatePath("/orders-queue");
    revalidatePath("/active-loads");

    return {
      ok: created > 0,
      created,
      message:
        failures.length === 0
          ? `${created} load${created === 1 ? "" : "s"} created as planned.`
          : `${created} created, ${failures.length} failed: ${failures[0]}`,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message, created: 0 };
  }
}

/* --- pricing a hand-built run ------------------------------------------------ */

export interface PlannedRunRoute {
  /** False when there is no road figure — no key, a failure, or too few points. */
  routed: boolean;
  distanceMeters: number | null;
  durationSeconds: number | null;
  /** Why `routed` is false, or a caveat on a figure that is. */
  message: string | null;
}

/**
 * Road distance and driving time for a run the dispatcher is building by hand:
 * depot → the stops in the order given → depot, routed as **the chosen truck**.
 *
 * One HERE request however many stops, so the Plan-load dialog can re-price the
 * run as it changes (debounced on the client). Time-independent, driving only —
 * it does not include unloading or the tachograph break, and the caller says so.
 * Degrades to `routed: false` rather than throwing, like every routing call.
 */
export async function routePlannedRun(
  orderIds: string[],
  truckId: string | null,
): Promise<PlannedRunRoute> {
  const none = (message: string | null): PlannedRunRoute => ({
    routed: false,
    distanceMeters: null,
    durationSeconds: null,
    message,
  });

  try {
    await requireSession();
    if (!routingConfigured()) return none(null);
    if (orderIds.length === 0) return none(null);
    if (orderIds.length > MAX_VIA_POINTS) {
      return none(`Too many stops to route in one request (${MAX_VIA_POINTS} max).`);
    }

    const supabase = await createClient();
    const { data: rows, error } = await supabase
      .from("orders_geo")
      .select("id, lat, lng")
      .in("id", orderIds);
    if (error) return none(error.message);

    const byId = new Map<string, LatLng>();
    for (const r of rows ?? []) {
      if (typeof r.lat === "number" && typeof r.lng === "number") {
        byId.set(r.id, { lat: r.lat, lng: r.lng });
      }
    }
    // The client's order is the run; a stop with no coordinates cannot be routed.
    const stops = orderIds.flatMap((id) => {
      const p = byId.get(id);
      return p ? [p] : [];
    });
    if (stops.length === 0) return none("None of these stops has coordinates.");

    const truck = truckId
      ? ((await getAllTrucks()).find((t) => t.id === truckId) ?? null)
      : null;
    const depot: LatLng = { lat: DEPOT.lat, lng: DEPOT.lng };

    const { route, failure } = await routeThrough([depot, ...stops, depot], {
      vehicle: vehicleForTruck(truck),
    });
    if (!route) return none(failure ? ROUTING_MESSAGE[failure] : null);

    const skipped = orderIds.length - stops.length;
    return {
      routed: true,
      distanceMeters: route.distanceMeters,
      durationSeconds: route.durationSeconds,
      message:
        skipped > 0
          ? `${skipped} stop${skipped === 1 ? " has" : "s have"} no coordinates and ${skipped === 1 ? "is" : "are"} not in this figure.`
          : null,
    };
  } catch (e) {
    return none(e instanceof Error ? e.message : "Could not route the run.");
  }
}

/* --- pricing a load that is on the road ------------------------------------ */

export interface LoadRouteInfo {
  /** False when there is no road figure at all — see `message`. */
  routed: boolean;
  /** Depot → every stop → depot: the run as planned. Independent of where the truck is. */
  planned: RouteLeg | null;
  /** Truck's last fix → the stops not yet delivered → depot. Null if there is no fix or nothing left. */
  remaining: RouteLeg | null;
  message: string | null;
}

/**
 * Road distance and driving time for one load, for the Live Fleet Map.
 *
 * **Asked for on demand, never on render.** The map page is dynamic and every
 * render bills routing — see "A render is not a page view" in CLAUDE.md — so
 * this is a server action the client calls for the load a dispatcher has
 * *selected*, and remembers. Two HERE requests (planned, remaining), each one
 * request however many stops, routed as the load's own truck.
 *
 * Time-independent free-flow figures, driving only: no live traffic, no
 * unloading, no tachograph break. Degrades to `routed: false`, never throws.
 */
export async function routeActiveLoad(loadId: string): Promise<LoadRouteInfo> {
  const none = (message: string | null): LoadRouteInfo => ({
    routed: false,
    planned: null,
    remaining: null,
    message,
  });

  try {
    await requireSession();
    if (!routingConfigured()) return none(null);

    const supabase = await createClient();
    const { data: load, error } = await supabase
      .from("loads")
      .select("id, truck_id, load_items(order_id, stop_sequence, delivered_at)")
      .eq("id", loadId)
      .maybeSingle();
    if (error) return none(error.message);
    if (!load) return none("That load no longer exists.");

    const items = ((load.load_items ?? []) as {
      order_id: string;
      stop_sequence: number;
      delivered_at: string | null;
    }[]).sort((a, b) => a.stop_sequence - b.stop_sequence);
    if (items.length === 0) return none("This load has no stops.");
    if (items.length > MAX_VIA_POINTS) {
      return none(`Too many stops to route in one request (${MAX_VIA_POINTS} max).`);
    }

    const { data: rows, error: ordersError } = await supabase
      .from("orders_geo")
      .select("id, lat, lng")
      .in("id", items.map((i) => i.order_id));
    if (ordersError) return none(ordersError.message);

    const where = new Map<string, LatLng>();
    for (const r of rows ?? []) {
      if (typeof r.lat === "number" && typeof r.lng === "number") {
        where.set(r.id, { lat: r.lat, lng: r.lng });
      }
    }
    const located = items.flatMap((i) => {
      const at = where.get(i.order_id);
      return at ? [{ at, done: i.delivered_at !== null }] : [];
    });
    if (located.length === 0) return none("None of this load's stops has coordinates.");

    const truck = load.truck_id
      ? ((await getAllTrucks()).find((t) => t.id === load.truck_id) ?? null)
      : null;
    const vehicle = vehicleForTruck(truck);
    const depot: LatLng = { lat: DEPOT.lat, lng: DEPOT.lng };

    const pending = located.filter((s) => !s.done).map((s) => s.at);
    const here = truck?.current_location ?? null;

    const [planned, remaining] = await Promise.all([
      routeThrough([depot, ...located.map((s) => s.at), depot], { vehicle }),
      here && pending.length > 0
        ? routeThrough([here, ...pending, depot], { vehicle })
        : Promise.resolve({ route: null, failure: null }),
    ]);

    if (!planned.route && !remaining.route) {
      return none(planned.failure ? ROUTING_MESSAGE[planned.failure] : null);
    }

    const skipped = items.length - located.length;
    return {
      routed: true,
      planned: planned.route,
      remaining: remaining.route,
      message:
        skipped > 0
          ? `${skipped} stop${skipped === 1 ? " has" : "s have"} no coordinates and ${skipped === 1 ? "is" : "are"} not in these figures.`
          : null,
    };
  } catch (e) {
    return none(e instanceof Error ? e.message : "Could not route the load.");
  }
}
