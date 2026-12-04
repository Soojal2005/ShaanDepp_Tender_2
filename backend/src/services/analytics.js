/**
 * Market analytics for the "Reports & Analytics" page: catalogue-wide figures
 * computed from the tenders table on request, plus a results (award) summary
 * from historical_awards. Nothing is hard-coded and nothing is estimated — a
 * tender with no published value is counted as "undisclosed", never as zero.
 *
 * These are the whole-market aggregates (every tracked tender), distinct from
 * the Dashboard, whose figures are personalized to the subscriber's interest.
 * Each query is read-only and runs under the caller's (RLS) context.
 */

const OPEN = `(t.status = 'Open' AND (t.submission_deadline IS NULL OR t.submission_deadline > now()))`;
const num = (v) => (v === null || v === undefined ? null : Number(v));
const round = (v, d = 2) => (v === null || v === undefined ? null : Math.round(Number(v) * 10 ** d) / 10 ** d);

/**
 * @param q an open DB handle (user or system scope)
 * @returns the full market-analytics payload the page renders
 */
export async function marketOverview(q) {
  // --- Headline KPIs over the whole catalogue --------------------------------
  const kpi = await q.one(`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE ${OPEN})::int AS open,
           count(*) FILTER (WHERE ${OPEN} AND t.submission_deadline <= now() + interval '72 hours')::int AS closing_soon,
           count(*) FILTER (WHERE t.publish_date >= now() - interval '30 days')::int AS new_30d,
           coalesce(sum(t.estimated_value), 0) AS total_value,
           coalesce(sum(t.estimated_value) FILTER (WHERE ${OPEN}), 0) AS open_value,
           count(*) FILTER (WHERE t.estimated_value IS NOT NULL)::int AS with_value,
           count(DISTINCT t.state) FILTER (WHERE t.state IS NOT NULL)::int AS states_covered,
           count(DISTINCT t.department) FILTER (WHERE t.department IS NOT NULL)::int AS departments_covered,
           count(DISTINCT t.provider_id)::int AS sources,
           max(t.last_source_update) AS data_as_of
      FROM tenders t`);

  // --- Tenders published per month (value where disclosed), last 18 months ---
  const trend = await q.many(`
    SELECT to_char(date_trunc('month', t.publish_date AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM') AS month,
           count(*)::int AS count, coalesce(sum(t.estimated_value), 0) AS value
      FROM tenders t
     WHERE t.publish_date IS NOT NULL AND t.publish_date >= now() - interval '18 months'
     GROUP BY 1 ORDER BY 1`);

  // --- Leaderboards ----------------------------------------------------------
  const topDepartments = await q.many(`
    SELECT t.department AS label, count(*)::int AS count,
           coalesce(sum(t.estimated_value), 0) AS value,
           count(*) FILTER (WHERE ${OPEN})::int AS open
      FROM tenders t WHERE t.department IS NOT NULL
     GROUP BY t.department ORDER BY count DESC, label LIMIT 12`);

  const topStates = await q.many(`
    SELECT t.state AS label, count(*)::int AS count, coalesce(sum(t.estimated_value), 0) AS value
      FROM tenders t WHERE t.state IS NOT NULL
     GROUP BY t.state ORDER BY count DESC, label LIMIT 15`);

  const categories = await q.many(`
    SELECT t.category AS label, count(*)::int AS count, coalesce(sum(t.estimated_value), 0) AS value
      FROM tenders t WHERE t.category IS NOT NULL
     GROUP BY t.category ORDER BY count DESC, label LIMIT 12`);

  const sources = await q.many(`
    SELECT coalesce(p.name, t.provider_id) AS label, t.provider_id AS id, count(*)::int AS count,
           count(*) FILTER (WHERE ${OPEN})::int AS open
      FROM tenders t LEFT JOIN providers p ON p.id = t.provider_id
     GROUP BY coalesce(p.name, t.provider_id), t.provider_id ORDER BY count DESC LIMIT 12`);

  // --- Tender-size distribution (INR bands) ----------------------------------
  const bands = await q.one(`
    SELECT count(*) FILTER (WHERE t.estimated_value > 0 AND t.estimated_value < 1000000)::int AS under_10l,
           count(*) FILTER (WHERE t.estimated_value >= 1000000 AND t.estimated_value < 10000000)::int AS l10_to_1cr,
           count(*) FILTER (WHERE t.estimated_value >= 10000000 AND t.estimated_value < 100000000)::int AS cr1_to_10cr,
           count(*) FILTER (WHERE t.estimated_value >= 100000000)::int AS over_10cr,
           count(*) FILTER (WHERE t.estimated_value IS NULL)::int AS undisclosed
      FROM tenders t`);

  // --- Biggest live opportunities (open, closing within 60 days) -------------
  const closingHighValue = await q.many(`
    SELECT t.id, t.title, t.department, t.state, t.estimated_value, t.submission_deadline,
           t.provider_id, t.tender_no, t.source_id
      FROM tenders t
     WHERE ${OPEN} AND t.estimated_value IS NOT NULL AND t.submission_deadline IS NOT NULL
       AND t.submission_deadline <= now() + interval '60 days'
     ORDER BY t.estimated_value DESC, t.submission_deadline LIMIT 8`);

  // --- Results (awards) summary ---------------------------------------------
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
    trend: trend.map((r) => ({ month: r.month, count: r.count, value: num(r.value) })),
    topDepartments: topDepartments.map((r) => ({ label: r.label, count: r.count, value: num(r.value), open: r.open })),
    topStates: topStates.map((r) => ({ label: r.label, count: r.count, value: num(r.value) })),
    categories: categories.map((r) => ({ label: r.label, count: r.count, value: num(r.value) })),
    sources: sources.map((r) => ({ id: r.id, label: r.label, count: r.count, open: r.open })),
    valueBands: {
      under10L: bands.under_10l,
      l10to1cr: bands.l10_to_1cr,
      cr1to10cr: bands.cr1_to_10cr,
      over10cr: bands.over_10cr,
      undisclosed: bands.undisclosed,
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
