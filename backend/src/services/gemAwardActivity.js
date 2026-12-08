/**
 * Process-wide cache for the GeM award-activity snapshot (see
 * ingestion/sources/gem/awardActivity.js), the login-free "market signal" that
 * feeds the Reports & Analytics page.
 *
 * It is deliberately NOT persisted: the snapshot is a handful of GeM counts, not
 * per-bid rows, and the feature is off by default — so the `gem-award-activity`
 * job computes it and holds it here, and marketOverview() reads it synchronously
 * into the analytics payload. When the feature is off, or before the first job
 * run, the snapshot is null and the analytics page simply omits the card.
 */
import { config } from '../config.js';
import { GEM_BASE_URL } from './ingestion/sources/gem/gem.js';
import { fetchGemAwardActivity } from './ingestion/sources/gem/awardActivity.js';

let snapshot = null; // the last computed snapshot, or null

/** The latest GeM award-activity snapshot, or null when none has been computed. */
export function getGemAwardActivitySnapshot() {
  return snapshot;
}

/** Replace the cached snapshot (used by the job and by tests). */
export function setGemAwardActivitySnapshot(next) {
  snapshot = next ?? null;
  return snapshot;
}

/** Test seam: drop the cached snapshot. */
export function _resetGemAwardActivitySnapshot() {
  snapshot = null;
}

/**
 * Compute a fresh snapshot from GeM and cache it. Thin orchestration over
 * fetchGemAwardActivity: the caller (the job) supplies the GeM base URL and the
 * config blocks; tests inject `fetchImpl` / `session` through `overrides`.
 */
export async function refreshGemAwardActivity(opts = {}) {
  const gem = opts.gem ?? config.gem;
  const crawler = opts.crawler ?? config.crawler;
  const data = await fetchGemAwardActivity({
    baseUrl: opts.baseUrl ?? GEM_BASE_URL,
    userAgent: crawler?.userAgent,
    timeoutMs: crawler?.timeoutMs,
    requestDelayMs: gem?.requestDelayMs,
    recentDays: gem?.awardActivity?.recentDays,
    maxCategories: gem?.awardActivity?.maxCategories,
    ...(opts.overrides ?? {}),
  });
  return setGemAwardActivitySnapshot(data);
}
