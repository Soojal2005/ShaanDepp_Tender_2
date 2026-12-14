/**
 * GeM awarded-bids client — fetches the public listing of AWARDED bids/RAs from
 * bidplus.gem.gov.in and returns them in the same pagination shape the ingestion
 * runner expects for `kind: 'results'`.
 *
 * Verified live 2026-12-08: GeM's `/all-bids-data` endpoint exposes awarded bids
 * without login or captcha when the filter is `bidStatusType: 'bidrastatus'` +
 * `byStatus: 'bid_awarded'`. The listing returns every public field the bid
 * carried while it was live (bidNumber, items, ministry, department, dates, etc.)
 * but NOT the winning seller or the awarded value — those are on the per-bid
 * result view which bounces to login/captcha. So we store the award as "which
 * department awarded which items, when" and let the value/winner stay NULL.
 *
 * Crawl strategy: a resumable sweep by closing day (same as the live-bid
 * crawler), walking one day at a time sorted oldest-start. The cursor is a
 * {day, page} pair the next run resumes from. When the sweep passes the last
 * awarded day it starts again at today − recentDays.
 */
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { GEM_BASE_URL, GEM_PAGE_SIZE, addDays, createGemSession, istDay, mapGemDoc, parseGemResponse } from './gem.js';
import { SourceError } from '../../tenderbook.js';

const AWARDED_FILTER = { bidStatusType: 'bidrastatus', byStatus: 'bid_awarded' };
const FAR_DAY = '2099-12-31';
const RETRY_WAITS_MS = [5_000, 15_000];
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const closingDay = (doc) => {
  const v = Array.isArray(doc?.final_end_date_sort) ? doc.final_end_date_sort[0] : doc?.final_end_date_sort;
  return (typeof v === 'string' ? v : '').slice(0, 10) || null;
};

function awardedListingPayload({ page, from, to, sort }) {
  return {
    page,
    param: { searchBid: '', searchType: 'fullText' },
    filter: { ...AWARDED_FILTER, byType: 'all', highBidValue: '', byEndDate: { from, to }, sort },
  };
}

/**
 * Build a GeM awarded-bids client. Interface matches the ingestion runner:
 * results({ page, size }) → { content, totalElements, totalPages, page }
 *
 * @param {object} [opts]
 * @param {number} [opts.maxPages] listing requests per run (10 bids each)
 * @param {{day:string,page:number}|null} [opts.cursor] where the last run stopped
 * @param {number} [opts.recentDays] how far back to start the sweep (default 180)
 */
export function createGemResultsClient(opts = {}) {
  const {
    baseUrl = GEM_BASE_URL,
    userAgent = config.crawler?.userAgent,
    timeoutMs = config.crawler?.timeoutMs ?? 30_000,
    requestDelayMs = 1000,
    maxPages = 200,
    maxRunMs = 15 * 60_000,
    recentDays = 180,
    cursor = null,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    sleep = defaultSleep,
  } = opts;
  const root = String(baseUrl).replace(/\/$/, '');
  const session = createGemSession({ baseUrl: root, userAgent, timeoutMs, fetchImpl, now });
  const startedAt = now();

  const stats = {
    requests: 0, awardsSeen: 0, kept: 0,
    daysVisited: 0, total: null, cycleComplete: false, stoppedBy: null,
  };
  let today = null;
  let position = null;
  let started = false;
  let done = false;
  let pendingError = null;
  let lastRequestAt = 0;
  const buffer = [];

  async function request(payload) {
    let lastErr = null;
    for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt++) {
      const wait = attempt ? RETRY_WAITS_MS[attempt - 1] : Math.max(0, lastRequestAt + requestDelayMs - now());
      if (lastRequestAt && wait) await sleep(wait);
      lastRequestAt = now();
      stats.requests++;
      try {
        return await session.query(payload);
      } catch (err) {
        lastErr = err;
        if (!(err instanceof SourceError) || !err.retryable) throw err;
        log.warn('gem results request retry', { attempt, status: err.status, error: err.message });
        session.reset();
      }
    }
    throw lastErr;
  }

  async function seek(fromDay) {
    const res = await request(awardedListingPayload({ page: 1, from: fromDay, to: FAR_DAY, sort: 'Bid-End-Date-Oldest' }));
    if (fromDay === today) stats.total = res.total;
    const day = closingDay(res.docs[0]);
    if (!isDay(day)) return null;
    return day < fromDay ? fromDay : day;
  }

  async function begin() {
    started = true;
    today = istDay(now());
    const sweepStart = addDays(today, -Math.max(1, recentDays));
    const firstDay = await seek(sweepStart);
    const resume = cursor && isDay(cursor.day) && cursor.day >= sweepStart ? cursor : null;
    if (resume) {
      position = { day: resume.day, page: Math.max(1, Number(resume.page) | 0) };
    } else if (firstDay) {
      position = { day: firstDay, page: 1 };
    } else {
      position = { day: sweepStart, page: 1 };
      stats.cycleComplete = true;
      done = true;
    }
  }

  async function step() {
    const { day, page } = position;
    const res = await request(awardedListingPayload({ page, from: day, to: day, sort: 'Bid-Start-Date-Oldest' }));
    if (page === 1) stats.daysVisited++;
    for (const doc of res.docs) {
      stats.awardsSeen++;
      const bid = mapGemDoc(doc, { baseUrl: root });
      buffer.push(bid);
      stats.kept++;
    }
    const dayFinished = res.docs.length < GEM_PAGE_SIZE || page * GEM_PAGE_SIZE >= res.total;
    if (!dayFinished) { position = { day, page: page + 1 }; return; }
    const next = await seek(addDays(day, 1));
    if (next) { position = { day: next, page: 1 }; return; }
    position = { day: today, page: 1 };
    stats.cycleComplete = true;
    done = true;
  }

  function outOfBudget() {
    if (stats.requests >= maxPages) { stats.stoppedBy = 'page budget'; return true; }
    if (now() - startedAt >= maxRunMs) { stats.stoppedBy = 'time budget'; return true; }
    return false;
  }

  async function results({ page = 0, size = 100 } = {}) {
    if (pendingError) { const err = pendingError; pendingError = null; throw err; }
    try {
      if (!started) await begin();
      while (buffer.length < size && !done) {
        if (outOfBudget()) { done = true; break; }
        await step();
      }
    } catch (err) {
      if (!buffer.length) throw err;
      pendingError = err;
      done = true;
    }
    const content = buffer.splice(0, size);
    if (done && !buffer.length && !pendingError) {
      log.info('gem results pass', { ...stats, cursor: position });
    }
    return { content, totalElements: stats.total ?? 0, totalPages: 0, page };
  }

  function report() {
    return { ...stats, cycleComplete: stats.cycleComplete, sessions: session.opens, cursor: position ?? cursor ?? null };
  }

  return { results, report };
}
