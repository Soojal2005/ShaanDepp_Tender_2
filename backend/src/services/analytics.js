/**
 * Market analytics for the "Reports & Analytics" page: catalogue-wide figures
 * computed from the tenders table, plus a results (award) summary from
 * historical_awards. Nothing is hard-coded and nothing is estimated — a tender
 * with no published value is counted as "undisclosed", never as zero.
 *
 * These are the whole-market aggregates (every tracked tender), distinct from
 * the Dashboard, whose figures are personalized to the subscriber's interest.
 *
 * PERFORMANCE: the tenders heap is large and wide (tsvector + long text
 * columns), so a full scan is expensive and the seven catalogue aggregates
 * must each see every row. They are therefore folded into ONE statement that
 * scans the heap a single time via a MATERIALIZED CTE and derives every
 * aggregate from that small in-memory set (~6x fewer scans). The whole payload
 * is then cached process-wide with stale-while-revalidate (see
 * getMarketOverview), so a page load never waits on the scan except on a cold
 * cache. The data is identical for every viewer, so the cache is global and the
 * compute runs under system scope.
 */

const OPEN = (a) => `(${a}.status = 'Open' AND (${a}.submission_deadline IS NULL OR ${a}.submission_deadline > now()))`;
const num = (v) => (v === null || v === undefined ? null : Number(v));
const round = (v, d = 2) => (v === null || v === undefined ? null : Math.round(Number(v) * 10 ** d) / 10 ** d);

/**
 * Compute the full market-analytics payload. Read-only; runs under the caller's
 * (RLS) context. Prefer getMarketOverview() in request paths — this is the
 * uncached worker.
 * @param q an open DB handle (user or system scope)
 */
export async function marketOverview(q) {
  // --- One heap scan -> every catalogue aggregate ----------------------------
  const b = OPEN('b');
  const row = await q.one(`
    WITH base AS MATERIALIZED (
      SELECT state, department, category, provider_id, estimated_value, status,
             submission_deadline, publish_date, last_source_update
        FROM tenders
    )
    SELECT json_build_object(
      'kpi', (SELECT row_to_json(k) FROM (
         SELECT count(*)::int AS total,
                count(*) FILTER (WHERE ${b})::int AS open,
                count(*) FILTER (WHERE ${b} AND b.submission_deadline <= now() + interval '72 hours')::int AS closing_soon,
                count(*) FILTER (WHERE b.publish_date >= now() - interval '30 days')::int AS new_30d,
                coalesce(sum(b.estimated_value), 0) AS total_value,
                coalesce(sum(b.estimated_value) FILTER (WHERE ${b}), 0) AS open_value,
                count(*) FILTER (WHERE b.estimated_value IS NOT NULL)::int AS with_value,
                count(DISTINCT b.state)::int AS states_covered,
                count(DISTINCT b.department)::int AS departments_covered,
                count(DISTINCT b.provider_id)::int AS sources,
                max(b.last_source_update) AS data_as_of,
                count(*) FILTER (WHERE b.estimated_value > 0 AND b.estimated_value < 1000000)::int AS under_10l,
                count(*) FILTER (WHERE b.estimated_value >= 1000000 AND b.estimated_value < 10000000)::int AS l10_to_1cr,
                count(*) FILTER (WHERE b.estimated_value >= 10000000 AND b.estimated_value < 100000000)::int AS cr1_to_10cr,
                count(*) FILTER (WHERE b.estimated_value >= 100000000)::int AS over_10cr,
                count(*) FILTER (WHERE b.estimated_value IS NULL)::int AS undisclosed
           FROM base b) k),
      'trend', (SELECT coalesce(json_agg(t ORDER BY t.month), '[]'::json) FROM (
         SELECT to_char(date_trunc('month', b.publish_date AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS month,
                count(*)::int AS count, coalesce(sum(b.estimated_value), 0) AS value
           FROM base b
          WHERE b.publish_date IS NOT NULL AND b.publish_date >= now() - interval '18 months'
          GROUP BY 1) t),
      'topDepartments', (SELECT coalesce(json_agg(d ORDER BY d.count DESC, d.label), '[]'::json) FROM (
         SELECT b.department AS label, count(*)::int AS count, coalesce(sum(b.estimated_value), 0) AS value,
                count(*) FILTER (WHERE ${b})::int AS open
           FROM base b WHERE b.department IS NOT NULL GROUP BY b.department ORDER BY count DESC, label LIMIT 12) d),
      'topStates', (SELECT coalesce(json_agg(s ORDER BY s.count DESC, s.label), '[]'::json) FROM (
         SELECT b.state AS label, count(*)::int AS count, coalesce(sum(b.estimated_value), 0) AS value
           FROM base b WHERE b.state IS NOT NULL GROUP BY b.state ORDER BY count DESC, label LIMIT 15) s),
      'categories', (SELECT coalesce(json_agg(c ORDER BY c.count DESC, c.label), '[]'::json) FROM (
         SELECT b.category AS label, count(*)::int AS count, coalesce(sum(b.estimated_value), 0) AS value
           FROM base b WHERE b.category IS NOT NULL GROUP BY b.category ORDER BY count DESC, label LIMIT 12) c),
      'sources', (SELECT coalesce(json_agg(json_build_object(
                    'id', s.id, 'label', coalesce(p.name, s.id), 'count', s.count, 'open', s.open
                  ) ORDER BY s.count DESC), '[]'::json)
         FROM (SELECT b.provider_id AS id, count(*)::int AS count, count(*) FILTER (WHERE ${b})::int AS open
                 FROM base b GROUP BY b.provider_id ORDER BY count DESC LIMIT 12) s
         LEFT JOIN providers p ON p.id = s.id)
    ) AS payload`);
  const m = row.payload;
  const kpi = m.kpi;

  // --- Biggest live opportunities (fast: indexed, LIMIT 8) -------------------
  const closingHighValue = await q.many(`
    SELECT t.id, t.title, t.department, t.state, t.estimated_value, t.submission_deadline,
           t.provider_id, t.tender_no, t.source_id
      FROM tenders t
     WHERE ${OPEN('t')} AND t.estimated_value IS NOT NULL AND t.submission_deadline IS NOT NULL
       AND t.submission_deadline <= now() + interval '60 days'
     ORDER BY t.estimated_value DESC, t.submission_deadline LIMIT 8`);

  // --- Results (awards) summary (fast: small tables) -------------------------
  const SPREAD = `CASE WHEN a.l1_amount IS NOT NULL AND a.estimated_value IS NOT NULL
                       THEN (a.l1_amount - a.estimated_value) / a.estimated_value * 100 END`;
  const awards = await q.one(`
    SELECT count(*)::int AS total,
           count(a.l1_amount)::int AS with_rate,
           coalesce(sum(a.awarded_value), 0) AS total_awarded,
           count(${SPREAD})::int AS with_spread,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ${SPREAD}) AS median_spread,
           max(a.award_date) AS latest_award
      FROM historical_awards a`);
  const topWinners = awards.total > 0
    ? await q.many(`
        SELECT min(b.bidder_name) AS name, count(*) FILTER (WHERE b.is_l1)::int AS wins,
               sum(a.awarded_value) FILTER (WHERE b.is_l1) AS won_value
          FROM award_bidders b JOIN historical_awards a ON a.id = b.award_id
         GROUP BY lower(btrim(b.bidder_name))
        HAVING count(*) FILTER (WHERE b.is_l1) > 0
         ORDER BY count(*) FILTER (WHERE b.is_l1) DESC, won_value DESC NULLS LAST LIMIT 8`)
    : [];

  return {
    generatedAt: new Date().toISOString(),
    kpi: {
      total: kpi.total,
      open: kpi.open,
      closingSoon: kpi.closing_soon,
      new30d: kpi.new_30d,
      totalValue: num(kpi.total_value),
      openValue: num(kpi.open_value),
      withValue: kpi.with_value,
      valueDisclosedPct: kpi.total ? round((kpi.with_value / kpi.total) * 100, 1) : null,
      statesCovered: kpi.states_covered,
      departmentsCovered: kpi.departments_covered,
      sources: kpi.sources,
      dataAsOf: kpi.data_as_of,
    },
    trend: m.trend.map((r) => ({ month: r.month, count: r.count, value: num(r.value) })),
    topDepartments: m.topDepartments.map((r) => ({ label: r.label, count: r.count, value: num(r.value), open: r.open })),
    topStates: m.topStates.map((r) => ({ label: r.label, count: r.count, value: num(r.value) })),
    categories: m.categories.map((r) => ({ label: r.label, count: r.count, value: num(r.value) })),
    sources: m.sources.map((r) => ({ id: r.id, label: r.label, count: r.count, open: r.open })),
    valueBands: {
      under10L: kpi.under_10l,
      l10to1cr: kpi.l10_to_1cr,
      cr1to10cr: kpi.cr1_to_10cr,
      over10cr: kpi.over_10cr,
      undisclosed: kpi.undisclosed,
    },
    closingHighValue: closingHighValue.map((r) => ({
      id: r.id, title: r.title, department: r.department, state: r.state,
      estimatedValue: num(r.estimated_value), deadline: r.submission_deadline,
      providerId: r.provider_id, tenderNo: r.tender_no, sourceId: r.source_id,
    })),
    results: {
      total: awards.total,
      withRate: awards.with_rate,
      totalAwarded: num(awards.total_awarded),
      medianSpreadPct: awards.with_spread >= 5 ? round(awards.median_spread) : null,
      latestAward: awards.latest_award,
      topWinners: topWinners.map((r) => ({ name: r.name, wins: r.wins, wonValue: num(r.won_value) })),
    },
  };
}

// ---------------------------------------------------------------------------
// Process-wide cache with stale-while-revalidate.
//
// The payload is identical for every viewer and the compute is a multi-second
// heap scan, so we keep one copy per process: a request returns it instantly
// while it is fresh, returns the stale copy and refreshes in the background
// once it ages past TTL, and only blocks when there is no copy at all (the
// first request after a cold start — the scheduled refresh job and the
// boot-time warm-up normally fill it before any user arrives).
// ---------------------------------------------------------------------------
const TTL_MS = 15 * 60 * 1000;
let cache = { data: null, at: 0, inflight: null };

/** Recompute under system scope and replace the cached copy. */
export async function refreshMarketOverview(db) {
  const data = await db.withContext({ scope: 'system' }, (q) => marketOverview(q));
  cache = { ...cache, data, at: Date.now() };
  return data;
}

/** Cached market overview for request paths. Returns {...payload, cachedAt}. */
export async function getMarketOverview(db, { maxAgeMs = TTL_MS } = {}) {
  const fresh = cache.data && Date.now() - cache.at < maxAgeMs;
  if (!fresh && !cache.inflight) {
    cache.inflight = refreshMarketOverview(db)
      .catch((err) => { if (!cache.data) throw err; })
      .finally(() => { cache.inflight = null; });
  }
  if (cache.data) return { ...cache.data, cachedAt: new Date(cache.at).toISOString() };
  await cache.inflight;
  return { ...cache.data, cachedAt: new Date(cache.at).toISOString() };
}

/** Test seam: drop the cached copy. */
export function _resetMarketOverviewCache() {
  cache = { data: null, at: 0, inflight: null };
}
