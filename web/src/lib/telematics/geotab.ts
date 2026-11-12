// Reads GEOTAB_PASSWORD and holds a session id — never bundle for the browser.
import "server-only";

import { createHash } from "node:crypto";

/**
 * Geotab (MyGeotab) — the fleet's GPS provider.
 *
 * One way in: a JSON-RPC API at `https://<server>/apiv1`. There is **no push
 * webhook** — positions are polled, which is why `/api/cron/gps` exists.
 *
 * Auth is a MyGeotab *user*, not an API key: `Authenticate` with database +
 * username + password returns a session id that every later call carries.
 * Three properties of that session decide how this file is shaped:
 *
 *  · **It lasts 14 days and must be reused.** Authenticate is limited to 10
 *    calls a minute and a user may hold 100 sessions — a serverless function
 *    that logged in on every cold start would burn through both. So the
 *    session is kept in `telematics_sessions` (migration 0024), shared by every
 *    instance, with a module-level copy as an L1 in front of it.
 *  · **A rejected login is remembered.** A cron that retries a wrong password
 *    once a minute is a brute-force attempt from Geotab's side and gets the
 *    account locked. After a credentials rejection nothing re-authenticates for
 *    `AUTH_BACKOFF_MS` unless the configuration changes or a human presses
 *    Test connections.
 *  · **The database may live on another server.** Authenticate answers with a
 *    `path`: either the literal `ThisServer` or the host that database is
 *    actually on. Later calls go to that host.
 *
 * Verified against Geotab's developer docs (November 2026):
 *   https://developers.geotab.com/myGeotab/guides/concepts/index.html
 */

/* --- configuration ---------------------------------------------------------- */

export interface GeotabConfig {
  /** Hostname only, e.g. `my.geotab.com`. */
  server: string;
  database: string;
  username: string;
  password: string;
}

const DEFAULT_SERVER = "my.geotab.com";
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

/** `https://my.geotab.com/` → `my.geotab.com`. Null when it is not a hostname. */
function hostOf(raw: string): string | null {
  const host = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "");
  return HOSTNAME.test(host) ? host.toLowerCase() : null;
}

export function readGeotabConfig(): GeotabConfig | null {
  const database = process.env.GEOTAB_DATABASE?.trim();
  const username = process.env.GEOTAB_USERNAME?.trim();
  const password = process.env.GEOTAB_PASSWORD;
  if (!database || !username || !password) return null;
  return {
    server: hostOf(process.env.GEOTAB_SERVER ?? "") ?? DEFAULT_SERVER,
    database,
    username,
    password,
  };
}

export const GEOTAB_MISSING_MESSAGE =
  "Geotab is not configured — GEOTAB_DATABASE, GEOTAB_USERNAME and GEOTAB_PASSWORD are all required (GEOTAB_SERVER defaults to my.geotab.com).";

/** Identifies a configuration without storing the password. */
function fingerprint(config: GeotabConfig): string {
  return createHash("sha256")
    .update(
      [config.server, config.database, config.username, config.password].join(
        "\u0000",
      ),
    )
    .digest("hex");
}

/* --- errors ----------------------------------------------------------------- */

export class GeotabError extends Error {
  /** Geotab's exception name (`InvalidUserException`, …) when it gave one. */
  readonly type: string | null;
  constructor(message: string, type: string | null = null) {
    super(message);
    this.name = "GeotabError";
    this.type = type;
  }
}

function explain(type: string | null, fallback: string): string {
  switch (type) {
    case "InvalidUserException":
      return "Geotab rejected the login — check GEOTAB_USERNAME, GEOTAB_PASSWORD and GEOTAB_DATABASE.";
    case "DbUnavailableException":
      return "The Geotab database is unavailable right now (maintenance or a wrong GEOTAB_DATABASE).";
    case "OverLimitException":
      return "Geotab's rate limit was hit — the next poll will try again.";
    default:
      return fallback;
  }
}

/* --- JSON-RPC --------------------------------------------------------------- */

const REQUEST_TIMEOUT_MS = 20_000;

/** Geotab has reported the exception name in more than one place over time. */
function errorType(error: Record<string, unknown>): string | null {
  const data = error.data as Record<string, unknown> | undefined;
  if (typeof data?.type === "string") return data.type;
  const first = (error.errors as Record<string, unknown>[] | undefined)?.[0];
  if (typeof first?.name === "string") return first.name;
  if (typeof error.name === "string" && error.name !== "JSONRPCError") {
    return error.name;
  }
  return null;
}

async function rpc<T>(
  server: string,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  // POST only: the body carries credentials, which must never be in a URL.
  const response = await fetch(`https://${server}/apiv1`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new GeotabError(
      `Geotab ${method} failed: ${response.status} ${response.statusText}`,
    );
  }

  const body = (await response.json()) as {
    result?: T;
    error?: Record<string, unknown>;
  };
  if (body.error) {
    const type = errorType(body.error);
    const message =
      typeof body.error.message === "string" ? body.error.message : "unknown error";
    throw new GeotabError(explain(type, `Geotab ${method}: ${message}`), type);
  }
  return body.result as T;
}

/* --- session ---------------------------------------------------------------- */

/** What is persisted between invocations. One row, keyed on the provider. */
export interface GeotabSessionRecord {
  fingerprint: string;
  sessionId: string | null;
  /** The host the database actually lives on, resolved from `path`. */
  server: string | null;
  obtainedAt: string | null;
  authFailedAt: string | null;
  authError: string | null;
}

/** Where the session lives. Both methods may fail; neither may throw. */
export interface GeotabSessionStore {
  load(): Promise<GeotabSessionRecord | null>;
  save(record: GeotabSessionRecord): Promise<void>;
}

/** Sessions last 14 days; renew a day early rather than find out by failing. */
const SESSION_MAX_AGE_MS = 13 * 24 * 60 * 60_000;
/** After a rejected login, how long before an unattended caller tries again. */
export const AUTH_BACKOFF_MS = 15 * 60_000;

interface LiveSession {
  fingerprint: string;
  sessionId: string;
  server: string;
  obtainedAt: number;
}

let l1: LiveSession | null = null;

const fresh = (obtainedAt: number) =>
  Date.now() - obtainedAt < SESSION_MAX_AGE_MS;

async function authenticate(
  config: GeotabConfig,
  store: GeotabSessionStore,
): Promise<LiveSession> {
  const fp = fingerprint(config);
  try {
    const result = await rpc<{
      credentials?: { sessionId?: string };
      path?: string;
    }>(config.server, "Authenticate", {
      userName: config.username,
      password: config.password,
      database: config.database,
    });

    const sessionId = result?.credentials?.sessionId;
    if (!sessionId) throw new GeotabError("Geotab returned no session id.");

    // `path` is "ThisServer" or the host this database lives on.
    const path = result.path?.trim() ?? "";
    const server =
      path === "" || path.toLowerCase() === "thisserver"
        ? config.server
        : (hostOf(path) ?? config.server);

    const session: LiveSession = {
      fingerprint: fp,
      sessionId,
      server,
      obtainedAt: Date.now(),
    };
    l1 = session;
    await store.save({
      fingerprint: fp,
      sessionId,
      server,
      obtainedAt: new Date(session.obtainedAt).toISOString(),
      authFailedAt: null,
      authError: null,
    });
    return session;
  } catch (e) {
    l1 = null;
    // Only a *credentials* rejection arms the backoff. A timeout or a 503 is
    // worth retrying on the next poll; a wrong password is not.
    if (e instanceof GeotabError && e.type === "InvalidUserException") {
      await store.save({
        fingerprint: fp,
        sessionId: null,
        server: null,
        obtainedAt: null,
        authFailedAt: new Date().toISOString(),
        authError: e.message,
      });
    }
    throw e;
  }
}

async function getSession(
  config: GeotabConfig,
  store: GeotabSessionStore,
  force: boolean,
): Promise<LiveSession> {
  const fp = fingerprint(config);
  if (l1 && l1.fingerprint === fp && fresh(l1.obtainedAt)) return l1;

  const record = await store.load();
  // A record under another fingerprint belongs to old credentials: ignore it,
  // backoff included — changing the configuration is how a human says "retry".
  if (record && record.fingerprint === fp) {
    if (record.sessionId && record.server && record.obtainedAt) {
      const obtainedAt = new Date(record.obtainedAt).getTime();
      if (fresh(obtainedAt)) {
        l1 = {
          fingerprint: fp,
          sessionId: record.sessionId,
          server: record.server,
          obtainedAt,
        };
        return l1;
      }
    }
    if (!force && record.authFailedAt) {
      const failedAt = new Date(record.authFailedAt).getTime();
      const waitMs = failedAt + AUTH_BACKOFF_MS - Date.now();
      if (waitMs > 0) {
        throw new GeotabError(
          `${record.authError ?? "Geotab rejected the login."} Not retrying for another ${Math.ceil(waitMs / 60_000)} min — repeated failed logins can lock the account. Correct the GEOTAB_* variables, redeploy, and press Test connections.`,
          "AuthBackoff",
        );
      }
    }
  }

  return authenticate(config, store);
}

export interface CallOptions {
  /** A human asked: skip the failed-login backoff. Never set from the cron. */
  force?: boolean;
}

/** One authenticated call, re-authenticating once if the session has expired. */
async function call<T>(
  config: GeotabConfig,
  store: GeotabSessionStore,
  method: string,
  params: Record<string, unknown>,
  options: CallOptions = {},
): Promise<T> {
  const attempt = async (session: LiveSession) =>
    rpc<T>(session.server, method, {
      ...params,
      credentials: {
        database: config.database,
        userName: config.username,
        sessionId: session.sessionId,
      },
    });

  const session = await getSession(config, store, options.force ?? false);
  try {
    return await attempt(session);
  } catch (e) {
    // An expired or revoked session comes back as InvalidUserException. One
    // fresh login, one retry — if *that* login is rejected, authenticate()
    // arms the backoff and throws.
    if (!(e instanceof GeotabError) || e.type !== "InvalidUserException") throw e;
    l1 = null;
    return attempt(await authenticate(config, store));
  }
}

/* --- devices ---------------------------------------------------------------- */

export interface GeotabDevice {
  /** Geotab's opaque device id (`b1A`). Stored as `trucks.gps_device_id`. */
  id: string;
  name: string | null;
  /** The GO device serial. Stored as `trucks.gps_esn` — the fallback key. */
  serialNumber: string | null;
  licensePlate: string | null;
  vin: string | null;
  /** The untouched record, so the mapping can be checked against real data. */
  raw: Record<string, unknown>;
}

const text = (v: unknown): string | null =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : null;

/** An asset with no tracker fitted carries this placeholder serial. */
const UNTRACKED_SERIAL = "000-000-0000";

export interface DeviceFetchResult {
  devices: GeotabDevice[];
  /** Archived in MyGeotab (`activeTo` in the past). Left out. */
  inactive: number;
  /** No tracker fitted, so there will never be a position. Left out. */
  untracked: number;
  sample: Record<string, unknown> | null;
}

export async function fetchDevices(
  config: GeotabConfig,
  store: GeotabSessionStore,
  options: CallOptions = {},
): Promise<DeviceFetchResult> {
  const rows = await call<unknown[]>(
    config,
    store,
    "Get",
    { typeName: "Device" },
    options,
  );

  const records = (Array.isArray(rows) ? rows : []).filter(
    (r): r is Record<string, unknown> => typeof r === "object" && r !== null,
  );

  const now = Date.now();
  const devices: GeotabDevice[] = [];
  let inactive = 0;
  let untracked = 0;

  for (const row of records) {
    const id = text(row.id);
    if (!id) continue;

    const activeTo = text(row.activeTo);
    if (activeTo && new Date(activeTo).getTime() < now) {
      inactive += 1;
      continue;
    }

    const serialNumber = text(row.serialNumber);
    if (!serialNumber || serialNumber === UNTRACKED_SERIAL) {
      untracked += 1;
      continue;
    }

    devices.push({
      id,
      name: text(row.name),
      serialNumber,
      licensePlate: text(row.licensePlate),
      vin: text(row.vehicleIdentificationNumber),
      raw: row,
    });
  }

  return { devices, inactive, untracked, sample: records[0] ?? null };
}

/* --- positions -------------------------------------------------------------- */

/** One device's current position, validated. */
export interface GeotabFix {
  deviceId: string;
  lat: number;
  lng: number;
  /** When the device recorded it — not when we asked. */
  recordedAt: string;
  speedKmph: number | null;
  bearingDegrees: number | null;
  /** False when the device has gone quiet; its position is then just old. */
  isCommunicating: boolean;
  isDriving: boolean;
}

export type NormaliseResult =
  | { ok: true; fix: GeotabFix }
  | { ok: false; reason: string; deviceId: string | null };

const finite = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** A device clock this far ahead is wrong, and would outrank every real fix. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Validates one `DeviceStatusInfo` row.
 *
 * Rejects rather than coerces. `0,0` is what a device reports before its first
 * fix, and a timestamp that will not parse must never become "now" — that is
 * how a stale position starts looking live.
 */
export function normaliseStatus(row: unknown, now: Date): NormaliseResult {
  const r = (typeof row === "object" && row !== null ? row : {}) as Record<
    string,
    unknown
  >;
  const deviceId = text((r.device as Record<string, unknown> | undefined)?.id);
  if (!deviceId) return { ok: false, reason: "no device id", deviceId: null };

  const lat = finite(r.latitude);
  const lng = finite(r.longitude);
  if (lat === null || lng === null) {
    return { ok: false, reason: "missing or non-numeric coordinates", deviceId };
  }
  if (lat === 0 && lng === 0) {
    return { ok: false, reason: "0,0 — device has no fix yet", deviceId };
  }
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { ok: false, reason: "coordinates out of range", deviceId };
  }

  const at = new Date(text(r.dateTime) ?? "");
  if (Number.isNaN(at.getTime())) {
    return { ok: false, reason: "missing or unparseable dateTime", deviceId };
  }
  if (at.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS) {
    return { ok: false, reason: "dateTime is in the future", deviceId };
  }

  return {
    ok: true,
    fix: {
      deviceId,
      lat,
      lng,
      recordedAt: at.toISOString(),
      speedKmph: finite(r.speed),
      bearingDegrees: finite(r.bearing),
      isCommunicating: r.isDeviceCommunicating === true,
      isDriving: r.isDriving === true,
    },
  };
}

/**
 * The whole fleet's current positions in **one** call — the reason polling is
 * workable here. Geotab allows 900 of these a minute; the cron makes one.
 */
export async function fetchDeviceStatus(
  config: GeotabConfig,
  store: GeotabSessionStore,
  options: CallOptions = {},
): Promise<unknown[]> {
  const rows = await call<unknown[]>(
    config,
    store,
    "Get",
    { typeName: "DeviceStatusInfo" },
    options,
  );
  return Array.isArray(rows) ? rows : [];
}

/**
 * Street addresses for a batch of positions, one call.
 *
 * **Best-effort.** A position never waits on its address: any failure returns
 * nulls, and the caller writes null rather than leaving an old address next to
 * a new coordinate.
 */
export async function reverseGeocode(
  config: GeotabConfig,
  store: GeotabSessionStore,
  points: { lat: number; lng: number }[],
): Promise<(string | null)[]> {
  const none = points.map(() => null);
  if (points.length === 0) return none;
  try {
    const rows = await call<unknown[]>(config, store, "GetAddresses", {
      // Geotab coordinates are x = longitude, y = latitude.
      coordinates: points.map((p) => ({ x: p.lng, y: p.lat })),
    });
    if (!Array.isArray(rows) || rows.length !== points.length) return none;
    return rows.map((row) =>
      text((row as Record<string, unknown> | null)?.formattedAddress),
    );
  } catch {
    return none;
  }
}

/* --- drivers and tachograph ------------------------------------------------- */

export interface GeotabDriver {
  /** MyGeotab user id. Stored as `drivers.geotab_user_id`. */
  id: string;
  /** "First Last", falling back to the login name. */
  fullName: string;
  /** Serial of the driver's `Tachograph` key — the card number. */
  tachographCard: string | null;
}

export interface DriverFetchResult {
  drivers: GeotabDriver[];
  /** Archived in MyGeotab (`activeTo` in the past). Left out. */
  inactive: number;
}

/**
 * Users flagged as drivers. Only the fields we map are kept — a MyGeotab user
 * record also carries phone numbers, addresses and preferences we have no use
 * for, and nothing here returns the raw record.
 */
export async function fetchDrivers(
  config: GeotabConfig,
  store: GeotabSessionStore,
  options: CallOptions = {},
): Promise<DriverFetchResult> {
  const rows = await call<unknown[]>(
    config,
    store,
    "Get",
    { typeName: "User", search: { isDriver: true } },
    options,
  );

  const now = Date.now();
  const drivers: GeotabDriver[] = [];
  let inactive = 0;

  for (const raw of Array.isArray(rows) ? rows : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const id = text(row.id);
    if (!id) continue;

    const activeTo = text(row.activeTo);
    if (activeTo && new Date(activeTo).getTime() < now) {
      inactive += 1;
      continue;
    }

    const keys = Array.isArray(row.keys) ? row.keys : [];
    const card = keys
      .map((k) => k as Record<string, unknown> | null)
      .find((k) => k?.driverKeyType === "Tachograph");

    const fullName =
      [text(row.firstName), text(row.lastName)].filter(Boolean).join(" ") ||
      text(row.name) ||
      id;

    drivers.push({ id, fullName, tachographCard: text(card?.serialNumber) });
  }

  return { drivers, inactive };
}

/**
 * Every driver's Reg. 561/2006 driving-time status in one call.
 *
 * The search is not optional: called without one, Geotab answers with a bare
 * `GenericException` ("An undefined exception has occurred"). Limited to 60
 * calls a minute; the cron makes one.
 */
export async function fetchDrivingTimeStatus(
  config: GeotabConfig,
  store: GeotabSessionStore,
  options: CallOptions = {},
): Promise<unknown[]> {
  const rows = await call<unknown[]>(
    config,
    store,
    "Get",
    {
      typeName: "TachographDrivingTimeStatus",
      search: { userSearch: { isDriver: true } },
    },
    options,
  );
  return Array.isArray(rows) ? rows : [];
}

/* --- connection test -------------------------------------------------------- */

export interface GeotabConnectionCheck {
  ok: boolean;
  message: string;
}

/** Free and read-only: logs in (or reuses the session) and counts devices. */
export async function verifyGeotabConnection(
  config: GeotabConfig,
  store: GeotabSessionStore,
): Promise<GeotabConnectionCheck> {
  try {
    const { devices, inactive, untracked } = await fetchDevices(config, store, {
      force: true,
    });
    const extras = [
      inactive > 0 ? `${inactive} archived` : null,
      untracked > 0 ? `${untracked} with no tracker` : null,
    ].filter(Boolean);
    return {
      ok: true,
      message: `Signed in to database ${config.database} as ${config.username} — ${devices.length} tracked vehicle${devices.length === 1 ? "" : "s"}${extras.length > 0 ? ` (${extras.join(", ")} left out)` : ""}.`,
    };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}
