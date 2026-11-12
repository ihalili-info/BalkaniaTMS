import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  GEOTAB_MISSING_MESSAGE,
  GeotabError,
  fetchDrivingTimeStatus,
  readGeotabConfig,
  type CallOptions,
} from "./geotab";
import { sessionStore, type PollTrigger } from "./geotab-poll";
import { normaliseDrivingTime } from "./tacho";

/**
 * The tachograph poll — the one path that writes a driver's duty snapshot
 * (the Reg. 561/2006 counters on `drivers`, migrations 0003 and 0025).
 *
 * Run by the GPS cron straight after positions, and once by "Sync from Geotab"
 * on the Drivers tab so the counters fill as soon as drivers are linked. Both
 * run exactly this.
 *
 * Takes the **service-role** client, like the position poll: the Geotab
 * session row is service-role only and the cron has no user.
 *
 * Matches on `drivers.geotab_user_id` and nothing else. Linking a Geotab
 * driver to a row — by tachograph card — is the sync's job, done once with a
 * preview, not something to guess at every minute.
 */

export interface TachoPollSummary {
  ok: boolean;
  message: string | null;
  statuses: number;
  updated: number;
  /** Snapshots for a Geotab driver with no linked row. */
  unmatched: number;
  rejected: number;
}

const EMPTY: TachoPollSummary = {
  ok: false,
  message: null,
  statuses: 0,
  updated: 0,
  unmatched: 0,
  rejected: 0,
};

const LOG_RETENTION_MS = 14 * 24 * 60 * 60_000;

export async function pollGeotabTachograph(
  supabase: SupabaseClient,
  trigger: PollTrigger,
  options: CallOptions = {},
): Promise<TachoPollSummary> {
  const started = Date.now();
  const now = new Date();

  /** Records the run, then hands the summary back. Logging never fails a poll. */
  const finish = async (summary: TachoPollSummary): Promise<TachoPollSummary> => {
    try {
      await supabase.from("tacho_poll_runs").insert({
        trigger,
        ok: summary.ok,
        error: summary.message,
        statuses: summary.statuses,
        updated: summary.updated,
        unmatched: summary.unmatched,
        rejected: summary.rejected,
        duration_ms: Date.now() - started,
      });
      if (trigger === "cron" && now.getUTCMinutes() === 0) {
        await supabase
          .from("tacho_poll_runs")
          .delete()
          .lt("ran_at", new Date(started - LOG_RETENTION_MS).toISOString());
      }
    } catch {
      // Deliberately swallowed.
    }
    return summary;
  };

  const config = readGeotabConfig();
  if (!config) return finish({ ...EMPTY, message: GEOTAB_MISSING_MESSAGE });

  try {
    const [rows, driversRes] = await Promise.all([
      fetchDrivingTimeStatus(config, sessionStore(supabase), options),
      supabase.from("drivers").select("*").not("geotab_user_id", "is", null),
    ]);
    if (driversRes.error) {
      return finish({ ...EMPTY, statuses: rows.length, message: driversRes.error.message });
    }

    // Archived drivers (0026) are left out: their snapshot is not written,
    // and they do not count as unmatched either.
    const archivedUsers = new Set(
      (driversRes.data ?? [])
        .filter((d) => d.archived_at)
        .map((d) => d.geotab_user_id as string),
    );
    const driverByUser = new Map(
      (driversRes.data ?? [])
        .filter((d) => !d.archived_at)
        .map((d) => [d.geotab_user_id as string, d.id as string]),
    );

    let updated = 0;
    let unmatched = 0;
    let rejected = 0;
    const failures: string[] = [];
    const syncedAt = now.toISOString();

    for (const row of rows) {
      const result = normaliseDrivingTime(row);
      if (!result.ok) {
        // Only count a rejection for one of *our* drivers as a fault.
        if (result.geotabUserId && driverByUser.has(result.geotabUserId)) rejected += 1;
        continue;
      }
      const s = result.snapshot;
      if (archivedUsers.has(s.geotabUserId)) continue;
      const driverId = driverByUser.get(s.geotabUserId);
      if (!driverId) {
        unmatched += 1;
        continue;
      }

      const { error } = await supabase
        .from("drivers")
        .update({
          duty_status: s.dutyStatus,
          driving_seconds_since_break: s.drivingSecondsSinceBreak,
          driving_seconds_today: s.drivingSecondsToday,
          driving_seconds_this_week: s.drivingSecondsThisWeek,
          driving_seconds_fortnight: s.drivingSecondsFortnight,
          daily_driving_limit_seconds: s.dailyDrivingLimitSeconds,
          extended_days_this_week: s.extendedDaysThisWeek,
          // When we read it. Geotab's status carries no timestamp of its own.
          duty_synced_at: syncedAt,
        })
        .eq("id", driverId);
      if (error) failures.push(error.message);
      else updated += 1;
    }

    return finish({
      ok: failures.length === 0,
      message: failures.length > 0 ? failures[0] : null,
      statuses: rows.length,
      updated,
      unmatched,
      rejected,
    });
  } catch (e) {
    // Geotab answers a tachograph request it cannot serve (no Tachograph
    // add-in, no clearance) with a bare GenericException. Say what it likely
    // means rather than echo "an undefined exception has occurred".
    const message =
      e instanceof GeotabError && e.type === "GenericException"
        ? "Geotab refused the tachograph request. Check the database has the Tachograph solution and the service account's clearance includes it."
        : (e as Error).message;
    return finish({ ...EMPTY, message });
  }
}
