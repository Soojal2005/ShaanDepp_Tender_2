/**
 * Crawler client for POWERGRID (Power Grid Corporation of India).
 *
 * POWERGRID's bidding portal (etender.powergrid.in) is an SAP Enterprise Portal
 * behind login — but its PUBLIC "Published Tenders" index is a plain, server-
 * rendered ASP.NET page at apps.powergrid.in/pgciltenders/u/view-published-
 * tender.aspx, with NO login and NO client-side rendering. So a plain HTTP GET +
 * cheerio is enough (no headless browser). We read the `?dt=onemonth` window
 * (tenders published in the last month) to keep the page small and current; the
 * unfiltered page carries years of history (~20 MB).
 *
 * Table columns (verified 2026-11-21):
 *   # | Tender Location | Tender Ref No / Tender Title | Doc Collection Upto /
 *   Tender Opening at | Published At | Tender Details (View link) | Corrigendum
 * The stable per-tender id is the `tid` GUID in the View link. The index itself
 * carries no money, but the per-tender detail page it links to
 * (view-published-tender-details.aspx?tid=...) is also public and server-
 * rendered, and DOES publish Tender Value, Tender EMD, Tender Fee, the
 * pre-qualification criteria, product category, tender type and the pre-bid /
 * opening dates. Verified live 27 November 2026. We were building that URL and
 * never opening it, which is why all 160 open POWERGRID tenders showed no
 * money at all. Detail capture is on when CRAWLER_FETCH_DETAILS is on and is
 * bounded per run like the GePNIC one.
 *
 * parsePowergridListing and parsePowergridDetail are pure and exported for
 * fixture-based tests.
 */
import * as cheerio from 'cheerio';
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { cleanText } from '../../normalize.js';
import { SourceError } from '../../tenderbook.js';
import { fetchHtml } from '../cppp/http.js';
import { toCpppDate } from '../cppp/normalize.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LIST_PATH = '/pgciltenders/u/view-published-tender.aspx';
const AOC_LIST_PATH = '/pgciltenders/u/view-published-aoc.aspx';
const DETAIL_BASE = '/pgciltenders/u/';
const DEPARTMENT = 'Power Grid Corporation of India (POWERGRID)';

/**
 * Parse the POWERGRID published-tenders HTML into dtos for normalizeCpppTender. Pure.
 * @param {string} html
 * @param {{baseUrl?:string,state?:string|null}} [opts]
 * @returns {object[]}
 */
export function parsePowergridListing(html, { baseUrl = 'https://apps.powergrid.in', state = null } = {}) {
  const root = String(baseUrl).replace(/\/$/, '');
  const $ = cheerio.load(html || '');
  const byId = new Map();
  $('table tbody tr').each((_, tr) => {
    const tds = $(tr).find('td');
    if (tds.length < 6) return; // layout / header rows

    const location = cleanText($(tds[1]).text());

    // Ref/title cell: <i>REF-NO</i> / <br> Title text [Spec.no: ...]
    const refTitleCell = $(tds[2]);
    const refNo = cleanText(refTitleCell.find('i').first().text());
    const fullText = cleanText(refTitleCell.text());
    let title = fullText;
    if (refNo && fullText) {
      const idx = fullText.indexOf(refNo);
      if (idx >= 0) title = cleanText(fullText.slice(idx + refNo.length).replace(/^\s*\/\s*/, '')) || fullText;
    }

    // Date cell: "Fri, 11-Dec-2026 04:00 PM / Sat, 12-Dec-2026 04:00 PM"
    // (closing / opening). toCpppDate reads "DD-Mon-YYYY hh:mm AM/PM".
    const [closingText, openingText] = cleanText($(tds[3]).text()).split('/');
    const publishedText = cleanText($(tds[4]).text());

    const href = cleanText($(tds[5]).find('a').attr('href'));
    const tid = href ? (href.match(/tid=([0-9a-f-]+)/i) || [])[1] : null;
    const tenderId = tid || refNo;
    if (!tenderId || byId.has(tenderId)) return;

    byId.set(tenderId, {
      tenderId,
      refNo: refNo || tenderId,
      title,
      workDescription: title,
      organisationChain: DEPARTMENT,
      location,
      closingDate: cleanText(closingText),
      openingDate: cleanText(openingText),
      publishedDate: publishedText,
      detailUrl: href ? `${root}${DETAIL_BASE}${href.replace(/^\.?\//, '')}` : null,
      corrigenda: parseCorrigendumCell($, tds[6], root),
      state,
    });
  });
  return [...byId.values()];
}

/**
 * The detail page's labels are bilingual, "English / हिंदी". We match on the
 * English half, which is everything before the first slash.
 */
const DETAIL_LABELS = {
  refNo: /^tender reference no/,
  workDescription: /^tender description$/,
  preQualification: /^pre.?qualification criteria$/,
  location: /^location of work$/,
  pincode: /^pin ?code$/,
  // POWERGRID prints exactly "Tender Fee", "Tender Value" and "Tender Emd"
  // (verified live, 27 November 2026), so these stay tight -- a loose "^tender
  // fee" would also match a "Tender Fee Exemption" row and read its Yes/No as
  // the amount. The optional bracket is there because a unit suffix such as
  // "(INR)" is the one variation these pages are likely to grow.
  tenderFee: /^tender (?:fee|document fee)(?:\s*\(.*\))?$/,
  tenderValue: /^(?:tender|estimated|contract) value(?:\s*\(.*\))?$/,
  emdAmount: /^(?:tender emd|emd|bid security|earnest money)(?:\s*\(.*\))?$/,
  prebidDate: /^pre bid meeting date$/,
  openingDate: /^bid open date$/,
  category: /^product category$/,
  tenderType: /^tender type$/,
  formOfContract: /^form of contract$/,
  state: /^state$/,
};

const EMPTY_VALUE = /^(?:na|n\/a|nil|none|-{1,2}|not applicable)$/i;

/**
 * Parse a POWERGRID per-tender detail page into extra dto fields. Pure.
 *
 * Only non-empty values are returned, so a caller can merge the result over a
 * listing row without erasing what the listing already established.
 * @param {string} html
 * @returns {object} the fields found, e.g. { tenderValue, emdAmount, tenderFee, preQualification }
 */
export function parsePowergridDetail(html, { baseUrl = 'https://apps.powergrid.in' } = {}) {
  const root = String(baseUrl).replace(/\/$/, '');
  const $ = cheerio.load(html || '');
  const values = new Map();
  $('tr').each((_, tr) => {
    const cells = $(tr).children('td,th');
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const raw = cleanText(cells.eq(i).text());
      const value = cleanText(cells.eq(i + 1).text());
      if (!raw || !value) continue;
      // "Tender Value / निविदा मूल्य" -> "tender value"
      const label = raw.split('/')[0].trim().toLowerCase();
      if (label && !values.has(label)) values.set(label, value);
    }
  });

  const out = {};
  for (const [field, pattern] of Object.entries(DETAIL_LABELS)) {
    const key = [...values.keys()].find((k) => pattern.test(k));
    if (!key) continue;
    const value = values.get(key);
    if (EMPTY_VALUE.test(value)) continue;
    out[field] = value;
  }

  // The tender's own documents, which POWERGRID serves publicly from
  // /pgciltenders/Files/<guid>/ — verified live on 27 November 2026: the PDFs
  // return 200 with content-type application/pdf and no login, and the bundles
  // return real zips. Every tender page also carries an absolute link to a
  // site-wide "Whistle Blower & Fraud Prevention Policy" PDF, which is not a
  // tender document; requiring a relative /Files/ href excludes it.
  //
  // Both the single-PDF notices and the zip bundles get a url: the document
  // proxy serves either, identifying the file by its own leading bytes.
  const documents = [];
  const seen = new Set();
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href') ?? '';
    if (!/\/Files\//i.test(href) || /^https?:\/\//i.test(href)) return;
    let url;
    try { url = new URL(href, `${root}/pgciltenders/u/`).toString(); } catch { return; }
    const fromPath = decodeURIComponent(url.split('/').pop() ?? '');
    const name = cleanText($(a).text()) ?? fromPath;
    if (!fromPath || seen.has(url)) return;
    seen.add(url);
    documents.push({
      name: /\.[a-z0-9]{2,4}$/i.test(name) ? name : fromPath,
      type: /\.pdf$/i.test(fromPath) ? 'Tender Document' : 'Bid document bundle',
      url,
    });
  });
  if (documents.length) out.documents = documents;

  return out;
}

/**
 * Parse the listing's last column, which is where POWERGRID publishes the
 * corrigenda for that tender. Pure.
 *
 * The cell reads "39998 dated Wed, 25-Nov-2026 12:57 PM 39953 dated ..." -- one
 * entry per amendment, newest first, each number being a link to its own public
 * page. Verified live, 27 November 2026. The number and the issue date are
 * taken from the text; the link is kept so the detail pass can pick up the
 * revised dates and the amendment letter.
 *
 * @returns {Array<{number:string, issueDate:string, url:string|null}>}
 */
function parseCorrigendumCell($, cell, root) {
  if (!cell) return [];
  const text = cleanText($(cell).text()) ?? '';
  // Map each corrigendum number to its link before reading the text, because
  // the anchors carry only the number and the dates live in the cell text.
  const hrefByNumber = new Map();
  $(cell).find('a[href]').each((_, a) => {
    const number = cleanText($(a).text());
    const href = $(a).attr('href') ?? '';
    if (number && /corrigendum-details/i.test(href)) {
      try { hrefByNumber.set(number, new URL(href, `${root}${DETAIL_BASE}`).toString()); } catch { /* unusable link */ }
    }
  });

  const out = [];
  const entry = /(\d{3,})\s+dated\s+([^\d]{0,6}\d{1,2}-[A-Za-z]{3}-\d{4}(?:\s+\d{1,2}:\d{2}\s*[AP]M)?)/gi;
  let m;
  while ((m = entry.exec(text))) {
    const number = m[1];
    out.push({ number, issueDate: cleanText(m[2]), url: hrefByNumber.get(number) ?? null });
  }
  return out;
}

/**
 * Parse a POWERGRID corrigendum page for what the listing column omits: the
 * revised dates the amendment announces, its remarks, and the amendment letter
 * itself. Pure.
 *
 * The letter is served from /pgciltenders/Files/<tender>/<corrigendum>/ with no
 * login (verified live). The site-wide whistle-blower policy PDF is linked from
 * every page and is not a corrigendum document, so an absolute link is ignored
 * exactly as it is for tender documents.
 */
export function parsePowergridCorrigendumDetail(html, { baseUrl = 'https://apps.powergrid.in' } = {}) {
  const root = String(baseUrl).replace(/\/$/, '');
  const $ = cheerio.load(html || '');
  const values = new Map();
  $('tr').each((_, tr) => {
    const cells = $(tr).children('td,th');
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const raw = cleanText(cells.eq(i).text());
      const value = cleanText(cells.eq(i + 1).text());
      if (!raw || !value) continue;
      const label = raw.split('/')[0].trim().toLowerCase().replace(/\s*\(\*\)\s*$/, '');
      if (label && !values.has(label)) values.set(label, value);
    }
  });
  const read = (re) => {
    const key = [...values.keys()].find((k) => re.test(k));
    const value = key ? values.get(key) : null;
    return value && !EMPTY_VALUE.test(value) ? value : null;
  };

  const documents = [];
  const seen = new Set();
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href') ?? '';
    if (!/\/Files\//i.test(href) || /^https?:\/\//i.test(href)) return;
    let url;
    try { url = new URL(href, `${root}${DETAIL_BASE}`).toString(); } catch { return; }
    const fromPath = decodeURIComponent(url.split('/').pop() ?? '');
    const name = cleanText($(a).text()) || fromPath;
    if (!fromPath || seen.has(url)) return;
    seen.add(url);
    documents.push({ name, url });
  });

  return stripUndefined({
    revisedClosingDate: read(/^bid submission end date/),
    revisedOpeningDate: read(/^bid open date$/),
    remarks: read(/^remarks$/),
    documents: documents.length ? documents : undefined,
  });
}

const stripUndefined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));

// ─── Award-of-Contract (AOC) ────────────────────────────────────────────────
// POWERGRID publishes a public AOC index at view-published-aoc.aspx (verified
// 16 December 2026). The page is fully server-rendered ASP.NET with table id
// "b_gData". Each row links to a detail page (view-published-aoc-details.aspx)
// that carries contract value, bidder count, all qualified parties, completion
// date and MSE status — richer than any NIC portal's captcha-free AOC endpoint.
//
// The listing carries ~55 rows for the last month (dt=onemonth) on a single
// page. The detail page uses the same bilingual label/value pair structure as
// the tender detail page.

const AOC_DETAIL_LABELS = {
  aocId: /^aoc id$/,
  refNo: /^tender reference no\.?$/,
  title: /^tender title$/,
  description: /^tender description$/,
  bidCount: /^no of bids$/,
  bidsReceived: /^no of bids received$/,
  l1Name: /^l1 bidder name$/,
  l1Address: /^l1 bidder address$/,
  contractValue: /^contract value$/,
  currency: /^currency$/,
  contractDate: /^contract date$/,
  completionDate: /^completion date$/,
  partiesQualified: /^parties qualified$/,
  partiesNotQualified: /^parties not qualified$/,
  awardedToMse: /^w[h]?ether awarded to mse$/,
  mseCategory: /^mse category$/,
  remarks: /^remarks$/,
};

/**
 * Parse the POWERGRID published-AOC listing HTML. Pure.
 * @param {string} html
 * @param {{baseUrl?:string,state?:string|null}} [opts]
 * @returns {object[]}
 */
export function parsePowergridAocListing(html, { baseUrl = 'https://apps.powergrid.in', state = null } = {}) {
  const root = String(baseUrl).replace(/\/$/, '');
  const $ = cheerio.load(html || '');
  const byId = new Map();
  const selector = $('#b_gData').length ? '#b_gData tbody tr' : 'table tbody tr';

  $(selector).each((_, tr) => {
    const tds = $(tr).find('td');
    if (tds.length < 6) return;

    let aocGuid = null;
    let tenderGuid = null;
    $(tr).find('a[href]').each((_, a) => {
      const href = $(a).attr('href') ?? '';
      const am = href.match(/aocid=([0-9a-f-]+)/i);
      if (am) aocGuid = am[1];
      const tm = href.match(/tid=([0-9a-f-]+)/i);
      if (tm) tenderGuid = tm[1];
    });
    if (!aocGuid || byId.has(aocGuid)) return;

    const refText = cleanText($(tds[2]).text());
    const refNo = refText ? refText.replace(/^Ref\s*No\s*:\s*/i, '').trim() : null;

    byId.set(aocGuid, {
      aocGuid,
      aocNumericId: cleanText($(tds[1]).text()),
      tenderGuid,
      refNo,
      awardedTo: cleanText($(tds[4]).text()) || null,
      contractDate: cleanText($(tds[3]).text()),
      detailUrl: `${root}${DETAIL_BASE}view-published-aoc-details.aspx?aocid=${aocGuid}`,
      state,
      sourcePortal: 'powergrid',
    });
  });
  return [...byId.values()];
}

/**
 * Parse a POWERGRID per-award AOC detail page. Pure.
 * Same bilingual label/value table as the tender detail page.
 * @param {string} html
 * @returns {object}
 */
export function parsePowergridAocDetail(html) {
  const $ = cheerio.load(html || '');
  const values = new Map();
  $('tr').each((_, tr) => {
    const cells = $(tr).children('td,th');
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const raw = cleanText(cells.eq(i).text());
      const value = cleanText(cells.eq(i + 1).text());
      if (!raw || !value) continue;
      const label = raw.split('/')[0].trim().toLowerCase();
      if (label && !values.has(label)) values.set(label, value);
    }
  });

  const out = {};
  for (const [field, pattern] of Object.entries(AOC_DETAIL_LABELS)) {
    const key = [...values.keys()].find((k) => pattern.test(k));
    if (!key) continue;
    const value = values.get(key);
    if (EMPTY_VALUE.test(value)) continue;
    out[field] = value;
  }
  return out;
}

/**
 * Build the POWERGRID client. Same interface as the other crawlers:
 * tenders({ page }) -> { content, totalElements, totalPages, page }.
 */
export function createPowergridClient(opts = {}) {
  const {
    baseUrl = 'https://apps.powergrid.in',
    state = null,
    dt = 'onemonth', // published window: threedays | sevendays | twoweeks | onemonth
    fetchImpl = globalThis.fetch,
    userAgent = config.crawler?.userAgent,
    timeoutMs = config.crawler?.timeoutMs ?? 30_000,
    // Detail-page capture: the money and pre-qualification live one click in.
    fetchDetails = config.crawler?.fetchDetails ?? false,
    maxDetails = config.crawler?.maxDetails ?? 60,
    requestDelayMs = config.crawler?.requestDelayMs ?? 1_500,
    knownSourceIds = null, // tenders whose money we already have
    // A tender can carry a long amendment history; only the most recent few are
    // worth a request each, and the rest are still stored from the listing.
    maxCorrigendaPerTender = 3,
  } = opts;
  const root = baseUrl.replace(/\/$/, '');

  async function tenders({ page = 0 } = {}) {
    // The window page is a single server-rendered table; nothing to paginate.
    if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };
    const url = `${root}${LIST_PATH}?dt=${encodeURIComponent(dt)}`;
    const html = await fetchHtml(url, { fetchImpl, userAgent, timeoutMs });
    const content = parsePowergridListing(html, { baseUrl: root, state });
    if (!content.length) {
      throw new SourceError('POWERGRID published-tender listing returned no parseable rows (portal layout may have changed).');
    }

    // Open each tender's public detail page for the fields the index omits.
    // Bounded per run, paced, and failure-tolerant: a detail page that does not
    // load leaves the listing-level row untouched, so this can never regress
    // the crawl.
    let detailed = 0;
    let corrigendaRead = 0;
    if (fetchDetails) {
      let left = maxDetails;
      for (const row of content) {
        if (left <= 0) break;
        if (!row.detailUrl) continue;
        if (knownSourceIds && knownSourceIds.has(row.tenderId)) continue;
        left -= 1;
        try {
          const detailHtml = await fetchHtml(row.detailUrl, { fetchImpl, userAgent, timeoutMs });
          const detail = parsePowergridDetail(detailHtml, { baseUrl: root });
          if (Object.keys(detail).length) {
            Object.assign(row, detail);
            detailed += 1;
          }
        } catch (err) {
          log.warn('powergrid detail fetch failed', { tenderId: row.tenderId, error: err.message });
        }

        // Each corrigendum's own public page carries the revised dates and the
        // amendment letter, which the listing column does not. Capped so a
        // tender with a long amendment history cannot consume the run, and
        // failure-tolerant: the listing-level number and issue date are already
        // on the row, so a page that does not load still leaves a corrigendum.
        for (const corr of (row.corrigenda ?? []).slice(0, maxCorrigendaPerTender)) {
          if (!corr.url) continue;
          try {
            if (requestDelayMs) await sleep(requestDelayMs);
            const page = await fetchHtml(corr.url, { fetchImpl, userAgent, timeoutMs });
            Object.assign(corr, parsePowergridCorrigendumDetail(page, { baseUrl: root }));
            corrigendaRead += 1;
          } catch (err) {
            log.warn('powergrid corrigendum fetch failed', { tenderId: row.tenderId, number: corr.number, error: err.message });
          }
        }
        if (requestDelayMs) await sleep(requestDelayMs);
      }
    }

    const withCorrigenda = content.filter((r) => r.corrigenda?.length).length;
    log.info('powergrid crawl complete', { baseUrl: root, rows: content.length, detailed, withCorrigenda, corrigendaRead });
    return { content, totalElements: content.length, totalPages: 1, page: 0 };
  }

  async function results({ page = 0 } = {}) {
    if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };
    const url = `${root}${AOC_LIST_PATH}?dt=${encodeURIComponent(dt)}`;
    const html = await fetchHtml(url, { fetchImpl, userAgent, timeoutMs });
    const rows = parsePowergridAocListing(html, { baseUrl: root, state });
    if (!rows.length) {
      throw new SourceError('POWERGRID AOC listing returned no parseable rows (portal layout may have changed).');
    }

    let detailed = 0;
    let left = maxDetails;
    for (const row of rows) {
      if (left <= 0) break;
      if (!row.detailUrl) continue;
      left -= 1;
      try {
        const detailHtml = await fetchHtml(row.detailUrl, { fetchImpl, userAgent, timeoutMs });
        const detail = parsePowergridAocDetail(detailHtml);
        if (Object.keys(detail).length) {
          if (detail.title) row.title = detail.title;
          if (detail.refNo) row.refNo = row.refNo ?? detail.refNo;
          if (detail.contractValue) row.contractValue = detail.contractValue;
          if (detail.contractDate) row.contractDate = detail.contractDate;
          if (detail.l1Name) row.awardedTo = row.awardedTo ?? detail.l1Name;
          if (detail.bidCount) row.bidderCount = parseInt(detail.bidCount, 10) || null;
          if (detail.bidsReceived) row.bidsReceivedCount = parseInt(detail.bidsReceived, 10) || null;
          if (detail.partiesQualified) {
            const names = detail.partiesQualified.split(/[;,\n]+/).map((n) => cleanText(n)).filter(Boolean);
            if (names.length) {
              const awardedLower = (row.awardedTo ?? '').toLowerCase();
              row.bidders = names.map((name) => ({
                name,
                rank: name.toLowerCase() === awardedLower ? 1 : null,
                technicallyQualified: true,
              }));
            }
          }
          if (detail.contractDate && detail.completionDate) {
            const start = toCpppDate(detail.contractDate);
            const end = toCpppDate(detail.completionDate);
            if (start && end && end > start) {
              row.completionPeriodDays = Math.round((end - start) / 86_400_000);
            }
          }
          detailed += 1;
        }
      } catch (err) {
        log.warn('powergrid aoc detail fetch failed', { aocGuid: row.aocGuid, error: err.message });
      }
      if (requestDelayMs) await sleep(requestDelayMs);
    }

    const content = rows.map((row) => ({
      tenderId: `aoc-${row.aocGuid}`,
      refNo: row.refNo,
      title: row.title ?? (row.refNo ? `POWERGRID Tender ${row.refNo}` : null),
      organisationChain: DEPARTMENT,
      awardedTo: row.awardedTo,
      contractValue: row.contractValue ?? null,
      awardDate: row.contractDate,
      sourcePortal: 'powergrid',
      completionPeriodDays: row.completionPeriodDays ?? null,
      bidders: row.bidders ?? [],
      tenderGuid: row.tenderGuid,
      state,
    }));

    log.info('powergrid aoc crawl complete', { baseUrl: root, rows: content.length, detailed });
    return { content, totalElements: content.length, totalPages: 1, page: 0 };
  }

  return { tenders, results };
}
