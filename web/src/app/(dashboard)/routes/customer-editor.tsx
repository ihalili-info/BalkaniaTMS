"use client";

import { useEffect, useState, useTransition } from "react";

import { Button, Field, Icon, controlClass } from "@/components/ui";
import { deleteCustomer, saveCustomer } from "@/lib/data/routes";
import {
  CUSTOMER_TEXT_FIELDS,
  ROUTE_VEHICLES,
  isRouteVehicle,
  type DeliveryRoute,
  type RouteCustomer,
  type RouteCustomerInput,
} from "@/lib/preferred-routes";

const BLANK: RouteCustomerInput = {
  route_id: null,
  customer_code: null,
  customer_name: "",
  address_line_1: null,
  address_line_2: null,
  postcode: null,
  lat: null,
  lng: null,
  door: null,
  parking: null,
  delivery_window: null,
  helper: null,
  pallet: null,
  cage: null,
  typical_value_eur: null,
  weight_kg: null,
  vehicle_type: null,
  frequency: null,
  notes: null,
};

/** A number field's text, so "53." can be typed on the way to "53.4". */
const numText = (v: number | null) => (v === null ? "" : String(v));
const toNum = (s: string): number | null => {
  const n = Number(s.replace(",", "."));
  return s.trim() === "" || !Number.isFinite(n) ? null : n;
};

/**
 * Add or edit one customer on the route book — every column the spreadsheet
 * carries, plus which run it is on.
 */
export function CustomerEditor({
  customer,
  routes,
  defaultRouteId,
  onClose,
  onSaved,
}: {
  /** null for a new customer. */
  customer: RouteCustomer | null;
  routes: DeliveryRoute[];
  defaultRouteId: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<RouteCustomerInput>(() =>
    customer ? { ...customer } : { ...BLANK, route_id: defaultRouteId },
  );
  const [nums, setNums] = useState(() => ({
    lat: numText(customer?.lat ?? null),
    lng: numText(customer?.lng ?? null),
    value: numText(customer?.typical_value_eur ?? null),
    weight: numText(customer?.weight_kg ?? null),
  }));
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const set = <K extends keyof RouteCustomerInput>(key: K, value: RouteCustomerInput[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const setText = (key: keyof RouteCustomerInput) => (e: { target: { value: string } }) =>
    set(key, (e.target.value === "" ? null : e.target.value) as never);

  const lat = toNum(nums.lat);
  const lng = toNum(nums.lng);
  const pointProblem =
    (nums.lat.trim() !== "" || nums.lng.trim() !== "") &&
    (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180)
      ? "Enter both latitude and longitude as decimal degrees, e.g. 53.4053, -6.3289."
      : null;

  const save = () => {
    setError(null);
    if (pointProblem) return setError(pointProblem);
    startTransition(async () => {
      const result = await saveCustomer(customer?.id ?? null, {
        ...form,
        lat,
        lng,
        typical_value_eur: toNum(nums.value),
        weight_kg: toNum(nums.weight),
      });
      if (result.ok) onSaved();
      else setError(result.message);
    });
  };

  const remove = () => {
    if (!customer) return;
    if (!window.confirm(`Delete ${customer.customer_name} from the route book? Orders are not affected.`))
      return;
    startTransition(async () => {
      const result = await deleteCustomer(customer.id);
      if (result.ok) onSaved();
      else setError(result.message);
    });
  };

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-ink/25 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={customer ? `Edit ${customer.customer_name}` : "Add customer"}
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l border-hairline bg-surface shadow-pop"
      >
        <header className="flex items-start justify-between gap-3 border-b border-hairline px-5 py-4">
          <div className="min-w-0">
            <p className="font-mono text-label uppercase text-ink-subtle">
              {customer ? "Edit customer" : "New customer"}
            </p>
            <h2 className="truncate text-title text-ink">
              {form.customer_name || "Add a customer"}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-sm p-1.5 text-ink-subtle transition-colors hover:bg-surface-muted hover:text-ink"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5">
          <section className="space-y-3">
            <div className="grid grid-cols-[1fr_8rem] gap-3">
              <Field
                label="Customer name"
                htmlFor="c-name"
                hint="Matched to orders by this name, so keep it as the CRM spells it."
              >
                <input
                  id="c-name"
                  className={controlClass}
                  value={form.customer_name}
                  onChange={(e) => set("customer_name", e.target.value)}
                />
              </Field>
              <Field label="Code" htmlFor="c-code">
                <input
                  id="c-code"
                  className={controlClass}
                  value={form.customer_code ?? ""}
                  onChange={setText("customer_code")}
                />
              </Field>
            </div>

            <Field label="Route" htmlFor="c-route">
              <select
                id="c-route"
                className={controlClass}
                value={form.route_id ?? ""}
                onChange={(e) => set("route_id", e.target.value || null)}
              >
                <option value="">— Not on a route —</option>
                {routes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </Field>
          </section>

          <section className="space-y-3">
            <p className="font-mono text-label uppercase text-ink-subtle">Address</p>
            <Field label="Address line 1" htmlFor="c-a1">
              <input
                id="c-a1"
                className={controlClass}
                value={form.address_line_1 ?? ""}
                onChange={setText("address_line_1")}
              />
            </Field>
            <Field label="Address line 2" htmlFor="c-a2">
              <input
                id="c-a2"
                className={controlClass}
                value={form.address_line_2 ?? ""}
                onChange={setText("address_line_2")}
              />
            </Field>
            <div className="grid grid-cols-3 gap-3">
              <Field label="Eircode" htmlFor="c-pc" hint="Also used to match orders">
                <input
                  id="c-pc"
                  className={controlClass}
                  value={form.postcode ?? ""}
                  onChange={setText("postcode")}
                />
              </Field>
              <Field label="Latitude" htmlFor="c-lat">
                <input
                  id="c-lat"
                  inputMode="decimal"
                  className={controlClass}
                  value={nums.lat}
                  onChange={(e) => setNums((n) => ({ ...n, lat: e.target.value }))}
                />
              </Field>
              <Field label="Longitude" htmlFor="c-lng">
                <input
                  id="c-lng"
                  inputMode="decimal"
                  className={controlClass}
                  value={nums.lng}
                  onChange={(e) => setNums((n) => ({ ...n, lng: e.target.value }))}
                />
              </Field>
            </div>
          </section>

          <section className="space-y-3">
            <p className="font-mono text-label uppercase text-ink-subtle">On arrival</p>
            <div className="grid grid-cols-2 gap-3">
              {CUSTOMER_TEXT_FIELDS.map((f) => (
                <Field key={f.key} label={f.label} htmlFor={`c-${f.key}`}>
                  <input
                    id={`c-${f.key}`}
                    className={controlClass}
                    placeholder={f.placeholder}
                    value={(form[f.key] as string | null) ?? ""}
                    onChange={setText(f.key)}
                  />
                </Field>
              ))}
              <Field label="Vehicle" htmlFor="c-vehicle">
                <select
                  id="c-vehicle"
                  className={controlClass}
                  value={form.vehicle_type ?? ""}
                  onChange={(e) =>
                    set("vehicle_type", isRouteVehicle(e.target.value) ? e.target.value : null)
                  }
                >
                  <option value="">Not set</option>
                  {ROUTE_VEHICLES.map((v) => (
                    <option key={v.value} value={v.value}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Typical value €" htmlFor="c-value">
                <input
                  id="c-value"
                  inputMode="decimal"
                  className={controlClass}
                  value={nums.value}
                  onChange={(e) => setNums((n) => ({ ...n, value: e.target.value }))}
                />
              </Field>
              <Field label="Weight kg" htmlFor="c-weight">
                <input
                  id="c-weight"
                  inputMode="decimal"
                  className={controlClass}
                  value={nums.weight}
                  onChange={(e) => setNums((n) => ({ ...n, weight: e.target.value }))}
                />
              </Field>
            </div>
            <Field label="Notes" htmlFor="c-notes">
              <textarea
                id="c-notes"
                rows={3}
                className={`${controlClass} h-auto py-2`}
                value={form.notes ?? ""}
                onChange={setText("notes")}
              />
            </Field>
          </section>

          {error || pointProblem ? (
            <p className="rounded-sm border border-danger-border bg-danger-soft px-3 py-2 text-body-sm text-danger">
              {error ?? pointProblem}
            </p>
          ) : null}
        </div>

        <footer className="flex items-center gap-2 border-t border-hairline px-5 py-3">
          {customer ? (
            <Button variant="danger" icon="delete" disabled={pending} onClick={remove}>
              Delete
            </Button>
          ) : null}
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon={pending ? "progress_activity" : "check"}
            disabled={pending || form.customer_name.trim() === ""}
            onClick={save}
          >
            {pending ? "Saving…" : "Save"}
          </Button>
        </footer>
      </aside>
    </>
  );
}
