/**
 * "Similar past awards": for a given open tender, find historical awards from
 * the same department/category/state and surface a price benchmark (median,
 * range, typical bidder count, top winners). Powers the dossier's "What this
 * usually goes for" panel.
 *
 * Signal strength depends on how much historical_awards data has been loaded,
 * so the result always carries sampleSize — the dossier downgrades the display
 * to "not enough data" when it's thin, rather than showing a median built from
 * three points.
 *
 * All figures are what the portals/archive published. A record with
 * awarded_value=NULL is still counted toward "similar awards" but is excluded
 * from the price aggregates.
 */

const num = (v) => (v === null || v === undefined ? null : Number(v));
const int = (v) => (v === null || v === undefined ? 0 : Number(v));

/**
 * For one tender, pull the strongest-matching awards and compute benchmarks.
 *
 * Matching tiers, strongest first:
 *   1. Same department + category + state         (most specific)
 *   2. Same department + category                 (dept-wide)
 *   3. Same category + state                      (state-wide)
 *   4. Same category                              (broadest; capped)
 *
 * Returns the first tier that yields at least `minSample` matches, so a thin
 * tier does not silently expand to a broader one.
 */
export async function similarAwards(q, tenderId, { minSample = 5, maxRows = 50 } = {}) {
  const tender = await q.maybeOne(
    `SELECT id, department_id, category_id, state_id, title, estimated_value, department, category, state
       FROM tenders WHERE id = $1`,
    [tenderId]
  );
  if (!tender) return null;

  const tiers = [
    { label: 'dept_cat_state', where: 'a.department_id = $1 AND a.category_id = $2 AND a.state_id = $3', params: [tender.department_id, tender.category_id, tender.state_id] },
    { label: 'dept_cat', where: 'a.department_id = $1 AND a.category_id = $2', params: [tender.department_id, tender.category_id] },
    { label: 'cat_state', where: 'a.category_id = $1 AND a.state_id = $2', params: [tender.category_id, tender.state_id] },
    { label: 'cat', where: 'a.category_id = $1', params: [tender.category_id] },
  ];

  for (const tier of tiers) {
    if (tier.params.some((p) => p === null || p === undefined)) continue;
    const { rows } = await q.query(
      `SELECT a.id, a.tender_title, a.department, a.category, a.state, a.winner_name,
              a.awarded_value, a.estimated_value, a.l1_amount, a.bidder_count,
              a.award_date, a.source_portal, a.source_data_origin
         FROM historical_awards a
        WHERE ${tier.where}
          AND a.award_date IS NOT NULL
          AND a.award_date > now() - interval '5 years'
        ORDER BY a.award_date DESC
        LIMIT ${maxRows}`,
      tier.params
    );
    if (rows.length >= minSample || tier.label === 'cat') {
      return rows.length ? buildBenchmark(tender, rows, tier.label) : null;
    }
  }
  return null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function buildBenchmark(tender, rows, matchLevel) {
  const amounts = rows.map((r) => num(r.awarded_value)).filter((v) => v !== null && v > 0);
  const bidderCounts = rows.map((r) => num(r.bidder_count)).filter((v) => v !== null && v > 0);

  // Discount %: compare awarded value to estimated value where both are known.
  const discounts = rows
    .filter((r) => r.awarded_value && r.estimated_value && Number(r.estimated_value) > 0)
    .map((r) => (Number(r.awarded_value) - Number(r.estimated_value)) / Number(r.estimated_value) * 100);

  // Top winners across these matches (frequency).
  const winnerCounts = {};
  for (const r of rows) {
    const w = r.winner_name?.trim();
    if (!w) continue;
    winnerCounts[w] = (winnerCounts[w] || 0) + 1;
  }
  const topWinners = Object.entries(winnerCounts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return {
    matchLevel,
    sampleSize: rows.length,
    priceBenchmark: amounts.length ? {
      median: Math.round(median(amounts)),
      min: Math.min(...amounts),
      max: Math.max(...amounts),
      samples: amounts.length,
    } : null,
    discountVsEstimate: discounts.length >= 3 ? {
      medianPct: Math.round(median(discounts) * 10) / 10,
      samples: discounts.length,
    } : null,
    typicalBidderCount: bidderCounts.length >= 3 ? {
      median: Math.round(median(bidderCounts)),
      samples: bidderCounts.length,
    } : null,
    topWinners,
    // Recent awards for the "see for yourself" table (cap to 10 for UI).
    recentAwards: rows.slice(0, 10).map((r) => ({
      id: r.id,
      title: r.tender_title,
      department: r.department,
      state: r.state,
      winner: r.winner_name,
      awardedValue: num(r.awarded_value),
      estimatedValue: num(r.estimated_value),
      bidderCount: int(r.bidder_count) || null,
      awardDate: r.award_date,
      sourcePortal: r.source_portal,
      dataOrigin: r.source_data_origin || 'crawler',
    })),
  };
}
