-- 0025: driver duty from the Geotab tachograph data.
--
-- 0003 gave `drivers` a Reg. (EC) 561/2006 duty snapshot "overwritten by each
-- tachograph sync" — and until now there was no sync. Geotab's tachograph
-- integration (GO device wired to the digital tachograph) exposes a per-driver
-- `TachographDrivingTimeStatus`: continuous, daily, weekly and fortnightly
-- driving time as the tachograph recorded it. The GPS cron now reads it once a
-- minute alongside positions.
--
-- This is tachograph data, not something inferred from GPS — position is still
-- not duty. And it is still a planning aid: the tachograph download is the
-- legal record (Reg. (EU) 165/2014), not these columns.

-- ===========================================================================
-- 1. Drivers: the match key and the figures 0003 did not have
-- ===========================================================================

ALTER TABLE drivers
  -- MyGeotab user id of this driver. The poll matches on this and nothing
  -- else; "Sync from Geotab" on the Drivers tab fills it, adopting an existing
  -- row by tachograph card number before it creates one.
  ADD COLUMN IF NOT EXISTS geotab_user_id TEXT UNIQUE,
  -- Art. 6(3): 90 h across two consecutive weeks. NULL = no reading, which is
  -- not the same as zero.
  ADD COLUMN IF NOT EXISTS driving_seconds_fortnight INTEGER
    CHECK (driving_seconds_fortnight IS NULL OR driving_seconds_fortnight >= 0),
  -- Today's ceiling as the tachograph sees it: 9 h, or 10 h while an Art. 6(1)
  -- extension is still available. NULL = derive it from
  -- `extended_days_this_week` as before.
  ADD COLUMN IF NOT EXISTS daily_driving_limit_seconds INTEGER
    CHECK (daily_driving_limit_seconds IS NULL OR daily_driving_limit_seconds > 0);

COMMENT ON COLUMN drivers.geotab_user_id IS
  'MyGeotab user id — the join key for the tachograph poll. Set by Sync from '
  'Geotab (Drivers tab).';
COMMENT ON COLUMN drivers.driving_seconds_fortnight IS
  'Reg. 561/2006 Art. 6(3) two-week driving time from the tachograph feed. '
  'NULL = no reading.';
COMMENT ON COLUMN drivers.daily_driving_limit_seconds IS
  'Daily driving ceiling reported by the tachograph feed (9 h or 10 h). NULL = '
  'derive from extended_days_this_week.';

-- ===========================================================================
-- 2. The tachograph poll log
-- ===========================================================================
-- Same posture as gps_poll_runs (0024): one row per poll, the only evidence
-- the duty feed is running, counts only — no names, no card numbers — so it is
-- not personal data. Pruned to 14 days by the cron.

CREATE TABLE IF NOT EXISTS tacho_poll_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  trigger TEXT NOT NULL CHECK (trigger IN ('cron', 'manual')),
  ok BOOLEAN NOT NULL,
  /** Why the poll failed, in the words shown to the user. NULL when ok. */
  error TEXT,
  /** Driving-time snapshots Geotab returned. */
  statuses INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  /** Snapshots for a Geotab driver not linked to any row in `drivers`. */
  unmatched INTEGER NOT NULL DEFAULT 0,
  /** Snapshots refused by validation. */
  rejected INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_tacho_poll_runs_ran ON tacho_poll_runs (ran_at DESC);

COMMENT ON TABLE tacho_poll_runs IS
  'Append-only log of Geotab tachograph (driving-time) polls. Diagnostic only. '
  'Pruned to 14 days.';

ALTER TABLE tacho_poll_runs ENABLE ROW LEVEL SECURITY;

-- Readable by the team, written by the service role only (the cron has no user).
DROP POLICY IF EXISTS tacho_poll_runs_read ON tacho_poll_runs;
CREATE POLICY tacho_poll_runs_read ON tacho_poll_runs
  FOR SELECT TO authenticated USING (TRUE);
