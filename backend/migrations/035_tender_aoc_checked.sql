-- ============================================================================
-- 035 - Remember when a tender was last asked for its award (AOC)
-- ============================================================================
--
-- The results crawl asks each NextGen GePNIC portal, per closed tender, whether
-- an Award of Contract has been published. Awards appear weeks after a tender
-- closes, so most lookups find nothing yet. Without a marker the same unawarded
-- tenders would be asked again on every run and use up the per-run cap, starving
-- newer tenders. This column lets the job re-ask each tender at most every few
-- days instead.
--
-- Nullable and additive: NULL means "never asked".

ALTER TABLE tenders ADD COLUMN IF NOT EXISTS aoc_checked_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_tenders_aoc_pending
  ON tenders (provider_id, submission_deadline DESC)
  WHERE work_item_id IS NOT NULL;

COMMENT ON COLUMN tenders.aoc_checked_at IS
  'When the results crawl last asked the portal whether this tender was awarded; null = never.';
