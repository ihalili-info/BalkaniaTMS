# Balkania TMS — System Architecture

## Project Overview
**Balkania TMS** is an Ireland-based automated logistics, route tracking, and customer notification platform. The system synchronizes order data from an existing CRM, tracks vehicle positions via telematics APIs, manages load assignments, and sends automated proximity alerts to customers via WhatsApp.

---

## Tech Stack & Tooling Strategy

| Layer / Subsystem | Chosen Technology | Description & Purpose |
| :--- | :--- | :--- |
| **Development Assistant** | **Claude** | Primary AI assistant for code generation, API routes, database functions, and logic implementation. |
| **UI Design System** | **In-repo design system** | Tailwind v4 `@theme` tokens in `web/src/app/globals.css` plus primitives in `web/src/components/ui/`. (Google Stitch was used for the first round of prototypes and has been retired.) |
| **Frontend Framework** | **Next.js (App Router)** | Hosted on **Vercel** for server-rendered UI, admin load planning, and serverless API endpoints. |
| **Backend & Database** | **Supabase** | PostgreSQL database with **PostGIS** extension for geospatial calculations, webhooks, and real-time state updates. |
| **Authentication** | **Supabase Auth** | Login and role-based access. Two roles in `profiles.role`: `admin` (all modules) and `dispatcher` (all except Integrations), enforced by RLS — see migration 0004. |
| **Geocoding** | **HERE Geocoding & Search** (`HERE_API_KEY`) | Converts CRM delivery addresses into `GEOGRAPHY(Point, 4326)` coordinates during order ingestion. For Irish orders a well-formed Eircode is queried on its own first — it is a building, not a district, and HERE supports postal-code-only lookup for Ireland. Matches coarser than a street are refused, not stored. |
| **Routing & ETA** | **HERE Routing v8** (`HERE_API_KEY`, same key as Geocoding) | Road distance/time for auto-plan sequencing (`/v8/matrix`, traffic-unaware) and live truck → next-stop ETA (`/v8/routes`, traffic-aware). **HGV routing** — `transportMode=truck` with gross weight, height, length and ADR class, so a route respects the 4.0 m bridge and the weight limit. The live ETA uses the assigned truck; auto-plan runs before assignment and uses a fleet default. Every consumer falls back to great-circle distance when unconfigured or on failure. |
| **Basemap** | **HERE Maps API for JavaScript** (`NEXT_PUBLIC_HERE_MAPS_API_KEY`) | Road basemap under the Live Fleet Map and the auto-plan review. A **separate, domain-restricted** key from `HERE_API_KEY`: it authenticates in the browser and cannot be proxied, so it must not be one that also authorises billable geocoding and routing. Unset → both fall back to the schematic SVG projection, still drawn to true scale. |
| **Communications** | **WhatsApp** (Meta Cloud API) | The only messaging channel, called directly — no gateway. `POST graph.facebook.com/<ver>/<phone-number-id>/messages`, Bearer token. A business opens a conversation only with an approved template; free text works only inside 24 h of the recipient writing in. |
| **Telematics / GPS** | **Geotab (MyGeotab)** | JSON-RPC at `https://<server>/apiv1`, signed in as a MyGeotab user (database + username + password → a 14-day session, stored and reused). No push feed: Vercel Cron polls `/api/cron/gps` every minute, and one `Get DeviceStatusInfo` call returns the whole fleet. Replaced Verizon Connect Reveal in November 2026. |
| **Tachograph** | **Geotab tachograph data** (same MyGeotab session) | Reg. (EU) 165/2014. The GO devices are wired to the digital tachographs; `Get TachographDrivingTimeStatus` returns each driver's Reg. 561/2006 counters as the tachograph recorded them, read by the GPS cron every minute into `drivers`. Tachograph data, not inferred from position — position is still not duty. Drivers are linked by "Sync from Geotab" on the Drivers tab (`drivers.geotab_user_id`, adopted by card number). |
| **Customs** | **Declaration provider** *(not chosen)* | Export/import declarations for GB movements and Windsor Framework lanes for Northern Ireland. |

---

## High-Level System Workflow

```
[ CRM API ] ---> ( Next.js Webhook / API Route ) ---> [ Supabase (PostGIS) ]
                                                             ^
[ Admin Panel (Next.js)   ] <--------------------------------+
                                                             v
[ Vehicle GPS API ] ---> ( Vercel Cron Job ) ---------------+
                                                             |
                                                  (Geofence Calculation)
                                                             |
                                                             v
[ WhatsApp Cloud API ] <--- ( Supabase Webhook / Edge Function ) ------+---> [ WhatsApp Alert ]
```

---

## Key Modules & Responsibilities

### 1. Ingestion & Load Planning (Admin Panel)
* **Design Framework:** Built on the in-repo design system — see `web/README.md` for tokens and conventions.
* **Access Control:** Authentication via **Supabase Auth**; `profiles.role` decides which modules are reachable. `admin` gets everything including Integrations and its connector configuration; `dispatcher` gets everything else. Enforced in the database by RLS (migration 0004), not only in the UI — the sidebar filter is a convenience, the policies are the control. New accounts default to `dispatcher`, and nobody can edit their own role. Each user has an **Account** page (`/account`) to change their own name and password — the password change verifies the current one first — but role, email and depot are admin-managed.
* **CSV Import:** Dispatchers can import orders from a spreadsheet on the Orders Queue. Rows are validated against the same required fields and per-country postcode rules the CRM webhook uses; rows with errors are skipped rather than guessed at, and imported orders without coordinates queue for geocoding exactly as a failed geocode does. Kept alongside the webhook for one-off spreadsheets.
* **CRM Ingestion:** Webhook endpoint (`POST /api/webhooks/crm`) receives processed orders from the CRM connector (Bearer auth on `CRM_WEBHOOK_SECRET`) and geocodes the street address into a `GEOGRAPHY(Point, 4326)` coordinate — supplied lat/lng, then the geocode cache, then HERE when configured (budgeted per request). Orders that resolve to nothing are flagged for manual address correction rather than silently dropped. The contract and validation live in `web/src/lib/crm/payload.ts` and mirror the CSV importer field for field. Re-posting an existing `crm_order_id` updates the order **only while it is still pending**; once it is on a load, updates and `cancelled:true` are reported, not applied. Every call is logged to `crm_webhook_deliveries` (diagnostic only), surfaced on the CRM feed card in Integration Settings.
* **Preferred Routes:** The Routes page (`/routes`, under Fleet in the nav) holds the office's route book — `delivery_routes` and `route_customers` (migration 0029) — editable in place and loaded from the route-book spreadsheet with **Import route book** (.xlsx read in the browser by `lib/xlsx.ts`, or CSV; re-import updates what the sheet fills and never deletes). Auto-plan's **Group by: Preferred routes** puts every order whose customer is on a run onto that run's load (split by customs regime, cut into `maxStops` pieces in sequence order) and groups the rest by distance as before. Matching is by customer name, then by Eircode only when every customer at that Eircode is on the same run — a miss falls back to distance, never onto a guessed run.
* **Manual Load Assignment:** Interface allowing dispatchers to select target orders, assign them to trucks, and set sequence stop orders. Assigning a load transitions `orders.status` to `assigned`.
* **Status Ownership:** `orders.status` is updated at three points — `assigned` on load assignment, `en_route` when the dispatch confirmation notification is sent, `delivered` when the corresponding `load_items.delivered_at` is set.
* **Finishing a load:** `load_items.delivered_at` is stamped two ways, both running the same cascade (`settleStopDelivered`): automatically by the geofence check in the GPS poll (§2) when a truck dwells at a stop and leaves, or by a dispatcher marking the drop by hand (`markStopDelivered` / `undeliverStop`) for a GPS gap, a phoned-in delivery, or a truck that parks at its final drop. The last stop delivered moves `loads.status` to `completed`. Neither path sends a customer message — the geofence-driven alerts are still unbuilt.

### 2. Live Tracking & Geofencing Engine
* **GPS Sync:** Vercel Cron calls `/api/cron/gps` every minute (Bearer `CRON_SECRET`). It asks Geotab for every device's current status in one call and updates `trucks.current_location` for each truck whose device reports a later `dateTime` than the one stored — there is no sequence id, so the device timestamp is the ordering guard. The MyGeotab session is kept in `telematics_sessions` and reused (logins are rate-limited), and every poll is recorded in `gps_poll_runs`, which is the only evidence the feed is running. "Sync GPS" in the UI runs the same poll on demand.
* **Identifier:** `trucks.gps_device_id` stores Geotab's opaque **device id**; `trucks.gps_esn` stores the GO device **serial number** as a fallback key. Both are filled by "Sync from Geotab", which re-keys trucks that predate Geotab rather than duplicating them.
* **Spatial Querying:** Uses PostgreSQL PostGIS functions (`ST_Distance`) to compute distance between trucks and destination stops.
* **Arrival tracking:** each stored fix is checked against the active load's undelivered stops (`lib/telematics/geofence.ts`). Coming inside a 200 m ring opens a `stop_visits` row; leaving after ≥ 120 s dwell closes it and auto-stamps `delivered_at`. A drive-past never dwells; a truck parked at its final drop never leaves the ring and is left for the manual button. **No customer message is sent** — the geofence-driven alerts (§4) are still unbuilt.
* **Realtime Dashboard:** Supabase Realtime updates dispatcher maps dynamically without full page reloads.

### 3. Driver Navigation Handoff
* **Deep links:** A dispatcher can send the assigned driver their route as **Waze**, **Google Maps** and **Apple Maps** links, recorded in `driver_messages` with the sending user for accountability.
* **Not equivalent:** only Google Maps accepts a multi-stop URL (nine waypoints). Waze and Apple Maps take a single destination and therefore receive the *next* stop, not the last. Each link states its coverage.
* **Consumer navigators, not HGV routing:** none applies height, weight or ADR restrictions. A 4.62 m Irish trailer is legal at home and over the 4.00 m limit across most of the continent, so the warning is shown at the point of handoff. Note the asymmetry: the *planner* and the *live ETA* are HGV-aware since the move to HERE, but the link handed to the driver is not, and the warning must stay.

### 4. Automated Client Alerts (WhatsApp)
* **Scope — customer messaging is closed:** the three types below are the *only* messages a customer receives. There is no dispatcher-initiated customer message and no public tracking link; both would create a new exposure of a customer's address for no operational gain. Driver messaging is a separate table and a separate channel.
* **Trigger Conditions (v1):** Fires when a truck is within $5\text{ km}$ of the destination stop (straight-line PostGIS distance). Time-based triggering ($\le 15\text{ minutes}$ ETA) requires a routing/ETA API and is a v2 consideration — straight-line distance is not a reliable proxy for drive time.
* **Notification Types** (logged individually in the `notifications` table so each can fire independently per order):
  * **Dispatch Confirmation:** *"Your order #1234 has been loaded and is on the way."*
  * **Proximity Alert:** *"Our driver is approximately 15 minutes away from your location."*
  * **Delivery Complete:** *"Order delivered successfully."*.

---

## Database Schema (Supabase + PostGIS)

```sql
-- Enable PostGIS extension for distance & geofencing calculations
CREATE EXTENSION IF NOT EXISTS postgis;

-- 1. Trucks Table  (see migration 0002 for the dispatcher-owned columns)
CREATE TABLE trucks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  license_plate TEXT NOT NULL,
  gps_device_id TEXT UNIQUE NOT NULL,

  -- owned by the telematics feed
  current_location GEOGRAPHY(POINT, 4326),
  location_updated_at TIMESTAMPTZ DEFAULT NOW(),  -- renamed from updated_at in 0002

  -- owned by dispatchers, edited in the admin panel (0002)
  label TEXT,
  make_model TEXT,
  capacity_kg INTEGER CHECK (capacity_kg IS NULL OR capacity_kg > 0),
  capacity_m3 NUMERIC(6,2) CHECK (capacity_m3 IS NULL OR capacity_m3 > 0),
  pallet_slots SMALLINT CHECK (pallet_slots IS NULL OR pallet_slots > 0),
  features TEXT[] NOT NULL DEFAULT '{}',
  availability TEXT NOT NULL DEFAULT 'available'
    CHECK (availability IN ('available', 'unavailable', 'maintenance')),
  availability_note TEXT,
  unavailable_until TIMESTAMPTZ,
  details_updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. Orders Table
CREATE TABLE orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  crm_order_id TEXT UNIQUE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  delivery_address TEXT NOT NULL,
  delivery_location GEOGRAPHY(POINT, 4326),
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'assigned', 'en_route', 'delivered')),
  -- migration 0016: the vehicle the source CRM assigned to this order, free
  -- text, reference only. Distinct from loads.truck_id (the TMS's own plan).
  crm_vehicle TEXT,
  -- migration 0018: delivery town/city, free text from the CRM (never parsed
  -- from the address). Feeds analytics_by_city().
  delivery_city TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. Loads Table (Grouping Orders to Trucks)
CREATE TABLE loads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  truck_id UUID REFERENCES trucks(id) ON DELETE SET NULL,
  status TEXT DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'completed')),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. Load Items (Stop Sequence & Delivery Tracking)
CREATE TABLE load_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  load_id UUID REFERENCES loads(id) ON DELETE CASCADE,
  order_id UUID REFERENCES orders(id) ON DELETE CASCADE,
  stop_sequence INT NOT NULL,
  delivered_at TIMESTAMPTZ
);

-- 4b. Stop Visits (migration 0014) — one row per contiguous period a truck sat
-- inside a stop's arrival ring. Written by the GPS poll; closing one after
-- enough dwell auto-stamps load_items.delivered_at (auto_delivered = TRUE).
-- Does not send customer messages.
CREATE TABLE stop_visits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  load_item_id UUID NOT NULL REFERENCES load_items(id) ON DELETE CASCADE,
  truck_id UUID REFERENCES trucks(id) ON DELETE SET NULL,
  entered_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,   -- latest fix still inside the ring
  exited_at TIMESTAMPTZ,               -- NULL while the truck is still there
  min_distance_m DOUBLE PRECISION NOT NULL,
  auto_delivered BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
-- At most one open visit per stop.
CREATE UNIQUE INDEX idx_stop_visits_open
  ON stop_visits (load_item_id) WHERE exited_at IS NULL;

-- 5. Notifications Table (per-type alert log — replaces a single boolean flag
-- so dispatch/proximity/delivery alerts can each fire independently per stop)
CREATE TABLE notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  load_item_id UUID REFERENCES load_items(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('dispatch_confirmation', 'proximity_alert', 'delivery_complete')),
  sent_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (load_item_id, type)
);

-- 6. Geocode cache (migration 0012) — resolved delivery locations, reused
-- across imports. Keyed on an Eircode (IE) or country:postcode:address line.
-- A `manual` fix is human-verified and upsert_geocode_cache() refuses to let
-- an automatic geocode overwrite it.
CREATE TABLE geocode_cache (
  key TEXT PRIMARY KEY,
  location GEOGRAPHY(POINT, 4326) NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','rooftop','interpolated','geometric_center')),
  formatted_address TEXT,
  verified_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ,
  hit_count INT NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Webhook delivery logs (migrations 0009 / 0015) — append-only, diagnostic
-- only, never a source of truth. `gps_webhook_deliveries` (retired with Reveal, no longer written) recorded every
-- GPS push; `crm_webhook_deliveries` records every CRM ingestion push (columns:
-- crm_order_id, action IN ('upsert','cancel'), outcome IN ('created','updated',
-- 'cancelled','skipped','rejected','unauthorized','bad_request'), reason,
-- payload). Both keep the raw payload only on failure — it carries personal
-- data — and are purged on the notification retention window.

-- 7b. Geotab GPS (migration 0024).
-- The MyGeotab session: valid 14 days and reused, because logins are
-- rate-limited. A credential — RLS enabled with NO policy, service-role only.
-- Also remembers a rejected login so the cron backs off instead of locking
-- the account. `fingerprint` is a hash of the config, never the password.
CREATE TABLE telematics_sessions (
  provider TEXT PRIMARY KEY,           -- 'geotab'
  fingerprint TEXT NOT NULL,
  session_id TEXT,
  server TEXT,                         -- host the database lives on
  obtained_at TIMESTAMPTZ,
  auth_failed_at TIMESTAMPTZ,
  auth_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per position poll — the only evidence the feed is running. Counts
-- and device names only (no coordinates, no driver data). Pruned to 14 days.
CREATE TABLE gps_poll_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  trigger TEXT NOT NULL CHECK (trigger IN ('cron', 'manual')),
  ok BOOLEAN NOT NULL,
  error TEXT,
  devices INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  unchanged INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  unmatched TEXT[] NOT NULL DEFAULT '{}',
  rejections TEXT[] NOT NULL DEFAULT '{}',
  duration_ms INTEGER
);

-- 7c. Geotab tachograph (migration 0025).
-- Driver duty from Geotab's TachographDrivingTimeStatus, read by the GPS cron.
ALTER TABLE drivers
  ADD COLUMN geotab_user_id TEXT UNIQUE,            -- the poll's join key
  ADD COLUMN driving_seconds_fortnight INTEGER,     -- Art. 6(3) 90 h; NULL = no reading
  ADD COLUMN daily_driving_limit_seconds INTEGER;   -- 9 h / 10 h as the tachograph sees today

-- 7d. Archiving (migration 0026). A truck or driver with load history cannot
-- be deleted; it is retired instead — kept for history, hidden from planning,
-- the map and the polls. NULL = in service. trucks_geo exposes it too.
ALTER TABLE trucks  ADD COLUMN archived_at TIMESTAMPTZ;
ALTER TABLE drivers ADD COLUMN archived_at TIMESTAMPTZ;

-- One row per tachograph poll, same posture as gps_poll_runs: counts only,
-- not personal data, pruned to 14 days.
CREATE TABLE tacho_poll_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  trigger TEXT NOT NULL CHECK (trigger IN ('cron', 'manual')),
  ok BOOLEAN NOT NULL,
  error TEXT,
  statuses INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  unmatched INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER
);

-- Cache of traffic-aware HERE truck-routed legs (truck -> its next undelivered
-- stop), shared across serverless instances. A pure cache: a miss costs a
-- routing call, never a wrong answer, and it may be truncated at any time.
-- It exists because the previous throttle was an in-process Map, which on
-- Vercel each instance keeps privately and loses on every cold start — and
-- Link prefetch was server-rendering the board far more often than anyone
-- opened it. Freshness is decided by the reader (ROUTED_ETA_TTL_MS), not here.
CREATE TABLE routed_eta_cache (
  truck_id UUID NOT NULL REFERENCES trucks(id) ON DELETE CASCADE,
  load_item_id UUID NOT NULL REFERENCES load_items(id) ON DELETE CASCADE,
  distance_m DOUBLE PRECISION NOT NULL,
  duration_s INTEGER NOT NULL,
  -- The position the leg was routed from. Diagnostic only — the TTL does the
  -- invalidating; without this a stale-looking ETA cannot be explained later,
  -- because trucks.current_location has long since moved on.
  from_lat DOUBLE PRECISION NOT NULL,
  from_lng DOUBLE PRECISION NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (truck_id, load_item_id)
);

-- Cache of traffic-UNaware HERE matrix legs, the ones the auto-planner buys.
-- Shared across serverless instances, sessions and dispatchers — before it the
-- only thing holding a bought leg was a module-level object in one browser tab,
-- so a refresh re-bought the lot and simply opening the auto-plan dialog on a
-- 60-order selection cost ~650 matrix elements. No TTL, unlike routed_eta_cache:
-- these legs are free-flow road figures between two fixed coordinates, a
-- property of the road network rather than of the moment. Correcting an address
-- moves the coordinate and therefore the key. Safe to truncate.
CREATE TABLE route_leg_cache (
  -- coordKey(): "lat,lng" at five decimals, about a metre.
  from_key TEXT NOT NULL,
  to_key TEXT NOT NULL,
  -- matrixProfileKey(): which routing shape produced this. A region-bounded
  -- request carries the real vehicle dimensions; a `world` request is pinned to
  -- the generic truckFast profile and ignores them. The two disagree at a height
  -- or weight restriction, so one must never be served as the other.
  profile TEXT NOT NULL,
  distance_m DOUBLE PRECISION NOT NULL,
  duration_s INTEGER NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- A->B and B->A are separate rows: one-way systems are not symmetric, and
  -- nearest-neighbour sequencing reads both directions.
  PRIMARY KEY (from_key, to_key, profile)
);

-- Preferred routes (0029): the office's route book. Named runs, and the
-- customers each one serves, with what the driver needs to know on arrival.
-- Orders carry no customer code, so an order is matched to a customer in the
-- app (name, then an unambiguous Eircode — lib/preferred-routes.ts); nothing
-- here references `orders`. Dispatcher-owned, edited on the Routes page,
-- loaded from the spreadsheet by "Import route book" (update-only, never
-- deletes).
CREATE TABLE delivery_routes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,             -- "CORK AREA 1"; unique on lower(btrim(name))
  area TEXT,                      -- "Cork / VAN" (Points Group Name)
  code TEXT,                      -- Points Group Code
  vehicle_type TEXT CHECK (vehicle_type IN ('truck', 'van', 'either')),
  delivery_days TEXT,             -- free text, a note — not enforced
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE route_customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  route_id UUID REFERENCES delivery_routes (id) ON DELETE SET NULL, -- NULL = on no run
  customer_code TEXT,             -- CRM code, text ("*11729", "CARLOTRO"); unique when set
  customer_name TEXT NOT NULL,
  address_line_1 TEXT,
  address_line_2 TEXT,
  postcode TEXT,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  door TEXT, parking TEXT, delivery_window TEXT, helper TEXT, pallet TEXT, cage TEXT,
  typical_value_eur NUMERIC(12, 2),
  weight_kg NUMERIC(10, 2),
  vehicle_type TEXT CHECK (vehicle_type IN ('truck', 'van', 'either')),
  frequency TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Spatial indexes for efficient proximity queries
CREATE INDEX idx_trucks_location ON trucks USING GIST (current_location);
CREATE INDEX idx_trucks_features ON trucks USING GIN (features);
CREATE INDEX idx_trucks_assignable ON trucks (id) WHERE availability = 'available';
CREATE INDEX idx_orders_location ON orders USING GIST (delivery_location);
CREATE INDEX idx_geocode_cache_last_used ON geocode_cache (last_used_at) WHERE source <> 'manual';
CREATE INDEX idx_routed_eta_cache_computed_at ON routed_eta_cache (computed_at);
CREATE INDEX idx_route_leg_cache_computed_at ON route_leg_cache (computed_at);
```

### Truck ownership split

`trucks` has two writers and they must not tread on each other:

* **The telematics feed** owns `current_location` and `location_updated_at`.
  Nothing a dispatcher does may touch them — otherwise flipping a truck to
  "unavailable" would make a stale GPS fix look fresh on the live map. This is
  why `updated_at` was renamed in migration 0002; the old name invited exactly
  that bug.
* **Dispatchers** own identity, capacity, `features` and `availability`, all
  stamped with `details_updated_at`.

`availability` records *intent* — may this truck be given work at all. Whether
it is **busy right now** is a different question, already answerable from
`loads`, and is deliberately not duplicated onto the truck row. The admin panel
shows the two as separate badges (duty and GPS signal) rather than collapsing
them, because a truck can be booked solid *and* have a dead tracker.

`features` is an open `TEXT[]`, not a lookup table or an enum: the panel ships a
catalogue of known tags (reefer, tail lift, ADR, …) for labels and icons, but a
dispatcher can add a one-off tag without a migration. The GIN index keeps
`features @> ARRAY['reefer']` cheap when matching a load's requirements.

### Geography, customs and jurisdiction

The operation runs out of Dublin into Northern Ireland, Great Britain and
mainland Europe, and is expanding further. Country is therefore never assumed:

* `orders.delivery_country`, `loads.origin_country` and `drivers.home_country`
  are ISO 3166-1 alpha-2, plus **`XI` for Northern Ireland**. `XI` is not
  decoration — it is the real EORI/VAT prefix, and under the Windsor Framework
  NI is its own customs territory. Treating it as `GB` produces the wrong
  paperwork.
* Everything that varies by jurisdiction — dial prefix, postcode format, gross
  weight and height limits, customs regime — lives in
  `web/src/lib/regions.ts`, keyed by those codes. **Adding a country is a row
  in that table, not a code change.**
* International carriage by road needs a CMR consignment note
  (`loads.cmr_number`); a domestic run does not.

### Driving time and rest (Reg. (EC) No 561/2006)

The limits are per driver, tracked against a personal tachograph card, and they
decide whether a dispatch plan is legal. `drivers` carries a duty snapshot the
tachograph poll overwrites every minute from Geotab: driving since last break,
driving today, extended 10-hour days used this week, driving this week and over
two weeks, and today's ceiling as the tachograph sees it.

`web/src/lib/driver-hours.ts` is the single implementation of the rules — 4h30
before a 45 min break, 9h a day (10h twice weekly), 56h a week, 90h over two
weeks. Where the feed reports today's ceiling, that is used rather than derived. The UK and NI
retained the same figures after Brexit, so one implementation covers every
country the fleet runs in.

**These counters are a planning aid, not evidence.** The tachograph record is
what roadside enforcement reads, and `estimateMinutes()` is a crude speed
assumption. Never present the app's numbers as proof of compliance.

### Data protection (GDPR / ePrivacy)

`orders` and `notifications` hold names, phone numbers, addresses and
timestamps. Three rules the implementation has to respect:

* **Lawful basis** for delivery alerts is performance of a contract, Art.
  6(1)(b) — transactional, not marketing, so no prior opt-in. Anything
  promotional would need separate consent.
* **Opt-out is absolute.** A STOP reply sets `orders.notifications_opt_out`.
  The alert query excludes those rows via `idx_orders_alertable` — filtering in
  the UI is not sufficient, because the sender is what has to stay silent.
* **Retention.** `notifications` rows are purged on a schedule (Art. 5(1)(e));
  `idx_notifications_sent_at` exists to make that cheap.

---

## Geofence Proximity Query Example

```sql
-- Query to identify active orders within 5km (5000m) of truck position
-- that have not yet received a proximity alert
SELECT 
  li.id AS load_item_id,
  o.customer_phone,
  o.crm_order_id,
  ST_Distance(t.current_location, o.delivery_location) AS distance_meters
FROM load_items li
JOIN loads l ON li.load_id = l.id
JOIN trucks t ON l.truck_id = t.id
JOIN orders o ON li.order_id = o.id
WHERE l.status = 'active'
  AND ST_Distance(t.current_location, o.delivery_location) <= 5000
  -- ePrivacy: a customer who replied STOP is excluded here, at the query,
  -- rather than being filtered out somewhere downstream.
  AND o.notifications_opt_out = FALSE
  AND NOT EXISTS (
    SELECT 1 FROM notifications n
    WHERE n.load_item_id = li.id AND n.type = 'proximity_alert'
  );
```

---

## Next Steps for Implementation

1. **Setup Core Stack:** Provision Vercel project and Supabase instance (enable PostGIS, apply migrations 0001–0004, obtain a HERE API key).
2. **Admin Panel UI:** Built — Active Loads, Orders Queue, Live Fleet Map, Analytics and Integration Settings all render against demo fixtures. Still to design: the Login screen, and a real basemap for the fleet map.
3. **Claude Coding Workflows:** Use Claude to build Next.js API routes, Supabase client integrations, and WhatsApp webhooks.
4. **GPS Integration & Testing:** Connect vehicle GPS API feed to verify spatial distance triggers and messaging routines.
5. **Tachograph Integration:** Built on Geotab's tachograph data (migration 0025) — the Reg. 561/2006 counters on `drivers` are read from `TachographDrivingTimeStatus` every minute. Still open: the raw `.DDD` downloads (`TachographDataFile`) are not stored in Geotab today, so the legal archive lives wherever the operator downloads to.
6. **Sign-in:** Build the login screen and swap `getCurrentUser()` in `web/src/lib/auth/session.ts` for the real Supabase session. Everything downstream is already role-aware.
7. **Customs:** Choose a declaration provider before the first GB or at-risk NI load moves; obtain the EORI number and UKIMS authorisation.