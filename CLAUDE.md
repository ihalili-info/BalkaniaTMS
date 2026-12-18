# Balkania TMS

Smart logistics dispatch platform: syncs orders from a CRM, tracks trucks via
GPS/telematics, geofences delivery stops, and sends automated WhatsApp
customer alerts over Meta's WhatsApp Business Cloud API (WhatsApp is the only
messaging channel).

**The operation is Ireland-based** — the depot is Sanguine House, Huntstown
Business Park, Cappagh Road, Dublin 11 (D11 T9TF), set in
`lib/geo/reference.ts` — running domestic work plus cross-border into Northern
Ireland, Great Britain and
mainland Europe, and expanding further into the EU and UK. Nothing hard-codes
Ireland: country is a column and a row in `web/src/lib/regions.ts`.

The product name is **Balkania TMS** (previously "LogiTrack" — that name is
retired; don't reintroduce it).

Read [Project BalkaniaTMS.md](Project%20BalkaniaTMS.md) first — it's the full
architecture doc: tech stack, workflow diagram, module responsibilities, and
the canonical DB schema. Treat it as the source of truth for schema changes;
keep it and `supabase/migrations/` in sync.

## Structure

- `Project BalkaniaTMS.md` — architecture doc (source of truth for schema/design decisions)
- `supabase/bootstrap_profiles.sql` — idempotent profile backfill + first-admin bootstrap
- `supabase/diagnose_admin.sql` — prints a plain-English diagnosis per auth user
- `supabase/repair_null_island.sql` — lists orders stored at `0, 0`, clears the point on
  pending off-load ones so they re-geocode, and drops `0, 0` cache rows. Intake now refuses
  supplied coordinates outside the delivery country (`suppliedPointProblem` in `regions.ts`)
- `supabase/migrations/`
  - `0001_init.sql` — DB schema (PostGIS: trucks, orders, loads, load_items, notifications)
  - `0002_truck_details.sql` — dispatcher-owned truck columns (capacity, `features TEXT[]`,
    `availability`), and renames `trucks.updated_at` → `location_updated_at`
  - `0003_eu_compliance.sql` — `drivers` table with tachograph cards and Reg. 561/2006
    duty counters; `loads.driver_id`/`cmr_number`; order `delivery_country`,
    `delivery_postcode` and `notifications_opt_out`; truck gross weight, height,
    length, Euro class and ADR classes
  - `0004_auth_roles.sql` — `profiles` (role), `integration_settings`, and **RLS on
    every table**. This is where access control actually lives.
  - `0005_driver_messaging.sql` — `driver_messages`: dispatcher → driver WhatsApp
    (navigation links). Drivers only, never customers.
  - `0006_fleetmatics_gps.sql` — `trucks.gps_sequence_id` and `last_known_address`,
    added for the retired Verizon Reveal feed. `last_known_address` is still
    written (by the Geotab poll); `gps_sequence_id` is unused and written NULL
  - `0013_truck_gps_esn.sql` — `trucks.gps_esn`: now the Geotab GO device
    **serial number**, the poll's fallback join key. Also widens `trucks_geo`.
  - `0024_geotab_gps.sql` — the move to Geotab. `telematics_sessions` (the
    14-day MyGeotab session; RLS on with **no policy**, so service-role only —
    it is a credential) and `gps_poll_runs` (one row per poll, cron or manual;
    the only evidence the feed is running; pruned to 14 days).
    `gps_webhook_deliveries` (0009/0010) is no longer written and is left for
    a deliberate `DROP` — failed Reveal payloads in it can carry a driver name.
  - `0011_driver_vehicle.sql` — `drivers.assigned_truck_id` / `assigned_at`: the
    truck a driver normally runs. Deliberately **not** unique — double-shifting
    one tractor is normal — and stamped by a trigger so an unrelated edit does
    not make the pairing look freshly set
  - `0007_sent_channels.sql` — widened `driver_messages.channel` to include RCS
    (superseded by 0023)
  - `0008_production_reads.sql` — `orders.promised_at`, the `*_geo` views that
    expose lat/lng, and the analytics RPCs
  - `0012_geocode_cache.sql` — `geocode_cache`: resolved delivery locations
    reused across imports, keyed on Eircode (IE) or postcode + address line.
    `manual` fixes outrank and are never overwritten by an automatic geocode
    (`upsert_geocode_cache` enforces it). `geocode_cache_geo` exposes lat/lng.
  - `0014_stop_visits.sql` — `stop_visits`: one row per period a truck sat
    inside a stop's arrival ring. Written by the GPS poll
    (`lib/telematics/geofence.ts`); closing one after enough dwell auto-stamps
    `load_items.delivered_at`. Partial unique index keeps at most one open
    visit per stop.
  - `0015_crm_webhook_log.sql` — `crm_webhook_deliveries`: append-only
    diagnostic log of every CRM ingestion push to `/api/webhooks/crm`
    (`action`, `outcome`, `reason`, and the raw `payload` on failure only).
    Same shape and retention posture as the old `gps_webhook_deliveries` (0009).
  - `0016_order_vehicle.sql` — `orders.crm_vehicle`: the vehicle the source
    CRM assigned to an order, free text, reference only. Distinct from
    `loads.truck_id` (the TMS's own plan). Surfaced through `orders_geo` and
    the Orders Queue "Vehicle" column; populated by the CRM bridge.
  - `0017_advisor_fixes.sql` — Security Advisor clean-up: pins
    `stamp_driver_assignment`'s `search_path`, and takes `handle_new_user` /
    `current_role_name` / `is_admin` off the anon REST surface (`is_admin` +
    `current_role_name` stay granted to `authenticated` — the RLS policies
    call them). The `rls_policy_always_true` and PostGIS-in-`public` findings
    are assessed-and-left; see the file's footer and "Security Advisor" below.
  - `0018_order_city.sql` — `orders.delivery_city`: delivery town/city, free
    text from the CRM (never inferred from the address). Surfaced through
    `orders_geo`, and `analytics_by_city()` — the same shape as
    `analytics_destinations` one level finer, case/whitespace-folded, NULL →
    "Unknown". Drives the "Destinations by city" card on Analytics.
  - `0019_analytics_by_driver.sql` — `analytics_by_driver()` RPC only (no
    schema change): per-driver runs (distinct completed loads), drops
    (delivered stops), on-time and last-active over the window, from
    `loads.driver_id`. Loads with no driver collapse to one "Unassigned" row.
    Drives the "Drivers" card on Analytics.
  - `0020_routed_eta_cache.sql` — `routed_eta_cache`: traffic-aware routed
    legs (truck -> its next stop), keyed `(truck_id, load_item_id)`. The truck
    is in the key, which also keeps it correct now that a leg is routed against
    that vehicle's own dimensions.
    Pure cache, safe to truncate; freshness is the reader's call against
    `ROUTED_ETA_TTL_MS`. Exists because the previous throttle was a `Map` in
    one serverless instance's memory, which on Vercel is close to no throttle
    at all — see "Routing & ETA" below.
  - `0022_vehicle_type.sql` — `trucks.vehicle_type` (`truck` | `van`, NOT NULL
    default `truck`, CHECK). Dispatcher-owned; the Geotab sync never writes it.
    A van with no dimensions recorded routes on van defaults (3.5 t / 2.8 m /
    6 m, `DEFAULT_VAN_VEHICLE`) instead of the 44 t artic. Exposed via
    `trucks_geo`; labels and icons in `lib/vehicle-types.ts`.
  - `0025_geotab_tachograph.sql` — `drivers.geotab_user_id` (the tachograph
    poll's join key), `driving_seconds_fortnight` (Art. 6(3) 90 h) and
    `daily_driving_limit_seconds` (today's 9 h / 10 h ceiling), plus
    `tacho_poll_runs` — same posture as `gps_poll_runs`, counts only.
  - `0026_archive_fleet.sql` — `trucks.archived_at` / `drivers.archived_at`
    (also appended to `trucks_geo`). See "Archiving trucks and drivers".
  - `0027_advisor_perf.sql` — Performance Advisor only, no behaviour change:
    indexes on the hot unindexed FKs (`load_items.load_id` / `order_id`,
    `loads.truck_id`, `stop_visits.truck_id`, `routed_eta_cache.load_item_id`)
    and `auth.uid()` wrapped in `(SELECT …)` in the profiles / driver_messages
    policies (same predicates, `role` still pinned).
  - `0028_lock_spatial_ref_sys.sql` — trigger refusing `anon` /
    `authenticated` writes to PostGIS's `spatial_ref_sys`. See "Security
    Advisor stance".
  - `0029_preferred_routes.sql` — `delivery_routes` (named runs: name, area,
    code, `vehicle_type` truck/van/either, days, notes) and `route_customers`
    (customer → run, plus door, parking, delivery window, pallet, cage, value,
    van/truck, frequency, notes). RLS authenticated `USING (true)`, same
    posture as the other operational tables. See "Preferred routes".
  - `0021_route_leg_cache.sql` — `route_leg_cache`: the *other* half of the
    same mistake. The auto-planner's matrix legs were held only in a
    module-level object in one browser tab, so a refresh re-bought the lot and
    opening the dialog on a 60-order selection cost ~650 matrix elements.
    Keyed `(from_key, to_key, profile)` on `coordKey()` strings.
    **No TTL** — unlike `routed_eta_cache`, these are traffic-unaware
    free-flow figures between fixed coordinates, a property of the road
    network rather than of the moment. `profile` is load-bearing: a bounded
    request carries real vehicle dimensions and a `world` one does not, so the
    two must never be interchanged.
- `web/` — Next.js 16 (App Router, TypeScript, Tailwind v4) admin panel. See
  [web/README.md](web/README.md) for its layout and conventions.
  - `src/app/globals.css` — the entire design system as Tailwind v4 `@theme` tokens
  - `src/components/app-shell.tsx` — dark navigation rail + light topbar, wraps all dashboard routes
  - `src/components/ui/index.tsx` — Card, Button, Badge, StatTile, Table, Progress, EmptyState
  - `src/components/charts.tsx` — dependency-free SVG charts
  - `src/app/(dashboard)/` — the 8 nav sections: `active-loads`, `orders-queue`, `live-fleet-map`, `orders-map` (every geocoded order, green = delivered, red = not; filterable by received day), `fleet` (Trucks / Drivers tabs), `analytics`, `crm-errors`, `integration-settings`
  - `src/lib/data/crm-errors.ts` — reader behind the CRM Errors page (Insight, both roles): orders the CRM pushed that were refused and are **still not in `orders`** (latest reason per ref, translated by `describeRejection`), cancellations that need doing by hand because the order is on a load, and pending orders with no coordinates. Reads `crm_webhook_deliveries` through RLS and **never selects `payload`** (customer PII). Connector health (token, URL, body shape) stays on the admin-only CRM feed card.
  - `src/lib/auth/roles.ts` — roles + the module registry. **Add a module or change
    who can see one here, nowhere else.**
  - `src/lib/auth/session.ts` — `getCurrentUser()`; the single seam for Supabase Auth
  - `src/lib/auth/guard.ts` — `requireAccess()` for server-side page checks
  - `src/proxy.ts` — route guard (Next 16 renamed `middleware` → `proxy`)
  - `src/lib/telematics/geotab.ts` — MyGeotab JSON-RPC client: session reuse,
    failed-login backoff, devices, positions, reverse geocode (server-only)
  - `src/lib/telematics/geotab-poll.ts` — `pollGeotabPositions()`: the one path
    that writes a truck's position, shared by the cron and "Sync GPS"
  - `src/app/api/cron/gps/route.ts` — the per-minute poll (Vercel Cron, Bearer
    `CRON_SECRET`)
  - `src/lib/navigation-links.ts` — Waze / Google Maps / Apple Maps deep links + HGV caveats
  - `src/lib/driver-messaging.ts` — driver WhatsApp message composition
  - `src/lib/csv.ts` — RFC 4180 CSV reader/writer (quotes, BOM, CRLF, delimiter detection)
  - `src/lib/orders-import.ts` — CSV column schema, auto-mapping and row validation
  - `src/lib/regions.ts` — country registry: dial prefixes, postcode shapes, weight/height
    limits, customs regime derivation. **Add a country here, not in a component.**
  - `src/lib/driver-hours.ts` — Reg. (EC) 561/2006 driving time and rest, as pure functions
  - `src/lib/fleet-status.ts` — duty/signal derivation (pure, survives the move to Supabase)
  - `src/lib/truck-features.ts` — equipment tag catalogue (labels + icons)
  - `src/lib/data/` — the real read layer (`fleet.ts`, `analytics.ts`) and `mutations.ts`
  - `src/lib/fleet-selectors.ts` — pure selectors, safe for client components
  - `src/lib/geo/reference.ts` — depot + map landmarks (reference data, not fixtures)
  - `src/lib/routing/here.ts` — HERE Routing v8 client (road distance/time on
    `transportMode=truck`, live-traffic single leg); falls back to great-circle
    on any failure
  - `src/lib/routing/vehicle.ts` — a `Truck` as HERE vehicle params (pure);
    also `DEFAULT_FLEET_VEHICLE`, used when no truck is assigned yet, and
    `vehicleProfileKey()` for the leg cache
  - `src/lib/routing/leg-cache.ts` — read/write for `route_leg_cache` (0021),
    the shared store of the auto-planner's matrix legs. Best-effort in both
    directions: a miss costs a HERE call, a failed write costs the next plan
    one
  - `src/lib/integrations/` — connector catalogue, config store, messaging policy
  - `src/lib/types.ts` — row types mirroring the migration
  - `src/lib/supabase/` — `client.ts` (browser), `server.ts` (RSC/route handlers, cookie-based), `service.ts` (service-role, server-only, bypasses RLS — for webhooks/cron)
  - `.env.example` — required env vars (Supabase, WhatsApp, geocoding, GPS provider); copy to `.env.local` and fill in

## Design system

Light working canvas, dark navigation rail. Everything is a token in
`globals.css` under `@theme` — surfaces, ink, rail, brand, status triplets,
type scale, radii, shadows, and the chart palette. Components consume them as
utilities (`bg-surface`, `text-heading`, `border-hairline`); a raw hex or an
arbitrary `text-[13px]` in a component is a bug.

The chart palette (`--color-viz-1..3`) passed the dataviz validator against the
light surface (lightness band, chroma floor, CVD separation, contrast). Re-run
that validator before changing any of those three values.

## Status

**Live at tms.balkania.ie.** Supabase Auth is wired, every page reads real
data, and there are no fixtures anywhere — `lib/demo/` is deleted and the demo
role switcher is gone. An unconfigured deployment now **throws** rather than
falling back to a demo user; a silent fallback is how an app ends up
authenticating nobody.

**Reads:** `lib/data/fleet.ts` and `lib/data/analytics.ts`. Coordinates come
from the `trucks_geo` / `orders_geo` views, because PostgREST serialises
GEOGRAPHY as WKB hex. Those views are `security_invoker = true` — without it a
view runs with its owner's rights and silently bypasses RLS.

**Writes:** `lib/data/mutations.ts`. Truck edits, CSV import and address fixes
persist. Each action re-checks the session (a server action is a public HTTP
endpoint) and truck updates go through a **field allow-list**, so a crafted
call cannot touch `current_location` or `location_updated_at` — the ownership
split 0002 exists to protect.

**Not done:** no customs provider, no basemap. Creating
trucks, drivers and loads from the UI is not built — the Fleet page edits
existing rows but "Add truck" does nothing yet, so trucks arrive through
**Sync from Geotab** (or Supabase).

**CRM ingestion is built.** `POST /api/webhooks/crm`
(`app/api/webhooks/crm/route.ts`), Bearer auth on `CRM_WEBHOOK_SECRET`, fed by
a standalone CRM connector service. The contract is `lib/crm/payload.ts` — a
pure module that mirrors `orders-import.ts` field for field. New refs insert;
an existing ref updates **only while pending** (on a load ⇒ reported, not
applied); `cancelled:true` removes a pending order (same rule as
`deleteOrders`). Geocoding is supplied-coords → cache → HERE (budgeted per
request), otherwise the order queues like a failed CSV row. `crm-feed.ts` +
the CRM feed card on Integration Settings read `crm_webhook_deliveries`.

**Empty by design.** The database has no trucks, drivers or loads. Every screen
has an empty state; nothing is estimated or back-filled.

## A position is not a running feed

**A successful "Sync GPS" proves the Geotab login and the device matching work
and says nothing about whether the cron is firing.** The button and the cron
run the same code (`pollGeotabPositions`), but a fleet can show fresh-looking
coordinates that are only ever as new as the last time somebody pressed the
button. `gps_poll_runs` is the only evidence the scheduled poll is running —
and only its `trigger = 'cron'` rows count. `RealtimeStatus` on the Live Fleet
Map and the GPS feed card on Integrations both read it and nothing else, and
ask for the latest cron run separately so a burst of manual syncs cannot hide
a dead cron.

## GPS provider — Geotab (MyGeotab)

The fleet's telematics provider since November 2026 (it replaced Verizon
Connect Reveal; that client, its SNS webhook and `/api/webhooks/gps` are
deleted — don't reintroduce them). JSON-RPC at `https://<server>/apiv1`,
client in `lib/telematics/geotab.ts`, plain `fetch`, no SDK.

**There is no push feed. Positions are polled**, and polling is workable here
for the reason it was not with Reveal: `Get DeviceStatusInfo` returns the
**whole fleet in one call** (limit 900/min; the cron makes one). Vercel Cron
hits `GET /api/cron/gps` every minute (`web/vercel.json`), authenticated by
`Authorization: Bearer CRON_SECRET` — Vercel adds the header itself; unset
means refuse. `/api/cron` is in `PUBLIC_PATHS` in `proxy.ts` for the same
reason `/api/webhooks` is. A per-minute schedule needs Vercel Pro.

Auth is a MyGeotab **user**, not an API key — `GEOTAB_DATABASE`,
`GEOTAB_USERNAME`, `GEOTAB_PASSWORD` (`GEOTAB_SERVER` optional, default
`my.geotab.com`). Three behaviours shape the client:

- **The session lasts 14 days and must be reused.** `Authenticate` is limited
  to 10 calls a minute and a user to 100 sessions, so a function that logged
  in on every cold start would hit both. The session id lives in
  `telematics_sessions` (0024), shared by every instance, with a module-level
  copy as an L1. The table has RLS on and **no policy**: a session id is a
  credential and must stay service-role only. This is why the poll and the
  sync use `createServiceClient()` after checking the user themselves.
- **A rejected login is remembered for 15 minutes** (`AUTH_BACKOFF_MS`). A
  cron retrying a wrong password every minute is a brute-force attempt from
  Geotab's side and gets the account locked. Only `InvalidUserException` arms
  it — a timeout is worth retrying. The backoff is keyed on a fingerprint of
  the config, so changing the env vars clears it, and `force: true` (Test
  connections, Sync from Geotab — a human pressed something) skips it. **Never
  pass `force` from the cron.**
- **`path` names the real server.** `Authenticate` answers `ThisServer` or the
  host the database lives on; later calls go there. An expired session comes
  back as `InvalidUserException` on an ordinary call — `call()` logs in once
  and retries once.

A password change in MyGeotab kills every session. Use a dedicated service
account (View Only, on the whole company group — a sub-group user only sees
that group's vehicles), not a person's login.

**Matching a position to a truck: device id, then serial.**
`trucks.gps_device_id` holds Geotab's opaque **device id** (`b1A`);
`trucks.gps_esn` holds the GO device **serial number**, tried when the id
matches nothing. A Geotab vehicle that matches neither is reported on the feed
card, not an error. Archived devices (`activeTo` in the past) and assets with
no tracker (serial `000-000-0000`) are ignored everywhere.

**Fleet sync.** `Sync from Geotab` on the Fleet page (`lib/telematics/sync.ts`)
pulls `Get Device` and always previews before writing. Rules that make it
safe to re-run:

- it **never deletes** — a vehicle gone from MyGeotab may carry load history,
  so it is reported, not acted on;
- it **adopts before it creates**: a truck that predates Geotab (its
  `gps_device_id` still a Reveal Vehicle Number) is matched on serial, then on
  plate/name, and **relinked** — re-keyed to the Geotab id — rather than
  duplicated, so its loads stay on one row. Exact id matches are resolved
  first so a fuzzy match cannot steal a truck. The preview flags every relink
  for a human to check: a wrong pairing puts another vehicle's position on
  the truck;
- it only writes what Geotab owns — plate (only when Geotab actually holds
  one), label, device id, serial. Capacity, equipment, dimensions, make/model
  and availability are dispatcher-owned and survive untouched.

**Writes are ordered by the device's own timestamp.** There is no sequence id;
a position is written only when `dateTime` is later than
`location_updated_at`. One exception that matters: **a truck with no position
takes whatever Geotab has, however old** — `location_updated_at` is NOT NULL
and starts at row creation, so comparing against it would refuse a parked
truck's only fix forever. Rows that fail validation — `0,0`, out of range,
unparseable or future `dateTime` — are rejected rather than coerced; a
timestamp that will not parse must never become "now". (The old transposition
guard is gone with the feed it existed for: Geotab's status row carries no
country to anchor it on.)

**`last_known_address` is a second, best-effort call** (`GetAddresses`, one
batch for the trucks that moved). If it fails the address is written **NULL**,
never left stale beside a new coordinate.

**A parked tracker goes quiet, and the geofence has to be told.** A GO device
with the ignition off stops logging, so a truck sitting at a drop produces
"no newer position" poll after poll. Left alone, its `stop_visits` row would
show a dwell of zero and never auto-deliver. So for a truck on an active load
whose position is unchanged **and whose device `isDeviceCommunicating`**, the
poll calls `evaluateGeofence()` with the *poll time* — "still there as of
now". A silent device proves nothing and does not extend a visit. Because
positions are sampled once a minute, a stop shorter than about two minutes can
be missed entirely.

**Driver hours come from Geotab's tachograph data — not from positions.**
The GO devices are wired to the digital tachographs, and
`Get TachographDrivingTimeStatus` returns each driver's Reg. 561/2006 counters
as the tachograph recorded them. Position is still not duty: never derive the
counters from `DeviceStatusInfo`. See "Tachograph feed" below.

## Tachograph feed — Geotab (migration 0025)

`pollGeotabTachograph()` (`lib/telematics/tacho-poll.ts`) runs in the same
cron minute as the position poll, on the same session, and writes the duty
snapshot on `drivers`. It is logged to **`tacho_poll_runs`**, not
`gps_poll_runs`, and **never changes the cron's status code** — a lapsed
tachograph licence must not turn the GPS feed red.

- **The search is mandatory.** `Get TachographDrivingTimeStatus` with no
  search returns a bare `GenericException`; the client sends
  `userSearch: {isDriver: true}`. A `GenericException` from this call is
  reported as "no Tachograph solution / clearance", which is what it has
  meant in practice.
- **Matching is by `drivers.geotab_user_id` only.** "Sync from Geotab" on the
  Drivers tab (`lib/telematics/driver-sync.ts`) links Geotab drivers to rows,
  previewed first: exact user id, then **tachograph card** (`sameCard()` —
  folded, tolerating a 1–3 letter nation prefix, nothing looser), then
  **name** (flagged in the preview). Same rules as the vehicle sync: adopt
  before create, never delete. Geotab owns the user id and the card number;
  the name is taken on create only.
- **Mapping lives in `lib/telematics/tacho.ts`** (pure). `continuousDrivingTime`
  → `driving_seconds_since_break`, `dailyDrivingTime` → `_today`,
  `cumulatedWeeklyDrivingTime` → `_this_week`, `cumulatedBiweeklyDrivingTime`
  → `driving_seconds_fortnight`, `dailyDrivingTimeLimit` (9 h / 10 h only) →
  `daily_driving_limit_seconds`, which `dailyLimitFor()` prefers over the
  extension count. Missing counters **reject** the row; they are never written
  as 0 (zero reads as "fully rested").
- **`activityStatus` values are unverified.** On 2026-11-12 both drivers were
  off shift and it read `Unknown`. `dutyStatusFrom()` matches word stems and
  falls back to `off_duty`; check it once a driver is on the road.
  `dailyDrivingLongDayCount` → `extended_days_this_week` is likewise
  documented-name-only.
- `duty_synced_at` is when **we** read it; Geotab's status has no timestamp.
- `TachographDataFile` (the raw `.DDD` downloads) was empty — the legal
  archive is not in Geotab, and nothing here pretends to be it.

## Messaging: who may be sent what

**Customers receive exactly three messages, all automated** — dispatch
confirmation, proximity alert, delivery complete. They are fired by the geofence
engine, one row per type per stop in `notifications`, guarded by
`UNIQUE (load_item_id, type)` and by `orders.notifications_opt_out`.

**There is no dispatcher-initiated customer message, and adding one is a
deliberate decision, not a convenience.** No tracking-link message, no public
tracking page — a public tracking URL is a standing exposure of someone's
delivery address, and the three automated alerts already tell the customer what
they need.

**Drivers are a separate channel.** A dispatcher can send a driver their route
as navigation deep links, recorded in `driver_messages` with `sent_by` for
accountability. A driver is staff being given a job, not a marketing recipient,
so the ePrivacy opt-out rules governing `notifications` do not apply — but the
phone number is still personal data and the retention window still applies.

## Navigation handoff

`lib/navigation-links.ts` builds deep links for Waze, Google Maps and Apple
Maps. The three are **not** equivalent and the UI must not imply they are:

- **Google Maps** is the only one with a documented multi-stop URL
  (`waypoints=`, **nine** intermediate stops max — ten stops per link, and
  only three on a mobile browser). This is a hard limit of the URL scheme, not
  something an API key raises (Maps URLs take none); the Routes API's larger
  waypoint limit is a different thing entirely. `navigationUrl("google", …)`
  takes the first ten stops **in delivery order** — an earlier version kept the
  first nine and jumped the destination to the *last* stop, dropping everything
  between. A route longer than ten stops goes out in parts: the driver runs
  these ten, they are marked delivered (geofence or by hand), and "Send route"
  again produces a link for what remains. The dialog and the message preview
  both say "stops 1–10 of N" when truncated rather than "all N".
- **Waze** and **Apple Maps** take one destination. They get the *next* stop,
  never the last — a driver navigating straight to the final drop would skip
  everything in between. Each link is labelled with how many stops it covers.
- **All three route cars, not HGVs.** None of them knows a 4.62 m trailer
  cannot pass under a 4.0 m bridge, or applies weight and ADR restrictions.
  `truckRoutingWarning()` states this at the point of handoff, checked against
  the load's destination countries. **This did not change when routing moved to
  HERE.** The planner and the live ETA are now genuinely truck-aware
  (`transportMode=truck`), which makes it easy to assume the driver's phone is
  too. It is not: the deep link hands a destination to a consumer navigator and
  nothing else. The warning stays.
- **The sent route starts from the driver, not the truck.** `SendRouteDialog`
  builds the driver's links with **no `origin`**, so their navigation app
  starts from its own live GPS — which is what "start my run" should mean, and
  avoids baking in a `trucks.current_location` fix that may be badly stale if
  the poll is down. A checkbox pins the origin to the truck's last fix
  (with its age shown) for the case where the driver is standing at the truck.
  `navigationUrl()` still only emits `origin`/`saddr` when one is passed; Waze
  has no origin parameter and always uses the device position.

**The navigation link is shortened before it sends.** A multi-stop Google Maps
URL is ~500 characters — an unreadable wall in a chat bubble (the shortener
predates WhatsApp, when the same length fragmented an SMS; that failure is gone,
the readability reason remains). `lib/messaging/shortio.ts` (Short.io,
`POST /links`, raw key in `Authorization` — not Bearer) turns it into a
~25-character link, called from `sendDriverRouteMessage` just before the
WhatsApp call. **Best-effort:** no `SHORTIO_API_KEY` / `SHORTIO_DOMAIN`, a bad
domain, a rate limit or a >4 s response all fall back to the full URL — but the
outcome is **reported**, not silent: `SendDriverRouteResult.link` is
`shortened` / `full_url` / `shorten_failed` (+ `linkNote`), the Send-route
dialog shows whether the shortener is wired up *before* you send and warns if a
send fell back, and Test connections always lists Short.io so a missing env var
is visible. Every route link is shortened (no length threshold);
`allowDuplicates: false` means a resend reuses the existing short link without
spending plan quota. `driver_messages.body` records the link that went out.

## Messaging — WhatsApp (Meta Cloud API)

**WhatsApp is the only messaging channel, and there is no gateway in between.**
Sent (sent.dm) was removed; there is no SMS, no RCS and no channel choice
anywhere — not in the Send-route dialog, not in alert settings. Adding a channel
back is a deliberate decision, and migration 0023 makes the database refuse it
(`driver_messages.channel` CHECK is `whatsapp` only, `NOT VALID` so old
`sms`/`rcs` rows stay readable).

`POST https://graph.facebook.com/{version}/{phone-number-id}/messages`,
`Authorization: Bearer <token>`. Client in `web/src/lib/messaging/whatsapp.ts` —
plain `fetch`, no SDK. Credentials: `WHATSAPP_ACCESS_TOKEN` (a **permanent**
system-user token — the API-setup page's temporary one dies in 24 h),
`WHATSAPP_PHONE_NUMBER_ID` (the sending number's id, not the number), optional
`WHATSAPP_API_VERSION` (default `v22.0`).

Behaviours that matter, and one of them decides whether a send works at all:

- **A business can only open a conversation with an approved template.**
  Free-form `text` is delivered only within 24 hours of the recipient messaging
  *this number*; outside it Meta refuses with error 131047. A driver who has
  never written in is always outside the window, so the driver route must go as
  a **template** — created and approved in WhatsApp Manager (category Utility,
  one body variable `{{1}}` = the link), its **name** entered on Integration
  Settings → WhatsApp (`template_route_link`, plus `template_language`, which
  must match the approved language exactly). With no template set,
  `sendDriverRouteMessage` falls back to free-form text and the dialog says
  plainly that it will only reach a driver inside the window. Seeding a
  template name in `DEFAULT_CONFIG` would be a guess Meta can reject, so it is
  empty on purpose.
- **A template variable cannot contain a newline, a tab or 4+ spaces.** So a
  template carries the *link alone*; with a template, only the first ticked
  navigation app's URL goes out (the preview shows all). Text mode sends the
  whole composed message.
- **No idempotency key.** Nothing retries a send on its own; a double-send is a
  double click. Do not add automatic retry without a way to tell "timed out"
  from "not sent".
- **`200` means accepted, not delivered.** `driver_messages.provider_sid` holds
  the `wamid.…`; `status` is set at send time only. Meta's status/inbound
  webhook (`X-Hub-Signature-256`, HMAC-SHA256 of the raw body with the app
  secret) is **not consumed** — no route exists. Add the route and the verifier
  together if receipts or STOP handling over WhatsApp are wanted.
- **Recipient is digits only, country code first** (`whatsappNumber()`).
  A number with no `+`/`00` prefix is rejected, not guessed at — prefixing the
  wrong country would message a stranger.
- **`GET /{phone-number-id}`** is the free connection test —
  `verifyConnection()`. It also proves the token and the number belong
  together. A test button that sends a real message is not a test.
- Error codes are translated in `explain()` (131047 window, 132001 template
  missing, 131030 not on the test allow-list, 190 token, rate limits); anything
  else shows Meta's own text.

Customer alert templates (`template_dispatch_confirmation`, `template_proximity`,
`template_delivery_complete`) are configurable but unused until the alert engine
exists.

## Order intake

Orders arrive two ways, and they converge on one shape rather than diverging:
the **CRM webhook** (`POST /api/webhooks/crm`, see the CRM ingestion note under
Status) and **CSV import** on the Orders Queue for one-off spreadsheets.
`lib/crm/payload.ts` and `lib/orders-import.ts` deliberately mirror each other
— same required set, same `regions.ts` postcode/country rules, same
flag-never-drop treatment of an address that will not geocode.

- `lib/csv.ts` is a real RFC 4180 parser, not `split(",")`. Irish addresses are
  full of commas (`"Station Road, Blarney, Co. Cork"`), and Excel adds a BOM,
  CRLF endings and — under several European locales — a semicolon delimiter.
  All four are handled, and the delimiter is auto-detected by column-count
  consistency rather than raw frequency.
- `lib/orders-import.ts` owns the column schema, header aliases for
  auto-mapping, and validation. Postcode and country rules come from
  `regions.ts`, so a GB or DE import is checked against *that* country's format.
- The address comes in as **two columns** — `address_line_1` (required) and
  `address_line_2` (optional) — because that is how the CRM holds it. They are
  joined with `", "` into the single `orders.delivery_address` on import; a
  blank line 2 is dropped. A one-column file still works: `delivery address` /
  `address` are aliases of line 1.
- **Errors block a row; warnings do not.** A duplicate reference or unknown
  country is an error. A malformed postcode or a phone without a country code is
  a warning — postal data is messy, and dropping the order is worse than
  importing it with a flag. Bad rows are skipped, never guessed at.
- Imported orders have **no coordinates** unless the file supplies lat/lng or
  the address is a hit in the geocode cache (see that section); otherwise they
  queue for geocoding — the same rule the CRM path must follow: flag, never
  drop.

The CSV import stays now the webhook has landed: a manual path for one-off
spreadsheets is worth having regardless.

## Access control

Two roles: **admin** (every module) and **dispatcher** (every module except
Integrations). Both are values in `profiles.role`; adding a third is a value in
the CHECK plus a `roles: []` entry in the module registry. Nothing else should
branch on a role name.

Enforced in four layers, and **the first one is not security**:

1. **Sidebar filtering** — convenience. It stops people being shown doors they
   cannot open. It is not a control and must never be the only thing.
2. **`src/proxy.ts`** — redirects to `/forbidden` before the page renders. Not
   sufficient alone: the Next docs note a proxy may be CDN-deployed, and a
   careless `matcher` edit silently disables it.
3. **`requireAccess()` in the page** — a server-side re-check. It only ever
   fires when layer 2 failed, which is the point.
4. **RLS policies (migration 0004)** — the real enforcement. A dispatcher
   calling PostgREST straight from the browser gets zero rows from
   `integration_settings`, whatever the UI did.

**Fail closed.** An absent or unrecognised role resolves to `dispatcher`, never
`admin` — matching `DEFAULT 'dispatcher'` on the column and the signup trigger.
A fallback to admin is the kind of line that quietly survives into production.

**Two modes, chosen by config.** With `NEXT_PUBLIC_SUPABASE_URL` set,
`getCurrentUser()` reads a real Supabase session and takes the role from
`profiles` — never from user metadata, which the client can write. Without it,
the app falls back to the demo cookie so the fixture deployment keeps working.
`setDemoRole` refuses outright once Supabase is configured, so the switcher
cannot become an escalation path.

**Bootstrapping the first admin is a migration, not a screen.** Nobody can
promote themselves (`profiles_update_self` pins `role`), so 0004 backfills
profiles for pre-existing `auth.users` and sets `admin@balkania.ie` to `admin`.
The backfill matters: the signup trigger only fires on INSERT, so users created
in the Supabase dashboard *before* the migration would otherwise have no
profile — and no profile means no role means locked out.

Nobody may edit their own `role`: the `profiles_update_self` policy pins it to
the existing value, otherwise every restriction would be voluntary.

**Account page** (`/account`, `app/(dashboard)/account/`) — the only
self-service edits: `profiles.full_name` and the Supabase Auth password.
`lib/auth/account-actions.ts`. Both re-read the session; the name update
relies on `profiles_update_self` (role stays put, so the policy's WITH CHECK
passes) and mirrors the name into auth metadata **best-effort** (that call
failing must not fail the row write). The password change **verifies the
current password first** — on an isolated `persistSession:false` client so the
check does not rotate the user's real session — because `updateUser({ password })`
alone does not, and a stolen session would otherwise reset it silently.
`role`, `email` and `depot` are read-only and stay admin-managed.

**Every auth action catches its own throws.** Supabase's write methods
(`signOut`, `updateUser`, `signInWithPassword`) throw `AuthRetryableFetchError`
on a network blip and GoTrue rate-limits them hard; an uncaught throw from a
Server Action hits the root `error.tsx` and drops the whole screen. So the
account actions return `{ status: "error" }` for the form to render, and
`signOut` uses `scope: "local"` (no network round trip) inside try/catch and
redirects regardless.

The sidebar's role switcher is **demo-only** and disappears with Supabase Auth —
a real user cannot pick their own role. It writes the same cookie every guard
reads, so switching exercises the real path rather than a bypass.

**Security Advisor stance.** The `<table>_authenticated USING (true)` policies
on the operational tables (trucks, drivers, orders, loads, load_items,
stop_visits, geocode_cache) trip the `rls_policy_always_true` lint **by
design** — this is a shared dispatch board for two trusted, admin-provisioned
staff roles, not a multi-tenant app; there is no per-user row ownership to
enforce. The controls that carry weight are on `integration_settings` (admin
only) and `profiles` (own row, `role` pinned). Don't "fix" the always-true
policies without an actual isolation requirement to implement. The
PostGIS-in-`public` family of lints (`extension_in_public`, `spatial_ref_sys`
RLS, `st_estimatedextent`) are dismissed — moving PostGIS out of `public` is
the only real fix and isn't worth it on a live DB. **But `spatial_ref_sys` was
never read-only**, as 0017's footer claims: Supabase grants `anon` full write
on it, and `postgres` is not its owner, so it can neither enable RLS nor
revoke. 0028 blocks those writes with a trigger; the advisory stays red until
Supabase support changes the table. Migration 0017 handled the
genuine ones (`search_path`, anon-reachable DEFINER functions). Enable leaked-
password protection in the Auth dashboard.

## Analytics honesty

On-time rate is measured only against `orders.promised_at`. Orders without a
promised time are **excluded from the denominator**, never counted as on time,
and when nothing in the window carries one the figure renders as `—` with an
explanation rather than a fabricated percentage. `promised_at` arrived in 0008
precisely because the metric had no basis before it.

"Corridors" are gone. The schema records a destination country, not a named
corridor, so the table shows countries — the honest unit. The
"Destinations by city" table (0018) goes one level finer off
`orders.delivery_city`, which the **CRM supplies** — it is never parsed out of
the free-text address. Orders with no city are their own "Unknown" row with a
count and a note, not folded into a neighbour or dropped.

The "Drivers" table (0019, `analytics_by_driver()`) counts **runs** (distinct
loads with a completed drop) and **drops** (delivered stops) per
`loads.driver_id`, plus that driver's on-time rate and last active. A load
with no driver is one "Unassigned" row — the work happened and hiding it would
undercount the fleet. These are throughput figures, **not** a driving-time or
duty record; the tachograph (Reg. 165/2014) remains the only evidence of that,
and nothing here should be presented as compliance.

## Regulatory model

Four regimes are modelled, and each one changes what the UI shows:

**Driving time — Reg. (EC) 561/2006.** 4h30 driving before a 45 min break, 9h a
day (10h at most twice a week), 56h a week. `lib/driver-hours.ts` is the single
implementation; Active Loads shows time-to-break per load and flags a next stop
the driver cannot legally reach. Retained in UK and NI law with the same
numbers, so one implementation covers every country the fleet runs in. **These
counters are a planning aid — the tachograph is the legal record.** Never
present them as evidence of compliance.

**Tachograph — Reg. (EU) 165/2014.** Drivers carry a card number; duty counters
are a snapshot written by the tachograph poll from Geotab's tachograph data
(see "Tachograph feed"), never inferred from GPS positions. Position is not
duty, and only the tachograph download is evidence.

**Customs.** `XI` (Northern Ireland) is a distinct territory from `GB`, not a
synonym — that is the real EORI/VAT prefix, and the Windsor Framework green/red
lanes only exist for NI. `customsRegime()` derives the position from the country
pair; the load card lists the paperwork it implies.

**GDPR / ePrivacy.** Delivery alerts are transactional (Art. 6(1)(b)), so no
prior opt-in — but a STOP reply sets `orders.notifications_opt_out` and must be
honoured permanently. Opted-out customers are excluded **at the query**
(`idx_orders_alertable`), never filtered in the UI. `notifications` rows are
personal data with a retention window.

**Weights & dimensions — Directive 96/53/EC.** `capacity_kg` is payload;
`gross_weight_kg` is the regulated figure. Ireland and the UK allow 4.65 m,
most of the mainland 4.00 m — so a legal Irish trailer can be illegal in France.
`vehicleBreaches()` catches that, and the Fleet cards surface it.

## Preferred routes (route book)

The office plans by **named runs** ("CORK AREA 1", "WATERFORD - WEDNESDAY"),
kept in a spreadsheet (`2026 New Routes.xlsx`) mapping each customer to a run.
Migration 0029 holds it; **Routes** (`/routes`, after Fleet in the nav) edits
it; `lib/preferred-routes.ts` is the pure half (types, spreadsheet mapping,
order matching); `lib/data/routes.ts` the server actions.

- **Import route book** reads the first sheet of an .xlsx **in the browser**
  (`lib/xlsx.ts` — a hand-rolled zip/XML reader, no dependency; the npm
  spreadsheet library is unmaintained there) or a CSV. The run name is the
  *unlabelled column right after "Points Group Name"*, falling back to the
  group name. Vehicle is read from whole words (`\bVAN\b` — "Navan" is a town).
  Re-import matches runs by name and customers by code (then name, only when
  one side has no code), **fills what the sheet fills, never blanks a field,
  never deletes**. An existing run keeps its own vehicle/days/notes.
- **Matching an order to a customer** — orders carry no customer code: folded
  name first (a repeated name is disambiguated by Eircode), then Eircode alone
  **only when every customer at it is on the same run** (two shops in one
  centre share an Eircode). A miss groups by distance; it is never forced onto
  a run.
- **Auto-plan "Group by: Preferred routes"** (default) groups matched orders by
  run (still split by customs regime), sequences each run nearest-neighbour,
  and cuts a run longer than `maxStops` into consecutive pieces. Unmatched
  orders cluster by distance as before; the radius knob applies only to them.
  Groups show the run name and its vehicle; stops show the delivery window.
  The route's vehicle is **shown, not enforced** — truck assignment is still
  longest-run-first. See the open van/truck questions before enforcing it.

## Auto-planning loads

**Auto-plan** in the Orders Queue selection bar: geocode → group by geography →
review → create. `lib/load-planner.ts` is the whole algorithm and it is pure —
no I/O, no clock — so it can be reasoned about and run standalone. The review
step has two views: a **Groups** list and a **Map** — depot → each group's
stops → depot, one colour per group, dropped groups dimmed. With a Maps browser
key the Map is the HERE basemap (`components/plan-here-map.tsx`); without
one it falls back to a dependency-free SVG schematic (`components/plan-map.tsx`).
Either way the connectors are **straight lines** — the geometry the planner
sequenced on, not a routed path.

- **Choosing what goes in.** Whole groups drop via the group checkbox; a single
  drop is pulled with the ✕ on its row. A removed drop goes into an `excluded`
  set (`auto-plan-dialog.tsx`), stays in the queue, and the grouping recomputes
  without it — so removing a far-flung stop can tighten what's left. An
  "Add back" list restores them. `excluded` filters the orders handed to
  `planLoads`; the road matrix key stays keyed on the full selection so
  toggling a drop never re-bills the router.

- **Roads when routing is configured, straight lines otherwise.** With
  `HERE_API_KEY` set, sequencing, `routeMeters` and `routeSeconds` run on
  the HERE truck matrix (ferries included); clustering stays great-circle
  because a cluster centroid is not a real place to route from. Without a key,
  every distance is great-circle — no roads, no drive times, no ferries, two
  drops either side of an estuary look adjacent and are an hour apart. Either
  way it is a **proposal a dispatcher reviews**: the matrix routes a truck, but
  a *generic* one — `DEFAULT_FLEET_VEHICLE`, because grouping happens before
  any vehicle is assigned — so a specific trailer's height is not what was
  planned against. The dialog says so where it would be easiest to forget.
- **Customs splits before geography.** A cluster straddling a customs boundary
  cannot be cut in half afterwards without leaving both halves badly shaped, so
  regimes are separated first. Mixing a GB export with a domestic drop puts two
  paperwork regimes on one truck.
- **Seeded from the furthest drop.** Seeding from the nearest fills the first
  truck with easy local work and strands the remote ones.
- **Nearest-neighbour sequencing**, chosen for being *explicable* rather than
  optimal — a dispatcher can see why each stop follows the last and drag it
  around if they disagree.
- **No capacity check is possible.** `orders` carries no weight or volume, so
  there is nothing to compare `trucks.capacity_kg` against; trucks are assigned
  longest-run-first and the dispatcher confirms. Adding order weight would make
  this real.

## Geocoding

`lib/geocoding/here.ts`, server-only, `HERE_API_KEY` (the same key the router
uses — they are separate services on it, and Test connections checks each).
Separate key from the basemap: this one must stay private and must have **no
domain restriction**, because a server-side call sends no Referer or Origin.

**Precision is the whole game.** A geocoder answers "Ballymount, Dublin" with
the centre of Ballymount and calls it success. Stored, that coordinate clusters
convincingly and sits inside a 5 km geofence, so the proximity alert fires
while the driver is streets away from a customer who was just told they were
close. A wrong coordinate is worse than none, because none is visible.

HERE grades precision across two fields, and `gradeResult()` collapses them
into our own `GeocodePrecision` so nothing downstream carries a provider's
vocabulary:

| HERE result | Grade | Verdict |
| --- | --- | --- |
| `houseNumber` + `houseNumberType` `PA`/`MPA` | `rooftop` | accepted |
| `houseNumber` + `interpolated` | `interpolated` | accepted |
| `street` | `street` | accepted |
| `postalCodePoint` | `postal_point` | accepted **for IE only** |
| `locality`, `administrativeArea`, `addressBlock`, `place`, `intersection` | `area` | **refused** → Fix address |

The Ireland-only exception is the Eircode rule: an Eircode is a single
building, a UK outward code is a district covering thousands of homes. Same
result type, different meaning, so the country decides. The country itself is
checked twice — the `in=countryCode:` filter plus a bounding box — and HERE's
normalised address is shown back, because a match on the wrong Station Road is
only catchable by reading it.

`in=countryCode:` wants ISO alpha-3, so `alpha3ForCountry()` in `regions.ts` is
the inverse of the existing `ALPHA3_TO_CODE`. It is a separate table, not an
inversion, because **`XI` maps to `GBR`**: Northern Ireland is a customs
territory and not a geocoding one.

**Eircode first, for Ireland.** An Eircode is a single building, not a district
like a UK outward code. When an Irish order carries a well-formed one,
`geocodeAddress()` queries the **Eircode alone** before it tries the address
string — that is what turns a rural townland address with no usable street into
a rooftop match. It falls through to the address query if the Eircode misses,
and `GeocodeOutcome.matchedBy` records which produced the point.

## Deleting orders

`deleteOrders` in `lib/data/mutations.ts`, behind the red **Delete** in the
Orders Queue selection bar.

`load_items.order_id` is `ON DELETE CASCADE` and `notifications.load_item_id`
cascades from that, so a plain `DELETE FROM orders` silently takes the stop and
every alert ever sent for it. Only an order that is **pending and on no load**
is deletable; anything else comes back in `blocked` with a reason. The confirm
dialog evaluates the same rule client-side first, so a partial delete is an
outcome the dispatcher has read, not a surprise.

## Loads: editing and deleting

`updateLoad` / `deleteLoad` in `lib/data/mutations.ts`, surfaced by the `⋯`
menu on each load card.

- A **delivered** stop can never be removed or reordered out of existence — it
  records something that happened.
- **Delete is refused** when any stop is delivered *or* any `notifications` row
  exists for its stops. `load_items` cascades from `loads` and `notifications`
  cascades from `load_items`, so deleting would destroy the evidence that a
  delivery occurred and that a customer was told about it.
- Removed and deleted orders revert to `pending` and reappear in the Orders
  Queue. The work is never lost, only the plan.

## Archiving trucks and drivers

A truck or driver with any load history **cannot be deleted** (`deleteTruck` /
`deleteDriver`) — the load is what the CMR names and what the job ran in.
**Archive** (migration 0026, `archived_at`) is how one is retired: offered in
the same delete dialog, undone from the "Archived" list under each Fleet tab.

- **Two readers.** `getTrucks()` / `getDrivers()` return what is in service —
  every picker, the map, the shell counts. `getAllTrucks()` / `getAllDrivers()`
  include archived rows and are only for **resolving history** (`getLoads`,
  routing an existing load) and the Fleet page's archive list. Offering work
  from the `All` readers is the bug to avoid.
- **Refused while on a planned or active load**; `createLoad` / `updateLoad`
  refuse moving work *onto* an archived truck or driver (a load that already
  names one still edits as it is). Archiving a truck clears it as any
  driver's `assigned_truck_id`.
- **The polls skip archived rows** (filtered in code, not in the query, so a
  deploy ahead of the migration cannot break the GPS feed). The Geotab syncs
  still *match* archived rows — so a retired truck's device id never comes
  back as a duplicate — but don't list them as "missing from Geotab".

## Finishing a load

`load_items.delivered_at` gets set two ways, and both run the **same** cascade
— `settleStopDelivered` in `lib/data/stop-delivery.ts`: `orders.status` →
`delivered`, `loads.status` → `completed` once every stop is done, and any open
`stop_visits` row closed.

**Automatic — the geofence.** `lib/telematics/geofence.ts`, called from the
GPS poll for each truck on an active load (see "A parked tracker goes quiet"
under the GPS provider). It compares the position to the active load's
undelivered stops:

- inside `GEOFENCE_ARRIVAL_RADIUS_M` (200 m) with no open visit → open one
- still inside → extend `last_seen_at` / `min_distance_m`
- moved outside, and it dwelled ≥ `GEOFENCE_MIN_DWELL_SECONDS` (120 s) → close
  the visit and auto-stamp `delivered_at` (= `last_seen_at`, not the later fix),
  `auto_delivered = TRUE`

"Arrived, stayed, left" is the signal — a drive-past never dwells. A truck that
**parks at its final drop and never leaves the ring** is left for the manual
button. It still does **not** send the customer alert — that alert engine is
unbuilt. Never throws; a geofence hiccup must not fail a poll whose positions
are already stored. The cron `revalidatePath`s the board only when something
auto-delivered.

**Manual — `markStopDelivered` / `undeliverStop`** in `lib/data/mutations.ts`,
on each stop row of an **active** load in Active Loads (`stop-delivery.tsx`).
The override for a GPS gap, a phoned-in delivery, or the park-at-final-drop
case. `markStopDelivered` calls the same `settleStopDelivered`.

- **`undeliverStop`** is the undo (manual *and* auto deliveries). Refused once a
  `delivery_complete` notification exists for the stop — same threshold as
  `unstartLoad` / `deleteLoad`. Reopens a `completed` load unless the truck or
  driver is already on another `active` load (the clash `startLoad` prevents),
  in which case the stop is un-delivered but the load stays `completed` and the
  result says so.
- Active Loads shows **"On site · Nm"** while a truck is inside a stop's ring,
  and a **geofence** tag on a stop that auto-delivered.
- A completed load drops off the active board; Active Loads keeps a
  **"Completed in the last 24 hours"** section (`recentlyCompletedOf`) so a
  mistaken delivery is still undoable after the card would otherwise vanish.

## Truck data ownership

`trucks` has two writers, and the split is load-bearing:

- The **telematics feed** owns `current_location` / `location_updated_at`.
- **Dispatchers** own label, capacity, `features`, `availability` and the
  matching keys, stamped with `details_updated_at`. `gps_device_id` /
  `gps_esn` are normally filled by Sync from Geotab but stay editable in the
  Fleet editor's "GPS matching" block — a swapped tracker has to be
  correctable by hand.

Never let a dispatcher edit bump the location timestamp — a stale fix would
start looking fresh on the live map. That is why 0002 renamed the column.

`availability` is intent ("may this truck be given work"), not busy-ness. Busy
comes from `loads`. The UI shows duty and GPS signal as two separate badges;
don't collapse them, because a truck can be booked solid *and* have a dead
tracker — `trk-06` in the fixtures is deliberately both.

## Routing & ETA — HERE Routing v8

`lib/routing/here.ts`, server-only, `HERE_API_KEY`. Two calls: `routeMatrix()`
(traffic-unaware, `matrix.router.hereapi.com/v8/matrix`) feeds the auto-planner;
`routeLeg()` (traffic-aware, `router.hereapi.com/v8/routes`) is the live truck →
next-stop ETA. **Both degrade to `haversineMeters` on any failure** — no key,
spent quota or a network blip must never break auto-plan or the load board, it
just drops to straight-line maths with the UI saying so.

- **`transportMode=truck`, and that is the point of being here.** Google Routes
  had no HGV profile, so every routed figure in the app used to be a car's.
  HERE takes gross weight, height, length and ADR class and avoids the 4.0 m
  bridge and the weight limit. `lib/routing/vehicle.ts` is the only place that
  conversion lives — note **height and length are centimetres**, which is
  silent when wrong: a 4.62 m trailer sent as `4.62` is a vehicle 5 cm tall and
  fits under everything.
- **The live ETA knows the truck; the planner does not.** `attachRoutedEtas()`
  has the `Truck` row on the `LoadView` and passes its real dimensions.
  `roadLegsForGroups()` runs before any vehicle is assigned — the planner picks
  trucks longest-run-first, afterwards — so it routes on
  `DEFAULT_FLEET_VEHICLE`, a 44 t artic at 4.65 m. The auto-plan dialog says
  so; do not let that line drift back to claiming a per-vehicle route.
- **This does not make the driver's navigation truck-legal.**
  `truckRoutingWarning()` still applies at every handoff, because Waze, Google
  Maps and Apple Maps all route cars whatever the planner used.
- **Sum the sections, never read `sections[0]`.** HERE splits a route at every
  change of transport, so a Dublin–Holyhead sailing comes back as drive /
  ferry / drive. Taking the first section returns the run to the port and calls
  it the journey. Ferries stay allowed — they are part of a real answer for
  this fleet.
- **The matrix has two shapes and the span picks one.** Within ~360 km the
  request is region-bounded (`autoCircle`) and carries the truck dimensions.
  The cap is HERE's 400 km region diameter minus the `autoCircle` margin, which
  is added to the *radius* on both sides — checking the raw 400 km against the
  span is how a 390 km group ends up asking for a 410 km region.
  Wider than that, HERE requires `regionDefinition: {type: "world"}`, which in
  turn requires a predefined `profile` (`truckFast`) — free-flow speeds, no
  custom vehicle. `fitsBoundedRegion()` measures first so a rejected request is
  not a wasted round trip. Google's 625-element tiling loop is gone; one
  synchronous call covers any group the planner builds.
- **The planner stays pure.** `planLoads()` takes an optional
  `geometry.leg(from, to)` accessor; `roadLegsForGroups()` (a server action)
  resolves the matrix once and the dialog hands it in as a plain lookup, so the
  radius / max-stops knobs stay instant and never re-bill. Clustering stays
  great-circle — a cluster centroid is not a real place to route from — only
  sequencing, `routeMeters` and `routeSeconds` use roads.
- **The auto-planner's matrix spend has three gates, and they compound.**
  A group of eight drops plus the depot is 81 elements; a 60-order selection is
  about eight such groups, so the dialog once spent ~650 elements the moment it
  opened, and again after every refresh. In order:
  1. **`route_leg_cache` (0021)** — legs are read before anything is bought,
     shared across instances, sessions and dispatchers. Re-planning orders
     planned before spends nothing. The browser's `legCache` is now an L1 in
     front of it, not the cache itself.
  2. **`missingRequests()` in `mutations.ts`** — HERE's matrix only takes
     rectangles, so a group with one new drop is bought as a row plus a column
     (17 elements), not a fresh square (81). It falls back to the whole square
     whenever the decomposition would cost more, and a fully cached group
     issues no request at all.
  3. **A 1.5 s debounce** on the dialog's buy effect, long enough to sit
     through a drag of the radius slider. A novel intermediate grouping is
     still a real HERE call however good the cache is.
  The old gate keyed on the group's *order set* while the legs keyed on
  *coordinates*, so excluding a single drop re-bought two whole squares. Don't
  reintroduce that asymmetry.
- **Plan load prices the hand-built run.** `routePlannedRun()` in
  `mutations.ts` → `routeThrough()` in `here.ts`: depot → stops in the picked
  order → depot as **one** `v8/routes` request (`via=` per intermediate stop,
  50 max), routed as the *chosen truck* (`vehicleForTruck`), time-independent,
  sections summed. The dialog debounces it 700 ms, so a run of clicks is one
  billed transaction. The time is **driving only** — no unloading, and the
  Reg. 561/2006 break is on top; the dialog says so and warns past 9 h. With no
  key or on failure it shows a straight-line "≥ N km" and no time, never an
  estimate dressed as a figure.
- **The Live Fleet Map shows every stop, and prices the selected load on
  demand.** All stops of every active load are drawn numbered — green ✓ when
  delivered, dark while pending, ringed for the next. The Active loads card
  opens the selected load into its stop list plus two road figures (whole run,
  and truck-now → stops left → depot) from `routeActiveLoad()`: two `v8/routes`
  requests, **called by the client when a load is selected and remembered per
  load + delivered-stops key — never on render**, for the reason in "A render
  is not a page view" below. Free-flow, driving only.
- **Live ETA is deliberately narrow.** `getLoads({ routedEtas: true })` — only
  Active Loads and the Live Fleet Map pass it, because the dashboard layout
  also calls `getLoads()` on every navigation — routes **only the next
  undelivered stop of each *active* load**, traffic-aware. Every other stop
  keeps `estimateMinutes()`, and `Stop.eta_source` (`"routed"` /
  `"straight_line"`) says which; the UI labels it.
- **A render is not a page view, and that is what costs money.** Every
  dashboard route is dynamic and none has a `loading.tsx`, so Next's default
  `<Link>` prefetch server-renders the *whole* page. Seven nav links meant
  seven full renders per page view, Active Loads and the Live Fleet Map among
  them — each billing a traffic-aware route with nobody watching. Production
  logs showed ~870 renders a day of those two routes against a handful of real
  visits. HERE's free tier is 30,000 transactions a month, so this still
  matters. Three things hold the line, and all three are load-bearing:
  1. the nav rail sets **`prefetch={false}`** (`app-shell.tsx`);
  2. `isPrefetchRequest()` (`lib/prefetch.ts`) makes a prefetch that slips
     through fall back to straight-line ETAs — the backstop for any `<Link>`
     added later;
  3. the routed-ETA cache lives in **`routed_eta_cache`** (0020), shared by
     every instance, with the in-process `Map` demoted to an L1 in front of it.
     Its `(truck_id, load_item_id)` key also keeps it correct now that a leg is
     vehicle-specific — a leg routed for one truck can never be served to
     another.
  Before adding a `<Link>` to Active Loads or the Live Fleet Map, or a
  `loading.tsx` that would make prefetch cheap again, know that this is what
  you are touching.
- **The geofence signal.** `isApproaching()` in `lib/fleet-selectors.ts` prefers
  a routed ETA (≤ `APPROACH_ETA_MINUTES`) and falls back to the 5 km
  straight-line ring. The Live Fleet Map still **draws** the 5 km ring from
  straight-line `distance_m` — a road distance is not a circle. This is a
  dashboard cue, **not** an alert trigger: the geofence engine that fires
  customer messages is still unbuilt, and wiring ETA to it is a separate task.

## Order geocoding — Eircode first

`geocodeAddress()` in `lib/geocoding/here.ts`. For an Irish order carrying a
well-formed Eircode it queries the **Eircode alone** before the address string
— an Eircode is a single building, not a district, so it turns a hopeless rural
address into a rooftop match. Falls through to the address-string query if the
Eircode misses. `GeocodeOutcome.matchedBy` records which won.

Postcodes are stored in **canonical form** — `normalisePostcode()` in
`regions.ts` collapses `"n39hx56"`, `"N39 HX56"` and `"N39  HX56"` to one
spelling on import and on Fix address, so the queue does not show three
versions of one place and the cache keys them together. The IE pattern allows
the `D6W` routing key (Dublin 6 West — a letter in the third position).

## Geocode cache

`lib/geocoding/cache.ts` + migration 0012. Resolved delivery locations are
saved and reused, so a re-imported address costs no provider lookup and a
hand-placed rural address is never hand-placed twice. Fills three paths:
`importOrders` (before an order queues for geocoding), `geocodeOrders` (in
front of HERE), and `fixOrderAddress` (writes a `manual` entry).

- **The key is tight, because a cache hit is invisible.** Eircode for Ireland,
  `country:postcode:normalised-address` elsewhere, and **nothing without one of
  those** — a fuzzy address-string match is how a stale pin reaches a live
  order. `geocodeCacheKey()` builds it; keep it in step with the SQL comment.
- **`source` grades trust.** `manual` is reused directly and is **never**
  overwritten by an automatic geocode (`upsert_geocode_cache` has the guard in
  its `ON CONFLICT` clause). `rooftop` / `interpolated` are reused directly.
  `geometric_center` is weak — `geocodeOrders` still tries a fresh geocode and
  only falls back to the cached point if that fails.
- **Never silent.** Every reuse shows "from a saved location / manual fix" on
  the row, the same principle as showing HERE's normalised address back.
- **Retention.** It is customer personal data keyed by address — same posture
  as `orders` / `notifications`. `last_used_at` (indexed, non-manual only) is
  there for a staleness sweep; `manual` entries are real human knowledge and
  are kept until the address itself is corrected.
- **Not built:** an admin screen to inspect or prune it, and the staleness
  sweep itself. `geocodeOrders` still hard-returns `not_configured` when
  `HERE_API_KEY` is unset, so cache-only geocoding from the UI does not
  work yet (the import path already runs cache-only).

## Known gaps

- **Geofence *customer alerts* are still unbuilt.** Arrival tracking and
  auto-delivery exist (`stop_visits`, `lib/telematics/geofence.ts` — see
  "Finishing a load"), but nothing writes `notifications` rows: no dispatch
  confirmation, no proximity alert, no delivery-complete message. Wiring those to
  the visit lifecycle is a separate task, bound by the opt-out / GDPR rules and
  by real per-message cost. `estimateMinutes()` in `lib/format.ts` remains a
  crude 45 km/h stand-in for display only and must never gate an alert.
- **Geofence thresholds are unvalidated.** `GEOFENCE_ARRIVAL_RADIUS_M` (200 m)
  and `GEOFENCE_MIN_DWELL_SECONDS` (120 s) in `lib/fleet-selectors.ts` are
  first guesses — no admin screen tunes them, and `min_distance_m` on
  `stop_visits` is the signal to review them against once there is real data.
- **A truck parked at its final drop never auto-delivers** — the visit stays
  open because the truck never exits the ring. The manual button covers it.
- **Positions are a one-minute sample, not a stream.** Geotab has no push
  feed; Vercel Cron's one-minute floor is the resolution. A drop shorter than
  about two minutes can fall between polls and will need the manual button.
  `GetFeed LogRecord` would recover the full track if that ever matters — it
  is not used today.
- **The Geotab field mapping has not been confirmed against the live
  database.** `licensePlate`, `vehicleIdentificationNumber` and
  `GetAddresses.formattedAddress` follow Geotab's docs; the sync preview shows
  a raw record so the mapping can be checked on first run.

## Deployment (Vercel)

The Vercel project's **Root Directory is `web`**, so `web/vercel.json` — not a
file at the repo root — is the config Vercel reads.

**Functions are pinned to `dub1` (Dublin).** Vercel defaults new projects to
`iad1` in Virginia; leaving it there would route every customer name, phone
number and delivery address through US compute and add a transatlantic hop to
every Supabase query. Pin the Supabase project to an EU region as well — the
region setting only covers compute. `proxy.ts` is Routing Middleware and runs
in all regions regardless, which is fine: it reads a cookie and redirects,
touching no personal data.

**One cron:** `/api/cron/gps`, every minute, in `web/vercel.json` — the Geotab
position poll. It needs `CRON_SECRET` set (Vercel sends it as a Bearer token)
and a Pro plan for the per-minute schedule. The Cron Jobs tab of the Vercel
project shows each run; `gps_poll_runs` shows what each one did.

## Conventions

- Git repo root is this directory, remote `origin` is
  `github.com/ihalili-info/BalkaniaTMS`, default branch `main`.
- Google Stitch is no longer part of the workflow. The old Stitch exports were
  deleted and their tokens superseded by the design system above — don't
  re-export from Stitch or recreate those folders; extend `globals.css` and
  `components/ui/` instead.
