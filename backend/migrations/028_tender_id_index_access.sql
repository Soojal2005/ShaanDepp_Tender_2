-- ============================================================================
-- 028 - Let identifier search reach the trigram indexes
--
-- The same defect migration 025 fixed for the tsvector indexes applies to the
-- two trigram indexes of migration 022, and for the same reason: `ILIKE`
-- (`~~*`, texticlike) is not LEAKPROOF either, so PostgreSQL will not use it as
-- an index condition on a table carrying a row-security policy.
--
-- Measured on the live database, 114,821 tenders:
--
--     SELECT count(*) FROM tenders
--      WHERE tender_no ILIKE '%2024%' OR source_id ILIKE '%2024%'
--
--   as the owner (RLS bypassed)   ->   1,177 ms, BitmapOr over
--                                      idx_tenders_tender_no_trgm and
--                                      idx_tenders_source_id_trgm
--   as app_api_user (RLS applied) ->  13,966 ms, sequential scan
--
--   pg_stat_user_indexes.idx_scan was 0 on both trigram indexes -- like the
--   tsvector ones before 025, they had never been used. The comment in
--   tenderSearch.js's idCondition() claiming "a few milliseconds" described the
--   intent of 022, not what production actually did.
--
-- This matters on a path people use deliberately: pasting a tender number into
-- the keyword box, and the Tender ID filter.
--
-- Section A of 025 (marking the operator LEAKPROOF) would have fixed this class
-- of problem everywhere at once, but it needs SUPERUSER and was skipped on this
-- managed database, so the same SECURITY DEFINER fallback is used here.
-- ============================================================================

-- The safety argument is identical to tender_ids_matching() in 025, and depends
-- on the same fact: the only policy on `tenders` is `read_authenticated`
-- -- USING (is_authenticated()) -- so every signed-in context may already read
-- every tender row. There is no tenant isolation here to bypass; `tenders` is
-- shared reference data. The function re-checks is_authenticated() itself,
-- returns ids and nothing else, pins its search_path, and EXECUTE is revoked
-- from PUBLIC.
--
-- If `tenders` ever becomes tenant-scoped, this function and the one in 025 must
-- both change in the same commit as the policy, or they will hand out ids across
-- organizations.
--
-- It takes the COMPLETE pattern, wildcards included, exactly as the caller would
-- have put it after ILIKE. That keeps one definition of the escaping rule, in
-- likeEscape() in tenderSearch.js, instead of a second copy here that could
-- drift from it.
CREATE FUNCTION tender_ids_like(p_pattern text)
RETURNS SETOF bigint
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
BEGIN
  IF NOT is_authenticated() THEN
    RAISE EXCEPTION 'tender_ids_like requires an authenticated context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Callers use this to NARROW a scan, so returning no rows where the function
  -- cannot help would silently drop real matches. It raises instead: anything
  -- that reaches here with too short a pattern is a programming error, and the
  -- decision not to narrow belongs in the caller, which already enforces a
  -- three-character floor (below three characters a trigram index cannot be used
  -- at all). Three characters plus the two wildcards it arrives wrapped in = 5.
  IF p_pattern IS NULL OR length(p_pattern) < 5 THEN
    RAISE EXCEPTION 'tender_ids_like needs a pattern of at least 3 characters, got %', coalesce(p_pattern, '<null>')
      USING ERRCODE = 'program_limit_exceeded';
  END IF;

  RETURN QUERY
    SELECT t.id FROM tenders t
     WHERE t.tender_no ILIKE p_pattern OR t.source_id ILIKE p_pattern;
END;
$$;

COMMENT ON FUNCTION tender_ids_like(text) IS
  'Tender ids whose tender_no or source_id match the given ILIKE pattern. SECURITY DEFINER so the trigram indexes are reachable despite row-level security; enforces is_authenticated() itself. See migration 028.';

REVOKE ALL ON FUNCTION tender_ids_like(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tender_ids_like(text) TO app_api_user;
