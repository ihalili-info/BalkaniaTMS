-- 0029: preferred routes — the dispatch office's own route book.
--
-- Until now the auto-planner only knew geography: it grouped drops by how close
-- they sit. The office already plans by *named runs* ("CORK AREA 1",
-- "Mullingar - Longford - Cavan - Navan - Trim", "WATERFORD - WEDNESDAY"), kept
-- in a spreadsheet that maps each customer to the run that serves them, along
-- with what the driver needs to know on arrival (door size, parking, delivery
-- window, pallet / cage, van or truck).
--
-- Two tables:
--
--   delivery_routes   one row per named run.
--   route_customers   one row per customer, with the run it belongs to.
--
-- Orders carry no customer code (the CRM sends a name and an address), so an
-- order is matched to a customer in the app — by name, then by Eircode — see
-- `lib/preferred-routes.ts`. Nothing here is keyed on `orders`; deleting a
-- route or a customer never touches an order or a load.
--
-- Dispatcher-owned reference data, edited on the Routes page.

CREATE TABLE IF NOT EXISTS delivery_routes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The run's name as the office uses it, e.g. "CORK AREA 1".
  name          TEXT NOT NULL,
  -- The wider area it belongs to ("Points Group Name" in the spreadsheet),
  -- e.g. "Cork / VAN". Free text; several runs share one.
  area          TEXT,
  -- "Points Group Code" in the spreadsheet. Free text, often blank.
  code          TEXT,
  -- What normally runs it. NULL = not stated.
  vehicle_type  TEXT CHECK (vehicle_type IN ('truck', 'van', 'either')),
  -- Free text ("Monday", "Tue / Thu"). Not parsed — it is a note to the
  -- dispatcher, not a schedule the planner enforces.
  delivery_days TEXT,
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Names are how a dispatcher tells runs apart, so two with the same name
-- (ignoring case and surrounding space) would be indistinguishable.
CREATE UNIQUE INDEX IF NOT EXISTS delivery_routes_name_key
  ON delivery_routes (lower(btrim(name)));

CREATE TABLE IF NOT EXISTS route_customers (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL = known customer, not on any run yet. Deleting a run leaves its
  -- customers here, unassigned, rather than losing the delivery notes.
  route_id           UUID REFERENCES delivery_routes (id) ON DELETE SET NULL,
  -- The CRM's customer code ("11004", "*11729", "CARLOTRO"). Text, because it
  -- is not always numeric.
  customer_code      TEXT,
  customer_name      TEXT NOT NULL,
  address_line_1     TEXT,
  address_line_2     TEXT,
  postcode           TEXT,
  lat                DOUBLE PRECISION CHECK (lat BETWEEN -90 AND 90),
  lng                DOUBLE PRECISION CHECK (lng BETWEEN -180 AND 180),
  -- Site notes, free text as the office records them.
  door               TEXT,           -- "Small" / "Big"
  parking            TEXT,           -- "Yes" / "No"
  delivery_window    TEXT,           -- "10:00 - 18:00"
  helper             TEXT,
  pallet             TEXT,
  cage               TEXT,
  typical_value_eur  NUMERIC(12, 2), -- "Price, Euro" in the spreadsheet
  weight_kg          NUMERIC(10, 2),
  vehicle_type       TEXT CHECK (vehicle_type IN ('truck', 'van', 'either')),
  frequency          TEXT,           -- "Monday", "Weekly", …
  notes              TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A code identifies one customer; blank codes are allowed and not unique.
CREATE UNIQUE INDEX IF NOT EXISTS route_customers_code_key
  ON route_customers (customer_code)
  WHERE customer_code IS NOT NULL AND customer_code <> '';

CREATE INDEX IF NOT EXISTS idx_route_customers_route
  ON route_customers (route_id);

ALTER TABLE delivery_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE route_customers ENABLE ROW LEVEL SECURITY;

-- Operational reference data with no per-user ownership — the same posture as
-- trucks, drivers and orders: both staff roles read and write it. Trips the
-- `rls_policy_always_true` lint by design; see "Security Advisor stance".
-- Dropped first so the file can be re-run (CREATE POLICY has no IF NOT EXISTS).
DROP POLICY IF EXISTS delivery_routes_authenticated ON delivery_routes;
DROP POLICY IF EXISTS route_customers_authenticated ON route_customers;
CREATE POLICY delivery_routes_authenticated ON delivery_routes
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY route_customers_authenticated ON route_customers
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

COMMENT ON TABLE delivery_routes IS
  'Preferred delivery runs (the office''s route book). Auto-plan can group orders by the run their customer is on.';
COMMENT ON TABLE route_customers IS
  'Customers and the run that serves them, plus site notes (door, parking, delivery window, pallet/cage, van/truck). Matched to orders by name, then Eircode, in lib/preferred-routes.ts.';
