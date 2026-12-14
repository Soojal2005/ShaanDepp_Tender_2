/**
 * JSON API client for the NextGen GePNIC ("nggepnic") portals.
 *
 * Since ~Nov 2026, all NIC e-procurement portals (CPPP, state portals) migrated
 * to an Angular SPA ("NextGen") backed by `/nggepnic_home_service`. The old
 * Tapestry server-rendered pages are gone; the browser-based Playwright crawler
 * still works for the captcha-free active-tender listing but cannot read the
 * results pages (captcha-gated in the UI).
 *
 * This module talks to the JSON endpoints DIRECTLY — no browser, no captcha for
 * the operations we need. Verified endpoints (reclaimchennai/tenders PORTAL.md,
 * abhasdudeja/tender-watcher PR#1, 2026-12-07):
 *
 * CAPTCHA-FREE:
 *   POST /activesearch/get-org-list        — orgs with live tenders ({})
 *   POST /home/front-end-latest-active-tenders-orgwise
 *                                          — org's tenders ({org, limit, offset, isCountRequest})
 *   POST /home/tender-info-details         — full tender detail ({workItemId})
 *   POST /home/tender-details              — tender fields ({workItemId})
 *   POST /home/get-tender-summary-list     — evaluation + award stage ({workItemId})
 *   POST /home/get-aoc-summary             — AOC: winner, value, bids ({workItemId})
 *
 * CAPTCHA-GATED (NOT used here):
 *   POST /activesearch/active-tender-list  — bulk search (needs captcha field)
 *   POST /rightmenu/tender-status-list     — status search (captcha-gated)
 *   POST /download/document/validate       — file download (captcha per file)
 *
 * Strategy: crawl active tenders via the org-wise listing to learn workItemIds,
 * store them alongside the tender; for CLOSED tenders, call get-aoc-summary
 * with the stored workItemId to fetch results without captcha.
 */
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { SourceError } from '../../tenderbook.js';
import { cleanText } from '../../normalize.js';

const DEFAULT_PAGE_SIZE = 50;
const SERVICE_PATH = '/nggepnic_home_service';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POST a JSON body to a nggepnic endpoint. Retries on transient failures.
 * Unknown workItemId returns HTTP 500 from the portal — treated as "not found".
 */
async function postJson(url, body, { fetchImpl = globalThis.fetch, userAgent, timeoutMs = 30_000, retries = 2, retryDelayMs = 3000 } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  if (userAgent) headers['User-Agent'] = userAgent;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(retryDelayMs * attempt);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);

      if (res.status === 500) return null;
      if (res.status === 400) return null;
      if (res.status === 429 || res.status >= 500) {
        if (attempt < retries) continue;
        throw new SourceError(`nggepnic ${url}: HTTP ${res.status}`);
      }
      if (!res.ok) throw new SourceError(`nggepnic ${url}: HTTP ${res.status}`);

      const text = await res.text();
      try { return JSON.parse(text); }
      catch { throw new SourceError(`nggepnic ${url}: invalid JSON`); }
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof SourceError) throw err;
      if (err.name === 'AbortError') {
        if (attempt < retries) continue;
        throw new SourceError(`nggepnic ${url}: timeout after ${timeoutMs}ms`);
      }
      if (attempt < retries) continue;
      throw new SourceError(`nggepnic ${url}: ${err.message}`);
    }
  }
}

/**
 * Create a nggepnic JSON API client for one portal.
 *
 * Returns a client whose `tenders()` pages through the org-wise listing and
 * whose `results()` fetches AOC for closed tenders whose workItemId is known.
 *
 * @param {object} opts
 * @param {string} opts.baseUrl  portal base (e.g. https://etender.up.nic.in)
 * @param {string} [opts.state]  the portal's state name, stamped onto rows
 * @param {string[]} [opts.workItemIds]  workItemIds of closed tenders to fetch AOC for
 * @param {number} [opts.maxAocFetches]  cap on AOC lookups per run (default 100)
 * @param {number} [opts.requestDelayMs]  politeness gap between requests
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.userAgent]
 * @param {typeof fetch} [opts.fetchImpl]
 */
export function createNggepnicClient(opts = {}) {
  const {
    baseUrl,
    state = null,
    workItemIds = [],
    maxAocFetches = 100,
    requestDelayMs = config.crawler?.requestDelayMs ?? 1500,
    timeoutMs = config.crawler?.timeoutMs ?? 30_000,
    userAgent = config.crawler?.userAgent,
    fetchImpl = globalThis.fetch,
    maxPages = config.crawler?.maxPages ?? 50,
  } = opts;

  const base = String(baseUrl).replace(/\/$/, '');
  const svc = `${base}${SERVICE_PATH}`;
  const fetchOpts = { fetchImpl, userAgent, timeoutMs };

  let orgsFetched = 0;
  let tendersFetched = 0;
  let aocFetched = 0;
  let aocFound = 0;
  let lastRequestAt = 0;

  const pace = async () => {
    const wait = Math.max(0, lastRequestAt + requestDelayMs - Date.now());
    if (lastRequestAt && wait) await sleep(wait);
    lastRequestAt = Date.now();
  };

  // ── Active tenders (org-wise listing) ─────────────────────────────────────

  async function listOrgs() {
    await pace();
    const data = await postJson(`${svc}/activesearch/get-org-list`, {}, fetchOpts);
    const list = data?.dropdownList ?? [];
    orgsFetched = list.length;
    return list.map((o) => cleanText(o.stringValue)).filter(Boolean);
  }

  async function listTendersForOrg(orgName, offset = 0) {
    await pace();
    const data = await postJson(`${svc}/home/front-end-latest-active-tenders-orgwise`, {
      org: orgName,
      limit: DEFAULT_PAGE_SIZE,
      offset,
      isCountRequest: false,
    }, fetchOpts);
    return data?.frontEndLatestActiveTendersList ?? [];
  }

  async function countTendersForOrg(orgName) {
    await pace();
    const data = await postJson(`${svc}/home/front-end-latest-active-tenders-orgwise`, {
      org: orgName,
      limit: 1,
      offset: 0,
      isCountRequest: true,
    }, fetchOpts);
    return data?.tendersCount ?? 0;
  }

  /**
   * Map a nggepnic active-tender row to a DTO the CPPP normalizer understands.
   * The org-wise listing returns objects with keys like tenderReferenceNumber,
   * tenderTitle, organisationName, closingDate, workItemId.
   */
  function mapActiveTender(row, orgName) {
    return {
      tenderId: cleanText(row.tenderReferenceNumber ?? row.tenderId),
      refNo: cleanText(row.tenderReferenceNumber ?? row.tenderId),
      title: cleanText(row.tenderTitle ?? row.workDescription),
      organisationChain: cleanText(row.organisationName ?? orgName),
      closingDate: cleanText(row.closingDate ?? row.bidSubmissionEndDate),
      openingDate: cleanText(row.bidOpeningDate),
      publishDate: cleanText(row.publishedDate ?? row.tenderPublishedDate),
      state,
      workItemId: cleanText(row.workItemId),
    };
  }

  // ── AOC / Results ─────────────────────────────────────────────────────────

  /**
   * Fetch Award-of-Contract (results) for a single tender by workItemId.
   * Returns a DTO compatible with normalizeCpppAward, or null if no AOC data.
   */
  async function fetchAoc(workItemId) {
    await pace();
    const data = await postJson(`${svc}/home/get-aoc-summary`, { workItemId }, fetchOpts);
    if (!data) return null;

    const tender = data.tenderDetails ?? {};
    const aocList = data.bidsAocList ?? data.aocDetails ?? [];
    const bidsList = data.bidsList ?? [];

    if (!aocList.length && !bidsList.length) return null;

    const aoc = aocList[0] ?? {};
    const bidders = bidsList.map((b, i) => ({
      name: cleanText(b.bidderName ?? b.companyName ?? b.name),
      amount: parseFloat(b.bidAmount ?? b.amount) || null,
      rank: b.rank ?? (i + 1),
      technicallyQualified: b.technicalEvaluation === 'Qualified' || b.techQualified === true || null,
    })).filter((b) => b.name);

    return {
      tenderId: cleanText(tender.tenderReferenceNumber ?? tender.tenderId),
      refNo: cleanText(tender.tenderReferenceNumber ?? tender.tenderId),
      title: cleanText(tender.tenderTitle ?? tender.workDescription),
      organisationChain: cleanText(tender.organisationName),
      awardedTo: cleanText(aoc.awardedToName ?? aoc.winnerName ?? aoc.bidderName),
      contractValue: parseFloat(aoc.contractValue ?? aoc.awardedAmount ?? aoc.amount) || null,
      estimatedValue: parseFloat(tender.estimatedValue ?? tender.tenderValue) || null,
      awardDate: cleanText(aoc.awardDate ?? aoc.contractDate),
      state,
      sourcePortal: base,
      bidders,
      bidderCount: bidders.length || bidsList.length || null,
      workItemId,
    };
  }

  /**
   * Fetch tender summary (evaluation + award status) for extra context.
   */
  async function fetchSummary(workItemId) {
    await pace();
    return postJson(`${svc}/home/get-tender-summary-list`, { workItemId }, fetchOpts);
  }

  // ── Client interface (matches the ingestion runner's expectations) ────────

  const collected = [];
  const aocResults = [];
  let _corrigenda = [];

  return {
    /**
     * Active tenders: pages through orgs, returning DTOs in a batch shape the
     * ingestion runner understands.
     */
    async tenders({ page = 0 } = {}) {
      if (page > 0) return { content: [], totalElements: tendersFetched };

      const orgs = await listOrgs();
      log.info('nggepnic orgs', { portal: base, count: orgs.length });

      let pages = 0;
      for (const org of orgs) {
        const count = await countTendersForOrg(org);
        if (!count) continue;

        for (let offset = 0; offset < count && pages < maxPages; offset += DEFAULT_PAGE_SIZE) {
          const rows = await listTendersForOrg(org, offset);
          if (!rows.length) break;
          pages++;
          for (const row of rows) {
            const dto = mapActiveTender(row, org);
            if (dto.tenderId || dto.title) collected.push(dto);
            tendersFetched++;
          }
        }
      }

      return { content: collected, totalElements: tendersFetched };
    },

    /**
     * Tender results: fetches AOC for each provided workItemId. Returns DTOs
     * in a batch shape the ingestion runner understands.
     */
    async results({ page = 0 } = {}) {
      if (page > 0) return { content: [], totalElements: aocFetched };

      const ids = workItemIds.slice(0, maxAocFetches);
      for (const wid of ids) {
        try {
          const dto = await fetchAoc(wid);
          aocFetched++;
          if (dto) {
            aocResults.push(dto);
            aocFound++;
          }
        } catch (err) {
          log.warn('nggepnic aoc fetch failed', { portal: base, workItemId: wid, error: err.message });
          aocFetched++;
        }
      }

      return { content: aocResults, totalElements: aocFetched };
    },

    corrigenda() { return _corrigenda; },

    report() {
      return {
        engine: 'nggepnic',
        portal: base,
        orgs: orgsFetched,
        tenders: tendersFetched,
        aocFetched,
        aocFound,
      };
    },
  };
}
