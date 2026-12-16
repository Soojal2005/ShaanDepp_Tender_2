/**
 * JSON client for the NextGen GePNIC ("nggepnic") portals.
 *
 * In Nov 2026 the NIC portals (CPPP, state and PSU portals) moved to an Angular
 * single-page app. The server-rendered "Tenders by Closing Date" page the browser
 * engine read is gone, so every browser crawl of those portals fails. The SPA is
 * a thin client over a JSON service at /nggepnic_home_service; the public pages
 * call it anonymously, with no cookie and no captcha. This client makes the same
 * calls a visitor's browser makes, under our own honest User-Agent.
 *
 * Verified live on 14 Dec 2026 against eprocure.gov.in, etender.up.nic.in,
 * mptenders.gov.in and wbtenders.gov.in, and against the SPA's own page code
 * (request and response field names below are the SPA's, not guesses):
 *
 *   POST /activesearch/get-org-list                       {}
 *        -> { dropdownList: [{ id, stringValue }] }       organisations with live tenders
 *   POST /home/front-end-latest-active-tenders-orgwise    { org, limit, offset, isCountRequest }
 *        -> { tendersCount, frontEndLatestActiveTendersList: [row] }
 *        limit must be 10, 20 or 50 (anything else is rejected). isCountRequest:true
 *        also returns the first page, so one request per small organisation.
 *        row: { tenderId, tenderRefNo, tenderTitle, orgDept, publishDate,
 *               closingDate, openingDate, workItemId, ... }
 *   POST /home/tender-info-details                        { workItemId }
 *        -> { tenderDetails, tenderOtherInfo: { tenderBasicDetails, tenderWorkItemDetails,
 *             tenderFeeDetails, emdfeeDetails, tenderCriticalDates, nitDocuments, ... } }
 *   POST /home/get-aoc-summary                            { workItemId }
 *        -> { tenderDetails, bidsAocList: {contractDate, contractValue, currencyName,
 *             letterOfAward, ...}, bidsList: [{ tendererName, contractValue, ... }] | null }
 *        For a tender with no award yet, bidsAocList is {} and bidsList is null.
 *        An unknown workItemId answers HTTP 500.
 *
 * Not used, on purpose: /activesearch/results-of-tenders-list and
 * /rightmenu/tender-list-by-organisation submit a captcha. We never solve one, so
 * there is no way to LIST closed or awarded tenders. Results therefore work in two
 * steps: the listing above records each tender's workItemId while it is still
 * open, and after it closes get-aoc-summary is asked whether it has been awarded.
 */
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { SourceError } from '../../tenderbook.js';
import { cleanText } from '../../normalize.js';

const SERVICE_PATH = '/nggepnic_home_service';
const PAGE_SIZE = 50; // the portal accepts 10, 20 or 50
const MAX_CONSECUTIVE_FAILURES = 5;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const INR = /^(inr|rs\.?|rupees?|indian rupees?)$/i;
const present = (v) => {
  const s = cleanText(v);
  return s && !/^(na|n\/a|nil|none|null|-)$/i.test(s) ? s : null;
};
const parseCompletionDays = (v) => {
  const s = present(v);
  if (!s) return null;
  const m = s.match(/(\d+)/);
  const n = m ? Number(m[1]) : null;
  return n > 0 && n < 36500 ? n : null;
};

/**
 * POST a JSON body. HTTP 400/500 mean "this input was refused / not found" and
 * return null; network faults, timeouts, 429 and other 5xx are retried, then thrown.
 */
async function postJson(url, body, { fetchImpl, userAgent, timeoutMs, retries = 2, retryDelayMs = 3000, sleep = defaultSleep }) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (userAgent) headers['User-Agent'] = userAgent;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(retryDelayMs * attempt);
    try {
      const res = await fetchImpl(url, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 400 || res.status === 500) return null;
      if (res.status === 429 || res.status >= 502) { lastErr = new SourceError(`nggepnic ${url}: HTTP ${res.status}`, { status: res.status, retryable: true }); continue; }
      if (!res.ok) throw new SourceError(`nggepnic ${url}: HTTP ${res.status}`, { status: res.status });
      const text = await res.text();
      try { return JSON.parse(text); } catch { throw new SourceError(`nggepnic ${url}: reply was not JSON`); }
    } catch (err) {
      if (err instanceof SourceError && !err.retryable) throw err;
      lastErr = err instanceof SourceError ? err : new SourceError(`nggepnic ${url}: ${err.message}`, { retryable: true });
    }
  }
  throw lastErr;
}

/** One listing row -> the DTO normalizeCpppTender reads. Pure. */
export function mapListRow(row, { state = null } = {}) {
  return {
    tenderId: cleanText(row?.tenderId),
    refNo: cleanText(row?.tenderRefNo),
    title: cleanText(row?.tenderTitle),
    organisationChain: cleanText(row?.orgDept),
    publishedDate: cleanText(row?.publishDate),
    closingDate: cleanText(row?.closingDate),
    openingDate: cleanText(row?.openingDate),
    workItemId: cleanText(row?.workItemId),
    // Cleared once the detail reply is merged in. While set, storing the row
    // keeps whatever an earlier detail lookup captured (see upsertTender).
    listingOnly: true,
    ...(state ? { state } : {}),
  };
}

/** tender-info-details reply -> the extra DTO fields the normalizer understands. Pure. */
export function mapDetail(info) {
  const o = info?.tenderOtherInfo ?? {};
  const basic = o.tenderBasicDetails ?? {};
  const item = o.tenderWorkItemDetails ?? {};
  const fee = o.tenderFeeDetails ?? {};
  const emd = o.emdfeeDetails ?? {};
  const dates = o.tenderCriticalDates ?? {};
  const documents = [...(o.nitDocuments ?? []), ...(o.workItemDocuments ?? [])]
    .map((d) => ({
      name: cleanText(d?.documentName),
      type: cleanText(d?.documentType) ?? 'Notice inviting tender',
      sizeLabel: d?.docSize ? `${cleanText(d.docSize)} KB` : null,
      url: null, // the file itself needs a bidder login or a per-file captcha
    }))
    .filter((d) => d.name);
  return {
    category: present(basic.tenderCategory),
    tenderType: present(basic.tenderType),
    tenderValue: present(item.tenderValue),
    emdAmount: present(emd.emdAmount),
    tenderFee: present(fee.tenderFee),
    workDescription: present(item.workDescription),
    location: present(item.location),
    prebidDate: present(item.preBidMeetingDate ?? dates.preBidMeetingDate),
    preQualification: present(item.preQualDetails),
    tendererClass: present(item.tenderClass),
    paymentMode: present(basic.paymentMode),
    feePayableTo: present(fee.feePayableTo),
    feePayableAt: present(fee.feePayableAt),
    feeExemption: present(fee.exemptionAllowed),
    emdFeeType: present(emd.emdFeeType),
    emdPercentage: present(emd.emdPercentage),
    emdPayableTo: present(emd.emdPayableTo),
    emdPayableAt: present(emd.emdPayableAt),
    emdExemption: present(emd.emdExemptionAllowed),
    paymentInstruments: (o.offlinePayments ?? []).map((p) => cleanText(p?.paymentInstrument)).filter(Boolean),
    periodOfWork: present(item.periodOfWork),
    bidValidity: present(item.bidValidity),
    formOfContract: present(basic.formOfContract),
    contractType: present(item.contractType),
    bidOpeningPlace: present(item.bidOpeningPlace),
    docSaleStart: present(dates.docSaleStartDate),
    docSaleEnd: present(dates.docSaleEndDate),
    clarificationStart: present(dates.clarificationStartDate),
    clarificationEnd: present(dates.clarificationEndDate),
    bidSubmissionStart: present(dates.bidSubStartDate),
    noOfCovers: present(basic.noOfCovers),
    withdrawalAllowed: present(basic.isAllowWithdrawl),
    documents,
  };
}

/**
 * get-aoc-summary reply -> an AOC DTO for normalizeCpppAward, or null when the
 * tender has not been awarded (or the reply carries no award facts). Pure.
 *
 * An amount in a non-rupee currency is dropped rather than stored as rupees.
 */
export function mapAoc(data, { state = null, sourcePortal = null, workItemId = null } = {}) {
  if (!data) return null;
  const t = data.tenderDetails ?? {};
  const aoc = Array.isArray(data.bidsAocList) ? (data.bidsAocList[0] ?? {}) : (data.bidsAocList ?? {});
  const awarded = Array.isArray(data.bidsList) ? data.bidsList : [];
  if (!awarded.length && !present(aoc.contractDate) && !present(aoc.contractValue)) return null;

  const rupees = (currency) => !present(currency) || INR.test(cleanText(currency));
  const names = awarded.map((b) => cleanText(b?.tendererName)).filter(Boolean);
  const single = names.length === 1;
  return {
    tenderId: cleanText(t.tenderId),
    refNo: cleanText(t.tenderRefNo),
    title: cleanText(t.tenderTitle),
    organisationChain: cleanText(t.orgChain),
    awardedTo: names.length ? names.join('; ') : null,
    contractValue: rupees(aoc.currencyName) ? present(aoc.contractValue) : null,
    awardDate: present(aoc.contractDate),
    workOrderRef: present(aoc.letterOfAward),
    completionPeriodDays: parseCompletionDays(aoc.completionPeriod ?? aoc.completionPeriodInDays),
    sourcePortal,
    bidders: awarded
      .map((b, i) => ({
        name: cleanText(b?.tendererName),
        amountText: rupees(b?.currencyName) ? present(b?.contractValue) : null,
        // Several awardees: none is "L1" (that would be a guess).
        rank: single && i === 0 ? 1 : null,
      }))
      .filter((b) => b.name),
    workItemId,
    ...(state ? { state } : {}),
  };
}

/**
 * Build a nggepnic client for one portal.
 *
 * tenders({ page, size }) streams the org-wise listing of live tenders (with
 * detail enrichment) and results({ page }) looks up awards for `workItemIds`;
 * both fit the ingestion runner's client interface.
 *
 * @param {object} opts
 * @param {string} opts.baseUrl portal base, e.g. https://etender.up.nic.in
 * @param {string} [opts.state] stamped onto rows from a state portal
 * @param {boolean} [opts.fetchDetails] open each tender's detail for money/terms
 * @param {number} [opts.maxDetails] detail lookups per run
 * @param {Set<string>} [opts.knownSourceIds] tender ids already detailed (skipped)
 * @param {string[]} [opts.workItemIds] closed tenders to ask for an award
 * @param {number} [opts.maxAocFetches] cap on award lookups per run
 * @param {number} [opts.maxRunMs] wall-clock budget for the listing walk
 */
export function createNggepnicClient(opts = {}) {
  const {
    baseUrl,
    state = null,
    fetchDetails = false,
    maxDetails = 0,
    knownSourceIds = new Set(),
    workItemIds = [],
    maxAocFetches = 100,
    requestDelayMs = config.crawler?.requestDelayMs ?? 1500,
    timeoutMs = config.crawler?.timeoutMs ?? 30_000,
    userAgent = config.crawler?.userAgent,
    maxRunMs = config.crawler?.nggepnic?.maxRunMs ?? 20 * 60_000,
    retryDelayMs = 3000,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    sleep = defaultSleep,
  } = opts;

  const base = String(baseUrl).replace(/\/$/, '');
  const svc = `${base}${SERVICE_PATH}`;
  const http = { fetchImpl, userAgent, timeoutMs, retryDelayMs, sleep };
  const startedAt = now();

  const stats = {
    requests: 0, orgs: 0, orgErrors: 0, tenders: 0, detailsFetched: 0,
    aocChecked: 0, aocFound: 0, cycleComplete: false, stoppedBy: null,
  };
  let lastRequestAt = 0;
  let orgs = null;
  let orgIdx = 0;
  let cur = null; // { org, offset, count }
  let done = false;
  let started = false;
  let consecutiveFailures = 0;
  let pendingError = null;
  const buffer = [];
  const checked = [];
  const aocDtos = [];

  async function call(path, body) {
    const wait = Math.max(0, lastRequestAt + requestDelayMs - now());
    if (lastRequestAt && wait) await sleep(wait);
    lastRequestAt = now();
    stats.requests++;
    return postJson(`${svc}${path}`, body, http);
  }

  async function loadOrgs() {
    const data = await call('/activesearch/get-org-list', {});
    if (!Array.isArray(data?.dropdownList)) throw new SourceError(`${base} does not serve the NextGen listing (no organisation list).`);
    orgs = data.dropdownList.map((o) => cleanText(o?.stringValue)).filter(Boolean);
    stats.orgs = orgs.length;
    return orgs;
  }

  /** True when the portal serves the NextGen JSON service. Never throws. */
  async function supported() {
    try { await loadOrgs(); return true; } catch { return false; }
  }

  const outOfBudget = () => {
    if (now() - startedAt >= maxRunMs) { stats.stoppedBy = 'time budget'; return true; }
    return false;
  };

  async function enrich(dto) {
    if (!fetchDetails || !dto.workItemId || stats.detailsFetched >= maxDetails || knownSourceIds.has(dto.tenderId)) return;
    stats.detailsFetched++;
    try {
      const info = await call('/home/tender-info-details', { workItemId: dto.workItemId });
      if (info) {
        Object.assign(dto, mapDetail(info), { workItemId: dto.workItemId });
        delete dto.listingOnly;
      }
    } catch (err) {
      log.warn('nggepnic detail failed', { portal: base, tenderId: dto.tenderId, error: err.message });
    }
  }

  async function fill(target) {
    if (!orgs) await loadOrgs();
    while (buffer.length < target && !done) {
      if (outOfBudget()) { done = true; break; }
      if (!cur) {
        if (orgIdx >= orgs.length) { done = true; stats.cycleComplete = true; break; }
        cur = { org: orgs[orgIdx++], offset: 0, count: null };
      }
      const first = cur.count === null;
      let data;
      try {
        data = await call('/home/front-end-latest-active-tenders-orgwise', {
          org: cur.org, limit: PAGE_SIZE, offset: cur.offset, isCountRequest: first,
        });
        consecutiveFailures = 0;
      } catch (err) {
        // One organisation failing must not sink the portal; a dead portal must not be hammered.
        stats.orgErrors++;
        log.warn('nggepnic org failed', { portal: base, org: cur.org, error: err.message });
        cur = null;
        if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) throw err;
        continue;
      }
      if (!data) { stats.orgErrors++; cur = null; continue; }
      if (first) cur.count = Number(data.tendersCount) || 0;
      const rows = data.frontEndLatestActiveTendersList ?? [];
      for (const row of rows) {
        const dto = mapListRow(row, { state });
        if (!dto.tenderId && !dto.refNo) continue;
        stats.tenders++;
        await enrich(dto);
        buffer.push(dto);
      }
      cur.offset += PAGE_SIZE;
      if (!rows.length || cur.offset >= cur.count) cur = null;
    }
  }

  async function tenders({ size = 100 } = {}) {
    if (pendingError) { const err = pendingError; pendingError = null; throw err; }
    try {
      started = true;
      await fill(size);
    } catch (err) {
      // Hand over what was read so it is stored, then fail on the next call.
      if (!buffer.length) throw err;
      pendingError = err;
      done = true;
    }
    const content = buffer.splice(0, size);
    if (done && !buffer.length && !pendingError) log.info('nggepnic pass', { portal: base, ...stats });
    return { content, totalElements: stats.tenders, totalPages: 0, page: 0 };
  }

  async function results({ page = 0 } = {}) {
    if (page > 0) return { content: [], totalElements: stats.aocFound, totalPages: 1, page };
    for (const workItemId of workItemIds.slice(0, maxAocFetches)) {
      try {
        const data = await call('/home/get-aoc-summary', { workItemId });
        stats.aocChecked++;
        checked.push(workItemId);
        const dto = mapAoc(data, { state, sourcePortal: base, workItemId });
        if (dto) { aocDtos.push(dto); stats.aocFound++; }
      } catch (err) {
        log.warn('nggepnic aoc lookup failed', { portal: base, workItemId, error: err.message });
      }
    }
    return { content: aocDtos, totalElements: stats.aocChecked, totalPages: 1, page: 0 };
  }

  return {
    tenders,
    results,
    supported,
    corrigenda: () => [],
    /** workItemIds whose award status was successfully asked (awarded or not). */
    checkedWorkItemIds: () => checked.slice(),
    report: () => ({ engine: 'nggepnic', portal: base, started, ...stats }),
  };
}
