-- 0028 — Block API writes to spatial_ref_sys (2026-12-15).
--
-- PostGIS's coordinate-system table lives in `public` with RLS off, and
-- Supabase grants anon and authenticated full write access to it. The rows are
-- public reference data, so reading them exposes nothing. Writing is the
-- problem: the anon key ships in the browser bundle, so anyone could edit or
-- delete the definitions (SRID 4326 among them) that our GEOGRAPHY columns
-- depend on.
--
-- The obvious fixes are not available to us. The table and its grants belong
-- to supabase_admin and `postgres` holds no grant option, so ENABLE ROW LEVEL
-- SECURITY fails and REVOKE removes nothing. `postgres` does hold the TRIGGER
-- privilege, hence a trigger.
--
-- Only the two API roles are refused, so a PostGIS upgrade can still write.
-- The function is SECURITY INVOKER on purpose: under DEFINER, current_user
-- would be the function's owner and the check would never match.
--
-- This does NOT clear the `rls_disabled_in_public` advisory, which looks only
-- at the RLS flag. Clearing it needs Supabase support, as the table's owner.

CREATE OR REPLACE FUNCTION public.refuse_spatial_ref_sys_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'spatial_ref_sys is read-only'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL; -- ignored for a statement-level trigger
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_spatial_ref_sys_write()
  FROM PUBLIC, anon, authenticated;

-- OR REPLACE, not DROP + CREATE: DROP TRIGGER needs table ownership. To undo:
--   DROP FUNCTION public.refuse_spatial_ref_sys_write() CASCADE;
CREATE OR REPLACE TRIGGER refuse_api_writes
  BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.spatial_ref_sys
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_spatial_ref_sys_write();
