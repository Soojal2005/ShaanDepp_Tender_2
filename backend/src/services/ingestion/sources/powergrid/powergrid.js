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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LIST_PATH = '/pgciltenders/u/view-published-tender.aspx';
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
        if (requestDelayMs) await sleep(requestDelayMs);
      }
    }

    log.info('powergrid crawl complete', { baseUrl: root, rows: content.length, detailed });
    return { content, totalElements: content.length, totalPages: 1, page: 0 };
  }

  return { tenders };
}
