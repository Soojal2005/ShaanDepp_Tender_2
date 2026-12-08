-- ============================================================================
-- 032 - Force row-level security on tender_views
--
-- BUG-REPORT #9: migration 020 created tender_views with ENABLE ROW LEVEL
-- SECURITY but not FORCE, so it was the one application table not forcing RLS.
-- Every other table forces it, and schema.test.js asserts that every table
-- does. FORCE makes the policy apply even to the table owner, matching the rest
-- of the schema. Impact is low in practice (the app connects as app_api_user,
-- not the owner), but this closes the gap and the failing test.
-- ============================================================================

ALTER TABLE tender_views FORCE ROW LEVEL SECURITY;
