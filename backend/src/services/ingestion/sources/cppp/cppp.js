/**
 * Crawler client for the Central Public Procurement Portal (CPPP) ePublishing
 * site (https://eprocure.gov.in). It exposes the same shape the ingestion
 * runner expects from any source:
 *
 *     client.tenders({ page, size, filter }) -> { content, totalElements, totalPages, page }
 *
 * so it drops straight into runIngestion() and reuses all of the existing
 * dedup / change-detection / master-mapping / health machinery.
 *
 * Scope (first slice): the "Latest Active Tenders" listing is treated as a
 * single page of results. Walking the full organisation-by-organisation archive
 * (which needs form post-backs) is a documented follow-up; until then the
 * crawler keeps the freshest active tenders up to date and the vendor feed /
 * Excel upload remain available for everything else.
 *
 * The HTML parsers are pure and exported so they can be unit-tested against
 * saved fixtures without touching the network.
 */
import * as cheerio from 'cheerio';
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { cleanText } from '../../normalize.js';
import { SourceError } from '../../tenderbook.js';
import { fetchHtml } from './http.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (s) => cleanText(s)?.toLowerCase() ?? '';

/** A detail link worth storing: real, not an ephemeral session/captcha-gated GePNIC link. */
function durableHref(href) {
  const h = cleanText(href);
  return Boolean(h) && !/^javascript:/i.test(h) && !/service=direct|session=|component=%24|DirectLink/i.test(h);
}

/** Resolve a possibly-relative href against the portal base, ignoring javascript: links. */
function absoluteUrl(href, baseUrl) {
  const h = cleanText(href);
  if (!h || /^javascript:/i.test(h) || h === '#') return null;
  try {
    return new URL(h, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString();
  } catch {
    return null;
  }
}

/**
 * Parse a GePNIC tender listing table. Works for both the CPPP/"Active Tenders"
 * table (id="activeTenders") and the "Tenders by Closing Date" table (id="table"),
 * whose title cell carries two bracketed tokens: [reference no][tender id].
 * Columns are matched by header text so a reordered table still works.
 * @param {string} html
 * @param {string} baseUrl
 * @param {{tableSelector?: string}} [opts]
 * @returns {Array<object>} one raw dto per row
 */
export function parseListPage(html, baseUrl = 'https://eprocure.gov.in', { tableSelector } = {}) {
  const $ = cheerio.load(html);
  const chosen = tableSelector ? $(tableSelector).first()
    : ($('#table').first().length ? $('#table').first()
      : ($('#activeTenders').first().length ? $('#activeTenders').first() : $('table:has(th)').first()));
  const table = chosen;
  if (!table.length) return [];

  // Find the header row and build a header-name -> column-index map. GePNIC uses
  // <td> header cells (not <th>), so match the row that names the title column.
  let headerCells = $();
  table.find('tr').each((_, tr) => {
    if (headerCells.length) return;
    const cells = $(tr).find('th, td');
    const texts = cells.map((_, c) => norm($(c).text())).get();
    if (texts.some((t) => t.includes('title and ref') || t.includes('e-published') || t.includes('tender id'))) {
      headerCells = cells;
    }
  });
  const colIndex = {};
  headerCells.each((i, c) => { colIndex[norm($(c).text())] = i; });

  const pick = (cells, ...names) => {
    for (const name of names) {
      const key = Object.keys(colIndex).find((h) => h.includes(name));
      if (key !== undefined && cells.eq(colIndex[key]).length) return cells.eq(colIndex[key]);
    }
    return null;
  };

  const rows = [];
  table.find('tr').each((_, tr) => {
    const cells = $(tr).find('td');
    if (cells.length < 2) return; // spacer row

    const titleCell = pick(cells, 'title and ref', 'title') ?? cells.filter((_, td) => $(td).find('a').length).first();
    if (!titleCell || !titleCell.length) return;

    const anchor = titleCell.find('a').first();
    const cellText = cleanText(titleCell.text());
    if (!cellText) return;
    // The title cell may carry one or two bracketed tokens: [ref no][tender id].
    const tokens = [...cellText.matchAll(/\[([^\]]+)\]/g)].map((m) => cleanText(m[1])).filter(Boolean);
    const tenderId = tokens.length ? tokens[tokens.length - 1] : null;
    const refNo = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
    if (!tenderId) return; // header/spacer rows have no bracketed id
    // GePNIC wraps the title in brackets inside the anchor, with [ref][id] after it.
    // Prefer the anchor text (outer brackets stripped); otherwise the first non-id token.
    const anchorText = cleanText(anchor.text());
    let title = anchorText ? cleanText(anchorText.replace(/^\[/, '').replace(/\]$/, '')) : null;
    if (!title || title === tenderId || title === refNo) {
      title = tokens.find((t) => t !== tenderId && t !== refNo) ?? cellText;
    }

    const dateText = (cell) => (cell && cell.length ? cleanText(cell.text()) : null);
    rows.push({
      tenderId,
      refNo,
      title,
      organisationChain: dateText(pick(cells, 'organisation', 'department')),
      publishedDate: dateText(pick(cells, 'e-published', 'published')),
      closingDate: dateText(pick(cells, 'closing', 'submission closing', 'bid submission')),
      openingDate: dateText(pick(cells, 'opening')),
      // Keep only a durable detail link. GePNIC's are session-scoped and
      // captcha-gated (service=direct&session=T&component=$DirectLink), so drop those.
      detailUrl: durableHref(anchor.attr('href')) ? absoluteUrl(anchor.attr('href'), baseUrl) : null,
    });
  });
  return rows;
}

const DETAIL_LABELS = {
  tenderId: ['tender id'],
  refNo: ['tender reference number', 'reference number'],
  organisationChain: ['organisation chain', 'organization chain'],
  tenderType: ['tender type'],
  formOfContract: ['form of contract'],
  category: ['tender category', 'product category'],
  workDescription: ['work description', 'tender title', 'work item title'],
  // The money labels. The first name in each list is what the standard NIC
  // template prints ("Tender Value in ₹"); the rest are the variants other
  // departments on the ~45 portals use. `read` tries them in order and a later
  // name only fires when every earlier one is absent from the page, so breadth
  // here cannot displace the canonical label -- it only stops a department's
  // own wording from being reported as "Not Disclosed by Department".
  // Deliberately absent: a bare "emd" (it would match "EMD Exemption Allowed"
  // and read a Yes/No as the amount) and a bare "value" or "cost".
  tenderValue: ['tender value in', 'tender value', 'estimated contract value', 'estimated bid value',
    'estimated tender value', 'estimated cost', 'estimated value', 'estimated amount',
    'probable amount of contract', 'amount put to tender', 'contract value', 'work value'],
  emdAmount: ['emd amount in', 'emd amount', 'bid security amount', 'bid security',
    'earnest money deposit', 'earnest money amount', 'earnest money'],
  tenderFee: ['tender fee in', 'tender fee', 'tender document fee', 'bid document fee',
    'cost of tender document', 'document fee', 'document cost', 'tender processing fee'],
  publishedDate: ['published date', 'e-published date'],
  closingDate: ['bid submission end date', 'bid submission closing date', 'closing date'],
  openingDate: ['bid opening date', 'tender opening date'],
  prebidDate: ['pre bid meeting date', 'pre-bid meeting date'],
  location: ['location'],
  pincode: ['pincode', 'pin code'],
  state: ['state name', 'state'],

  // Qualification and contract fields the public detail page also publishes.
  // Verified against a live GePNIC detail page on 27 November 2026. The bid
  // documents themselves stay login+DSC gated, but these rows do not — so they
  // are the honest answer to "eligibility / payment / delivery" for the GePNIC
  // network, instead of a blanket "Not Disclosed by Department".
  preQualification: ['nda/pre qualification', 'pre qualification'],
  tendererClass: ['tenderer class'],
  periodOfWork: ['period of work'],
  bidValidity: ['bid validity'],
  paymentMode: ['payment mode'],
  feePayableTo: ['fee payable to'],
  feePayableAt: ['fee payable at'],
  feeExemption: ['tender fee exemption allowed'],
  emdExemption: ['emd exemption allowed'],
  emdFeeType: ['emd fee type'],
  emdPercentage: ['emd percentage'],
  emdPayableTo: ['emd payable to'],
  emdPayableAt: ['emd payable at'],
  bidOpeningPlace: ['bid opening place'],
  contractType: ['contract type'],
  subCategory: ['sub category'],
  noOfCovers: ['no. of covers', 'no of covers'],
  withdrawalAllowed: ['withdrawal allowed'],
  docSaleStart: ['document download / sale start date'],
  docSaleEnd: ['document download / sale end date'],
  clarificationStart: ['clarification start date'],
  clarificationEnd: ['clarification end date'],
  bidSubmissionStart: ['bid submission start date'],
};

// A stored file name on the page, e.g. "Tendernotice_1.pdf" or "BOQ_982768.xls".
// Requires something before the dot, so a bare document-type cell (".pdf" in the
// covers table) is not mistaken for a file.
const FILE_NAME = /^[^\s/\\]{2,120}\.(pdf|xlsx?|zip|docx?|rar|jpe?g|png|dwg|rtf|txt|csv)$/i;
// A document-type cell in the covers table, which is just an extension.
const BARE_EXT = /^\.(pdf|xlsx?|zip|docx?|rar|jpe?g|png|dwg|rtf|txt|csv)$/i;
// A size cell: "502.70", "328.50", "1,238.79". The decimal part is required —
// without it this also matched the row's serial-number cell ("1"), which then
// became the size and pushed the real size into the description.
const SIZE_KB = /^\d[\d,]*\.\d+$/;
// How EMD / fee may be paid. A closed vocabulary keeps this deterministic
// rather than guessing from arbitrary two-cell rows.
const PAYMENT_INSTRUMENTS = /^(direct credit|demand draft|dd|fdr|bank guarantee|banker'?s cheque|challan|neft|rtgs|net ?banking|credit card|debit card|cash|pay order|e-?payment|online)$/i;

/**
 * Read the *tables* a GePNIC detail page carries, as opposed to its simple
 * label/value rows. Pure, and exported for fixture-based tests.
 *
 * Three things live here that the label scan cannot reach, and that we used to
 * discard entirely:
 *  - `documents`  the NIT / work-item / pre-bid files, with their real names,
 *                 descriptions and sizes. The FILES are free to anyone — no
 *                 account is needed — but the portal serves them only after a
 *                 CAPTCHA, which we must not solve, so we list rather than
 *                 fetch them. The listing itself is public, and
 *                 showing it beats telling the user "no documents were listed"
 *                 when the portal plainly lists them.
 *  - `covers`     the cover structure, i.e. exactly which documents a bidder has
 *                 to put in which envelope.
 *  - `paymentInstruments`  the instruments the EMD / fee may be paid by.
 *
 * The page nests the same table inside several parent tables, so everything is
 * de-duplicated by content.
 */
export function parseDetailTables(html) {
  const $ = cheerio.load(html || '');
  const documents = new Map();
  const covers = [];
  const instruments = new Set();
  const seenCover = new Set();

  $('tr').each((_, tr) => {
    const cells = [];
    $(tr).children('td,th').each((__, c) => {
      const text = cleanText($(c).text());
      cells.push(text ?? '');
    });
    if (!cells.length || cells.length > 6) return;

    // Documents: the row carries a real file name somewhere.
    const fileAt = cells.findIndex((c) => FILE_NAME.test(c));
    if (fileAt >= 0) {
      const name = cells[fileAt];
      const rest = cells.filter((c, i) => i !== fileAt && c);
      const size = rest.find((c) => SIZE_KB.test(c)) ?? null;
      // The description is the longest remaining non-numeric, non-serial cell.
      const description = rest
        .filter((c) => c !== size && !/^\d{1,3}$/.test(c))
        .sort((a, b) => b.length - a.length)[0] ?? null;
      if (!documents.has(name)) {
        documents.set(name, { name, type: description, sizeLabel: size ? `${size} KB` : null });
      }
      return;
    }

    // Covers: "1 | Fee/PreQual/Technical | EMD | .pdf", and continuation rows
    // for the same cover, "Documents in proof of eligibility | .pdf".
    const extAt = cells.findIndex((c) => BARE_EXT.test(c));
    if (extAt > 0) {
      const serial = /^\d{1,2}$/.test(cells[0]) ? cells[0] : null;
      const parts = cells.slice(serial ? 1 : 0, extAt).filter(Boolean);
      const requirement = parts[parts.length - 1] ?? null;
      const coverType = parts.length > 1 ? parts[0] : null;
      const key = `${serial ?? ''}|${coverType ?? ''}|${requirement ?? ''}`;
      if (requirement && !seenCover.has(key)) {
        seenCover.add(key);
        covers.push({ cover: serial, coverType, requirement, fileType: cells[extAt] });
      }
      return;
    }

    // Payment instruments: "1 | Direct Credit".
    if (cells.length === 2 && /^\d{1,2}$/.test(cells[0]) && PAYMENT_INSTRUMENTS.test(cells[1])) {
      instruments.add(cells[1]);
    }
  });

  return { documents: [...documents.values()], covers, paymentInstruments: [...instruments] };
}

/**
 * Parse a CPPP tender detail page. The portal lays information out as
 * label/value cell pairs; we build a label->value map and read known fields.
 * @returns {object} fields to merge onto the list-level dto
 */
export function parseDetailPage(html, baseUrl = 'https://eprocure.gov.in') {
  const $ = cheerio.load(html);

  // Collect every label/value pair from two- or four-column rows.
  //
  // A GePNIC detail page also contains *section* rows whose single cell holds a
  // whole block flattened into text — e.g. the label cell
  // "Tender Fee Details, [Total Fee in ₹ * - 0.00] Tender Fee in ₹ 0.00 Fee
  // Payable To Nil ..." paired with an unrelated "EMD Fee Details ..." cell.
  // Those blobs contain the substring of a real label ("tender fee in") and
  // appear *before* the real row, so a substring lookup used to match the blob
  // and hand the money parser prose instead of a figure. That is why
  // `tender_fee` was NULL on effectively every crawled tender. A real GePNIC
  // label is short, so anything longer than this is a section blob, not a field.
  const MAX_LABEL = 70;
  const values = new Map();
  $('tr').each((_, tr) => {
    const cells = $(tr).children('td');
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const label = norm(cells.eq(i).text());
      const value = cleanText(cells.eq(i + 1).text());
      if (label && label.length <= MAX_LABEL && value && !values.has(label)) values.set(label, value);
    }
  });

  // Prefer the closest match: an exact label, then one that starts with the
  // wanted text, and only then any label containing it. Without the ordering a
  // broad name like "tender fee" could still pick up "tender fee exemption
  // allowed" ("No") ahead of "tender fee in ₹" ("0.00").
  const read = (names) => {
    for (const name of names) {
      const keys = [...values.keys()];
      const key = keys.find((k) => k === name)
        ?? keys.find((k) => k.startsWith(name))
        ?? keys.find((k) => k.includes(name));
      if (key) return values.get(key);
    }
    return null;
  };

  const out = {};
  for (const [field, names] of Object.entries(DETAIL_LABELS)) {
    const v = read(names);
    if (v) out[field] = v;
  }

  // The document list, cover structure and payment instruments come from the
  // page's tables rather than its label/value rows.
  //
  // Note on `url`: the anchors here are session-scoped Tapestry links that
  // expire with the crawl, and clicking "Download as zip file" as an anonymous
  // visitor returns the portal shell rather than a file (verified live, 27 Nov
  // 2026) — the portal gates the file behind a CAPTCHA (the response carries a
  // captcha image and input, and no password field or DSC requirement). The file
  // is free to any visitor who types the code; we simply must not solve it
  // automatically. So documents are
  // recorded WITHOUT a url: the name, kind and size are public and worth
  // showing, while the absence of a url is what tells the dossier to present
  // them as "listed on the portal" instead of offering a download that cannot
  // work.
  const tables = parseDetailTables(html);

  // A url is attached only when the anchor is a genuine file link. The CPPP
  // ePublishing app serves real ones ("?download=NIT.pdf&type=Download"),
  // whereas the GePNIC detail page offers session-scoped Tapestry links
  // ("component=$DirectLink_8...&session=...") that expire with the crawl and
  // serve the portal shell rather than the file. Keeping the first and refusing
  // the second is what lets us list every document without ever showing a
  // download button that cannot work.
  const fileLinks = new Map();
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href') ?? '';
    if (/component=|session=/i.test(href)) return;
    if (!/download|\.(pdf|xlsx?|zip|docx?|rar)(\?|$)/i.test(href)) return;
    const url = absoluteUrl(href, baseUrl);
    const name = cleanText($(a).text());
    if (url && name && !fileLinks.has(name)) fileLinks.set(name, url);
  });

  const documents = tables.documents.map((d) => ({ ...d, url: fileLinks.get(d.name) ?? null }));
  for (const [name, url] of fileLinks) {
    if (!documents.some((d) => d.name === name)) documents.push({ name, type: 'Tender document', sizeLabel: null, url });
  }
  if (documents.length) out.documents = documents;
  if (tables.covers.length) out.covers = tables.covers;
  if (tables.paymentInstruments.length) out.paymentInstruments = tables.paymentInstruments;

  return out;
}

/**
 * Merge a tender's detail-page fields onto its list-level row, in place.
 *
 * Used by the browser crawler when CRAWLER_FETCH_DETAILS is on: the listing
 * carries only title/dates/department, while estimated value, EMD, fee and
 * category live on the detail page.
 *
 * Documents ARE stored now, but deliberately without a url. Re-verified live on
 * 27 November 2026: the detail page lists each file with its real name, kind and
 * size (e.g. "Tendernotice_1.pdf / Tender Notice / 502.70 KB"), but the anchors
 * are session-scoped and "Download as zip file" returns the portal shell to an
 * anonymous visitor because the download is CAPTCHA-gated. Verified by fetching
 * the link with the session's own cookies: the reply carries a captcha image and
 * input field, and NO password field and no DSC requirement. The file is free to
 * any visitor who types the code — we just may not solve a CAPTCHA for them. Storing the names with no url gives the dossier something true to show
 * and still cannot produce a download button that fails, which is what the old
 * "drop them entirely" rule was protecting against. The cost of that rule was
 * telling every user "no documents were listed by the source" about a page that
 * plainly lists them.
 *
 * `sourceUrl` is a durable pointer back to the portal (GePNIC has no stable
 * per-tender URL, so it is the portal's tender listing).
 *
 * @param {object} row  a list-level dto from parseListPage (mutated)
 * @param {string} detailHtml  the detail page HTML
 * @param {{ baseUrl?: string, sourceUrl?: string }} [opts]
 * @returns {object} the same row
 */
export function applyTenderDetail(row, detailHtml, { baseUrl = 'https://eprocure.gov.in', sourceUrl = null } = {}) {
  const detail = parseDetailPage(detailHtml, baseUrl);
  for (const [key, value] of Object.entries(detail)) {
    if (value !== null && value !== undefined && value !== '') row[key] = value;
  }
  if (sourceUrl) row.detailUrl = sourceUrl;
  return row;
}

/**
 * Build a CPPP crawler client.
 * @param {object} [opts]
 * @param {string} [opts.baseUrl]
 * @param {string} [opts.listPath]  path to the active-tenders listing
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {boolean} [opts.withDetails]  fetch each tender's detail page (default true)
 * @param {number} [opts.requestDelayMs] pause between detail requests (politeness)
 * @param {number} [opts.maxDetails]  safety cap on detail fetches per run
 */
export function createCpppClient(opts = {}) {
  const c = config.crawler?.cppp ?? {};
  const {
    baseUrl = c.baseUrl ?? 'https://eprocure.gov.in',
    listPath = c.listPath ?? '/epublish/app?page=FrontEndLatestActiveTenders&service=page',
    fetchImpl = globalThis.fetch,
    userAgent = config.crawler?.userAgent,
    timeoutMs = config.crawler?.timeoutMs ?? 30_000,
    retries = 2,
    withDetails = true,
    requestDelayMs = config.crawler?.requestDelayMs ?? 1_500,
    maxDetails = config.crawler?.maxDetails ?? 60,
  } = opts;

  const getHtml = (url) => fetchHtml(url, { fetchImpl, userAgent, timeoutMs, retries });

  async function tenders({ page = 0 } = {}) {
    // The "Latest Active Tenders" listing is a single page in this slice.
    if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };

    const listUrl = absoluteUrl(listPath, baseUrl) ?? `${baseUrl}${listPath}`;
    const html = await getHtml(listUrl);
    const rows = parseListPage(html, baseUrl);
    if (!rows.length && !/activeTenders/i.test(html)) {
      // Neither rows nor the expected table marker: the page we got is not what we parse.
      throw new SourceError('CPPP listing page did not contain the active-tenders table. The portal layout may have changed.');
    }

    if (withDetails) {
      let fetched = 0;
      for (const row of rows) {
        if (!row.detailUrl || fetched >= maxDetails) continue;
        if (requestDelayMs) await sleep(requestDelayMs);
        try {
          const detailHtml = await getHtml(row.detailUrl);
          Object.assign(row, { ...parseDetailPage(detailHtml, baseUrl), ...stripEmpty(row) });
          fetched++;
        } catch (err) {
          // Keep the list-level fields; one bad detail page must not sink the run.
          log.warn('cppp detail fetch failed', { url: row.detailUrl, error: err.message });
        }
      }
    }

    return { content: rows, totalElements: rows.length, totalPages: 1, page: 0 };
  }

  return { tenders };
}

/** List-level values win over detail-level ones when both are present. */
function stripEmpty(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== null && v !== undefined && v !== '') out[k] = v;
  return out;
}

/**
 * Parse the "Latest Corrigendum" table every GePNIC portal publishes on its
 * home page. Pure.
 *
 * This block is the only CAPTCHA-free corrigendum source on the GePNIC network:
 * the portal's own Corrigendum page (?page=FrontEndLatestActiveCorrigendums) is
 * a search form that will not list anything until a visitor types a
 * verification code. The home-page block needs nothing, is refreshed every 15
 * minutes, and carries exactly four columns (verified live on etenders.gov.in,
 * etender.up.nic.in and etenders.kerala.gov.in, 27 November 2026):
 *
 *   Corrigendum Title | Reference No | Closing Date | Bid Opening Date
 *
 * The dates are the REVISED ones the corrigendum announces, which is the part a
 * bidder needs. There is no corrigendum number and no issue date, so neither is
 * invented here. The tender is identified only by its reference number, so the
 * caller matches it against stored tenders (see services/ingestion/corrigenda).
 *
 * The block is built from nested tables, so an outer row restates every inner
 * row's text; only rows with exactly the four columns are read, which skips
 * those concatenated wrappers.
 *
 * @param {string} html the portal home page
 * @returns {Array<{refNo:string, title:string, closingDate:string, openingDate:string}>}
 */
export function parseCorrigendumList(html) {
  const $ = cheerio.load(html || '');
  const header = $('td,th').filter((_, el) => /^corrigendum title$/i.test(cleanText($(el).text()) ?? '')).first();
  if (!header.length) return [];
  const table = header.closest('table');

  const out = [];
  const seen = new Set();
  table.find('tr').each((_, tr) => {
    const cells = $(tr).children('td,th');
    if (cells.length !== 4) return; // header-restating wrapper rows
    const title = cleanText(cells.eq(0).text());
    const refNo = cleanText(cells.eq(1).text());
    const closingDate = cleanText(cells.eq(2).text());
    const openingDate = cleanText(cells.eq(3).text());
    if (!title || !refNo) return;
    if (/^corrigendum title$/i.test(title)) return; // the header itself
    const key = `${refNo}|${title}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ refNo, title, closingDate, openingDate });
  });
  return out;
}
