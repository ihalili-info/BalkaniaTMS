"use client";

import { useEffect, useState, useTransition } from "react";

import { Button, Field, Icon, controlClass } from "@/components/ui";
import { saveRoute } from "@/lib/data/routes";
import {
  ROUTE_VEHICLES,
  isRouteVehicle,
  type DeliveryRoute,
  type DeliveryRouteInput,
} from "@/lib/preferred-routes";

/** Add or edit one run: its name, area, vehicle and days. */
export function RouteEditor({
  route,
  onClose,
  onSaved,
}: {
  route: DeliveryRoute | null;
  onClose: () => void;
  onSaved: (id: string | undefined) => void;
}) {
  const [form, setForm] = useState<DeliveryRouteInput>(() => ({
    name: route?.name ?? "",
    area: route?.area ?? null,
    code: route?.code ?? null,
    vehicle_type: route?.vehicle_type ?? null,
    delivery_days: route?.delivery_days ?? null,
    notes: route?.notes ?? null,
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

  const setText = (key: keyof DeliveryRouteInput) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [key]: e.target.value === "" ? null : e.target.value }));

  const save = () => {
    setError(null);
    startTransition(async () => {
      const result = await saveRoute(route?.id ?? null, form);
      if (result.ok) onSaved(result.id);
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
      <div
        role="dialog"
        aria-modal="true"
        aria-label={route ? `Edit ${route.name}` : "New route"}
        className="fixed inset-x-3 top-[10vh] z-50 mx-auto flex max-w-lg flex-col overflow-hidden rounded-lg border border-hairline bg-surface shadow-pop"
      >
        <header className="flex items-start justify-between gap-3 border-b border-hairline px-5 py-4">
          <div>
            <p className="font-mono text-label uppercase text-ink-subtle">
              {route ? "Edit route" : "New route"}
            </p>
            <h2 className="text-title text-ink">{form.name || "Name the run"}</h2>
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

        <div className="space-y-3 px-5 py-5">
          <Field label="Name" htmlFor="r-name" hint="As the office calls it, e.g. CORK AREA 1">
            <input
              id="r-name"
              className={controlClass}
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            />
          </Field>
          <div className="grid grid-cols-[1fr_7rem] gap-3">
            <Field label="Area" htmlFor="r-area">
              <input
                id="r-area"
                className={controlClass}
                value={form.area ?? ""}
                onChange={setText("area")}
              />
            </Field>
            <Field label="Code" htmlFor="r-code">
              <input
                id="r-code"
                className={controlClass}
                value={form.code ?? ""}
                onChange={setText("code")}
              />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Vehicle" htmlFor="r-vehicle">
              <select
                id="r-vehicle"
                className={controlClass}
                value={form.vehicle_type ?? ""}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    vehicle_type: isRouteVehicle(e.target.value) ? e.target.value : null,
                  }))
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
            <Field label="Delivery days" htmlFor="r-days">
              <input
                id="r-days"
                className={controlClass}
                placeholder="Monday, Wednesday"
                value={form.delivery_days ?? ""}
                onChange={setText("delivery_days")}
              />
            </Field>
          </div>
          <Field label="Notes" htmlFor="r-notes">
            <textarea
              id="r-notes"
              rows={3}
              className={`${controlClass} h-auto py-2`}
              value={form.notes ?? ""}
              onChange={setText("notes")}
            />
          </Field>
          {error ? (
            <p className="rounded-sm border border-danger-border bg-danger-soft px-3 py-2 text-body-sm text-danger">
              {error}
            </p>
          ) : null}
        </div>

        <footer className="flex justify-end gap-2 border-t border-hairline px-5 py-3">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon={pending ? "progress_activity" : "check"}
            disabled={pending || form.name.trim() === ""}
            onClick={save}
          >
            {pending ? "Saving…" : "Save"}
          </Button>
        </footer>
      </div>
    </>
  );
}
