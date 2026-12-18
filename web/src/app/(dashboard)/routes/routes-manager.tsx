"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import {
  Badge,
  Button,
  Card,
  EmptyState,
  Table,
  Td,
  Th,
  controlClass,
  cx,
} from "@/components/ui";
import { deleteRoute, moveCustomers } from "@/lib/data/routes";
import {
  nameKey,
  routeVehicleLabel,
  type DeliveryRoute,
  type RouteBook,
  type RouteCustomer,
  type RouteVehicle,
} from "@/lib/preferred-routes";

import { CustomerEditor } from "./customer-editor";
import { ImportRouteBook } from "./import-route-book";
import { RouteEditor } from "./route-editor";

/** What the left-hand list has selected. */
type Selection = { kind: "all" } | { kind: "unassigned" } | { kind: "route"; id: string };

export function VehicleBadge({ vehicle }: { vehicle: RouteVehicle | null }) {
  if (!vehicle) return null;
  return (
    <Badge tone={vehicle === "van" ? "brand" : vehicle === "truck" ? "neutral" : "ok"}>
      {routeVehicleLabel(vehicle)}
    </Badge>
  );
}

const dash = (v: string | number | null) =>
  v === null || v === "" ? <span className="text-ink-subtle">—</span> : v;

export function RoutesManager({ book }: { book: RouteBook }) {
  const router = useRouter();
  const [selection, setSelection] = useState<Selection>({ kind: "all" });
  const [routeQuery, setRouteQuery] = useState("");
  const [query, setQuery] = useState("");
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [editingCustomer, setEditingCustomer] = useState<RouteCustomer | "new" | null>(null);
  const [editingRoute, setEditingRoute] = useState<DeliveryRoute | "new" | null>(null);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const counts = useMemo(() => {
    const n = new Map<string | null, number>();
    for (const c of book.customers) n.set(c.route_id, (n.get(c.route_id) ?? 0) + 1);
    return n;
  }, [book.customers]);

  const routeById = useMemo(
    () => new Map(book.routes.map((r) => [r.id, r])),
    [book.routes],
  );

  const selectedRoute =
    selection.kind === "route" ? (routeById.get(selection.id) ?? null) : null;

  const visibleRoutes = book.routes.filter((r) => {
    const q = routeQuery.trim().toLowerCase();
    return (
      !q ||
      r.name.toLowerCase().includes(q) ||
      (r.area ?? "").toLowerCase().includes(q)
    );
  });

  const customers = useMemo(() => {
    const q = nameKey(query);
    const qPostcode = query.replace(/\s+/g, "").toUpperCase();
    return book.customers.filter((c) => {
      if (selection.kind === "unassigned" && c.route_id !== null) return false;
      if (selection.kind === "route" && c.route_id !== selection.id) return false;
      if (!q) return true;
      return (
        nameKey(c.customer_name).includes(q) ||
        nameKey(c.address_line_1).includes(q) ||
        nameKey(c.address_line_2).includes(q) ||
        (c.customer_code ?? "").toUpperCase().includes(q) ||
        (qPostcode.length >= 3 &&
          (c.postcode ?? "").replace(/\s+/g, "").toUpperCase().includes(qPostcode))
      );
    });
  }, [book.customers, selection, query]);

  const select = (next: Selection) => {
    setSelection(next);
    setChecked(new Set());
    setError(null);
  };

  const toggle = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allChecked = customers.length > 0 && customers.every((c) => checked.has(c.id));

  const move = (routeId: string) => {
    setError(null);
    startTransition(async () => {
      const result = await moveCustomers([...checked], routeId === "none" ? null : routeId);
      if (!result.ok) setError(result.message);
      else {
        setChecked(new Set());
        router.refresh();
      }
    });
  };

  const removeRoute = (route: DeliveryRoute) => {
    const n = counts.get(route.id) ?? 0;
    if (
      !window.confirm(
        `Delete the route "${route.name}"?${n > 0 ? ` Its ${n} customer${n === 1 ? "" : "s"} stay, unassigned.` : ""}`,
      )
    )
      return;
    setError(null);
    startTransition(async () => {
      const result = await deleteRoute(route.id);
      if (!result.ok) setError(result.message);
      else {
        select({ kind: "all" });
        router.refresh();
      }
    });
  };

  const listButton = (
    active: boolean,
    onClick: () => void,
    label: string,
    sub: string | null,
    count: number,
    vehicle?: RouteVehicle | null,
  ) => (
    <button
      type="button"
      onClick={onClick}
      className={cx(
        "flex w-full items-center gap-2 rounded-sm px-3 py-2 text-left transition-colors",
        active ? "bg-brand-soft text-brand-ink" : "hover:bg-surface-muted",
      )}
    >
      <span className="min-w-0 flex-1">
        <span className={cx("block truncate text-body-sm", active ? "font-medium" : "text-ink")}>
          {label}
        </span>
        {sub || vehicle ? (
          <span className="block truncate text-caption text-ink-subtle">
            {[sub, vehicle ? routeVehicleLabel(vehicle) : null].filter(Boolean).join(" · ")}
          </span>
        ) : null}
      </span>
      <span className="shrink-0 font-mono text-label tabular text-ink-subtle">{count}</span>
    </button>
  );

  const empty = book.routes.length === 0 && book.customers.length === 0;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="primary" icon="upload_file" onClick={() => setImporting(true)}>
          Import route book
        </Button>
        <Button icon="add_road" onClick={() => setEditingRoute("new")}>
          New route
        </Button>
        <Button icon="person_add" onClick={() => setEditingCustomer("new")}>
          New customer
        </Button>
        <span className="ml-auto font-mono text-label uppercase text-ink-subtle">
          {book.routes.length} routes · {book.customers.length} customers
        </span>
      </div>

      {error ? (
        <p className="mb-4 rounded-sm border border-danger-border bg-danger-soft px-3 py-2 text-body-sm text-danger">
          {error}
        </p>
      ) : null}

      {empty ? (
        <Card>
          <EmptyState
            icon="alt_route"
            title="No routes yet"
            description="Import the route book spreadsheet (.xlsx or .csv) to load every run and its customers, or add them by hand."
          />
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[20rem_minmax(0,1fr)] lg:items-start">
          {/* --- the runs ---------------------------------------------------- */}
          <Card className="lg:sticky lg:top-4">
            <div className="border-b border-hairline p-3">
              <input
                className={controlClass}
                placeholder="Find a route…"
                value={routeQuery}
                onChange={(e) => setRouteQuery(e.target.value)}
                aria-label="Find a route"
              />
            </div>
            <nav className="max-h-[70vh] space-y-0.5 overflow-y-auto p-2" aria-label="Routes">
              {listButton(
                selection.kind === "all",
                () => select({ kind: "all" }),
                "All customers",
                null,
                book.customers.length,
              )}
              {listButton(
                selection.kind === "unassigned",
                () => select({ kind: "unassigned" }),
                "Not on a route",
                null,
                counts.get(null) ?? 0,
              )}
              <div className="my-2 border-t border-hairline" />
              {visibleRoutes.map((r) => (
                <div key={r.id}>
                  {listButton(
                    selection.kind === "route" && selection.id === r.id,
                    () => select({ kind: "route", id: r.id }),
                    r.name,
                    r.area && r.area.toLowerCase() !== r.name.toLowerCase() ? r.area : null,
                    counts.get(r.id) ?? 0,
                    r.vehicle_type,
                  )}
                </div>
              ))}
              {visibleRoutes.length === 0 ? (
                <p className="px-3 py-4 text-caption text-ink-subtle">No route matches.</p>
              ) : null}
            </nav>
          </Card>

          {/* --- the customers ----------------------------------------------- */}
          <Card>
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-hairline px-4 py-3">
              <div className="min-w-0">
                <h2 className="flex flex-wrap items-center gap-2 text-heading text-ink">
                  {selectedRoute
                    ? selectedRoute.name
                    : selection.kind === "unassigned"
                      ? "Not on a route"
                      : "All customers"}
                  {selectedRoute ? <VehicleBadge vehicle={selectedRoute.vehicle_type} /> : null}
                </h2>
                {selectedRoute ? (
                  <p className="mt-0.5 text-caption text-ink-muted">
                    {[
                      selectedRoute.area,
                      selectedRoute.code ? `Code ${selectedRoute.code}` : null,
                      selectedRoute.delivery_days,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "No area or days recorded"}
                    {selectedRoute.notes ? ` — ${selectedRoute.notes}` : ""}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {selectedRoute ? (
                  <>
                    <Button icon="edit" onClick={() => setEditingRoute(selectedRoute)}>
                      Edit route
                    </Button>
                    <Button
                      variant="danger"
                      icon="delete"
                      disabled={pending}
                      onClick={() => removeRoute(selectedRoute)}
                    >
                      Delete
                    </Button>
                  </>
                ) : null}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2.5">
              <input
                className={cx(controlClass, "max-w-xs")}
                placeholder="Search name, address, code or Eircode…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Search customers"
              />
              {checked.size > 0 ? (
                <div className="ml-auto flex items-center gap-2">
                  <span className="text-body-sm text-ink-muted">{checked.size} selected</span>
                  <select
                    className={cx(controlClass, "h-9 w-56")}
                    value=""
                    disabled={pending}
                    onChange={(e) => e.target.value && move(e.target.value)}
                    aria-label="Move selected customers to a route"
                  >
                    <option value="">Move to route…</option>
                    <option value="none">— Not on a route —</option>
                    {book.routes.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>

            {customers.length === 0 ? (
              <EmptyState
                icon="storefront"
                title={query ? "No customer matches" : "No customers here"}
                description={
                  selectedRoute
                    ? "Add one, or move customers onto this route from another list."
                    : undefined
                }
              />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th className="w-8 px-3">
                      <input
                        type="checkbox"
                        className="size-3.5 accent-brand"
                        checked={allChecked}
                        aria-label="Select all"
                        onChange={() =>
                          setChecked(allChecked ? new Set() : new Set(customers.map((c) => c.id)))
                        }
                      />
                    </Th>
                    <Th>Customer</Th>
                    {selection.kind === "route" ? null : <Th>Route</Th>}
                    <Th>Eircode</Th>
                    <Th>Window</Th>
                    <Th>Door</Th>
                    <Th>Parking</Th>
                    <Th>Pallet</Th>
                    <Th>Cage</Th>
                    <Th>Vehicle</Th>
                    <Th>Days</Th>
                    <Th className="text-right">Value €</Th>
                    <Th>Notes</Th>
                  </tr>
                </thead>
                <tbody>
                  {customers.map((c) => (
                    <tr
                      key={c.id}
                      onClick={() => setEditingCustomer(c)}
                      className={cx(
                        "cursor-pointer transition-colors hover:bg-surface-muted/60",
                        checked.has(c.id) && "bg-brand-soft/40",
                      )}
                    >
                      <Td className="px-3" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          className="size-3.5 accent-brand"
                          checked={checked.has(c.id)}
                          aria-label={`Select ${c.customer_name}`}
                          onChange={() => toggle(c.id)}
                        />
                      </Td>
                      <Td className="min-w-64">
                        <span className="block text-body-sm text-ink">{c.customer_name}</span>
                        <span className="block text-caption text-ink-subtle">
                          {[c.customer_code, c.address_line_1, c.address_line_2]
                            .filter(Boolean)
                            .join(" · ")}
                          {c.lat === null ? (
                            <span className="ml-1 text-warn">· no coordinates</span>
                          ) : null}
                        </span>
                      </Td>
                      {selection.kind === "route" ? null : (
                        <Td className="text-caption text-ink-muted">
                          {c.route_id ? (routeById.get(c.route_id)?.name ?? "—") : dash(null)}
                        </Td>
                      )}
                      <Td className="whitespace-nowrap font-mono text-data-sm">{dash(c.postcode)}</Td>
                      <Td className="whitespace-nowrap">{dash(c.delivery_window)}</Td>
                      <Td>{dash(c.door)}</Td>
                      <Td>{dash(c.parking)}</Td>
                      <Td>{dash(c.pallet)}</Td>
                      <Td>{dash(c.cage)}</Td>
                      <Td>
                        {c.vehicle_type ? <VehicleBadge vehicle={c.vehicle_type} /> : dash(null)}
                      </Td>
                      <Td className="text-caption">{dash(c.frequency)}</Td>
                      <Td className="text-right font-mono text-data-sm tabular">
                        {dash(c.typical_value_eur === null ? null : c.typical_value_eur.toLocaleString("en-IE"))}
                      </Td>
                      <Td className="max-w-64 truncate text-caption text-ink-muted" title={c.notes ?? undefined}>
                        {dash(c.notes)}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </div>
      )}

      {editingCustomer ? (
        <CustomerEditor
          customer={editingCustomer === "new" ? null : editingCustomer}
          routes={book.routes}
          defaultRouteId={selection.kind === "route" ? selection.id : null}
          onClose={() => setEditingCustomer(null)}
          onSaved={() => {
            setEditingCustomer(null);
            router.refresh();
          }}
        />
      ) : null}

      {editingRoute ? (
        <RouteEditor
          route={editingRoute === "new" ? null : editingRoute}
          onClose={() => setEditingRoute(null)}
          onSaved={(id) => {
            setEditingRoute(null);
            if (id) select({ kind: "route", id });
            router.refresh();
          }}
        />
      ) : null}

      {importing ? (
        <ImportRouteBook
          book={book}
          onClose={() => setImporting(false)}
          onDone={() => router.refresh()}
        />
      ) : null}

      {pending ? (
        <span className="sr-only" role="status">
          Saving…
        </span>
      ) : null}
    </>
  );
}
