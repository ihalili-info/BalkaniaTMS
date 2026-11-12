import { Badge, Icon, type Tone } from "@/components/ui";
import { getGpsFeedHealth, type GpsFeedState } from "@/lib/data/gps-feed";
import { relativeTime } from "@/lib/format";

/**
 * Is the scheduled poll running?
 *
 * This is a different question from "do the trucks have positions", and the
 * two are easy to confuse: a successful **Sync GPS** proves the Geotab login
 * and the device matching work, and proves nothing about whether the cron is
 * firing. A fleet can sit here with fresh-looking coordinates that are only
 * ever as new as the last time somebody pressed a button.
 *
 * So this strip reports on the *cron* runs in `gps_poll_runs` alone.
 */

const STATE: Record<GpsFeedState, { tone: Tone; label: string; icon: string }> = {
  live: { tone: "ok", label: "Live", icon: "wifi_tethering" },
  failing: { tone: "danger", label: "Failing", icon: "wifi_tethering_error" },
  stalled: { tone: "warn", label: "Stopped", icon: "wifi_tethering_off" },
  never: { tone: "warn", label: "Not running", icon: "wifi_tethering_off" },
};

const ICON_TONE: Record<Tone, string> = {
  ok: "text-ok",
  warn: "text-warn",
  danger: "text-danger",
  brand: "text-brand",
  neutral: "text-ink-subtle",
};

export async function RealtimeStatus() {
  let health;
  try {
    health = await getGpsFeedHealth();
  } catch {
    // The log table is migration 0024. If it has not been applied, that is a
    // deployment step, not a fault worth breaking the map over.
    return null;
  }

  const meta = STATE[health.state];
  const live = health.state === "live";
  const now = new Date();

  return (
    <div className="mt-4 flex flex-wrap items-start gap-3 rounded-lg border border-hairline bg-surface px-4 py-3 shadow-card">
      <Icon
        name={meta.icon}
        className={`mt-0.5 text-[20px] ${ICON_TONE[meta.tone] ?? "text-warn"}`}
      />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-body-sm font-medium text-ink">
          Geotab position feed
          <Badge tone={meta.tone} dot>
            {meta.label}
          </Badge>
          {health.lastCronRun ? (
            <span className="font-mono text-label uppercase text-ink-subtle">
              last poll {relativeTime(health.lastCronRun, now)}
            </span>
          ) : null}
        </p>
        <p className="mt-0.5 text-caption text-ink-muted">{health.diagnosis}</p>
        {!live ? (
          <p className="mt-1 text-caption text-ink-subtle">
            Positions on this map are only as new as the last successful poll
            {health.lastSuccess
              ? ` (${relativeTime(health.lastSuccess, now)})`
              : ""}
            . <strong>Sync GPS</strong> fetches them on demand in the meantime.
            Full detail on Integrations → GPS feed.
          </p>
        ) : null}
      </div>
    </div>
  );
}
