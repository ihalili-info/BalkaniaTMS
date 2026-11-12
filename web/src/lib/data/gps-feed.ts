import { createClient } from "@/lib/supabase/server";

/**
 * Is the GPS feed running?
 *
 * Read from `gps_poll_runs` (migration 0024) and nothing else. A truck with a
 * position proves a poll worked *once*; only the log says whether the cron is
 * still firing, and a manual "Sync GPS" must not be mistaken for it — so cron
 * and manual runs are told apart throughout.
 */

export interface GpsPollRun {
  id: string;
  ran_at: string;
  trigger: "cron" | "manual";
  ok: boolean;
  error: string | null;
  devices: number;
  updated: number;
  unchanged: number;
  rejected: number;
  unmatched: string[];
  rejections: string[];
  duration_ms: number | null;
}

export type GpsFeedState =
  /** The cron polled successfully within the last few minutes. */
  | "live"
  /** The cron is firing but its latest run failed. */
  | "failing"
  /** The cron ran once but has gone quiet. */
  | "stalled"
  /** No cron run on record — only manual syncs, or nothing at all. */
  | "never";

export interface GpsFeedHealth {
  state: GpsFeedState;
  /** Latest run of any kind. Null when nothing has ever polled. */
  lastRun: string | null;
  /** Latest cron run, successful or not. */
  lastCronRun: string | null;
  /** Latest run that reached Geotab and came back. */
  lastSuccess: string | null;
  recent: GpsPollRun[];
  /** Geotab vehicles reporting a position that match no truck (latest run). */
  unmatched: string[];
  trucksTotal: number;
  trucksWithFix: number;
  /** Plain-English next step, derived from what the log actually shows. */
  diagnosis: string;
}

/** Three missed one-minute runs is a fault rather than a slow start. */
const CRON_STALL_MS = 4 * 60_000;

export async function getGpsFeedHealth(): Promise<GpsFeedHealth> {
  const supabase = await createClient();

  // A missing table (migration 0024 not applied yet) reads as "no polls on
  // record", which is true, rather than breaking the page that explains it.
  const [{ data: recent }, { data: lastCron }, { data: trucks }] =
    await Promise.all([
      supabase
        .from("gps_poll_runs")
        .select(
          "id, ran_at, trigger, ok, error, devices, updated, unchanged, rejected, unmatched, rejections, duration_ms",
        )
        .order("ran_at", { ascending: false })
        .limit(30),
      // Asked for separately: thirty manual presses must not push the last
      // cron run out of the window and make a healthy feed look dead.
      supabase
        .from("gps_poll_runs")
        .select("ran_at, ok, error")
        .eq("trigger", "cron")
        .order("ran_at", { ascending: false })
        .limit(1),
      supabase.from("trucks_geo").select("id, lat"),
    ]);

  const rows = (recent ?? []) as GpsPollRun[];
  const cron = lastCron?.[0] ?? null;
  const latest = rows[0] ?? null;
  const lastSuccess = rows.find((r) => r.ok)?.ran_at ?? null;

  const trucksTotal = trucks?.length ?? 0;
  const trucksWithFix = (trucks ?? []).filter((t) => t.lat !== null).length;

  const cronAgeMs = cron ? Date.now() - new Date(cron.ran_at).getTime() : null;
  const state: GpsFeedState = !cron
    ? "never"
    : cronAgeMs !== null && cronAgeMs > CRON_STALL_MS
      ? "stalled"
      : cron.ok
        ? "live"
        : "failing";

  const unmatched = latest?.ok ? latest.unmatched : [];

  // Each cause needs a different fix, so name the one the evidence supports
  // rather than offering a checklist.
  let diagnosis: string;
  if (state === "never") {
    diagnosis = latest
      ? "Only manual syncs are on record — the scheduled poll has never run. Check that CRON_SECRET is set in Vercel and that the deployment includes the cron in vercel.json (a once-a-minute schedule needs a Vercel Pro plan). Until then positions only move when someone presses Sync GPS."
      : "Nothing has polled Geotab yet. Set the GEOTAB_* variables and CRON_SECRET in Vercel, redeploy, then run Sync from Geotab on the Fleet page.";
  } else if (state === "stalled") {
    diagnosis =
      "The scheduled poll has stopped running — its last run is more than a few minutes old. Check the Cron Jobs tab of the Vercel project; positions are not updating.";
  } else if (state === "failing") {
    diagnosis = `The scheduled poll is running but failing: ${cron?.error ?? "no reason recorded"}`;
  } else if (trucksTotal === 0) {
    diagnosis =
      "Geotab is answering, but there are no trucks yet. Run Sync from Geotab on the Fleet page.";
  } else if (unmatched.length > 0) {
    diagnosis = `Polling is working. Geotab also reports vehicles with no truck here: ${unmatched.join(", ")}. Run Sync from Geotab on the Fleet page to add or relink them.`;
  } else if ((latest?.rejected ?? 0) > 0) {
    diagnosis = `Polling is working, but some positions failed validation — ${latest?.rejections.join("; ")}. A device with no fix reports 0,0 and is refused rather than plotted in the Atlantic.`;
  } else if (trucksWithFix < trucksTotal) {
    diagnosis =
      "Polling is working. Some trucks have no position: their GPS device id matches nothing in Geotab — run Sync from Geotab to relink them.";
  } else {
    diagnosis = "The feed is working. Geotab is polled every minute.";
  }

  return {
    state,
    lastRun: latest?.ran_at ?? null,
    lastCronRun: cron?.ran_at ?? null,
    lastSuccess,
    recent: rows.slice(0, 12),
    unmatched,
    trucksTotal,
    trucksWithFix,
    diagnosis,
  };
}
