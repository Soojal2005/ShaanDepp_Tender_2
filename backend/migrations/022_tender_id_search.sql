-- Make searching by a tender's identifier fast.
--
-- Users hold three kinds of id: the portal's own Tender / Bid ID (`source_id`,
-- e.g. "2026_PWD_123456_1" or "GEM/2026/B/8153983"), the department's
-- reference / NIT number (`tender_no`), and our own "TND-003421" reference.
-- The last is the primary key and already instant. The other two were matched
-- with ILIKE, and measured on the live catalogue (105,624 tenders) that cost
-- **1.5 to 7.9 seconds** per search: a sequential scan over both columns. The
-- pre-existing single-term id lookup in the keyword box had the same cost,
-- which is simply never fast enough for a filter someone types into.
--
-- Trigram GIN indexes make a substring match index-accelerated. They are the
-- right tool here rather than a plain btree, because the match has to be a
-- fragment ("123456" finding "2026_PWD_123456_1") and case-insensitive, and
-- btree can serve neither. Note the existing UNIQUE (provider_id, source_id)
-- cannot help: source_id is not its leading column.
--
-- Everything below is guarded so this migration can NEVER abort a boot. The
-- container applies migrations on start, so a failure here would crash-loop
-- the deployment; if the extension is unavailable (a managed instance that
-- withholds it, or a role without rights to create it) the search stays
-- correct and merely keeps its sequential scan.

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_trgm not available (%); tender id search keeps its sequential scan', SQLERRM;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS idx_tenders_tender_no_trgm ON tenders USING gin (tender_no gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_tenders_source_id_trgm ON tenders USING gin (source_id gin_trgm_ops);
  ELSE
    RAISE NOTICE 'skipping trigram indexes for tender id search: pg_trgm is not installed';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'could not create trigram indexes (%); tender id search keeps its sequential scan', SQLERRM;
END $$;
