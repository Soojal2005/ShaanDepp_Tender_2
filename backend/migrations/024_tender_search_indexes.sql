-- Make the tender search fast on a six-figure catalogue.
--
-- Measured on the live database (111,089 tenders, 65,261 of them open) there was
-- no index at all on `tenders.status`, and not one of the three sort orders the
-- search offers could be served by an index:
--
--   * the default `deadline` sort led with the expression
--     `(submission_deadline IS NULL)`, which no index covers;
--   * `published` asks for `publish_date DESC NULLS LAST` while
--     idx_tenders_publish is `(publish_date DESC)` -- i.e. NULLS FIRST, the
--     opposite end -- so it cannot supply the order either;
--   * `value` asks for `estimated_value DESC NULLS LAST` while
--     idx_tenders_value is plain ascending.
--
-- So every search sorted its whole matching set, and the `count(*)` beside it
-- scanned the table because the status filter had nothing to stand on. Each
-- index below leads with `status` because every search but "all statuses"
-- constrains it to a single value, which leaves the remaining columns in exactly
-- the order the ORDER BY wants, and makes the row count an index-only scan.
--
-- The tie-breaker (`id DESC`) is part of each index so the ordering is total and
-- the planner needs no final sort step for a page of results.
--
-- Everything is guarded so this migration can never abort a boot: if an index
-- cannot be built the search stays correct and merely keeps its sort.
--
-- NOTE: migrations run inside a transaction here, so these are plain
-- CREATE INDEX and they take a brief ACCESS EXCLUSIVE lock on `tenders`
-- (seconds at this row count). To avoid the lock entirely, create them with
-- CREATE INDEX CONCURRENTLY by hand first -- the IF NOT EXISTS below then makes
-- this migration a no-op.

DO $$
BEGIN
  -- Default search: status = 'Open' ordered by soonest deadline.
  CREATE INDEX IF NOT EXISTS idx_tenders_status_deadline
    ON tenders (status, submission_deadline ASC NULLS LAST, id DESC);
  -- "Newest first".
  CREATE INDEX IF NOT EXISTS idx_tenders_status_publish
    ON tenders (status, publish_date DESC NULLS LAST, id DESC);
  -- "Highest value first".
  CREATE INDEX IF NOT EXISTS idx_tenders_status_value
    ON tenders (status, estimated_value DESC NULLS LAST, id DESC);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'could not create tender search indexes (%); search keeps its sort', SQLERRM;
END $$;

-- The filter panel's counts group by these four columns over the same filtered
-- set, once each per search. Leading with `status` lets each GROUP BY run as an
-- index-only scan of just the open rows instead of a pass over the table.
DO $$
BEGIN
  CREATE INDEX IF NOT EXISTS idx_tenders_status_dept ON tenders (status, department_id);
  CREATE INDEX IF NOT EXISTS idx_tenders_status_state ON tenders (status, state_id);
  CREATE INDEX IF NOT EXISTS idx_tenders_status_city ON tenders (status, city_id);
  CREATE INDEX IF NOT EXISTS idx_tenders_status_category ON tenders (status, category_id);
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'could not create tender facet indexes (%); facet counts keep their scan', SQLERRM;
END $$;
