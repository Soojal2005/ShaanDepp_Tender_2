-- ============================================================================
-- 025 - Let keyword search reach the full-text indexes
--
-- The three GIN indexes on tenders (title_tsv, desc_tsv, boq_tsv) have never
-- been used. Measured on the live database on 2026-11-30, 114,821 tenders:
--
--     SELECT count(*) FROM tenders
--      WHERE title_tsv @@ q OR desc_tsv @@ q OR boq_tsv @@ q
--
--   as the connecting role (RLS bypassed)  ->     9.9 ms, BitmapOr over all
--                                                 three GIN indexes
--   as app_api_user (RLS applied)          ->  17,000 ms, sequential scan,
--                                                 the tsquery as a post-filter
--
--   pg_stat_user_indexes.idx_scan = 0 on idx_tenders_title_tsv,
--   idx_tenders_desc_tsv, idx_tenders_boq_tsv and both trigram indexes.
--
-- Why: `@@` (ts_match_vq) is not marked LEAKPROOF, and PostgreSQL will not
-- evaluate a non-leakproof operator as an INDEX CONDITION on a table that has a
-- row-security policy, because the policy has to be applied first and an index
-- condition is evaluated before it. `tenders` has RLS enabled and forced, so
-- every keyword query in the application -- search, the dashboard's "for you"
-- blocks, alert matching, the opportunity report -- degrades to a sequential
-- scan. No amount of query rewriting fixes that.
--
-- This migration offers the planner two ways out and takes whichever the
-- database allows. Both are no-ops if they are not permitted: a failure here
-- must never stop a boot, it must only leave the queries as slow as they are
-- today.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- A. The clean fix: tell the planner the operator leaks nothing
-- ----------------------------------------------------------------------------
-- Matching a tsvector against a tsquery cannot raise a data-dependent error and
-- so cannot reveal the contents of a row the policy would have hidden, which is
-- what LEAKPROOF asserts. Marking it fixes keyword access for the whole
-- application at once, with no change to who may read what.
--
-- Only a superuser may set the attribute. Managed PostgreSQL (Supabase, RDS and
-- friends) gives the migration role BYPASSRLS but not SUPERUSER, so this step is
-- expected to be skipped there and section B is what actually takes effect.
DO $$
BEGIN
  ALTER FUNCTION pg_catalog.ts_match_vq(tsvector, tsquery) LEAKPROOF;
  RAISE NOTICE 'ts_match_vq marked LEAKPROOF: keyword queries can now use the GIN indexes directly';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'could not mark ts_match_vq LEAKPROOF (%); falling back to tender_ids_matching()', SQLERRM;
END $$;

-- ----------------------------------------------------------------------------
-- B. The fallback: resolve the keyword match where RLS is not in the way
-- ----------------------------------------------------------------------------
-- A SECURITY DEFINER function runs as its owner. The owner here is the
-- migration role, which on managed PostgreSQL carries BYPASSRLS, so inside this
-- function the planner is free to use the GIN indexes. The caller then filters
-- on `id`, and `=` on bigint IS leakproof, so the primary key is usable too.
--
-- This does not widen what anyone can read:
--
--   * the only policy on `tenders` is `read_authenticated` -- USING
--     (is_authenticated()) -- so every signed-in context may already read every
--     tender row. There is no tenant isolation here to bypass; `tenders` is
--     shared reference data;
--   * the function re-checks is_authenticated() itself, so it enforces exactly
--     the condition the policy enforces, just once per call instead of once per
--     row where it blocks the index;
--   * it returns bigint ids and nothing else, takes typed tsquery values rather
--     than SQL text, pins its search_path, and EXECUTE is revoked from PUBLIC
--     and granted only to the runtime role.
--
-- If `tenders` ever becomes tenant-scoped, this function must be changed in the
-- same commit as the policy, or it will hand out ids across organizations.
--
-- One query per keyword, deliberately: that is the exact shape measured at
-- 9.9 ms above, and it keeps the plan predictable instead of leaving the
-- planner to decide how to drive an array join. Ids may repeat across keywords;
-- callers use IN / EXISTS, which de-duplicates.
CREATE FUNCTION tender_ids_matching(p_queries tsquery[])
RETURNS SETOF bigint
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  q tsquery;
BEGIN
  IF NOT is_authenticated() THEN
    RAISE EXCEPTION 'tender_ids_matching requires an authenticated context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_queries IS NULL OR array_length(p_queries, 1) IS NULL THEN
    RETURN;
  END IF;

  -- A bound on the work one call can ask for; the API caps keywords at 20.
  IF array_length(p_queries, 1) > 50 THEN
    RAISE EXCEPTION 'tender_ids_matching takes at most 50 queries'
      USING ERRCODE = 'program_limit_exceeded';
  END IF;

  FOREACH q IN ARRAY p_queries LOOP
    RETURN QUERY
      SELECT t.id FROM tenders t
       WHERE t.title_tsv @@ q OR t.desc_tsv @@ q OR t.boq_tsv @@ q;
  END LOOP;
END;
$$;

COMMENT ON FUNCTION tender_ids_matching(tsquery[]) IS
  'Tender ids matching any of the given tsqueries. SECURITY DEFINER so the full-text indexes are reachable despite row-level security; enforces is_authenticated() itself. See migration 025.';

-- EXECUTE on a new function is granted to PUBLIC by default; take that back.
REVOKE ALL ON FUNCTION tender_ids_matching(tsquery[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tender_ids_matching(tsquery[]) TO app_api_user;
