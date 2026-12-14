-- Budget allocation data from government sources (data.gov.in, indiabudget.gov.in).
-- Maps department-wise fiscal spending to tender categories for forecasting.
-- Phase B: populated by a data-import job; the forecast service works without it.

CREATE TABLE IF NOT EXISTS budget_allocations (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fiscal_year     text NOT NULL,            -- e.g. '2025-26'
  ministry        text,                     -- Union ministry name
  department      text NOT NULL,            -- department / demand name
  scheme          text,                     -- scheme or programme name
  sector          text,                     -- mapped sector (Infrastructure, IT, Health, etc.)
  allocation_be   numeric,                  -- Budget Estimate (in crore)
  allocation_re   numeric,                  -- Revised Estimate (in crore)
  actual          numeric,                  -- Actual expenditure (in crore)
  source          text NOT NULL DEFAULT 'manual', -- 'data_gov_in', 'indiabudget', 'manual'
  source_url      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (fiscal_year, department, scheme, source)
);

CREATE INDEX IF NOT EXISTS idx_budget_alloc_dept ON budget_allocations (department);
CREATE INDEX IF NOT EXISTS idx_budget_alloc_sector ON budget_allocations (sector);
CREATE INDEX IF NOT EXISTS idx_budget_alloc_year ON budget_allocations (fiscal_year);

-- RLS: budget data is public read, admin write.
ALTER TABLE budget_allocations ENABLE ROW LEVEL SECURITY;
CREATE POLICY budget_alloc_read ON budget_allocations FOR SELECT USING (true);
CREATE POLICY budget_alloc_admin ON budget_allocations FOR ALL
  USING (current_setting('app.role', true) = 'service')
  WITH CHECK (current_setting('app.role', true) = 'service');
