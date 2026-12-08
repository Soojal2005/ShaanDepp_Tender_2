/**
 * GeM award-activity counts — the login-free "market signal" half of GeM's
 * Award-of-Contract data.
 *
 * Verified live 2026-12-08: GeM's All Bids listing (bidplus.gem.gov.in) exposes
 * AWARDED bids/RAs without a login or captcha — the filter the page itself sends
 * is `bidStatusType: 'bidrastatus'` + `byStatus: 'bid_awarded'`. What it does NOT
 * expose there is the winning seller or the awarded value: those live on the
 * per-bid result view (/bidding/bid/getBidResultView/<id>), which bounces to a
 * login or an image captcha, so they are not readable under the project's
 * never-solve-captcha / no-fake-login rules. See the gem-crawler notes.
 *
 * So this module reads only what IS public: the COUNT of awarded bids/RAs
 * (`numFound`) overall and per tracked market category, plus a recent-window
 * count (awarded bids whose closing date falls in the last N days) that gives a
 * momentum signal. No winner, no value, and nothing is stored per-bid — just
 * aggregate counts for the Reports & Analytics market signal. It reuses the same
 * session handshake as the GeM bid crawler (createGemSession), so it works from
 * the same box the crawler already runs on.
 *
 * Pure helpers (awardActivityPayload) are exported for fixture tests; the live
 * fetch takes an injectable session / fetchImpl so tests never hit the network.
 */
import { MARKET_CATEGORIES } from '../../../../content/marketCategories.js';
import { log } from '../../../../log.js';
import { GEM_BASE_URL, addDays, createGemSession, istDay } from './gem.js';

// The awarded sub-filter the GeM page sends when you tick "Bid/RA Status" ->
// "Bid /RA Awarded". `byStatus` is the sub-filter; it only applies under the
// `bidrastatus` parent (verified live).
const AWARDED_FILTER = { bidStatusType: 'bidrastatus', byStatus: 'bid_awarded' };
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One /all-bids-data query body for a count. `status: 'awarded'` (default) counts
 * awarded bids/RAs; `status: 'ongoing'` counts live bids (context only). A
 * non-empty `searchBid` scopes to a category's full-text term. Both ends of the
 * date window are required together — GeM ignores a range with an empty `to`.
 * Pure.
 */
export function awardActivityPayload({ searchBid = '', from = '', to = '', status = 'awarded', sort = 'Bid-End-Date-Latest' } = {}) {
  const filter =
    status === 'ongoing'
      ? { bidStatusType: 'ongoing_bids', byType: 'all', highBidValue: '', byEndDate: { from, to }, sort }
      : { ...AWARDED_FILTER, byType: 'all', highBidValue: '', byEndDate: { from, to }, sort };
  return { page: 1, param: { searchBid, searchType: 'fullText' }, filter };
}

/**
 * Fetch the award-activity snapshot from GeM. Issues a bounded, paced set of
 * count queries through a GeM visitor session and returns aggregate counts only.
 *
 * The three totals (all-time awarded, recent awarded, ongoing) run first; if GeM
 * cannot be reached at all the session throws there and the whole run fails
 * (honest — nothing to report). A single category's count failing is tolerated:
 * it is logged and recorded as null, so one hiccup never sinks the snapshot.
 *
 * @param {object} [opts]
 * @param {number} [opts.recentDays] window for the "recent" counts (closing date)
 * @param {number} [opts.maxCategories] cap on how many categories to count
 * @param {ReadonlyArray} [opts.categories] category catalogue (defaults to all)
 * @param {number} [opts.requestDelayMs] politeness gap between requests
 * @returns {Promise<object>} the snapshot (see shape below)
 */
export async function fetchGemAwardActivity(opts = {}) {
  const {
    baseUrl = GEM_BASE_URL,
    userAgent,
    timeoutMs = 30_000,
    requestDelayMs = 1000,
    recentDays = 90,
    categories = MARKET_CATEGORIES,
    maxCategories = categories.length,
    now = Date.now,
    fetchImpl = globalThis.fetch,
    sleep = defaultSleep,
    session = createGemSession({ baseUrl, userAgent, timeoutMs, fetchImpl, now }),
  } = opts;

  const to = istDay(now());
  const from = addDays(to, -Math.max(1, recentDays));
  const window = { from, to };

  let lastAt = 0;
  const paced = async (run) => {
    const wait = Math.max(0, lastAt + requestDelayMs - now());
    if (lastAt && wait) await sleep(wait);
    lastAt = now();
    return run();
  };
  // A single count: numFound from the listing reply (404 "no data" = 0).
  const countOf = async (args) => {
    const res = await session.query(awardActivityPayload(args));
    return Number.isFinite(res?.total) ? res.total : null;
  };

  // Totals first. These are allowed to throw: if the session cannot open, the
  // run should fail rather than publish an empty snapshot.
  const awardedTotal = await paced(() => countOf({}));
  const recentAwarded = await paced(() => countOf({ from, to }));
  let ongoingTotal = null;
  try {
    ongoingTotal = await paced(() => countOf({ status: 'ongoing' }));
  } catch (err) {
    log.warn('gem award-activity: ongoing count failed', { error: err.message });
  }

  const picked = categories.slice(0, Math.max(0, maxCategories));
  const out = [];
  for (const cat of picked) {
    const term = cat.seed?.[0] ?? cat.label;
    let allTime = null;
    let recent = null;
    try {
      allTime = await paced(() => countOf({ searchBid: term }));
    } catch (err) {
      log.warn('gem award-activity: category count failed', { key: cat.key, error: err.message });
    }
    try {
      recent = await paced(() => countOf({ searchBid: term, from, to }));
    } catch (err) {
      log.warn('gem award-activity: category recent count failed', { key: cat.key, error: err.message });
    }
    out.push({ key: cat.key, label: cat.label, type: cat.type, group: cat.group, term, awardedTotal: allTime, awardedRecent: recent });
  }
  // Busiest recently first (momentum), then by all-time volume. Nulls sink.
  out.sort((a, b) => (b.awardedRecent ?? -1) - (a.awardedRecent ?? -1) || (b.awardedTotal ?? -1) - (a.awardedTotal ?? -1));

  return {
    source: 'gem',
    fetchedAt: new Date(now()).toISOString(),
    recentDays,
    window,
    awardedTotal,
    recentAwarded,
    ongoingTotal,
    categories: out,
    sessions: session.opens,
  };
}
