-- 0026: archiving trucks and drivers.
--
-- A truck or driver with load history cannot be deleted: `loads.truck_id` /
-- `loads.driver_id` are what the CMR names and what the job was run in, and
-- deleting the row would erase that. But a sold truck or a driver who has left
-- still has to disappear from the Fleet page, the planners and the live map.
--
-- `archived_at` is that: the row stays (history keeps resolving), and every
-- *picker* and *live view* leaves it out. NULL = in service. Archiving is
-- refused while the truck or driver is on a planned or active load, and can be
-- undone from the Fleet page.

ALTER TABLE trucks  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE drivers ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

COMMENT ON COLUMN trucks.archived_at IS
  'Retired from the fleet (sold, returned, written off). Kept for load history; '
  'hidden from planning, the map and the GPS poll. NULL = in service.';
COMMENT ON COLUMN drivers.archived_at IS
  'No longer driving for the fleet. Kept for load history; hidden from planning '
  'and the tachograph poll. NULL = active.';

-- Expose it through the lat/lng view. CREATE OR REPLACE keeps the existing
-- column order and appends the new one at the end (same as 0022).
CREATE OR REPLACE VIEW trucks_geo
  WITH (security_invoker = true) AS
SELECT
  t.id,
  t.license_plate,
  t.gps_device_id,
  t.location_updated_at,
  t.label,
  t.make_model,
  t.capacity_kg,
  t.capacity_m3,
  t.pallet_slots,
  t.features,
  t.availability,
  t.availability_note,
  t.unavailable_until,
  t.details_updated_at,
  t.gross_weight_kg,
  t.height_m,
  t.length_m,
  t.euro_emission_class,
  t.adr_classes,
  t.gps_sequence_id,
  t.last_known_address,
  ST_Y(t.current_location::geometry) AS lat,
  ST_X(t.current_location::geometry) AS lng,
  t.gps_esn,
  t.vehicle_type,
  t.archived_at
FROM trucks t;
