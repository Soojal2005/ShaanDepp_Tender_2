/**
 * Tender forecast analytics for the Reports & Analytics dashboard.
 *
 * Detects recurring procurement patterns from the tenders table (same department
 * × category appearing repeatedly) and projects the next expected occurrence.
 * Scoped to either the whole market or a subscriber's interest (keywords/states).
 *
 * Uses the same recurring-pattern engine as opportunities.js but optimized for
 * the dashboard: broader scan (all departments, not just keyword matches), and
 * aggregated into a timeline suitable for charts.
 */

import { hasKeywordIndex, interestWhere, loadUserInterest } from './userInterest.js';

const num = (v) => (v === null || v === undefined ? null : Number(v));
const int = (v) => (v === null || v === undefined ? 0 : Number(v));
const round = (v, d = 2) => (v === null || v === undefined ? null : Math.round(Number(v) * 10 ** d) / 10 ** d);
const DAY_MS = 86_400_000;

const binder = () => {
  const params = [];
  return { params, add: (v) => { params.push(v); return `$${params.length}`; } };
};

function cadenceOf(gapDays) {
  if (gapDays === null || gapDays === undefined) return 'once';
  if (gapDays < 15) return 'continuous';
  if (gapDays < 46) return 'monthly';
  if (gapDays < 121) return 'quarterly';
  if (gapDays < 271) return 'half_yearly';
  if (gapDays < 460) return 'annual';
  return 'occasional';
}

function forecastConfidence(occurrences, medianGapDays, gapSpread) {
  if (!medianGapDays) return 'low';
  const spread = gapSpread === null || gapSpread === undefined ? null : gapSpread / medianGapDays;
  if (occurrences >= 5 && spread !== null && spread <= 0.45) return 'high';
  if (occurrences >= 3 && (spread === null || spread <= 0.8)) return 'medium';
  return 'low';
}

function expectedNext(group, { now = Date.now(), horizonDays = 180 } = {}) {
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
    centreDate: new Date(centre).toISOString(),
    overdue: centre < now,
    daysAway: Math.max(0, Math.round((centre - now) / DAY_MS)),
  };
}

/**
 * Compute the forecast analytics payload.
 * @param q  DB handle (user scope for interest, system scope for market)
 * @param {{ interest?, keywordIndex? }} options
 */
export async function forecastOverview(q, { interest = null, keywordIndex = false } = {}) {
  const scoped = Boolean(interest?.hasInterest);
  const b = binder();

  let baseFilter = '';
  if (scoped) {
    const { where } = interestWhere(b.add, interest, { openOnly: false, keywordIndex });
    if (where.length) baseFilter = `WHERE ${where.join(' AND ')}`;
  }

  const row = await q.one(`
    WITH base AS MATERIALIZED (
      SELECT t.department, t.category, t.state, t.state_id, t.estimated_value,
             t.publish_date, t.submission_deadline, t.status,
             CASE WHEN t.department_id = ANY(
               coalesce((SELECT array_agg(id) FROM departments WHERE tier = 'Central'), '{}')
             ) THEN 'Central'
             WHEN t.department_id = ANY(
               coalesce((SELECT array_agg(id) FROM departments WHERE tier = 'State'), '{}')
             ) THEN 'State'
             WHEN t.department_id = ANY(
               coalesce((SELECT array_agg(id) FROM departments WHERE tier = 'PSU'), '{}')
             ) THEN 'PSU'
             ELSE 'Other' END AS gov_level
        FROM tenders t
        ${baseFilter}
    ),
    -- Recurring patterns: department × category with >= 2 tenders in last 18 months
    gaps AS (
      SELECT b.*,
             b.publish_date - lag(b.publish_date)
               OVER (PARTITION BY b.department, b.category ORDER BY b.publish_date) AS gap
        FROM base b
       WHERE b.department IS NOT NULL
         AND b.publish_date IS NOT NULL
         AND b.publish_date >= now() - interval '18 months'
    ),
    rec AS (
      SELECT department, category,
             mode() WITHIN GROUP (ORDER BY gov_level) AS gov_level,
             mode() WITHIN GROUP (ORDER BY state) AS state,
             count(*)::int AS occurrences,
             count(*) FILTER (WHERE status = 'Open'
               AND (submission_deadline IS NULL OR submission_deadline > now()))::int AS live_now,
             min(publish_date) AS first_published,
             max(publish_date) AS last_published,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM gap) / 86400) AS median_gap_days,
             stddev_samp(extract(epoch FROM gap) / 86400) AS gap_stddev,
             avg(estimated_value) AS avg_value,
             max(estimated_value) AS largest
        FROM gaps GROUP BY department, category
       HAVING count(*) >= 2
       ORDER BY count(*) DESC, max(publish_date) DESC
       LIMIT 80
    ),
    -- Monthly actual volumes (last 12 months)
    actual_monthly AS (
      SELECT to_char(date_trunc('month', b.publish_date AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS month,
             count(*)::int AS count,
             coalesce(sum(b.estimated_value), 0) AS value
        FROM base b
       WHERE b.publish_date IS NOT NULL
         AND b.publish_date >= now() - interval '12 months'
       GROUP BY 1
    ),
    -- Top categories by volume
    top_cats AS (
      SELECT coalesce(b.category, 'Uncategorised') AS category,
             count(*)::int AS total,
             count(*) FILTER (WHERE b.publish_date >= now() - interval '3 months')::int AS recent_3m,
             count(*) FILTER (WHERE b.publish_date >= now() - interval '6 months')::int AS recent_6m,
             coalesce(sum(b.estimated_value), 0) AS total_value
        FROM base b
       WHERE b.publish_date >= now() - interval '12 months'
       GROUP BY 1 ORDER BY total DESC LIMIT 12
    ),
    -- Top departments by recurring count
    top_dept_recurring AS (
      SELECT department,
             count(*)::int AS total_tenders,
             count(DISTINCT category)::int AS categories,
             coalesce(sum(estimated_value), 0) AS total_value,
             max(publish_date) AS last_published
        FROM base
       WHERE department IS NOT NULL
         AND publish_date >= now() - interval '12 months'
       GROUP BY department
       ORDER BY total_tenders DESC
       LIMIT 10
    ),
    -- Summary KPIs
    kpi AS (
      SELECT count(*)::int AS total_recurring,
             sum(occurrences)::int AS total_occurrences,
             coalesce(sum(avg_value), 0) AS total_predicted_value,
             count(*) FILTER (WHERE live_now > 0)::int AS currently_active
        FROM rec
    )
    SELECT json_build_object(
      'recurring', coalesce((SELECT json_agg(row_to_json(x)) FROM rec x), '[]'::json),
      'actualMonthly', coalesce((SELECT json_agg(row_to_json(x) ORDER BY x.month) FROM actual_monthly x), '[]'::json),
      'topCategories', coalesce((SELECT json_agg(row_to_json(x)) FROM top_cats x), '[]'::json),
      'topDeptRecurring', coalesce((SELECT json_agg(row_to_json(x)) FROM top_dept_recurring x), '[]'::json),
      'kpi', (SELECT row_to_json(x) FROM kpi x)
    ) AS payload`, b.params);

  return shapeForecast(row.payload);
}

function shapeForecast(raw) {
  const kpi = raw.kpi ?? {};

  const recurring = (raw.recurring ?? []).map((r) => {
    const medianGapDays = r.median_gap_days === null ? null : Math.round(Number(r.median_gap_days));
    const group = {
      department: r.department,
      category: r.category,
      govLevel: r.gov_level ?? 'Other',
      state: r.state,
      occurrences: int(r.occurrences),
      liveNow: int(r.live_now),
      firstPublished: r.first_published,
      lastPublished: r.last_published,
      medianGapDays,
      gapSpread: num(r.gap_stddev),
      cadence: cadenceOf(medianGapDays),
      avgValue: num(r.avg_value),
      largest: num(r.largest),
    };
    group.confidence = forecastConfidence(group.occurrences, medianGapDays, group.gapSpread);
    group.expectedNext = expectedNext(group);
    return group;
  });

  const sureness = { high: 0, medium: 1, low: 2 };
  const expected = recurring
    .filter((g) => g.expectedNext)
    .sort((a, b) => a.expectedNext.daysAway - b.expectedNext.daysAway
      || sureness[a.confidence] - sureness[b.confidence]
      || b.occurrences - a.occurrences);

  // Build the forecast timeline: actual months + projected months
  const actualMonths = (raw.actualMonthly ?? []).map((m) => ({
    month: m.month, count: int(m.count), value: num(m.value) ?? 0, type: 'actual',
  }));

  // Project the next 6 months based on recurring patterns
  const projectedMonths = [];
  const now = new Date();
  for (let i = 1; i <= 6; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
    const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const monthStart = d.getTime();
    const monthEnd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getTime();

    let predictedCount = 0;
    let predictedValue = 0;
    for (const g of recurring) {
      if (!g.expectedNext) continue;
      const centre = new Date(g.expectedNext.centreDate).getTime();
      if (centre >= monthStart && centre <= monthEnd) {
        predictedCount++;
        if (g.avgValue) predictedValue += g.avgValue;
      }
    }

    // Also add the baseline from the same month last year as a floor
    const lastYearMonth = `${d.getUTCFullYear() - 1}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const lastYear = actualMonths.find((m) => m.month === lastYearMonth);
    if (lastYear && lastYear.count > predictedCount) {
      predictedCount = Math.round((predictedCount + lastYear.count) / 2);
      if (lastYear.value > predictedValue) predictedValue = Math.round((predictedValue + lastYear.value) / 2);
    }

    projectedMonths.push({ month, count: predictedCount, value: predictedValue, type: 'projected' });
  }

  // Cadence breakdown for pie/segmented bar
  const cadenceCounts = {};
  for (const g of recurring) {
    if (g.cadence === 'once') continue;
    cadenceCounts[g.cadence] = (cadenceCounts[g.cadence] ?? 0) + 1;
  }
  const cadenceBreakdown = Object.entries(cadenceCounts)
    .map(([cadence, count]) => ({ cadence, count }))
    .sort((a, b) => b.count - a.count);

  // Confidence breakdown
  const confidenceCounts = { high: 0, medium: 0, low: 0 };
  for (const g of expected) confidenceCounts[g.confidence]++;

  return {
    generatedAt: new Date().toISOString(),
    kpi: {
      recurringCycles: int(kpi.total_recurring),
      predictedNext90d: expected.filter((g) => g.expectedNext.daysAway <= 90).length,
      predictedValue90d: expected
        .filter((g) => g.expectedNext.daysAway <= 90 && g.avgValue)
        .reduce((sum, g) => sum + g.avgValue, 0),
      currentlyActive: int(kpi.currently_active),
      totalExpected: expected.length,
    },
    timeline: [...actualMonths, ...projectedMonths],
    expected: expected.slice(0, 30),
    cadenceBreakdown,
    confidenceCounts,
    topCategories: (raw.topCategories ?? []).map((c) => ({
      category: c.category,
      total: int(c.total),
      recent3m: int(c.recent_3m),
      recent6m: int(c.recent_6m),
      totalValue: num(c.total_value) ?? 0,
      trend: int(c.recent_3m) > 0 && int(c.recent_6m) > int(c.recent_3m)
        ? round((int(c.recent_3m) / (int(c.recent_6m) - int(c.recent_3m) || 1) - 1) * 100, 0)
        : null,
    })),
    topDepartments: (raw.topDeptRecurring ?? []).map((d) => ({
      department: d.department,
      totalTenders: int(d.total_tenders),
      categories: int(d.categories),
      totalValue: num(d.total_value) ?? 0,
      lastPublished: d.last_published,
    })),
  };
}

// --- Cache (same stale-while-revalidate pattern as analytics.js) -----------
const FORECAST_TTL_MS = 20 * 60 * 1000;
let forecastCache = { data: null, at: 0, inflight: null };

export async function refreshForecastOverview(db) {
  const data = await db.withContext({ scope: 'system' }, (q) => forecastOverview(q));
  forecastCache = { ...forecastCache, data, at: Date.now() };
  return data;
}

export async function getForecastOverview(db, { maxAgeMs = FORECAST_TTL_MS } = {}) {
  const fresh = forecastCache.data && Date.now() - forecastCache.at < maxAgeMs;
  if (!fresh && !forecastCache.inflight) {
    forecastCache.inflight = refreshForecastOverview(db)
      .catch((err) => { if (!forecastCache.data) throw err; })
      .finally(() => { forecastCache.inflight = null; });
  }
  if (forecastCache.data) return { ...forecastCache.data, cachedAt: new Date(forecastCache.at).toISOString() };
  await forecastCache.inflight;
  return { ...forecastCache.data, cachedAt: new Date(forecastCache.at).toISOString() };
}

// Interest-scoped forecast
const INTEREST_FORECAST_TTL_MS = 5 * 60 * 1000;
const interestForecastCache = new Map();

export async function getInterestForecast(q, userId, { maxAgeMs = INTEREST_FORECAST_TTL_MS } = {}) {
  const interest = await loadUserInterest(q, userId);
  if (!interest.hasInterest) {
    return { scope: 'interest', hasInterest: false };
  }
  const sig = JSON.stringify({
    k: [...(interest.keywords ?? [])].sort(),
    s: [...(interest.stateIds ?? [])].sort((a, b) => a - b),
  });
  const hit = interestForecastCache.get(sig);
  if (hit && Date.now() - hit.at < maxAgeMs) {
    return { ...hit.data, cachedAt: new Date(hit.at).toISOString() };
  }
  const keywordIndex = await hasKeywordIndex(q);
  const data = await forecastOverview(q, { interest, keywordIndex });
  const payload = { ...data, scope: 'interest', hasInterest: true };
  const at = Date.now();
  interestForecastCache.set(sig, { data: payload, at });
  if (interestForecastCache.size > 200) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, val] of interestForecastCache) if (val.at < oldestAt) { oldestAt = val.at; oldestKey = key; }
    if (oldestKey !== null) interestForecastCache.delete(oldestKey);
  }
  return { ...payload, cachedAt: new Date(at).toISOString() };
}

export function _resetForecastCache() {
  forecastCache = { data: null, at: 0, inflight: null };
  interestForecastCache.clear();
}
