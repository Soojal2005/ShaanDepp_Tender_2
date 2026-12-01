/**
 * Opportunity analytics — the bidding-pipeline report.
 *
 * One question drives the whole module: for the products and services THIS
 * subscriber sells, what is the government buying, who is buying it, where, how
 * often, and what is coming next? Everything is computed from the tender table
 * on request against the subscriber's keywords; nothing is stored and nothing is
 * estimated. A figure the source never published (an estimated value, a BOQ
 * quantity) is counted as "not published", never as zero.
 *
 * The two states the report keeps strictly apart:
 *
 *   LIVE TENDER       status Open, published, with a submission deadline still
 *                     ahead. A bid can be put in today.
 *   UPCOMING PROJECT  two kinds, always labelled as such:
 *                       'announced' — a real tender row the portal has published
 *                                     but whose bidding window has not opened
 *                                     (future publish date, or no deadline yet);
 *                       'expected'  — NOT a tender. A forecast: a department that
 *                                     has bought this repeatedly is due to buy
 *                                     again. Derived from the published history
 *                                     (occurrences + median gap), carries its own
 *                                     expected window and a confidence, and is
 *                                     never presented as something one can bid on.
 *
 * Together live + announced equal every open tender that matches, so no matching
 * tender falls between the two buckets.
 *
 * ---------------------------------------------------------------------------
 * Why this is ONE statement
 * ---------------------------------------------------------------------------
 * Keyword matching here cannot use the GIN indexes on title_tsv/desc_tsv/boq_tsv.
 * PostgreSQL may not evaluate a non-LEAKPROOF operator (`@@` / ts_match_vq) as an
 * index condition on a table that has row-level security, because the policy must
 * be applied first — so every keyword query degrades to a sequential scan of
 * `tenders` (measured on production: 9.9 ms without RLS, ~17 s under it). That is
 * a property of the database, not of this report, and it makes the number of
 * scans the thing to optimise:
 *
 *   - the matching set is selected ONCE into a MATERIALIZED CTE and every one of
 *     the dozen aggregates reads that, so the report costs one scan, not twelve;
 *   - no table is joined in the scan. An earlier version joined `providers` for
 *     the government-level fallback and the planner drove the whole query from it,
 *     re-scanning the tender heap once per provider (63 passes, 52 s). The
 *     department tiers and provider types are therefore loaded first — two tiny
 *     tables — and passed in as id arrays, leaving the scan single-table.
 */
import { keywordQuery, keywordTsQueryText } from './userInterest.js';

/** The four government levels plus the catch-all, in the order the report shows them. */
export const GOV_LEVELS = ['Central', 'State', 'PSU', 'Municipal', 'Other'];

export const DEFAULTS = { lookbackMonths: 12, horizonDays: 180, maxKeywords: 20 };

/** A fresh placeholder accumulator: add(value) records a parameter and returns its `$n`. */
function params() {
  const values = [];
  const add = (v) => { values.push(v); return `$${values.length}`; };
  return { values, add };
}

/**
 * The department tiers and provider types, as id lists. Two tables of a few dozen
 * rows each, read once so the main scan can stay single-table (see the header).
 */
export async function loadClassification(q) {
  return q.one(`
    SELECT to_regprocedure('public.tender_ids_matching(tsquery[])') IS NOT NULL AS has_keyword_index,
           coalesce((SELECT array_agg(id) FROM departments WHERE tier = 'Central'), '{}')   AS dept_central,
           coalesce((SELECT array_agg(id) FROM departments WHERE tier = 'State'), '{}')     AS dept_state,
           coalesce((SELECT array_agg(id) FROM departments WHERE tier = 'PSU'), '{}')       AS dept_psu,
           coalesce((SELECT array_agg(id) FROM departments WHERE tier = 'Municipal'), '{}') AS dept_municipal,
           coalesce((SELECT array_agg(id) FROM providers WHERE type = 'central_portal'), '{}') AS prov_central,
           coalesce((SELECT array_agg(id) FROM providers WHERE type = 'state_portal'), '{}')   AS prov_state,
           coalesce((SELECT array_agg(id) FROM providers WHERE type = 'psu_direct'), '{}')     AS prov_psu`);
}

/**
 * Which government a tender belongs to.
 *
 * The curated department master (departments.tier) is the best answer but is
 * mapped on only about two rows in five, so the source portal's own type is the
 * fallback, and GeM — one marketplace serving every government — falls back to
 * the buyer hints the crawler captured (org_type 'Central' for a central
 * ministry; otherwise a state on the row means a state buyer). Under 1% of rows
 * reach 'Other'.
 */
function govLevelSql(add, cls) {
  const ints = (v) => `${add(v ?? [])}::int[]`;
  const texts = (v) => `${add(v ?? [])}::text[]`;
  return `CASE
        WHEN t.department_id = ANY(${ints(cls.dept_central)}) THEN 'Central'
        WHEN t.department_id = ANY(${ints(cls.dept_state)}) THEN 'State'
        WHEN t.department_id = ANY(${ints(cls.dept_psu)}) THEN 'PSU'
        WHEN t.department_id = ANY(${ints(cls.dept_municipal)}) THEN 'Municipal'
        WHEN t.provider_id = ANY(${texts(cls.prov_central)}) THEN 'Central'
        WHEN t.provider_id = ANY(${texts(cls.prov_state)}) THEN 'State'
        WHEN t.provider_id = ANY(${texts(cls.prov_psu)}) THEN 'PSU'
        WHEN t.org_type = 'Central' THEN 'Central'
        WHEN t.state_id IS NOT NULL THEN 'State'
        ELSE 'Other'
      END`;
}

// Open and biddable now.
const LIVE = `(t.status = 'Open' AND t.submission_deadline IS NOT NULL AND t.submission_deadline > now()
        AND (t.publish_date IS NULL OR t.publish_date <= now()))`;
// Open, but the bidding window has not started (or has no published closing date yet).
const ANNOUNCED = `(t.status = 'Open' AND (t.publish_date > now() OR t.submission_deadline IS NULL))`;

// Columns the tender cards need, plus this subscriber's watchlist flag.
const tenderCols = (userParam) => `t.id, t.provider_id, t.source_id, t.source_url, t.tender_no, t.title,
          t.description, t.department, t.department_id, t.category, t.category_id, t.state, t.state_id,
          t.city, t.city_id, t.org_type, t.tender_type, t.estimated_value, t.emd_amount, t.emd_status,
          t.tender_fee, t.publish_date, t.prebid_date, t.submission_deadline, t.opening_date, t.status,
          t.has_boq, t.has_documents, s.level AS gov_level,
          EXISTS (SELECT 1 FROM watchlist_items w WHERE w.tender_id = t.id AND w.user_id = ${userParam}) AS watchlisted`;

const num = (v) => (v === null || v === undefined ? null : Number(v));
const int = (v) => (v === null || v === undefined ? 0 : Number(v));
const DAY_MS = 86_400_000;

/** Average days between consecutive tenders, from the count and the span they cover. */
function averageGapDays(count, first, last) {
  if (!first || !last || count < 2) return null;
  const span = new Date(last).getTime() - new Date(first).getTime();
  if (!(span > 0)) return null;
  return Math.round(span / DAY_MS / (count - 1));
}

/** Plain-language cadence for an interval in days. */
export function cadenceOf(gapDays) {
  if (gapDays === null || gapDays === undefined) return 'once';
  if (gapDays < 15) return 'continuous';
  if (gapDays < 46) return 'monthly';
  if (gapDays < 121) return 'quarterly';
  if (gapDays < 271) return 'half_yearly';
  if (gapDays < 460) return 'annual';
  return 'occasional';
}

/**
 * How much the next-cycle forecast can be trusted: how many times it has
 * happened, and how even the gaps were (the spread divided by the typical gap).
 * Never "high" on two occurrences — a single gap proves no rhythm.
 */
export function forecastConfidence(occurrences, medianGapDays, gapSpread) {
  if (!medianGapDays) return 'low';
  const spread = gapSpread === null || gapSpread === undefined ? null : gapSpread / medianGapDays;
  if (occurrences >= 5 && spread !== null && spread <= 0.45) return 'high';
  if (occurrences >= 3 && (spread === null || spread <= 0.8)) return 'medium';
  return 'low';
}

/**
 * Turn one recurring group into an expected-next-cycle window, or null when the
 * history gives no usable rhythm. The window widens with how uneven the gaps
 * have been, and a cycle already overdue is reported as due now rather than
 * backdated into the past.
 */
export function expectedNext(group, { now = Date.now(), horizonDays = DEFAULTS.horizonDays } = {}) {
  const gap = group.medianGapDays;
  if (!gap || !group.lastPublished) return null;
  const last = new Date(group.lastPublished).getTime();
  const slack = Math.min(Math.max(Math.round(gap * 0.3), 3), 60);
  const centre = last + gap * DAY_MS;
  const from = Math.max(centre - slack * DAY_MS, now);
  const to = centre + slack * DAY_MS;
  if (to < now || from > now + horizonDays * DAY_MS) return null;
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    overdue: centre < now,
    daysAway: Math.max(0, Math.round((centre - now) / DAY_MS)),
  };
}

/**
 * Why a cycle has no forecast — the screen must not report "no rhythm" for a
 * department with a perfectly clear rhythm whose next turn simply came and went
 * without a tender. 'lapsed' is a finding in itself: the cycle is overdue by
 * more than its own slack, so either the department has stopped or the tender
 * has not reached us.
 */
export function forecastStatus(group, options = {}) {
  if (group.expectedNext) return 'expected';
  if (!group.medianGapDays || !group.lastPublished) return 'no_rhythm';
  const now = options.now ?? Date.now();
  const due = new Date(group.lastPublished).getTime() + group.medianGapDays * DAY_MS;
  return due < now ? 'lapsed' : 'beyond_horizon';
}

/**
 * Build the whole report. `q` is a query handle already bound to the caller's
 * row-level-security context; the rest is the already-validated scope.
 */
export async function opportunityReport(q, { userId, keywords, levels, stateIds, lookbackMonths, horizonDays }) {
  const back = Number(lookbackMonths);
  const cls = await loadClassification(q);

  const p = params();
  const userParam = p.add(userId);
  const level = govLevelSql(p.add, cls);

  // Keyword scope. Each keyword's match expression is built once and referenced
  // wherever it is needed — a placeholder may appear more than once in one
  // statement, so the per-keyword breakdown costs no extra parameters.
  const matchers = keywords
    .map((keyword) => {
      const tsq = keywordQuery(p.add, keyword);
      return tsq
        ? { keyword, sql: `(t.title_tsv @@ (${tsq}) OR t.desc_tsv @@ (${tsq}) OR t.boq_tsv @@ (${tsq}))` }
        : null;
    })
    .filter(Boolean);

  // With no keywords the scope is the whole market — the deliberate fallback for
  // a subscriber who has not yet told us what they sell.
  //
  // How the keyword filter is applied decides whether this costs 10 ms or 17 s:
  // row-level security stops the `@@` operator being an index condition, so the
  // match is resolved by tender_ids_matching() (migration 025) where the GIN
  // indexes are reachable, and this scan filters on the primary key instead.
  // Until that migration is applied the predicate is inlined as before, which is
  // correct but sequential — so a deploy that runs ahead of its migrations keeps
  // working rather than failing.
  const scanWhere = [];
  if (matchers.length) {
    const tsqueries = keywords.map(keywordTsQueryText).filter(Boolean);
    scanWhere.push(cls.has_keyword_index && tsqueries.length === matchers.length
      ? `t.id IN (SELECT tender_ids_matching(${p.add(tsqueries)}::tsquery[]))`
      : `(${matchers.map((m) => m.sql).join(' OR ')})`);
  }
  if (stateIds.length) scanWhere.push(`t.state_id = ANY(${p.add(stateIds)}::int[])`);
  const levelWhere = levels.length && levels.length < GOV_LEVELS.length
    ? `WHERE z.level = ANY(${p.add(levels)}::text[])`
    : '';

  // The first day of the window's first calendar month, in Indian time, so the
  // month buckets line up with the months the report prints.
  const cutoff = `(date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '${back - 1} months')`;

  // One boolean column per keyword, so the per-keyword breakdown reads the same
  // materialized set as everything else instead of re-matching.
  const keywordFlags = matchers.map((m, i) => `,\n               ${m.sql} AS k${i}`).join('');
  const keywordCols = matchers
    .map((m, i) => `count(*) FILTER (WHERE k${i} AND is_live)::int AS l${i},
                 count(*) FILTER (WHERE k${i} AND is_announced)::int AS a${i},
                 count(*) FILTER (WHERE k${i} AND in_window)::int AS h${i},
                 coalesce(sum(estimated_value) FILTER (WHERE k${i} AND is_live), 0) AS v${i}`)
    .join(',\n                 ');

  const sql = `
    WITH s AS MATERIALIZED (
      -- The matching set, selected once. Single-table on purpose: see the module header.
      SELECT * FROM (
        SELECT t.id, t.department, t.state, t.state_id, t.estimated_value,
               t.publish_date, t.submission_deadline, t.last_source_update,
               coalesce(t.category, 'Uncategorised') AS category,
               ${level} AS level,
               ${LIVE} AS is_live,
               ${ANNOUNCED} AS is_announced,
               (t.publish_date >= ${cutoff}) AS in_window${keywordFlags}
          FROM tenders t
         WHERE ${scanWhere.length ? scanWhere.join(' AND ') : 'TRUE'}
      ) z ${levelWhere}
    ),

    -- Headline figures.
    summary AS (
      SELECT count(*) FILTER (WHERE is_live)::int AS live,
             count(*) FILTER (WHERE is_live AND estimated_value IS NOT NULL)::int AS live_with_value,
             coalesce(sum(estimated_value) FILTER (WHERE is_live), 0) AS live_value,
             max(estimated_value) FILTER (WHERE is_live) AS live_largest,
             count(*) FILTER (WHERE is_live AND submission_deadline <= now() + interval '7 days')::int AS closing_7d,
             count(*) FILTER (WHERE is_live AND submission_deadline <= now() + interval '72 hours')::int AS closing_72h,
             count(*) FILTER (WHERE is_announced)::int AS announced,
             count(DISTINCT department) FILTER (WHERE is_live)::int AS departments,
             count(DISTINCT state) FILTER (WHERE is_live)::int AS states,
             count(*) FILTER (WHERE in_window)::int AS history,
             count(*) FILTER (WHERE publish_date >= now() - interval '7 days')::int AS new_7d,
             count(*) FILTER (WHERE publish_date >= now() - interval '30 days')::int AS new_30d,
             count(*)::int AS matched,
             max(last_source_update) AS data_as_of
        FROM s
    ),

    -- Central vs State vs PSU vs Municipal.
    lvl AS (
      SELECT level,
             count(*) FILTER (WHERE is_live)::int AS live,
             count(*) FILTER (WHERE is_announced)::int AS announced,
             coalesce(sum(estimated_value) FILTER (WHERE is_live), 0) AS live_value,
             count(*) FILTER (WHERE in_window)::int AS history
        FROM s GROUP BY level
    ),

    -- Which departments are issuing them.
    dept AS (
      SELECT department AS label,
             mode() WITHIN GROUP (ORDER BY level) AS level,
             count(*) FILTER (WHERE is_live)::int AS live,
             count(*) FILTER (WHERE is_announced)::int AS announced,
             coalesce(sum(estimated_value) FILTER (WHERE is_live), 0) AS live_value,
             count(*) FILTER (WHERE is_live AND estimated_value IS NOT NULL)::int AS live_with_value,
             max(estimated_value) AS largest,
             count(*) FILTER (WHERE in_window)::int AS history,
             min(publish_date) FILTER (WHERE in_window) AS first_published,
             max(publish_date) AS last_published
        FROM s WHERE department IS NOT NULL
       GROUP BY department
       ORDER BY live DESC, history DESC, label
       LIMIT 15
    ),

    -- Where.
    st AS (
      SELECT state AS label, state_id,
             count(*) FILTER (WHERE is_live)::int AS live,
             count(*) FILTER (WHERE is_announced)::int AS announced,
             coalesce(sum(estimated_value) FILTER (WHERE is_live), 0) AS live_value
        FROM s WHERE state IS NOT NULL
       GROUP BY state, state_id ORDER BY live DESC, label
    ),

    -- Demand per keyword: which product line has the most on the table.
    kw AS (${matchers.length ? `SELECT ${keywordCols} FROM s` : 'SELECT 1 WHERE false'}),

    -- Procurement frequency: tenders published per month across the window.
    mon AS (
      SELECT to_char(date_trunc('month', publish_date AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS month,
             count(*)::int AS count,
             count(*) FILTER (WHERE is_live)::int AS live,
             coalesce(sum(estimated_value), 0) AS value
        FROM s WHERE in_window GROUP BY 1 ORDER BY 1
    ),

    -- Scale of the live opportunities.
    bands AS (
      SELECT count(*) FILTER (WHERE estimated_value < 1000000)::int AS under_10l,
             count(*) FILTER (WHERE estimated_value >= 1000000 AND estimated_value < 10000000)::int AS l10_to_1cr,
             count(*) FILTER (WHERE estimated_value >= 10000000 AND estimated_value < 100000000)::int AS cr1_to_10cr,
             count(*) FILTER (WHERE estimated_value >= 100000000)::int AS over_10cr,
             count(*) FILTER (WHERE estimated_value IS NULL)::int AS undisclosed
        FROM s WHERE is_live
    ),

    -- The three tender lists. Each is a handful of primary-key lookups back into
    -- the tender table for the columns a card needs.
    largest AS (
      SELECT ${tenderCols(userParam)}
        FROM s JOIN tenders t ON t.id = s.id
       WHERE s.is_live AND t.estimated_value IS NOT NULL
       ORDER BY t.estimated_value DESC LIMIT 8
    ),
    closing AS (
      SELECT ${tenderCols(userParam)}
        FROM s JOIN tenders t ON t.id = s.id
       WHERE s.is_live AND t.submission_deadline <= now() + interval '7 days'
       ORDER BY t.submission_deadline LIMIT 10
    ),
    announced AS (
      SELECT ${tenderCols(userParam)}
        FROM s JOIN tenders t ON t.id = s.id
       WHERE s.is_announced
       ORDER BY t.publish_date DESC NULLS LAST, t.id DESC LIMIT 12
    ),

    -- Recurring procurement, and upcoming projects part two: the forecast.
    -- One row per department x what-they-buy that appeared at least twice in the
    -- window: how many times, the typical gap between them (the median, so one
    -- burst cannot stretch it), how even those gaps were, and whether one is
    -- open right now.
    gaps AS (
      SELECT s.*, s.publish_date - lag(s.publish_date)
               OVER (PARTITION BY s.department, s.category ORDER BY s.publish_date) AS gap
        FROM s WHERE s.department IS NOT NULL AND s.publish_date IS NOT NULL AND s.in_window
    ),
    rec AS (
      SELECT department, category,
             mode() WITHIN GROUP (ORDER BY level) AS level,
             mode() WITHIN GROUP (ORDER BY state) AS state,
             count(*)::int AS occurrences,
             count(*) FILTER (WHERE is_live)::int AS live_now,
             count(*) FILTER (WHERE is_announced)::int AS announced_now,
             min(publish_date) AS first_published,
             max(publish_date) AS last_published,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM gap) / 86400) AS median_gap_days,
             stddev_samp(extract(epoch FROM gap) / 86400) AS gap_stddev,
             avg(estimated_value) AS avg_value,
             max(estimated_value) AS largest
        FROM gaps GROUP BY department, category
       HAVING count(*) >= 2
       ORDER BY count(*) DESC, max(publish_date) DESC
       LIMIT 60
    ),

    -- Quantities, where the source published any.
    qcover AS (
      SELECT count(DISTINCT b.tender_id)::int AS with_boq,
             count(DISTINCT b.tender_id) FILTER (WHERE b.quantity IS NOT NULL)::int AS with_quantity,
             count(DISTINCT b.tender_id) FILTER (WHERE b.estimated_rate IS NOT NULL)::int AS with_rate
        FROM tender_boq_items b JOIN s ON s.id = b.tender_id
    ),
    qitems AS (
      SELECT b.item_name, b.unit,
             sum(b.quantity) AS quantity,
             count(DISTINCT b.tender_id)::int AS tenders,
             avg(b.estimated_rate) AS avg_rate,
             sum(b.total_amount) AS total_amount,
             max(s.publish_date) AS last_published
        FROM tender_boq_items b JOIN s ON s.id = b.tender_id
       WHERE b.quantity IS NOT NULL AND b.item_name IS NOT NULL
       GROUP BY b.item_name, b.unit
       ORDER BY tenders DESC, quantity DESC NULLS LAST
       LIMIT 12
    )

    SELECT json_build_object(
      'summary',   (SELECT row_to_json(x) FROM summary x),
      'byLevel',   coalesce((SELECT json_agg(row_to_json(x)) FROM lvl x), '[]'::json),
      'byDept',    coalesce((SELECT json_agg(row_to_json(x)) FROM dept x), '[]'::json),
      'byState',   coalesce((SELECT json_agg(row_to_json(x)) FROM st x), '[]'::json),
      'byKeyword', (SELECT row_to_json(x) FROM kw x),
      'monthly',   coalesce((SELECT json_agg(row_to_json(x)) FROM mon x), '[]'::json),
      'bands',     (SELECT row_to_json(x) FROM bands x),
      'largest',   coalesce((SELECT json_agg(row_to_json(x)) FROM largest x), '[]'::json),
      'closing',   coalesce((SELECT json_agg(row_to_json(x)) FROM closing x), '[]'::json),
      'announced', coalesce((SELECT json_agg(row_to_json(x)) FROM announced x), '[]'::json),
      'recurring', coalesce((SELECT json_agg(row_to_json(x)) FROM rec x), '[]'::json),
      'qcover',    (SELECT row_to_json(x) FROM qcover x),
      'qitems',    coalesce((SELECT json_agg(row_to_json(x)) FROM qitems x), '[]'::json)
    ) AS report`;

  const raw = (await q.one(sql, p.values)).report;
  return shape(raw, { matchers, back, horizonDays });
}

/** Turn the single JSON row into the report the API serves. */
function shape(raw, { matchers, back, horizonDays }) {
  const sum = raw.summary ?? {};
  const levelRows = raw.byLevel ?? [];
  const bands = raw.bands ?? {};

  const byLevel = GOV_LEVELS.map((name) => {
    const row = levelRows.find((r) => r.level === name);
    return {
      level: name,
      live: int(row?.live),
      announced: int(row?.announced),
      liveValue: num(row?.live_value) ?? 0,
      history: int(row?.history),
    };
  }).filter((r) => r.live || r.announced || r.history);

  const byDepartment = (raw.byDept ?? []).map((r) => {
    const avgGap = averageGapDays(int(r.history), r.first_published, r.last_published);
    return {
      department: r.label,
      level: r.level ?? 'Other',
      live: int(r.live),
      announced: int(r.announced),
      liveValue: num(r.live_value) ?? 0,
      liveWithValue: int(r.live_with_value),
      largest: num(r.largest),
      history: int(r.history),
      perMonth: Math.round((int(r.history) / back) * 10) / 10,
      avgGapDays: avgGap,
      cadence: cadenceOf(avgGap),
      lastPublished: r.last_published,
    };
  });

  const stateRows = raw.byState ?? [];
  const stateTotal = stateRows.reduce((n, r) => n + int(r.live), 0);
  const byState = stateRows.slice(0, 8).map((r) => ({
    state: r.label,
    stateId: r.state_id,
    live: int(r.live),
    announced: int(r.announced),
    liveValue: num(r.live_value) ?? 0,
    share: stateTotal ? Math.round((int(r.live) / stateTotal) * 1000) / 10 : 0,
  }));
  const restStates = stateRows.slice(8);
  if (restStates.length) {
    const live = restStates.reduce((n, r) => n + int(r.live), 0);
    byState.push({
      state: null,
      stateId: null,
      live,
      announced: restStates.reduce((n, r) => n + int(r.announced), 0),
      liveValue: restStates.reduce((n, r) => n + (num(r.live_value) ?? 0), 0),
      share: stateTotal ? Math.round((live / stateTotal) * 1000) / 10 : 0,
      isOther: true,
      otherCount: restStates.length,
    });
  }

  const kwRow = raw.byKeyword ?? {};
  const byKeyword = matchers
    .map((m, i) => ({
      keyword: m.keyword,
      live: int(kwRow[`l${i}`]),
      announced: int(kwRow[`a${i}`]),
      history: int(kwRow[`h${i}`]),
      liveValue: num(kwRow[`v${i}`]) ?? 0,
    }))
    .sort((a, b) => b.live - a.live || b.history - a.history);

  // Every calendar month in the window, with zero where nothing was published,
  // so the bars show the gaps in a procurement rhythm instead of hiding them.
  const monthIndex = new Map((raw.monthly ?? []).map((m) => [m.month, m]));
  const monthly = [];
  const base = new Date();
  for (let i = back - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() - i, 1));
    const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    monthly.push({
      month,
      count: int(monthIndex.get(month)?.count),
      live: int(monthIndex.get(month)?.live),
      value: num(monthIndex.get(month)?.value) ?? 0,
    });
  }

  const recurring = (raw.recurring ?? []).map((r) => {
    const medianGapDays = r.median_gap_days === null || r.median_gap_days === undefined
      ? null
      : Math.round(Number(r.median_gap_days));
    const group = {
      department: r.department,
      category: r.category,
      level: r.level ?? 'Other',
      state: r.state,
      occurrences: int(r.occurrences),
      liveNow: int(r.live_now),
      announcedNow: int(r.announced_now),
      firstPublished: r.first_published,
      lastPublished: r.last_published,
      medianGapDays,
      gapSpread: num(r.gap_stddev),
      cadence: cadenceOf(medianGapDays),
      avgValue: num(r.avg_value),
      largest: num(r.largest),
    };
    group.confidence = forecastConfidence(group.occurrences, medianGapDays, group.gapSpread);
    group.expectedNext = expectedNext(group, { horizonDays });
    group.forecastStatus = forecastStatus(group);
    if (group.forecastStatus === 'lapsed') {
      group.overdueByDays = Math.round(
        (Date.now() - (new Date(group.lastPublished).getTime() + medianGapDays * DAY_MS)) / DAY_MS);
    }
    return group;
  });

  // The forecast list: soonest first, surest first within a day.
  //
  // A cycle with a tender open right now stays on this list — for anything bought
  // monthly or more often that is the normal case, and "one open now, the next due
  // in about a fortnight" is the whole point of a pipeline. `liveNow` travels with
  // the row so the screen can say so rather than implying nothing is open.
  const sureness = { high: 0, medium: 1, low: 2 };
  const expected = recurring
    .filter((g) => g.expectedNext)
    .sort((a, b) => a.expectedNext.daysAway - b.expectedNext.daysAway
      || sureness[a.confidence] - sureness[b.confidence]
      || b.occurrences - a.occurrences)
    .slice(0, 25);

  const qcover = raw.qcover ?? {};
  return {
    summary: {
      liveTenders: int(sum.live),
      liveWithValue: int(sum.live_with_value),
      liveValueUndisclosed: int(sum.live) - int(sum.live_with_value),
      liveValue: num(sum.live_value) ?? 0,
      largestLive: num(sum.live_largest),
      closingIn7Days: int(sum.closing_7d),
      closingIn72Hours: int(sum.closing_72h),
      upcomingAnnounced: int(sum.announced),
      upcomingExpected: expected.length,
      departments: int(sum.departments),
      states: int(sum.states),
      publishedInWindow: int(sum.history),
      newLast7Days: int(sum.new_7d),
      newLast30Days: int(sum.new_30d),
      matchedTotal: int(sum.matched),
      recurringCycles: recurring.filter((g) => g.medianGapDays !== null).length,
      dataAsOf: sum.data_as_of ?? null,
    },
    byLevel,
    byDepartment,
    byState,
    byKeyword,
    monthly,
    valueBands: {
      under10Lakh: int(bands.under_10l),
      tenLakhTo1Crore: int(bands.l10_to_1cr),
      oneToTenCrore: int(bands.cr1_to_10cr),
      over10Crore: int(bands.over_10cr),
      undisclosed: int(bands.undisclosed),
    },
    largestLive: raw.largest ?? [],
    closingSoon: raw.closing ?? [],
    announced: raw.announced ?? [],
    recurring,
    expected,
    quantities: (raw.qitems ?? []).map((r) => ({
      item: r.item_name,
      unit: r.unit,
      quantity: num(r.quantity),
      tenders: int(r.tenders),
      avgRate: num(r.avg_rate),
      totalAmount: num(r.total_amount),
      lastPublished: r.last_published,
    })),
    quantityCoverage: {
      tendersWithBoq: int(qcover.with_boq),
      tendersWithQuantity: int(qcover.with_quantity),
      tendersWithRate: int(qcover.with_rate),
    },
  };
}
