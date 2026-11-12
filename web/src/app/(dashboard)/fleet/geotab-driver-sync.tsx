"use client";

import { useState, useTransition } from "react";

import { Badge, Button, Icon, Table, Td, Th, Tr, cx } from "@/components/ui";
import {
  applyDriverSync,
  planDriverSync,
  type DriverSyncPlan,
} from "@/lib/telematics/driver-sync";

/**
 * Pulls drivers from Geotab so the tachograph poll can write their driving
 * time.
 *
 * Always previews before writing. A driver entered by hand is *linked* —
 * matched on tachograph card, or failing that on name — so the preview is
 * where a wrong pairing gets caught before one person's hours are shown as
 * another's.
 */
export function GeotabDriverSync() {
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<DriverSyncPlan | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const load = () => {
    setOpen(true);
    setPlan(null);
    setDone(null);
    startTransition(async () => setPlan(await planDriverSync()));
  };

  const apply = () =>
    startTransition(async () => {
      const result = await applyDriverSync();
      setDone(
        result.ok
          ? [`Created ${result.created}, updated ${result.updated}.`, result.dutyNote]
              .filter(Boolean)
              .join(" ")
          : (result.message ?? "Sync failed."),
      );
      if (result.ok) setPlan(await planDriverSync());
    });

  const count = (action: DriverSyncPlan["rows"][number]["action"]) =>
    plan?.rows.filter((r) => r.action === action).length ?? 0;
  const counts = {
    create: count("create"),
    link: count("link"),
    update: count("update"),
    unchanged: count("unchanged"),
  };
  const changes = counts.create + counts.link + counts.update;
  const byName = plan?.rows.some((r) => r.matchedBy === "name") ?? false;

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
            aria-label="Sync drivers from Geotab"
            className="fixed inset-x-4 top-[5vh] z-50 mx-auto flex max-h-[90vh] max-w-3xl flex-col overflow-hidden rounded-lg border border-hairline bg-surface shadow-pop"
          >
            <header className="flex items-start justify-between gap-3 border-b border-hairline px-6 py-4">
              <div>
                <p className="font-mono text-label uppercase text-ink-subtle">
                  Geotab
                </p>
                <h2 className="text-title text-ink">Sync drivers</h2>
                <p className="mt-0.5 text-body-sm text-ink-muted">
                  Links each Geotab driver to a driver here so their tachograph
                  driving time can be shown. Nothing is ever deleted.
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
                  Asking Geotab for the driver list…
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
                    <Badge tone={counts.link > 0 ? "warn" : "neutral"} dot>
                      {counts.link} to link
                    </Badge>
                    <Badge tone={counts.update > 0 ? "brand" : "neutral"} dot>
                      {counts.update} to update
                    </Badge>
                    <Badge tone="neutral">{counts.unchanged} unchanged</Badge>
                    {plan.inactive > 0 ? (
                      <Badge tone="neutral">{plan.inactive} archived, left out</Badge>
                    ) : null}
                  </div>

                  {byName ? (
                    <p className="flex items-start gap-2 rounded-sm border border-warn-border bg-warn-soft px-3 py-2.5 text-body-sm text-ink-muted">
                      <Icon name="link" className="mt-px text-[17px] text-warn" />
                      <span>
                        Some drivers are linked <strong>by name</strong> only.
                        Check each one — two people can share a name, and a
                        wrong link shows one driver&apos;s hours as another&apos;s.
                      </span>
                    </p>
                  ) : null}

                  {plan.tachoNote ? (
                    <p className="flex items-start gap-2 rounded-sm border border-warn-border bg-warn-soft px-3 py-2.5 text-body-sm text-ink-muted">
                      <Icon name="warning" className="mt-px text-[17px] text-warn" />
                      {plan.tachoNote}
                    </p>
                  ) : null}

                  {plan.rows.length === 0 ? (
                    <p className="flex items-start gap-2 rounded-sm border border-warn-border bg-warn-soft px-3 py-2.5 text-body-sm text-ink-muted">
                      <Icon name="warning" className="mt-px text-[17px] text-warn" />
                      Geotab returned no drivers. A MyGeotab user only counts as
                      a driver when &ldquo;This user is a driver&rdquo; is ticked
                      on their profile.
                    </p>
                  ) : (
                    <div className="overflow-hidden rounded-sm border border-hairline">
                      <Table>
                        <thead>
                          <tr>
                            <Th>Driver</Th>
                            <Th>Tachograph card</Th>
                            <Th>Driving time</Th>
                            <Th>Action</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {plan.rows.map((r) => (
                            <Tr key={r.geotabUserId}>
                              <Td className="text-ink">{r.name}</Td>
                              <Td className="font-mono text-data-sm text-ink-muted">
                                {r.card ?? "—"}
                              </Td>
                              <Td className="text-ink-muted">
                                {r.hasDutyData ? (
                                  <Badge tone="ok" dot>
                                    in Geotab
                                  </Badge>
                                ) : (
                                  "—"
                                )}
                              </Td>
                              <Td>
                                <span
                                  className={cx(
                                    "font-mono text-label uppercase",
                                    r.action === "create"
                                      ? "text-ok"
                                      : r.action === "link"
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
                        Here but matched to nothing in Geotab:{" "}
                        {plan.missingFromGeotab.join(", ")}. Left alone, but
                        they will not get driving time.
                      </span>
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>

            <footer className="flex flex-wrap items-center gap-2 border-t border-hairline px-6 py-3">
              <p className="mr-auto max-w-sm text-caption text-ink-subtle">
                Phone, CPC, licence and assigned truck are dispatcher-owned and
                are never overwritten. A name is only taken when a driver is
                created.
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
