import {
  Badge,
  Card,
  CardHeader,
  EmptyState,
  Icon,
  Table,
  Td,
  Th,
  Tr,
  cx,
  type Tone,
} from "@/components/ui";
import type { GpsFeedHealth, GpsFeedState } from "@/lib/data/gps-feed";
import { relativeTime } from "@/lib/format";

const STATE: Record<GpsFeedState, { tone: Tone; label: string }> = {
  live: { tone: "ok", label: "Polling" },
  failing: { tone: "danger", label: "Failing" },
  stalled: { tone: "warn", label: "Cron stopped" },
  never: { tone: "neutral", label: "Cron never ran" },
};

/**
 * What the Geotab position poll has actually done.
 *
 * Exists because "the trucks are not moving" has several causes that look
 * identical from the dashboard — the cron not firing, a rejected login, device
 * ids that match nothing — and each needs a different fix.
 */
export function GpsFeedCard({
  health,
  now,
}: {
  health: GpsFeedHealth;
  now: Date;
}) {
  const working = health.state === "live";
  const meta = STATE[health.state];

  return (
    <Card className="mt-4">
      <CardHeader
        title="GPS feed"
        hint="Geotab, polled every minute by /api/cron/gps"
        actions={
          <Badge tone={meta.tone} dot>
            {meta.label}
          </Badge>
        }
      />

      <div className="grid gap-px bg-hairline sm:grid-cols-3">
        {[
          {
            label: "Last scheduled poll",
            value: health.lastCronRun
              ? relativeTime(health.lastCronRun, now)
              : "never",
          },
          {
            label: "Last successful poll",
            value: health.lastSuccess
              ? relativeTime(health.lastSuccess, now)
              : "never",
          },
          {
            label: "Trucks with a fix",
            value: `${health.trucksWithFix} / ${health.trucksTotal}`,
          },
        ].map((cell) => (
          <div key={cell.label} className="bg-surface px-5 py-3">
            <p className="font-mono text-label uppercase text-ink-subtle">
              {cell.label}
            </p>
            <p className="mt-0.5 text-body-sm text-ink">{cell.value}</p>
          </div>
        ))}
      </div>

      <p
        className={cx(
          "flex items-start gap-2 border-t border-hairline px-5 py-3 text-body-sm",
          working ? "text-ink-muted" : "bg-warn-soft text-ink-muted",
        )}
      >
        <Icon
          name={working ? "check_circle" : "troubleshoot"}
          className={cx("mt-px text-[18px]", working ? "text-ok" : "text-warn")}
        />
        {health.diagnosis}
      </p>

      {health.recent.length === 0 ? (
        <EmptyState
          icon="satellite_alt"
          title="No polls recorded"
          description="Every poll is logged here — scheduled and manual, failed ones included — so this staying empty means nothing has asked Geotab for positions."
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th className="w-32">When</Th>
              <Th>Trigger</Th>
              <Th>Outcome</Th>
              <Th>Detail</Th>
            </tr>
          </thead>
          <tbody>
            {health.recent.map((run) => (
              <Tr key={run.id}>
                <Td className="whitespace-nowrap text-caption text-ink-subtle">
                  {relativeTime(run.ran_at, now)}
                </Td>
                <Td className="font-mono text-label uppercase text-ink-subtle">
                  {run.trigger}
                </Td>
                <Td>
                  <Badge tone={run.ok ? "ok" : "danger"}>
                    {run.ok ? "OK" : "Failed"}
                  </Badge>
                </Td>
                <Td className="text-caption text-ink-muted">
                  {run.ok
                    ? [
                        `${run.updated} moved`,
                        `${run.unchanged} unchanged`,
                        run.rejected > 0 ? `${run.rejected} rejected` : null,
                        run.unmatched.length > 0
                          ? `${run.unmatched.length} with no truck`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : (run.error ?? "—")}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}
