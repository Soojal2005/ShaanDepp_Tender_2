-- ============================================================================
-- 037 - Force RLS on budget_allocations (missed in 033)
-- ============================================================================
--
-- Every public table in this schema must FORCE row-level security so that
-- even a superuser connection (e.g. Supabase service role) obeys the per-row
-- policies. budget_allocations (migration 033) enabled RLS but never forced
-- it, so the whole-suite schema test caught it. Fix is additive, no data
-- change: the existing read+admin policies continue to apply.

ALTER TABLE budget_allocations FORCE ROW LEVEL SECURITY;
