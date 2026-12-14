-- ============================================================================
-- 034 - Store nggepnic workItemId for captcha-free results lookup
-- ============================================================================
--
-- The NextGen GePNIC portals serve tender results (AOC) through a JSON endpoint
-- that takes a workItemId — a 22-char base64url token internal to the portal.
-- That endpoint is captcha-free, but the only captcha-free way to LEARN a
-- tender's workItemId is through the org-wise active-tenders listing. So the
-- crawler stores it here when it first sees the tender, and later uses it to
-- fetch results after the tender closes.
--
-- The column is nullable: tenders ingested before this migration, or from
-- non-nggepnic sources, have no workItemId. An index on (provider_id,
-- work_item_id) lets the results job look up which closed tenders have a
-- workItemId to query.

ALTER TABLE tenders ADD COLUMN IF NOT EXISTS work_item_id text;

CREATE INDEX IF NOT EXISTS idx_tenders_work_item_id
  ON tenders (provider_id, work_item_id)
  WHERE work_item_id IS NOT NULL;

COMMENT ON COLUMN tenders.work_item_id IS
  'nggepnic internal token for captcha-free detail/results lookup; null for non-NIC sources.';
