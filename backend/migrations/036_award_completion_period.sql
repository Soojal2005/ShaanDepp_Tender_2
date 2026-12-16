-- ============================================================================
-- 036 - Track contract completion period for renewal forecasting
-- ============================================================================
--
-- AOC records (from NIC portals and from bulk archives) carry a "Completion
-- Period in Days" or "Date of Completion". Storing it allows the forecast
-- engine to predict when a contract will expire and a fresh tender is likely
-- to appear — the "Upcoming Renewal Leads" feature.
--
-- source_data_origin distinguishes records scraped live by our crawlers from
-- records bulk-imported from open archives.

ALTER TABLE historical_awards
  ADD COLUMN IF NOT EXISTS completion_period_days int
    CHECK (completion_period_days IS NULL OR completion_period_days > 0);

ALTER TABLE historical_awards
  ADD COLUMN IF NOT EXISTS source_data_origin text NOT NULL DEFAULT 'crawler';

COMMENT ON COLUMN historical_awards.completion_period_days IS
  'Contract duration in days from NIC AOC notices; null = not disclosed.';

COMMENT ON COLUMN historical_awards.source_data_origin IS
  'How this record entered the system: crawler (live scrape) or archive (bulk import).';

-- Index for the renewal-forecast query: find awards expiring in the next N days.
CREATE INDEX IF NOT EXISTS idx_awards_expiry
  ON historical_awards (award_date, completion_period_days)
  WHERE award_date IS NOT NULL AND completion_period_days IS NOT NULL;
