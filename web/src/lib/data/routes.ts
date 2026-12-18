"use server";

import { revalidatePath } from "next/cache";

import { getCurrentUser } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";
import {
  isRouteVehicle,
  nameKey,
  type DeliveryRoute,
  type DeliveryRouteInput,
  type RouteBook,
  type RouteBookRow,
  type RouteCustomer,
  type RouteCustomerInput,
  type RouteVehicle,
} from "@/lib/preferred-routes";

/**
 * Reads and writes for the route book (migration 0029).
 *
 * Server actions are public HTTP endpoints, so each re-checks the session and
 * re-validates its input rather than trusting the form that called it. RLS
 * (authenticated, both roles) is the backstop underneath.
 */

export interface RouteWriteResult {
  ok: boolean;
  message: string | null;
  id?: string;
}

async function requireSession() {
  const user = await getCurrentUser();
  if (!user) throw new Error("Not signed in.");
  return user;
}

const ROUTE_COLUMNS = "id, name, area, code, vehicle_type, delivery_days, notes, updated_at";
const CUSTOMER_COLUMNS =
  "id, route_id, customer_code, customer_name, address_line_1, address_line_2, postcode, lat, lng, door, parking, delivery_window, helper, pallet, cage, typical_value_eur, weight_kg, vehicle_type, frequency, notes, updated_at";

/** PostgREST caps a response at 1000 rows by default — page through. */
const PAGE = 1000;

/**
 * The whole route book. Small (hundreds of rows), read whole by the Routes
 * page and by auto-plan, which matches orders to it in the browser.
 *
 * Returns an empty book, not an error, before migration 0029 is applied — the
 * planner must keep working on a deployment that is ahead of its database.
 */
export async function getRouteBook(): Promise<RouteBook> {
  await requireSession();
  const supabase = await createClient();

  const { data: routes, error: routeError } = await supabase
    .from("delivery_routes")
    .select(ROUTE_COLUMNS)
    .order("name");
  if (routeError) return { routes: [], customers: [] };

  const customers: RouteCustomer[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("route_customers")
      .select(CUSTOMER_COLUMNS)
      .order("customer_name")
      .range(from, from + PAGE - 1);
    if (error || !data) break;
    customers.push(
      ...data.map((c) => ({
        ...c,
        // NUMERIC arrives as a string from PostgREST.
        typical_value_eur: c.typical_value_eur === null ? null : Number(c.typical_value_eur),
        weight_kg: c.weight_kg === null ? null : Number(c.weight_kg),
      })) as RouteCustomer[],
    );
    if (data.length < PAGE) break;
  }

  return { routes: (routes ?? []) as DeliveryRoute[], customers };
}

/* --- validation ----------------------------------------------------------------- */

const text = (v: unknown, max = 300): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/\s+/g, " ").trim().slice(0, max);
  return s === "" ? null : s;
};

const number = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

const vehicle = (v: unknown): RouteVehicle | null => (isRouteVehicle(v) ? v : null);

const uuid = (v: unknown): string | null =>
  typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;

function routeRow(input: DeliveryRouteInput) {
  return {
    name: text(input.name, 120),
    area: text(input.area, 120),
    code: text(input.code, 40),
    vehicle_type: vehicle(input.vehicle_type),
    delivery_days: text(input.delivery_days, 120),
    notes: text(input.notes, 2000),
  };
}

function customerRow(input: Partial<RouteCustomerInput>) {
  const lat = number(input.lat);
  const lng = number(input.lng);
  const pointOk =
    lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0);
  return {
    route_id: uuid(input.route_id),
    customer_code: text(input.customer_code, 40),
    customer_name: text(input.customer_name, 200),
    address_line_1: text(input.address_line_1),
    address_line_2: text(input.address_line_2),
    postcode: text(input.postcode, 20),
    lat: pointOk ? lat : null,
    lng: pointOk ? lng : null,
    door: text(input.door, 60),
    parking: text(input.parking, 60),
    delivery_window: text(input.delivery_window, 60),
    helper: text(input.helper, 60),
    pallet: text(input.pallet, 60),
    cage: text(input.cage, 60),
    typical_value_eur: number(input.typical_value_eur),
    weight_kg: number(input.weight_kg),
    vehicle_type: vehicle(input.vehicle_type),
    frequency: text(input.frequency, 120),
    notes: text(input.notes, 2000),
  };
}

const friendly = (message: string): string =>
  /delivery_routes_name_key/.test(message)
    ? "A route with that name already exists."
    : /route_customers_code_key/.test(message)
      ? "Another customer already has that code."
      : /relation .* does not exist|Could not find the table/i.test(message)
        ? "The route tables are not in the database yet — apply migration 0029."
        : message;

const done = (id?: string): RouteWriteResult => {
  revalidatePath("/routes");
  return { ok: true, message: null, id };
};

/* --- routes ------------------------------------------------------------------- */

export async function saveRoute(
  id: string | null,
  input: DeliveryRouteInput,
): Promise<RouteWriteResult> {
  try {
    await requireSession();
    const row = routeRow(input);
    if (!row.name) return { ok: false, message: "A route needs a name." };
    const supabase = await createClient();
    const { data, error } = id
      ? await supabase
          .from("delivery_routes")
          .update({ ...row, updated_at: new Date().toISOString() })
          .eq("id", id)
          .select("id")
          .single()
      : await supabase.from("delivery_routes").insert(row).select("id").single();
    if (error) return { ok: false, message: friendly(error.message) };
    return done(data.id);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Could not save the route." };
  }
}

/** Its customers stay, unassigned (`ON DELETE SET NULL`). */
export async function deleteRoute(id: string): Promise<RouteWriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();
    const { error } = await supabase.from("delivery_routes").delete().eq("id", id);
    if (error) return { ok: false, message: friendly(error.message) };
    return done();
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Could not delete the route." };
  }
}

/* --- customers ----------------------------------------------------------------- */

export async function saveCustomer(
  id: string | null,
  input: RouteCustomerInput,
): Promise<RouteWriteResult> {
  try {
    await requireSession();
    const row = customerRow(input);
    if (!row.customer_name) return { ok: false, message: "A customer needs a name." };
    const supabase = await createClient();
    const { data, error } = id
      ? await supabase
          .from("route_customers")
          .update({ ...row, updated_at: new Date().toISOString() })
          .eq("id", id)
          .select("id")
          .single()
      : await supabase.from("route_customers").insert(row).select("id").single();
    if (error) return { ok: false, message: friendly(error.message) };
    return done(data.id);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Could not save the customer." };
  }
}

export async function deleteCustomer(id: string): Promise<RouteWriteResult> {
  try {
    await requireSession();
    const supabase = await createClient();
    const { error } = await supabase.from("route_customers").delete().eq("id", id);
    if (error) return { ok: false, message: friendly(error.message) };
    return done();
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Could not delete the customer." };
  }
}

/** Move several customers onto one run (or off every run, with null). */
export async function moveCustomers(
  ids: string[],
  routeId: string | null,
): Promise<RouteWriteResult> {
  try {
    await requireSession();
    const clean = ids.map(uuid).filter((x): x is string => x !== null).slice(0, 1000);
    if (clean.length === 0) return { ok: false, message: "Nothing selected." };
    const supabase = await createClient();
    for (let i = 0; i < clean.length; i += 100) {
      const { error } = await supabase
        .from("route_customers")
        .update({ route_id: uuid(routeId), updated_at: new Date().toISOString() })
        .in("id", clean.slice(i, i + 100));
      if (error) return { ok: false, message: friendly(error.message) };
    }
    return done();
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "Could not move the customers." };
  }
}

/* --- import -------------------------------------------------------------------- */

export interface RouteImportResult {
  ok: boolean;
  message: string | null;
  routesCreated: number;
  customersCreated: number;
  customersUpdated: number;
}

/**
 * Writes a parsed route book.
 *
 * - Runs are matched by name (case-insensitive) and created when missing. An
 *   existing run keeps its own vehicle, days and notes — those are edited here,
 *   not in the spreadsheet.
 * - Customers are matched by **code**, then by name; matched ones take every
 *   value the sheet fills and keep what the sheet leaves blank, so a blank cell
 *   never wipes an edit made on the Routes page.
 * - Nothing is ever deleted. A customer missing from a newer sheet stays put.
 */
export async function importRouteBook(rows: RouteBookRow[]): Promise<RouteImportResult> {
  const fail = (message: string): RouteImportResult => ({
    ok: false,
    message,
    routesCreated: 0,
    customersCreated: 0,
    customersUpdated: 0,
  });
  try {
    await requireSession();
    if (!Array.isArray(rows) || rows.length === 0) return fail("The sheet has no customers.");
    if (rows.length > 5000) return fail("More than 5,000 rows — split the sheet.");

    const supabase = await createClient();
    const book = await getRouteBook();

    // Runs first, so customers can point at them.
    const routeIds = new Map(book.routes.map((r) => [r.name.trim().toLowerCase(), r.id]));
    const newRoutes = new Map<string, ReturnType<typeof routeRow>>();
    for (const r of rows) {
      const name = text(r.route, 120);
      if (!name || routeIds.has(name.toLowerCase())) continue;
      if (!newRoutes.has(name.toLowerCase())) {
        newRoutes.set(
          name.toLowerCase(),
          routeRow({
            name,
            area: r.area,
            code: r.groupCode,
            vehicle_type: vehicle(r.routeVehicle),
            delivery_days: null,
            notes: null,
          }),
        );
      }
    }
    if (newRoutes.size > 0) {
      const { data, error } = await supabase
        .from("delivery_routes")
        .insert([...newRoutes.values()])
        .select("id, name");
      if (error) return fail(friendly(error.message));
      for (const r of data ?? []) routeIds.set(r.name.trim().toLowerCase(), r.id);
    }

    const byCode = new Map(
      book.customers.filter((c) => c.customer_code).map((c) => [c.customer_code!, c]),
    );
    const byName = new Map(book.customers.map((c) => [nameKey(c.customer_name), c]));

    // Last row wins for a repeated code — the sheet's own order.
    const inserts = new Map<string, ReturnType<typeof customerRow>>();
    const updates = new Map<string, Record<string, unknown>>();
    let anon = 0;

    for (const r of rows) {
      const route_id = r.route ? (routeIds.get(r.route.trim().toLowerCase()) ?? null) : null;
      const row = customerRow({ ...r.customer, route_id });
      if (!row.customer_name) continue;
      // By name only when one side has no code: two accounts can share a name
      // (a chain's branches) and still be different customers.
      const sameName = byName.get(nameKey(row.customer_name));
      const existing =
        (row.customer_code ? byCode.get(row.customer_code) : undefined) ??
        (sameName && (!sameName.customer_code || !row.customer_code) ? sameName : undefined);

      if (existing) {
        const filled = Object.fromEntries(
          Object.entries(row).filter(([, v]) => v !== null),
        );
        updates.set(existing.id, { ...filled, updated_at: new Date().toISOString() });
      } else {
        inserts.set(row.customer_code ?? `#${(anon += 1)}`, row);
      }
    }

    if (inserts.size > 0) {
      const all = [...inserts.values()];
      for (let i = 0; i < all.length; i += 200) {
        const { error } = await supabase.from("route_customers").insert(all.slice(i, i + 200));
        if (error) return fail(friendly(error.message));
      }
    }
    for (const [id, patch] of updates) {
      const { error } = await supabase.from("route_customers").update(patch).eq("id", id);
      if (error) return fail(friendly(error.message));
    }

    revalidatePath("/routes");
    return {
      ok: true,
      message: null,
      routesCreated: newRoutes.size,
      customersCreated: inserts.size,
      customersUpdated: updates.size,
    };
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Import failed.");
  }
}
