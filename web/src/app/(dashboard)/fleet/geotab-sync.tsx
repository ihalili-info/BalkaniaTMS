"use client";

import { useState, useTransition } from "react";

import {
  Badge,
  Button,
  Icon,
  Table,
  Td,
  Th,
  Tr,
  cx,
} from "@/components/ui";
import { applyVehicleSync, planVehicleSync, type SyncPlan } from "@/lib/telematics/sync";

/**
 * Pulls the fleet from Geotab.
 *
 * Always previews before writing. A truck that predates Geotab is *relinked*
 * — matched on its tracker serial or its plate and re-keyed to the Geotab
 * device id — so the preview is also where a wrong match gets caught before
 * it moves a truck's history onto the wrong vehicle.
 */
export function GeotabSync() {
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<SyncPlan | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const load = () => {
    setOpen(true);
    setPlan(null);
    setDone(null);
    startTransition(async () => setPlan(await planVehicleSync()));
  };

  const apply = () =>
    startTransition(async () => {
      const result = await applyVehicleSync();
      setDone(
        result.ok
          ? `Created ${result.created}, updated ${result.updated}.`
          : (result.message ?? "Sync failed."),
      );
      if (result.ok) setPlan(await planVehicleSync());
    });

  const count = (action: SyncPlan["rows"][number]["action"]) =>
    plan?.rows.filter((r) => r.action === action).length ?? 0;
  const counts = {
    create: count("create"),
    relink: count("relink"),
    update: count("update"),
    unchanged: count("unchanged"),
  };
  const changes = counts.create + counts.relink + counts.update;

  return (
    <>
      <Button icon="cloud_sync" onClick={load}>
        Sync from Geotab
      </Button>

      {open ? (
        <>
          <div
            className="fixed inset-0 z-50 bg-ink/25 backdrop-blur-[1px]"
            onClick={() => setOpen(false)}
            aria-hidden="true"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Sync fleet from Geotab"
            className="fixed inset-x-4 top-[5vh] z-50 mx-auto flex max-h-[90vh] max-w-3xl flex-col overflow-hidden rounded-lg border border-hairline bg-surface shadow-pop"
          >
            <header className="flex items-start justify-between gap-3 border-b border-hairline px-6 py-4">
              <div>
                <p className="font-mono text-label uppercase text-ink-subtle">
                  Geotab
                </p>
                <h2 className="text-title text-ink">Sync fleet</h2>
                <p className="mt-0.5 text-body-sm text-ink-muted">
                  Matches on the Geotab device id. Nothing is ever deleted — a
                  vehicle removed in MyGeotab is reported, not acted on.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close"
                className="rounded-sm p-1.5 text-ink-subtle transition-colors hover:bg-surface-muted hover:text-ink"
              >
                <Icon name="close" className="text-[20px]" />
              </button>
            </header>

            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
              {pending && !plan ? (
                <p className="flex items-center gap-2 text-body-sm text-ink-muted">
                  <Icon name="progress_activity" className="text-[18px]" />
                  Asking Geotab for the vehicle list…
                </p>
              ) : null}

              {plan && !plan.ok ? (
                <p className="flex items-start gap-2 rounded-sm border border-danger-border bg-danger-soft px-3 py-2.5 text-body-sm text-danger">
                  <Icon name="error" className="mt-px text-[17px]" />
                  {plan.message}
                </p>
              ) : null}

              {done ? (
                <p className="flex items-start gap-2 rounded-sm border border-ok-border bg-ok-soft px-3 py-2.5 text-body-sm text-ok">
                  <Icon name="check_circle" className="mt-px text-[17px]" />
                  {done}
                </p>
              ) : null}

              {plan?.ok ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={counts.create > 0 ? "ok" : "neutral"} dot>
                      {counts.create} to create
                    </Badge>
                    <Badge tone={counts.relink > 0 ? "warn" : "neutral"} dot>
                      {counts.relink} to relink
                    </Badge>
                    <Badge tone={counts.update > 0 ? "brand" : "neutral"} dot>
                      {counts.update} to update
                    </Badge>
                    <Badge tone="neutral">{counts.unchanged} unchanged</Badge>
                    {plan.untracked > 0 ? (
                      <Badge tone="neutral">
                        {plan.untracked} with no tracker, left out
                      </Badge>
                    ) : null}
                    {plan.inactive > 0 ? (
                      <Badge tone="neutral">
                        {plan.inactive} archived, left out
                      </Badge>
                    ) : null}
                  </div>

                  {counts.relink > 0 ? (
                    <p className="flex items-start gap-2 rounded-sm border border-warn-border bg-warn-soft px-3 py-2.5 text-body-sm text-ink-muted">
                      <Icon name="link" className="mt-px text-[17px] text-warn" />
                      <span>
                        <strong>Relink</strong> points an existing truck at its
                        Geotab vehicle, matched on the tracker serial or the
                        plate. The truck keeps its loads and settings. Check
                        each pairing below before applying — a wrong one puts
                        another vehicle&apos;s position on this truck.
                      </span>
                    </p>
                  ) : null}

                  {plan.rows.length === 0 ? (
                    <p className="flex items-start gap-2 rounded-sm border border-warn-border bg-warn-soft px-3 py-2.5 text-body-sm text-ink-muted">
                      <Icon name="warning" className="mt-px text-[17px] text-warn" />
                      Geotab returned no tracked vehicles. Check that the
                      MyGeotab user can see the company group — a user scoped
                      to a sub-group only sees that group&apos;s vehicles.
                    </p>
                  ) : (
                    <div className="overflow-hidden rounded-sm border border-hairline">
                      <Table>
                        <thead>
                          <tr>
                            <Th>Plate</Th>
                            <Th>Name</Th>
                            <Th>Tracker serial</Th>
                            <Th>Device id</Th>
                            <Th>Action</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {plan.rows.map((r) => (
                            <Tr key={r.deviceId}>
                              <Td className="font-mono text-data-sm text-ink">
                                {r.plate}
                              </Td>
                              <Td className="text-ink-muted">{r.label ?? "—"}</Td>
                              <Td className="font-mono text-data-sm text-ink-muted">
                                {r.serial ?? "—"}
                              </Td>
                              <Td className="font-mono text-data-sm text-ink-muted">
                                {r.deviceId}
                              </Td>
                              <Td>
                                <span
                                  className={cx(
                                    "font-mono text-label uppercase",
                                    r.action === "create"
                                      ? "text-ok"
                                      : r.action === "relink"
                                        ? "text-warn"
                                        : r.action === "update"
                                          ? "text-brand"
                                          : "text-ink-subtle",
                                  )}
                                >
                                  {r.action}
                                  {r.matchedBy ? ` · by ${r.matchedBy}` : ""}
                                </span>
                              </Td>
                            </Tr>
                          ))}
                        </tbody>
                      </Table>
                    </div>
                  )}

                  {plan.missingFromGeotab.length > 0 ? (
                    <p className="flex items-start gap-2 rounded-sm border border-hairline bg-surface-muted px-3 py-2.5 text-caption text-ink-muted">
                      <Icon name="info" className="mt-px text-[15px]" />
                      <span>
                        In the fleet but matched to nothing in Geotab:{" "}
                        <span className="font-mono">
                          {plan.missingFromGeotab.join(", ")}
                        </span>
                        . Left alone — they may carry load history — but they
                        will not get a position.
                      </span>
                    </p>
                  ) : null}

                  {plan.sample ? (
                    <details className="rounded-sm border border-hairline">
                      <summary className="cursor-pointer px-3 py-2 text-caption text-ink-subtle hover:text-ink">
                        Raw record from Geotab — check the field mapping
                      </summary>
                      <pre className="max-h-56 overflow-auto border-t border-hairline bg-surface-muted px-3 py-2 font-mono text-data-sm text-ink-muted">
                        {JSON.stringify(plan.sample, null, 2)}
                      </pre>
                    </details>
                  ) : null}
                </>
              ) : null}
            </div>

            <footer className="flex flex-wrap items-center gap-2 border-t border-hairline px-6 py-3">
              <p className="mr-auto max-w-sm text-caption text-ink-subtle">
                Capacity, equipment, dimensions and availability are
                dispatcher-owned and are never overwritten by a sync.
              </p>
              <Button onClick={() => setOpen(false)}>Close</Button>
              <Button
                variant="primary"
                icon={pending ? "progress_activity" : "cloud_download"}
                disabled={pending || !plan?.ok || changes === 0}
                onClick={apply}
              >
                {pending
                  ? "Working…"
                  : `Apply ${changes} change${changes === 1 ? "" : "s"}`}
              </Button>
            </footer>
          </div>
        </>
      ) : null}
    </>
  );
}
