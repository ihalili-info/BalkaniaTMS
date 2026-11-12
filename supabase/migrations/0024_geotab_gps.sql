-- 0024: Geotab replaces Verizon Connect Reveal as the GPS provider.
--
-- Geotab (MyGeotab) has no push webhook. Positions are polled — one
-- `Get DeviceStatusInfo` call returns the whole fleet — by a Vercel Cron job
-- on `/api/cron/gps`, every minute. Two things that used to live in the
-- request path of a webhook now need somewhere to live:
--
--   1. the MyGeotab session, and
--   2. the evidence that the feed is running.
--
-- `trucks.gps_device_id` now holds Geotab's **device id** and `gps_esn` the
-- GO device **serial number**. The columns keep their names: "Sync from
-- Geotab" re-keys existing rows (matched on serial or plate) rather than
-- creating duplicates, so load history stays attached to the same truck.

-- ===========================================================================
-- 1. The MyGeotab session
-- ===========================================================================
-- Authenticate returns a session id valid for 14 days. It must be reused:
-- Geotab limits Authenticate to 10 calls a minute and a user to 100 sessions,
-- and a serverless function that logged in on every cold start would hit both.
--
-- It also records a *rejected* login, so a cron with a wrong password backs
-- off instead of retrying once a minute until the account is locked.
--
-- The session id is a credential. RLS is enabled with NO policy, so only the
-- service role can read or write it — it is never reachable from a browser,
-- whatever role the user holds. The password itself is not here; `fingerprint`
-- is a SHA-256 over the configuration, used only to notice that it changed.

CREATE TABLE telematics_sessions (
  provider TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  session_id TEXT,
  server TEXT,
  obtained_at TIMESTAMPTZ,
  auth_failed_at TIMESTAMPTZ,
  auth_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE telematics_sessions IS
  'Provider API session (Geotab). A credential: service-role only, no RLS '
  'policy on purpose. Safe to delete the row — the next poll logs in again.';

ALTER TABLE telematics_sessions ENABLE ROW LEVEL SECURITY;

-- ===========================================================================
-- 2. The poll log
-- ===========================================================================
-- One row per poll. This is the only evidence the feed is alive: a truck with
-- a position proves a poll worked once, not that one is still running.
--
-- Deliberately carries no coordinates and no driver data — device names and
-- counts only — so it is not personal data. Pruned to 14 days by the cron.

CREATE TABLE gps_poll_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  trigger TEXT NOT NULL CHECK (trigger IN ('cron', 'manual')),
  ok BOOLEAN NOT NULL,
  /** Why the poll failed, in the words shown to the user. NULL when ok. */
  error TEXT,
  /** Devices Geotab reported a status for. */
  devices INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  unchanged INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  /** Geotab vehicles with no truck row — names, for the diagnosis. */
  unmatched TEXT[] NOT NULL DEFAULT '{}',
  /** First few validation failures, "name: reason". */
  rejections TEXT[] NOT NULL DEFAULT '{}',
  duration_ms INTEGER
);

CREATE INDEX idx_gps_poll_runs_ran ON gps_poll_runs (ran_at DESC);
CREATE INDEX idx_gps_poll_runs_trigger ON gps_poll_runs (trigger, ran_at DESC);

COMMENT ON TABLE gps_poll_runs IS
  'Append-only log of Geotab position polls (cron and manual). Diagnostic '
  'only — never a source of truth for position. Pruned to 14 days.';

ALTER TABLE gps_poll_runs ENABLE ROW LEVEL SECURITY;

-- Readable by the team so a dispatcher can see the feed is alive. Writes come
-- from the service role only (the cron has no user session).
CREATE POLICY gps_poll_runs_read ON gps_poll_runs
  FOR SELECT TO authenticated USING (TRUE);

-- ===========================================================================
-- 3. Column meanings
-- ===========================================================================

COMMENT ON COLUMN trucks.gps_device_id IS
  'Geotab device id (opaque, e.g. b1A) — the join key for the position poll. '
  'Set by Sync from Geotab; rows that predate it hold a Reveal Vehicle Number '
  'until the sync re-keys them.';

COMMENT ON COLUMN trucks.gps_esn IS
  'Geotab GO device serial number. Fallback join key when gps_device_id does '
  'not match, and what Sync from Geotab uses to adopt an existing row.';

COMMENT ON COLUMN trucks.gps_sequence_id IS
  'Unused since the move to Geotab (was the Reveal SequenceId replay guard). '
  'The poll orders fixes by location_updated_at and writes NULL here.';

-- `gps_webhook_deliveries` (0009/0010) is no longer written. It is left in
-- place rather than dropped by this migration because failed Reveal payloads
-- in it can carry a driver name — deleting personal data is a decision to take
-- on purpose, not a side effect. When the Reveal history is no longer wanted:
--
--   DROP TABLE gps_webhook_deliveries;
