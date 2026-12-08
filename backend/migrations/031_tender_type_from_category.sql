-- ============================================================================
-- 031 - Backfill tender_type with the procurement category (Works/Goods/Services)
--
-- BUG-REPORT #1: a subscriber who picked the "Works" tender type matched zero
-- tenders. The GePNIC-family crawlers stored the portal's "Tender Type" field
-- (the bidding mode: Open / Limited / Global) in tenders.tender_type, while the
-- procurement category the filter actually targets (Works / Goods / Services)
-- went to tenders.category. The crawler normaliser now writes the procurement
-- category into tender_type (see sources/cppp/normalize.js procurementType), so
-- new and re-crawled rows are correct. This migration fixes the rows already in
-- the table.
--
-- Scope: only rows whose category is one of the three procurement types (which
-- is exactly the signal that category holds a procurement type, not a master
-- category name). GeM rows have category NULL and are untouched. Rows whose
-- tender_type is already one of the three are left alone so a re-run is a no-op.
-- ============================================================================

UPDATE tenders
   SET tender_type = category
 WHERE category IN ('Works', 'Goods', 'Services')
   AND (tender_type IS NULL OR tender_type NOT IN ('Works', 'Goods', 'Services'));
