-- Make tender_corrigenda storable from what the portals actually publish.
--
-- The table has existed since 001 and has never held a row, because nothing
-- wrote to it: the capture side was never built. Its original shape also could
-- not hold what the portals publish, which is why this migration comes first.
--
-- What each source gives us (verified live, 27 November 2026):
--
--   GePNIC (47 portals) -- the home page carries a public "Latest Corrigendum"
--     table, refreshed every 15 minutes and free of the CAPTCHA that guards the
--     portal's corrigendum SEARCH page. Columns: Corrigendum Title, Reference
--     No, Closing Date, Bid Opening Date. There is no corrigendum number and no
--     issue date -- but there ARE the revised closing and opening dates, which
--     are the thing a bidder actually needs.
--   POWERGRID -- the listing's own corrigendum column, e.g. "39998 dated Wed,
--     25-Nov-2026 12:57 PM", with a link to the corrigendum page. Number and
--     issue date, no revised dates.
--   nProcure (Gujarat) and Vupadhi (Telangana / Andhra) -- a corrigendum marker
--     per tender with its revised dates.
--
-- So both corrigendum_number and issue_date have to become optional: requiring
-- either would have thrown away every GePNIC corrigendum, which is the largest
-- source by far. subject is the one field every portal provides.

ALTER TABLE tender_corrigenda ALTER COLUMN corrigendum_number DROP NOT NULL;
ALTER TABLE tender_corrigenda ALTER COLUMN issue_date DROP NOT NULL;

-- The revised dates a corrigendum announces, and when we first saw it (which is
-- NOT the issue date and is never presented as one).
ALTER TABLE tender_corrigenda ADD COLUMN IF NOT EXISTS revised_closing_date timestamptz;
ALTER TABLE tender_corrigenda ADD COLUMN IF NOT EXISTS revised_opening_date timestamptz;
ALTER TABLE tender_corrigenda ADD COLUMN IF NOT EXISTS source_url text;
ALTER TABLE tender_corrigenda ADD COLUMN IF NOT EXISTS first_seen_at timestamptz NOT NULL DEFAULT now();

-- A corrigendum is re-read on every crawl, so the writer needs a conflict
-- target. A stored generated column gives one that works with ON CONFLICT even
-- though the number is optional. Expression indexes cannot be used as a
-- conflict target without repeating the expression at every call site, which is
-- how a dedupe rule drifts from its index.
ALTER TABLE tender_corrigenda
  ADD COLUMN IF NOT EXISTS dedupe_key text
  GENERATED ALWAYS AS (coalesce(corrigendum_number, '') || '|' || subject) STORED;

CREATE UNIQUE INDEX IF NOT EXISTS uq_tender_corrigenda_dedupe
  ON tender_corrigenda (tender_id, dedupe_key);

-- The drawer lists a tender's corrigenda newest-first.
CREATE INDEX IF NOT EXISTS idx_tender_corrigenda_tender
  ON tender_corrigenda (tender_id, issue_date DESC NULLS LAST);
