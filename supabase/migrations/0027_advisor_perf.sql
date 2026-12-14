-- 0027 — Performance Advisor clean-up (2026-12-14). No behaviour change.
--
-- 1. Foreign keys with no covering index. Postgres indexes the referenced
--    side, never the referencing side, so every join from loads to its stops
--    and every ON DELETE CASCADE out of orders / loads / load_items /
--    trucks scanned the child table. With ~8.4k orders and ~900 loads the
--    load board's stop join was already doing that on every render.
--    Indexed: the hot paths only. `driver_messages.sent_by`,
--    `geocode_cache.verified_by` and `integration_settings.updated_by` point at
--    profiles, which are never deleted in practice — left alone.
--
-- 2. `auth.uid()` in a policy is re-evaluated per row unless wrapped in a
--    sub-select, which Postgres evaluates once as an InitPlan. Same predicate,
--    same result; the policies are recreated with identical logic otherwise.
--    `role` stays pinned in profiles_update_self — that is the guard that
--    stops self-promotion (see 0004), and it is untouched here.
--
-- Not addressed, deliberately (see CLAUDE.md "Security Advisor stance"):
--   · multiple_permissive_policies on profiles — merging admin_all into the
--     self policies would tangle the two rules for a two-row-ish table.
--   · unused_index — the DB is young; several (idx_orders_alertable) back
--     features not yet built.

CREATE INDEX IF NOT EXISTS idx_load_items_load_id        ON public.load_items (load_id);
CREATE INDEX IF NOT EXISTS idx_load_items_order_id       ON public.load_items (order_id);
CREATE INDEX IF NOT EXISTS idx_loads_truck_id            ON public.loads (truck_id);
CREATE INDEX IF NOT EXISTS idx_stop_visits_truck_id      ON public.stop_visits (truck_id);
CREATE INDEX IF NOT EXISTS idx_routed_eta_cache_load_item ON public.routed_eta_cache (load_item_id);

DROP POLICY IF EXISTS profiles_select_self ON public.profiles;
CREATE POLICY profiles_select_self ON public.profiles
  FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()) OR public.is_admin());

DROP POLICY IF EXISTS profiles_update_self ON public.profiles;
CREATE POLICY profiles_update_self ON public.profiles
  FOR UPDATE TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (
    id = (SELECT auth.uid())
    AND role = (SELECT p.role FROM public.profiles p WHERE p.id = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS driver_messages_send ON public.driver_messages;
CREATE POLICY driver_messages_send ON public.driver_messages
  FOR INSERT TO authenticated
  WITH CHECK (sent_by = (SELECT auth.uid()));
