/**
 * Market analytics for the "Reports & Analytics" page: catalogue-wide figures
 * computed from the tenders table, plus a results (award) summary from
 * historical_awards. Nothing is hard-coded and nothing is estimated — a tender
 * with no published value is counted as "undisclosed", never as zero.
 *
 * These are the whole-market aggregates (every tracked tender) by default, but
 * the same shape can be scoped to one subscriber's interest (their active alert
 * profiles' keywords, states and observed value band) so the Reports page can
 * answer "the whole market" OR "the part of it I care about" — the Dashboard is
 * always personalized; here it is a toggle.
 *
 * PERFORMANCE: the tenders heap is large and wide (tsvector + long text
 * columns), so a full scan is expensive and the seven catalogue aggregates
 * must each see every row. They are therefore folded into ONE statement that
 * scans the heap a single time via a MATERIALIZED CTE and derives every
 * aggregate from that small in-memory set (~6x fewer scans). The whole payload
 * is then cached process-wide with stale-while-revalidate (see
 * getMarketOverview), so a page load never waits on the scan except on a cold
 * cache. The whole-market data is identical for every viewer, so that cache is
 * global and its compute runs under system scope; the interest-scoped variant
 * is per-subscriber and has its own small cache (see getInterestOverview).
 */

import { getGemAwardActivitySnapshot } from './gemAwardActivity.js';
import { hasKeywordIndex, interestWhere, loadUserInterest } from './userInterest.js';

const OPEN = (a) => `(${a}.status = 'Open' AND (${a}.submission_deadline IS NULL OR ${a}.submission_deadline > now()))`;
const num = (v) => (v === null || v === undefined ? null : Number(v));
const round = (v, d = 2) => (v === null || v === undefined ? null : Math.round(Number(v) * 10 ** d) / 10 ** d);

/** A params array plus the `add` closure interestWhere and friends expect. */
const binder = () => {
  const params = [];
  return { params, add: (v) => { params.push(v); return `$${params.length}`; } };
};

/**
 * Historical-awards predicate for an interest: keyword match across the award's
 * free-text title/item, plus the interest's states. The awards tables carry no
 * tsvector, so this is a plain ILIKE-OR (LIKE metacharacters in a user keyword
 * are escaped so they match literally). Empty array = no scoping.
 */
function awardInterestWhere(add, interest) {
  if (!interest?.hasInterest) return [];
  const where = [];
  const escapeLike = (s) => String(s).replace(/[\\%_]/g, '\\$&');
  const kws = (interest.keywords ?? []).filter((k) => String(k).trim());
  if (kws.length) {
    const ors = kws.map((k) => {
      const p = add(`%${escapeLike(k)}%`);
      return `(a.tender_title ILIKE ${p} OR a.item_name ILIKE ${p})`;
    });
    where.push(`(${ors.join(' OR ')})`);
  }
  if (interest.stateIds?.length) where.push(`a.state_id = ANY(${add(interest.stateIds)}::int[])`);
  return where;
}

/**
 * Compute the full market-analytics payload. Read-only; runs under the caller's
 * (RLS) context. Prefer getMarketOverview() / getInterestOverview() in request
 * paths — this is the uncached worker.
 *
 * With `interest` (a loadUserInterest result that `hasInterest`), every figure
 * is scoped to that subscriber's keywords/states/value band: the tender heap via
 * interestWhere, the awards via awardInterestWhere. `keywordIndex` turns on the
 * RLS-safe primary-key narrowing (see userInterest.keywordIdFilter) so the scan
 * stays fast. Without `interest`, it is the whole market, exactly as before.
 * @param q an open DB handle (user or system scope)
 */
export async function marketOverview(q, { interest = null, keywordIndex = false } = {}) {
  const scoped = Boolean(interest?.hasInterest);

  // --- One heap scan -> every catalogue aggregate ----------------------------
  // Scoping lives in the single MATERIALIZED base CTE, so every aggregate below
  // derives from the same in-interest row set with no extra scans.
  const b = OPEN('b');
  const base = binder();
  let baseFilter = '';
  if (scoped) {
    const { where } = interestWhere(base.add, interest, { openOnly: false, keywordIndex });
    if (where.length) baseFilter = `WHERE ${where.join(' AND ')}`;
  }
  const row = await q.one(`
    WITH base AS MATERIALIZED (
      SELECT state, department, category, provider_id, estimated_value, status,
             submission_deadline, publish_date, last_source_update
        FROM tenders t
        ${baseFilter}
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
    ) AS payload`, base.params);
  const m = row.payload;
  const kpi = m.kpi;

  // --- Biggest live opportunities (fast: indexed, LIMIT 8) -------------------
  const chv = binder();
  const chvWhere = [OPEN('t'), 't.estimated_value IS NOT NULL', 't.submission_deadline IS NOT NULL',
    `t.submission_deadline <= now() + interval '60 days'`];
  if (scoped) chvWhere.push(...interestWhere(chv.add, interest, { openOnly: false, keywordIndex }).where);
  const closingHighValue = await q.many(`
    SELECT t.id, t.title, t.department, t.state, t.estimated_value, t.submission_deadline,
           t.provider_id, t.tender_no, t.source_id
      FROM tenders t
     WHERE ${chvWhere.join(' AND ')}
     ORDER BY t.estimated_value DESC, t.submission_deadline LIMIT 8`, chv.params);

  // --- Results (awards) summary (fast: small tables) -------------------------
  const SPREAD = `CASE WHEN a.l1_amount IS NOT NULL AND a.estimated_value IS NOT NULL
                       THEN (a.l1_amount - a.estimated_value) / a.estimated_value * 100 END`;
  const aw = binder();
  const awFilter = scoped ? awardInterestWhere(aw.add, interest) : [];
  const awWhere = awFilter.length ? `WHERE ${awFilter.join(' AND ')}` : '';
  const awards = await q.one(`
    SELECT count(*)::int AS total,
           count(a.l1_amount)::int AS with_rate,
           coalesce(sum(a.awarded_value), 0) AS total_awarded,
           count(${SPREAD})::int AS with_spread,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ${SPREAD}) AS median_spread,
           max(a.award_date) AS latest_award
      FROM historical_awards a ${awWhere}`, aw.params);
  const tw = binder();
  const twFilter = scoped ? awardInterestWhere(tw.add, interest) : [];
  const twWhere = twFilter.length ? `WHERE ${twFilter.join(' AND ')}` : '';
  const topWinners = awards.total > 0
    ? await q.many(`
        SELECT min(b.bidder_name) AS name, count(*) FILTER (WHERE b.is_l1)::int AS wins,
               sum(a.awarded_value) FILTER (WHERE b.is_l1) AS won_value
          FROM award_bidders b JOIN historical_awards a ON a.id = b.award_id
         ${twWhere}
         GROUP BY lower(btrim(b.bidder_name))
        HAVING count(*) FILTER (WHERE b.is_l1) > 0
         ORDER BY count(*) FILTER (WHERE b.is_l1) DESC, won_value DESC NULLS LAST LIMIT 8`, tw.params)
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
    // GeM award-activity market signal — counts of awarded bids/RAs on GeM's
    // login-free listing (no winner/value; that view is gated). null when the
    // feature is off or the snapshot has not been computed yet (see
    // gemAwardActivity.js). Whole-market context, so it rides both scopes.
    gemAwardActivity: getGemAwardActivitySnapshot(),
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

// ---------------------------------------------------------------------------
// Interest-scoped overview (the "In my interest" toggle on Reports).
//
// Unlike the whole-market payload, this differs per subscriber, so it cannot
// use the single global cache. It is keyed by a signature of the interest
// itself (not the user id), so two people with the same profile share a copy,
// and it is short-lived — interest changes the moment an alert profile is
// edited. The compute reuses the same keyword fast-path the dashboard does, so
// a scoped scan is cheap; the cache only smooths rapid reloads of the page.
// ---------------------------------------------------------------------------
const INTEREST_TTL_MS = 5 * 60 * 1000;
const INTEREST_MAX_ENTRIES = 200;
const interestCache = new Map(); // signature -> { data, at }

/** The public, non-sensitive summary of what a scoped view is based on. */
const summarizeInterest = (i) => ({
  keywords: i.keywords ?? [],
  stateIds: i.stateIds ?? [],
  preferredState: i.preferredState ?? null,
  valueMin: i.valueMin ?? null,
  valueMax: i.valueMax ?? null,
});

const interestSignature = (i) => JSON.stringify({
  k: [...(i.keywords ?? [])].sort(),
  s: [...(i.stateIds ?? [])].sort((a, b) => a - b),
  vmin: i.valueMin ?? null,
  vmax: i.valueMax ?? null,
});

/**
 * Market overview scoped to one subscriber's interest. Must run under that
 * user's RLS context (it reads their alert profiles). Returns the same payload
 * shape as getMarketOverview plus `scope: 'interest'`, `hasInterest`, and an
 * `interest` summary; when the subscriber has no interest yet it returns that
 * fact (and no figures) so the page can prompt them to set alerts rather than
 * show an empty market.
 * @param q a DB handle in the subscriber's (user) scope
 * @param userId the signed-in subscriber
 */
export async function getInterestOverview(q, userId, { maxAgeMs = INTEREST_TTL_MS } = {}) {
  const interest = await loadUserInterest(q, userId);
  if (!interest.hasInterest) {
    return { scope: 'interest', hasInterest: false, interest: summarizeInterest(interest) };
  }
  const sig = interestSignature(interest);
  const hit = interestCache.get(sig);
  if (hit && Date.now() - hit.at < maxAgeMs) {
    return { ...hit.data, cachedAt: new Date(hit.at).toISOString() };
  }
  const keywordIndex = await hasKeywordIndex(q);
  const data = await marketOverview(q, { interest, keywordIndex });
  const payload = { ...data, scope: 'interest', hasInterest: true, interest: summarizeInterest(interest) };
  const at = Date.now();
  interestCache.set(sig, { data: payload, at });
  // Bound the map: drop the oldest entry when it grows past the cap.
  if (interestCache.size > INTEREST_MAX_ENTRIES) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, val] of interestCache) if (val.at < oldestAt) { oldestAt = val.at; oldestKey = key; }
    if (oldestKey !== null) interestCache.delete(oldestKey);
  }
  return { ...payload, cachedAt: new Date(at).toISOString() };
}

/** Test seam: drop the per-interest cache. */
export function _resetInterestOverviewCache() {
  interestCache.clear();
}
