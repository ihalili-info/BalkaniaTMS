/**
 * Geotab tachograph data → our driver duty snapshot. Pure: no I/O, no clock.
 *
 * `TachographDrivingTimeStatus` is Geotab's per-driver reading of the
 * Reg. (EC) 561/2006 counters, computed from the tachograph itself (the GO
 * device is wired to the digital tachograph). Durations are integer seconds.
 *
 * Verified against the live database on 2026-11-12: two drivers, figures
 * internally consistent (weekly available = 56 h − weekly driven, fortnightly
 * available = 90 h − fortnightly driven). What was *not* observable then is
 * the set of `activityStatus` values — both drivers were off shift and it read
 * `Unknown` — so `dutyStatusFrom()` matches on word stems rather than an
 * exact enum and falls back to `off_duty`.
 */

import type { DutyStatus } from "@/lib/types";

const H = 3_600;

export interface DrivingTimeSnapshot {
  geotabUserId: string;
  dutyStatus: DutyStatus;
  /** Geotab's own word, kept for diagnosis. */
  activity: string | null;
  drivingSecondsSinceBreak: number;
  drivingSecondsToday: number;
  drivingSecondsThisWeek: number;
  drivingSecondsFortnight: number | null;
  dailyDrivingLimitSeconds: number | null;
  extendedDaysThisWeek: number;
  /** Geotab device id of the vehicle last driven (`trucks.gps_device_id`). */
  lastVehicleDeviceId: string | null;
}

export type DrivingTimeResult =
  | { ok: true; snapshot: DrivingTimeSnapshot }
  | { ok: false; reason: string; geotabUserId: string | null };

const text = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

const refId = (v: unknown): string | null =>
  text((v as Record<string, unknown> | null | undefined)?.id);

const seconds = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

/** A break is ≥ 15 min; a split daily rest starts at 3 h (Art. 4(g), 8). */
const BREAK_MAX_S = 3 * H;

/**
 * The tachograph's four activities are driving, other work, availability and
 * break/rest. It does not tell a break from a daily rest — the length of the
 * current rest does. Anything unrecognised (`Unknown`, card withdrawn) is
 * `off_duty`: we do not know the driver is working, so we do not claim it.
 */
export function dutyStatusFrom(
  activity: string | null,
  restSeconds: number | null,
): DutyStatus {
  const a = (activity ?? "").toLowerCase();
  if (a.includes("driv")) return "driving";
  if (a.includes("work")) return "other_work";
  if (a.includes("avail")) return "available";
  if (a.includes("rest") || a.includes("break")) {
    // The length of the current rest decides when we have it; otherwise the
    // word does.
    if (restSeconds !== null) return restSeconds < BREAK_MAX_S ? "break" : "rest";
    return a.includes("break") ? "break" : "rest";
  }
  return "off_duty";
}

/**
 * Validates one `TachographDrivingTimeStatus` row.
 *
 * Rejects rather than coerces, same rule as positions: a missing counter is
 * unknown, and writing it as 0 would tell dispatch the driver is fully rested.
 */
export function normaliseDrivingTime(row: unknown): DrivingTimeResult {
  const r = (typeof row === "object" && row !== null ? row : {}) as Record<
    string,
    unknown
  >;
  const geotabUserId = refId(r.user);
  if (!geotabUserId) return { ok: false, reason: "no user id", geotabUserId: null };

  const sinceBreak = seconds(r.continuousDrivingTime);
  const today = seconds(r.dailyDrivingTime);
  const week = seconds(r.cumulatedWeeklyDrivingTime);
  if (sinceBreak === null || today === null || week === null) {
    return {
      ok: false,
      reason: "missing or invalid driving-time counters",
      geotabUserId,
    };
  }
  // A day has 24 h and a week 168 h; anything past that is a broken reading.
  if (today > 24 * H || sinceBreak > 24 * H || week > 7 * 24 * H) {
    return { ok: false, reason: "implausible driving-time counters", geotabUserId };
  }

  const fortnight = seconds(r.cumulatedBiweeklyDrivingTime);
  const limit = seconds(r.dailyDrivingTimeLimit);
  const longDays = seconds(r.dailyDrivingLongDayCount);
  const activity = text(r.activityStatus);

  return {
    ok: true,
    snapshot: {
      geotabUserId,
      dutyStatus: dutyStatusFrom(activity, seconds(r.restDuration)),
      activity,
      drivingSecondsSinceBreak: sinceBreak,
      drivingSecondsToday: today,
      drivingSecondsThisWeek: week,
      drivingSecondsFortnight:
        fortnight !== null && fortnight <= 14 * 24 * H ? fortnight : null,
      // Only 9 h or 10 h are legal ceilings; anything else is ignored and the
      // ceiling is derived from the extension count as before.
      dailyDrivingLimitSeconds: limit === 9 * H || limit === 10 * H ? limit : null,
      extendedDaysThisWeek: Math.min(2, longDays ?? 0),
      lastVehicleDeviceId: text(r.activityLastVehicle),
    },
  };
}

/* --- matching a Geotab driver to a `drivers` row ------------------------------ */

/** Card numbers compared on letters and digits only, upper-cased. */
export const cardKey = (v: string | null | undefined) =>
  (v ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();

/**
 * Whether two spellings are the same tachograph card.
 *
 * Exact after folding, or one is the other with a nation-code prefix (one to
 * three letters). The live database holds cards in more than one shape — one
 * was three letters then fourteen digits — and a dispatcher may have typed the
 * number without its prefix. Nothing looser: matching on a partial number is
 * how one driver's hours land on another.
 */
export function sameCard(a: string | null | undefined, b: string | null | undefined) {
  const x = cardKey(a);
  const y = cardKey(b);
  if (x.length < 8 || y.length < 8) return false;
  if (x === y) return true;
  const [long, short] = x.length > y.length ? [x, y] : [y, x];
  return (
    long.endsWith(short) && /^[A-Z]{1,3}$/.test(long.slice(0, long.length - short.length))
  );
}

/** "Seán  O'Brien" and "sean o'brien" — loose enough for a preview, flagged as such. */
export const nameKey = (v: string | null | undefined) =>
  (v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
