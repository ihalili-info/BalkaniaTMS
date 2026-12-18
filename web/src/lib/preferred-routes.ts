/**
 * Preferred routes — the office's route book (migration 0029).
 *
 * The dispatch office plans by named runs ("CORK AREA 1", "WATERFORD -
 * WEDNESDAY"), kept in a spreadsheet that puts every customer on the run that
 * serves them. This module is the pure half of that: the row shapes, the rules
 * for reading the spreadsheet, and the rule for matching an order to a
 * customer. No I/O — the Routes page, the import and the auto-planner all
 * share it, and it runs in the browser.
 *
 * **Matching is by name, then by Eircode.** Orders carry no customer code —
 * the CRM sends a name and an address — so the customer name is the strongest
 * key there is, folded so `"NOOR FOODS - NAVAN - R"` and `"Noor Foods-Navan R"`
 * agree. When the name misses (a renamed account, a typo on either side) the
 * Eircode is tried, but only when every customer at that Eircode is on the
 * same run: two shops in one shopping centre share a code, and guessing
 * between them would put a drop on the wrong truck. A miss is a miss — the
 * order falls back to distance grouping, it is never forced onto a run.
 */

import type { Order } from "./types";

export type RouteVehicle = "truck" | "van" | "either";

export const ROUTE_VEHICLES: { value: RouteVehicle; label: string; icon: string }[] = [
  { value: "van", label: "Van", icon: "airport_shuttle" },
  { value: "truck", label: "Truck", icon: "local_shipping" },
  { value: "either", label: "Van or truck", icon: "swap_horiz" },
];

export const routeVehicleLabel = (v: RouteVehicle | null): string =>
  ROUTE_VEHICLES.find((x) => x.value === v)?.label ?? "Not set";

export const isRouteVehicle = (v: unknown): v is RouteVehicle =>
  v === "truck" || v === "van" || v === "either";

/** A row of `delivery_routes`. */
export interface DeliveryRoute {
  id: string;
  name: string;
  area: string | null;
  code: string | null;
  vehicle_type: RouteVehicle | null;
  delivery_days: string | null;
  notes: string | null;
  updated_at: string;
}

/** A row of `route_customers`. */
export interface RouteCustomer {
  id: string;
  route_id: string | null;
  customer_code: string | null;
  customer_name: string;
  address_line_1: string | null;
  address_line_2: string | null;
  postcode: string | null;
  lat: number | null;
  lng: number | null;
  door: string | null;
  parking: string | null;
  delivery_window: string | null;
  helper: string | null;
  pallet: string | null;
  cage: string | null;
  typical_value_eur: number | null;
  weight_kg: number | null;
  vehicle_type: RouteVehicle | null;
  frequency: string | null;
  notes: string | null;
  updated_at: string;
}

/** The editable fields of a customer — everything but the id and timestamps. */
export type RouteCustomerInput = Omit<RouteCustomer, "id" | "updated_at">;
export type DeliveryRouteInput = Omit<DeliveryRoute, "id" | "updated_at">;

/** Free-text customer fields, in the order the editor and the table show them. */
export const CUSTOMER_TEXT_FIELDS = [
  { key: "door", label: "Door", placeholder: "Small / Big" },
  { key: "parking", label: "Parking", placeholder: "Yes / No" },
  { key: "delivery_window", label: "Delivery window", placeholder: "10:00 - 17:00" },
  { key: "helper", label: "Helper", placeholder: "" },
  { key: "pallet", label: "Pallet", placeholder: "Yes / No" },
  { key: "cage", label: "Cage", placeholder: "Yes / No" },
  { key: "frequency", label: "Frequency", placeholder: "Monday, Wednesday" },
] as const satisfies readonly {
  key: keyof RouteCustomerInput;
  label: string;
  placeholder: string;
}[];

export interface RouteBook {
  routes: DeliveryRoute[];
  customers: RouteCustomer[];
}

/* --- matching ---------------------------------------------------------------- */

/** Case, punctuation and spacing folded: "Noor Foods-Navan R" → "NOOR FOODS NAVAN R". */
export function nameKey(name: string | null | undefined): string {
  return (name ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

/** "d15 hn20", "D15HN20" → "D15HN20". Empty → "". */
export function postcodeKey(postcode: string | null | undefined): string {
  return (postcode ?? "").replace(/\s+/g, "").toUpperCase();
}

export type MatchedBy = "name" | "postcode";

export interface RouteMatch {
  route: DeliveryRoute;
  customer: RouteCustomer;
  matchedBy: MatchedBy;
}

export interface RouteMatcher {
  match(order: Pick<Order, "customer_name" | "delivery_postcode">): RouteMatch | null;
}

/**
 * Builds the lookup once per route book. Customers with no run are indexed
 * too, so a name hit on an unassigned customer is a deliberate miss rather
 * than falling through to a neighbour's Eircode.
 */
export function routeMatcher(book: RouteBook): RouteMatcher {
  const routes = new Map(book.routes.map((r) => [r.id, r]));
  const byName = new Map<string, RouteCustomer[]>();
  const byPostcode = new Map<string, RouteCustomer[]>();

  for (const c of book.customers) {
    const n = nameKey(c.customer_name);
    if (n) byName.set(n, [...(byName.get(n) ?? []), c]);
    const p = postcodeKey(c.postcode);
    if (p.length >= 7) byPostcode.set(p, [...(byPostcode.get(p) ?? []), c]);
  }

  const routed = (customer: RouteCustomer, matchedBy: MatchedBy): RouteMatch | null => {
    const route = customer.route_id ? routes.get(customer.route_id) : undefined;
    return route ? { route, customer, matchedBy } : null;
  };

  return {
    match(order) {
      const pc = postcodeKey(order.delivery_postcode);
      const named = byName.get(nameKey(order.customer_name));
      if (named && named.length > 0) {
        // Same name at two addresses (a chain's branches) — the postcode picks.
        const pick =
          named.length === 1
            ? named[0]
            : (named.find((c) => postcodeKey(c.postcode) === pc) ?? null);
        return pick ? routed(pick, "name") : null;
      }

      const atPostcode = pc ? byPostcode.get(pc) : undefined;
      if (!atPostcode || atPostcode.length === 0) return null;
      const runIds = new Set(atPostcode.map((c) => c.route_id));
      // Only when the Eircode is unambiguous about the run.
      if (runIds.size !== 1 || atPostcode[0].route_id === null) return null;
      return routed(atPostcode[0], "postcode");
    },
  };
}

/* --- the spreadsheet ---------------------------------------------------------- */

/** One customer row read from the route book, before it is written. */
export interface RouteBookRow {
  route: string | null;
  area: string | null;
  groupCode: string | null;
  /** What the run's name or group says it needs ("Cork / VAN" → van). */
  routeVehicle: RouteVehicle | null;
  customer: Omit<RouteCustomerInput, "route_id">;
}

export interface ParsedRouteBook {
  rows: RouteBookRow[];
  routes: { name: string; area: string | null; code: string | null; vehicle_type: RouteVehicle | null }[];
  /** Plain-English notes about what was skipped or could not be read. */
  warnings: string[];
}

const clean = (v: string | undefined): string | null => {
  const s = (v ?? "").replace(/\s+/g, " ").trim();
  return s === "" || s === "#N/A" ? null : s;
};

/** Spreadsheet numbers arrive as "11004" or "11004.0" — keep codes as written. */
const cleanCode = (v: string | undefined): string | null => {
  const s = clean(v);
  return s && /^\d+\.0+$/.test(s) ? s.replace(/\.0+$/, "") : s;
};

const cleanNumber = (v: string | undefined): number | null => {
  const s = clean(v);
  if (s === null) return null;
  const n = Number(s.replace(/[€,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};

/**
 * "Cork / TRUCK - VAN" → either, "Limerick / VAN" → van. Whole words only:
 * "Navan" is a town, not a vehicle.
 */
export function vehicleFromText(text: string | null): RouteVehicle | null {
  const t = (text ?? "").toUpperCase();
  const truck = /\b(TRUCK|TURCK|LORRY|HGV)\b/.test(t);
  const van = /\bVAN\b/.test(t);
  if (truck && van) return "either";
  if (truck) return "truck";
  if (van) return "van";
  return null;
}

const headerKey = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Header spellings seen in the route book, folded by `headerKey`. */
const HEADERS: Record<string, string[]> = {
  code: ["code", "customercode", "accountcode"],
  name: ["name", "customername", "customer"],
  a1: ["address1", "addressline1", "address"],
  a2: ["address2", "addressline2"],
  postcode: ["postcode", "eircode", "postalcode"],
  area: ["pointsgroupname", "area", "group"],
  route: ["route", "routename", "run"],
  groupCode: ["pointsgroupcode", "groupcode"],
  lat: ["latitude", "lat"],
  lng: ["longitude", "lng", "lon"],
  door: ["door"],
  parking: ["parking"],
  window: ["deliverytime", "deliverywindow", "openinghours"],
  helper: ["helper"],
  pallet: ["pallet"],
  cage: ["cage"],
  value: ["priceeuro", "price", "value"],
  weight: ["weight", "weght", "weightkg"],
  vehicle: ["vantruck", "vehicle", "vehicletype"],
  frequency: ["frequently", "frequency", "days"],
  notes: ["notes", "note", "comments"],
};

/**
 * Reads the route book from a grid of cells (an .xlsx sheet or a CSV).
 *
 * The run name comes from a "Route" column if there is one; otherwise from the
 * **unlabelled column straight after "Points Group Name"**, which is where the
 * 2026 book keeps it ("CORK AREA 1" beside "Cork / VAN"); otherwise from the
 * group name itself. Rows with no customer name are skipped.
 */
export function parseRouteBook(grid: string[][]): ParsedRouteBook {
  const warnings: string[] = [];
  const headerRow = grid.findIndex((row) => {
    const keys = row.map(headerKey);
    return keys.includes("name") && keys.some((k) => HEADERS.code.includes(k));
  });
  if (headerRow === -1) {
    return {
      rows: [],
      routes: [],
      warnings: ['No header row with "Code" and "Name" columns was found.'],
    };
  }

  const header = grid[headerRow].map(headerKey);
  const col: Partial<Record<keyof typeof HEADERS, number>> = {};
  for (const [field, names] of Object.entries(HEADERS)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i >= 0) col[field as keyof typeof HEADERS] = i;
  }
  if (col.route === undefined && col.area !== undefined && header[col.area + 1] === "") {
    col.route = col.area + 1;
  }

  const cell = (row: string[], field: keyof typeof HEADERS) => {
    const i = col[field];
    return i === undefined ? undefined : row[i];
  };

  const rows: RouteBookRow[] = [];
  const routes = new Map<string, ParsedRouteBook["routes"][number]>();
  let noRun = 0;

  for (const row of grid.slice(headerRow + 1)) {
    const name = clean(cell(row, "name"));
    if (!name) continue;
    const area = clean(cell(row, "area"));
    const route = clean(cell(row, "route")) ?? area;
    const groupCode = cleanCode(cell(row, "groupCode"));
    if (route) {
      const key = route.toLowerCase();
      if (!routes.has(key)) {
        routes.set(key, {
          name: route,
          area,
          code: groupCode,
          vehicle_type: vehicleFromText(area ?? route),
        });
      }
    } else {
      noRun += 1;
    }

    const vehicleText = clean(cell(row, "vehicle"));
    const vehicle = vehicleFromText(vehicleText);
    // "Small Truck" is a truck, but the "small" is worth keeping.
    const vehicleNote =
      vehicleText && (vehicle === null || /small/i.test(vehicleText))
        ? `Vehicle: ${vehicleText}`
        : null;
    const lat = cleanNumber(cell(row, "lat"));
    const lng = cleanNumber(cell(row, "lng"));
    const pointOk =
      lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
      !(lat === 0 && lng === 0);

    rows.push({
      route,
      area,
      groupCode,
      routeVehicle: vehicleFromText(area ?? route),
      customer: {
        customer_code: cleanCode(cell(row, "code")),
        customer_name: name,
        address_line_1: clean(cell(row, "a1")),
        address_line_2: clean(cell(row, "a2")),
        postcode: clean(cell(row, "postcode")),
        lat: pointOk ? lat : null,
        lng: pointOk ? lng : null,
        door: clean(cell(row, "door")),
        parking: clean(cell(row, "parking")),
        delivery_window: clean(cell(row, "window")),
        helper: clean(cell(row, "helper")),
        pallet: clean(cell(row, "pallet")),
        cage: clean(cell(row, "cage")),
        typical_value_eur: cleanNumber(cell(row, "value")),
        weight_kg: cleanNumber(cell(row, "weight")),
        vehicle_type: vehicle,
        frequency: clean(cell(row, "frequency")),
        notes: [clean(cell(row, "notes")), vehicleNote].filter(Boolean).join("; ") || null,
      },
    });
  }

  if (noRun > 0) {
    warnings.push(
      `${noRun} customer${noRun === 1 ? " has" : "s have"} no route in the sheet — imported as unassigned.`,
    );
  }
  const codes = new Map<string, number>();
  for (const r of rows) {
    const c = r.customer.customer_code;
    if (c) codes.set(c, (codes.get(c) ?? 0) + 1);
  }
  const dupes = [...codes].filter(([, n]) => n > 1).map(([c]) => c);
  if (dupes.length > 0) {
    warnings.push(
      `Customer code${dupes.length === 1 ? "" : "s"} ${dupes.slice(0, 8).join(", ")}${dupes.length > 8 ? "…" : ""} appear more than once — the last row wins.`,
    );
  }

  return { rows, routes: [...routes.values()], warnings };
}
