/**
 * Dashboard figures, all computed from the tender table on request. Nothing is
 * hard-coded and nothing is estimated: tenders without a published value are
 * counted separately instead of being treated as zero.
 *
 * The "for you" sections (best matches, latest, closing soon, weekly new count)
 * are personalized to the subscriber's interest — the keywords/locations of their
 * active alert profiles plus their saved value-range preference (see userInterest.js).
 */
import { Router } from 'express';
import { requireAuth, withUserDb } from '../auth/middleware.js';
import { asyncHandler } from '../errors.js';
import { listView } from '../services/tenderSearch.js';
import { hasKeywordIndex, interestWhere, loadUserInterest } from '../services/userInterest.js';
import { STAGES } from '../services/cases.js';
import { caseRef } from '../util.js';

const CASE_STAGE_LABEL = Object.fromEntries(STAGES.map((s) => [s.key, s.label]));

const OPEN = `(t.status = 'Open' AND (t.submission_deadline IS NULL OR t.submission_deadline > now()))`;
const pct = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 100) : null);

// The columns listView() reads, plus a per-user watchlist flag. $1 must be the userId.
const TENDER_COLS = `t.id, t.provider_id, t.source_id, t.tender_no, t.title, t.description, t.department, t.department_id, t.category, t.state, t.city,
  t.org_type, t.tender_type, t.estimated_value, t.emd_amount, t.emd_status, t.tender_fee, t.publish_date,
  t.prebid_date, t.submission_deadline, t.opening_date, t.status, t.has_boq, t.has_documents, t.source_url,
  EXISTS (SELECT 1 FROM watchlist_items w WHERE w.tender_id = t.id AND w.user_id = $1) AS watchlisted`;

// The market-wide aggregates below (KPI headline numbers, tenders-by-department,
// tenders-by-state, the six-month trend and the value bands) query only the
// `tenders` table, which every authenticated user reads in full (RLS policy
// read_authenticated — it is NOT tenant-scoped). So the result is identical for
// every user, and recomputing these full-table aggregate scans on every
// dashboard load, per user, was the bulk of the 40–60s the dashboard took and
// the cause of its 504s (BUG-REPORT #2). We compute them once and reuse the
// result for a short window: the first load per window pays the cost, the rest
// skip these five scans entirely. Staleness is bounded and harmless — these are
// slow-moving market totals and crawls run on a schedule. Only the global
// aggregates are cached here; everything personalised to the user (their
// matches, watchlist flags, interest feed, cases) is still computed per request.
let globalStatsCache = null; // { at: number, data: {...} }
let tenderViewsProbe = null; // memoized: does the tender_views table exist?

/**
 * How long a cached market-aggregate snapshot is reused, in ms. Disabled under
 * the test runner (evaluated per call, so import order cannot matter) so every
 * test sees fresh counts; overridable in production with DASHBOARD_STATS_TTL_MS.
 */
function globalStatsTtlMs() {
  if (process.env.NODE_ENV === 'test') return 0;
  return Number(process.env.DASHBOARD_STATS_TTL_MS) || 300_000;
}

async function marketAggregates(q) {
  const ttl = globalStatsTtlMs();
  if (ttl > 0 && globalStatsCache && Date.now() - globalStatsCache.at < ttl) {
    return globalStatsCache.data;
  }
  const [kpi, byDepartment, stateRows, monthly, bands] = await Promise.all([
    q.one(`
      SELECT count(*) FILTER (WHERE ${OPEN})::int AS open_count,
             coalesce(sum(t.estimated_value) FILTER (WHERE ${OPEN}), 0) AS open_value,
             count(*) FILTER (WHERE ${OPEN} AND t.estimated_value IS NOT NULL)::int AS open_with_value,
             count(*) FILTER (WHERE ${OPEN} AND t.submission_deadline <= now() + interval '72 hours')::int AS closing_soon,
             count(*) FILTER (WHERE t.publish_date >= now() - interval '7 days')::int AS new_week,
             count(*) FILTER (WHERE t.publish_date >= now() - interval '14 days' AND t.publish_date < now() - interval '7 days')::int AS new_prev_week,
             max(t.last_source_update) AS data_as_of
        FROM tenders t`),
    q.many(`
      SELECT t.department AS label, count(*)::int AS count, coalesce(sum(t.estimated_value), 0) AS value
        FROM tenders t WHERE ${OPEN} AND t.department IS NOT NULL
       GROUP BY t.department ORDER BY count DESC, label LIMIT 8`),
    q.many(`
      SELECT t.state AS label, count(*)::int AS count
        FROM tenders t WHERE ${OPEN} AND t.state IS NOT NULL
       GROUP BY t.state ORDER BY count DESC, label`),
    q.many(`
      SELECT to_char(date_trunc('month', t.publish_date AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS month,
             count(*)::int AS count, coalesce(sum(t.estimated_value), 0) AS value
        FROM tenders t
       WHERE t.publish_date >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - interval '5 months'
       GROUP BY 1 ORDER BY 1`),
    q.one(`
      SELECT count(*) FILTER (WHERE t.estimated_value < 1000000)::int AS under_10l,
             count(*) FILTER (WHERE t.estimated_value >= 1000000 AND t.estimated_value < 10000000)::int AS l10_to_1cr,
             count(*) FILTER (WHERE t.estimated_value >= 10000000)::int AS over_1cr,
             count(*) FILTER (WHERE t.estimated_value IS NULL)::int AS undisclosed
        FROM tenders t WHERE ${OPEN}`),
  ]);
  const data = { kpi, byDepartment, stateRows, monthly, bands };
  globalStatsCache = { at: Date.now(), data };
  return data;
}

export function dashboardRoutes() {
  const r = Router();

  r.get(
    '/',
    requireAuth,
    asyncHandler(async (req, res) => {
      const userId = req.auth.user.id;
      const data = await withUserDb(req, async (q) => {
        // Phase 1: fire all independent queries + prerequisites in parallel.
        // Each query that doesn't depend on another's result starts at once
        // instead of waiting for the previous one to finish (~15 sequential
        // round-trips → 2 parallel batches).
        tenderViewsProbe ??= q.one(`SELECT to_regclass('public.tender_views') AS t`).then((r) => Boolean(r.t)).catch(() => false);
        const [
          { kpi, byDepartment, stateRows, monthly, bands },
          watch, matched, myMatched, myMatchTenders, closing,
          interest, keywordIndex, savedClosing, hasViews, myCases,
        ] = await Promise.all([
          marketAggregates(q),
          q.one('SELECT count(*)::int AS n FROM watchlist_items WHERE user_id = $1', [userId]),
          q.one(
            `SELECT count(DISTINCT i.tender_id)::int AS n
               FROM alert_digest_items i JOIN alert_digests d ON d.id = i.digest_id
              WHERE i.in_digest AND NOT d.is_test AND d.generated_at >= now() - interval '7 days'`),
          q.one(
            `SELECT count(DISTINCT i.tender_id)::int AS n
               FROM alert_digest_items i
               JOIN alert_digests d ON d.id = i.digest_id
               JOIN alert_profiles p ON p.id = d.profile_id
              WHERE i.in_digest AND NOT d.is_test AND p.user_id = $1
                AND d.generated_at >= now() - interval '7 days'`, [userId]),
          q.many(
            `SELECT ${TENDER_COLS}, true AS in_digest
               FROM tenders t
               JOIN (SELECT i.tender_id, max(d.generated_at) AS matched_at
                       FROM alert_digest_items i
                       JOIN alert_digests d ON d.id = i.digest_id
                       JOIN alert_profiles p ON p.id = d.profile_id
                      WHERE i.in_digest AND NOT d.is_test AND p.user_id = $1
                        AND d.generated_at >= now() - interval '21 days'
                      GROUP BY i.tender_id) mm ON mm.tender_id = t.id
              WHERE ${OPEN}
              ORDER BY mm.matched_at DESC, t.submission_deadline NULLS LAST
              LIMIT 6`, [userId]),
          q.many(
            `SELECT ${TENDER_COLS} FROM tenders t
              WHERE ${OPEN} AND t.submission_deadline <= now() + interval '72 hours'
              ORDER BY t.submission_deadline LIMIT 8`, [userId]),
          loadUserInterest(q, userId),
          hasKeywordIndex(q),
          q.many(
            `SELECT ${TENDER_COLS} FROM tenders t
               JOIN watchlist_items wl ON wl.tender_id = t.id AND wl.user_id = $1
              WHERE t.status = 'Open' AND t.submission_deadline IS NOT NULL AND t.submission_deadline > now()
                AND t.submission_deadline <= now() + interval '14 days'
              ORDER BY t.submission_deadline LIMIT 8`, [userId]),
          tenderViewsProbe,
          q.many(
            `SELECT c.id, c.tender_title, c.stage, c.outcome, c.deadline, c.updated_at, c.assigned_name
               FROM submission_cases c
              ORDER BY (c.stage = 'closed'), c.updated_at DESC LIMIT 5`),
        ]);

        // Phase 2: interest-dependent queries (need interest + keywordIndex from phase 1).
        const interestQuery = (orderBy, extra = [], limit = 6) => {
          if (!interest.hasInterest) return Promise.resolve([]);
          const params = [];
          const add = (v) => { params.push(v); return `$${params.length}`; };
          add(userId);
          const { where, titleHit } = interestWhere(add, interest, { keywordIndex });
          const whereSql = [...where, ...extra].join(' AND ');
          return q.many(
            `SELECT ${TENDER_COLS} FROM tenders t WHERE ${whereSql} ORDER BY ${orderBy.replaceAll('{TITLEHIT}', titleHit)} LIMIT ${Number(limit)}`,
            params);
        };
        const newInterestQuery = () => {
          if (!interest.hasInterest) return Promise.resolve(0);
          const params = [];
          const add = (v) => { params.push(v); return `$${params.length}`; };
          const { where } = interestWhere(add, interest, { keywordIndex });
          return q.one(
            `SELECT count(*)::int AS n FROM tenders t WHERE ${[...where, "t.publish_date >= now() - interval '7 days'"].join(' AND ')}`,
            params).then((r) => r.n);
        };
        const [bestMatches, latestInterest, closingInterest, newInterest, recentlyViewed] = await Promise.all([
          interestQuery(
            `({TITLEHIT}) DESC, t.publish_date DESC NULLS LAST, (t.submission_deadline IS NULL), t.submission_deadline ASC, t.id DESC`),
          interestQuery(`t.publish_date DESC NULLS LAST, t.id DESC`),
          interestQuery(
            `t.submission_deadline ASC, t.id DESC`, ['t.submission_deadline IS NOT NULL', 't.submission_deadline > now()']),
          newInterestQuery(),
          hasViews ? q.many(
            `SELECT ${TENDER_COLS} FROM tenders t
               JOIN tender_views v ON v.tender_id = t.id AND v.user_id = $1
              ORDER BY v.viewed_at DESC LIMIT 6`, [userId]) : [],
        ]);

        return { kpi, watch, matched, myMatched, myMatchTenders, byDepartment, stateRows, monthly, bands, closing,
          interest, newInterest, bestMatches, latestInterest, closingInterest, savedClosing, recentlyViewed, myCases };
      });

      // Last six calendar months, with zero where nothing was published.
      const months = [];
      const base = new Date();
      for (let i = 5; i >= 0; i--) {
        const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() - i, 1));
        months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
      }
      const byMonth = new Map(data.monthly.map((m) => [m.month, m]));

      const topStates = data.stateRows.slice(0, 5);
      const otherCount = data.stateRows.slice(5).reduce((sum, s) => sum + s.count, 0);
      const stateTotal = data.stateRows.reduce((sum, s) => sum + s.count, 0);
      const states = [...topStates, ...(otherCount ? [{ label: 'Other', count: otherCount }] : [])].map((s) => ({
        ...s, share: stateTotal ? Math.round((s.count / stateTotal) * 1000) / 10 : 0,
      }));

      const k = data.kpi;
      res.set('Cache-Control', 'private, max-age=30');
      res.json({
        kpis: {
          openTenders: k.open_count,
          openValueKnown: Number(k.open_value),
          openWithValue: k.open_with_value,
          openValueUndisclosed: k.open_count - k.open_with_value,
          closingSoon: k.closing_soon,
          newThisWeek: k.new_week,
          newWeekChangePct: pct(k.new_week, k.new_prev_week),
          watchlisted: data.watch.n,
          matchedToAlertsThisWeek: data.matched.n,
          myMatchesThisWeek: data.myMatched.n,
        },
        matchedTenders: data.myMatchTenders.map(listView),
        byDepartment: data.byDepartment.map((d) => ({ ...d, value: Number(d.value) })),
        byState: states,
        monthly: months.map((month) => ({
          month, count: byMonth.get(month)?.count ?? 0, value: Number(byMonth.get(month)?.value ?? 0),
        })),
        valueBands: {
          under10Lakh: data.bands.under_10l,
          tenLakhTo1Crore: data.bands.l10_to_1cr,
          over1Crore: data.bands.over_1cr,
          undisclosed: data.bands.undisclosed,
        },
        closingSoon: data.closing.map(listView),
        // ---- personalized to the subscriber's interest ----
        interest: {
          hasInterest: data.interest.hasInterest,
          preferredState: data.interest.preferredState,
          valueMin: data.interest.valueMin,
          valueMax: data.interest.valueMax,
          newThisWeek: data.newInterest,
        },
        bestMatches: data.bestMatches.map(listView),
        latestInterest: data.latestInterest.map(listView),
        closingInterest: data.closingInterest.map(listView),
        savedClosing: data.savedClosing.map(listView),
        recentlyViewed: data.recentlyViewed.map(listView),
        myCases: data.myCases.map((c) => ({
          id: c.id, ref: caseRef(c.id), title: c.tender_title, stage: c.stage,
          stageLabel: CASE_STAGE_LABEL[c.stage] ?? c.stage, outcome: c.outcome,
          deadline: c.deadline, updatedAt: c.updated_at, assignedName: c.assigned_name,
        })),
        dataAsOf: k.data_as_of,
      });
    })
  );

  return r;
}
