/**
 * Parsers for the GePNIC "Award of Contract" (AOC) / tender-results pages.
 *
 * These turn a portal's PUBLIC results listing (and, where it is captcha-free,
 * an AOC detail page) into raw rows the award normalizer understands. They are
 * pure and exported so they can be unit-tested against saved fixtures without
 * touching the network — exactly like parseListPage / parseDetailPage in
 * cppp.js, which these mirror.
 *
 * Two hard rules from the rest of the crawler hold here as well:
 *  - A figure the portal did not publish stays absent (-> NULL downstream). It
 *    is never defaulted to 0 and never guessed.
 *  - We never solve a CAPTCHA. `looksLikeCaptcha` lets the browser client detect
 *    a verification-gated page and back off instead of attempting to read it.
 *
 * LIVE-VERIFIED (08 Dec 2026): the NIC GePNIC portals (central eprocure.gov.in
 * and the state portals) have migrated to "NextGen GePNIC" — an Angular SPA
 * served under /nggepnic with a JSON backend (nggepnic_home_service). On NextGen
 * the public menu item is "Results of Tenders" (not "Award of Contract"), and it
 * opens a CAPTCHA-GATED search form: there is no captcha-free AOC listing to
 * read, and the search request is not even sent until a verification code is
 * entered. The legacy "?page=...&service=page" deep links now return a ~2.5KB
 * "eTender System" exception shell. These parsers are kept for any portal still
 * on the legacy Tapestry layout and for a future human-in-the-loop (session
 * relay) path; the column matching is header-text driven and tolerant of
 * wording. `looksLikeNextGenShell` lets the browser client recognise a migrated
 * portal and report it precisely. The crawl job stays OFF by default — see the
 * CRAWLER_CPPP_AOC_* notes in config.js and the AOC results memory.
 */
import * as cheerio from 'cheerio';
import { cleanText } from '../../normalize.js';

const norm = (s) => cleanText(s)?.toLowerCase() ?? '';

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

/** A detail link worth storing: real, not an ephemeral session/captcha-gated GePNIC link. */
function durableHref(href) {
  const h = cleanText(href);
  return Boolean(h) && !/^javascript:/i.test(h) && !/service=direct|session=|component=%24|DirectLink/i.test(h);
}

/**
 * True when a page is a NIC verification-code (CAPTCHA) screen rather than real
 * content. The browser client checks this and refuses to read the page — we do
 * not solve captchas. Deliberately conservative: it matches the portal's actual
 * captcha image/input or its prompt text, not any page that merely says "code".
 * @param {string} html
 * @returns {boolean}
 */
export function looksLikeCaptcha(html) {
  const text = String(html || '');
  if (!text) return false;
  const $ = cheerio.load(text);
  if ($('img[src*="captcha" i], img[id*="captcha" i]').length) return true;
  if ($('input[name*="captcha" i], input[id*="captcha" i]').length) return true;
  // The NIC prompt that sits beside the box: "Enter the characters shown above",
  // "Please enter the verification code", "type the text shown in the image".
  return /enter\s+(?:the\s+)?(?:characters|verification code|text)\b|verification code shown|characters shown (?:above|in the image)/i.test(text);
}

/**
 * True when a page is the modern NextGen GePNIC single-page-app shell (Angular,
 * served under /nggepnic with the nggepnic_home_service JSON backend) rather
 * than the legacy Tapestry listing. NextGen replaced the captcha-free public
 * listing with a captcha-gated search, so the browser client treats a NextGen
 * portal as unreadable-without-captcha and reports it, instead of mistaking the
 * SPA shell for "layout changed" or an empty result. Verified live 08 Dec 2026.
 * @param {string} html
 * @returns {boolean}
 */
export function looksLikeNextGenShell(html) {
  const text = String(html || '');
  if (!text) return false;
  return /nggepnic_home_service|\/nggepnic\b|gotoPageTop\s*\(/.test(text);
}

/**
 * Build a header-name -> column-index map for a GePNIC listing table, matching
 * the header row by the title column's wording (GePNIC uses <td>, not <th>).
 */
function headerIndex($, table) {
  let headerCells = $();
  table.find('tr').each((_, tr) => {
    if (headerCells.length) return;
    const cells = $(tr).find('th, td');
    const texts = cells.map((_, c) => norm($(c).text())).get();
    if (texts.some((t) =>
      t.includes('title and ref') || t.includes('tender id') || t.includes('awarded')
      || t.includes('contract') || t.includes('e-published') || t.includes('selected bidder'))) {
      headerCells = cells;
    }
  });
  const colIndex = {};
  headerCells.each((i, c) => { colIndex[norm($(c).text())] = i; });
  return colIndex;
}

/**
 * Parse a GePNIC AOC / results listing table into raw award rows. The title
 * cell carries the usual bracketed tokens ([reference no][tender id]); award
 * columns (awarded bidder, contract value, award date) are read when the
 * listing publishes them inline, otherwise left absent for the detail step.
 *
 * @param {string} html
 * @param {string} baseUrl
 * @param {{tableSelector?: string}} [opts]
 * @returns {Array<object>} one raw dto per awarded tender
 */
export function parseAocListPage(html, baseUrl = 'https://eprocure.gov.in', { tableSelector } = {}) {
  const $ = cheerio.load(html || '');
  const table = tableSelector && $(tableSelector).first().length
    ? $(tableSelector).first()
    : ($('#table').first().length ? $('#table').first() : $('table:has(td a), table:has(th)').first());
  if (!table.length) return [];

  const colIndex = headerIndex($, table);
  const pick = (cells, ...names) => {
    for (const name of names) {
      const key = Object.keys(colIndex).find((h) => h.includes(name));
      if (key !== undefined && cells.eq(colIndex[key]).length) return cells.eq(colIndex[key]);
    }
    return null;
  };
  const cellText = (cell) => (cell && cell.length ? cleanText(cell.text()) : null);

  const rows = [];
  table.find('tr').each((_, tr) => {
    const cells = $(tr).find('td');
    if (cells.length < 2) return; // spacer row

    const titleCell = pick(cells, 'title and ref', 'title') ?? cells.filter((_, td) => $(td).find('a').length).first();
    if (!titleCell || !titleCell.length) return;
    const anchor = titleCell.find('a').first();
    const titleText = cleanText(titleCell.text());
    if (!titleText) return;

    const tokens = [...titleText.matchAll(/\[([^\]]+)\]/g)].map((m) => cleanText(m[1])).filter(Boolean);
    const tenderId = tokens.length ? tokens[tokens.length - 1] : null;
    const refNo = tokens.length >= 2 ? tokens[tokens.length - 2] : null;
    if (!tenderId) return; // header / spacer rows carry no bracketed id

    const anchorText = cleanText(anchor.text());
    let title = anchorText ? cleanText(anchorText.replace(/^\[/, '').replace(/\]$/, '')) : null;
    if (!title || title === tenderId || title === refNo) {
      title = tokens.find((t) => t !== tenderId && t !== refNo) ?? titleText;
    }

    rows.push({
      tenderId,
      refNo,
      title,
      organisationChain: cellText(pick(cells, 'organisation', 'department')),
      publishedDate: cellText(pick(cells, 'e-published', 'published')),
      openingDate: cellText(pick(cells, 'opening')),
      // Award columns, present only when the listing itself carries them.
      awardDate: cellText(pick(cells, 'contract date', 'award date', 'aoc date', 'date of award')),
      contractValue: cellText(pick(cells, 'contract value', 'awarded value', 'contract amount', 'awarded amount', 'value of contract')),
      awardedTo: cellText(pick(cells, 'awarded to', 'selected bidder', 'awarded bidder', 'awarded supplier', 'name of contractor', 'supplier name', 'contractor name')),
      stage: cellText(pick(cells, 'stage', 'status')),
      // A durable link only; GePNIC's own detail links are session-scoped and
      // dropped here (the live browser session follows them in-page instead).
      detailUrl: durableHref(anchor.attr('href')) ? absoluteUrl(anchor.attr('href'), baseUrl) : null,
    });
  });
  return rows;
}

// AOC-detail label synonyms. The first name in each list is the standard NIC
// wording; the rest are variants departments use. Matched most-specific first.
const AOC_LABELS = {
  awardedTo: ['contract awarded to', 'name of the selected bidder', 'name of selected bidder',
    'awarded to', 'awarded bidder', 'selected bidder', 'name of contractor', 'contractor name',
    'supplier name', 'name of the supplier', 'awarded supplier'],
  contractValue: ['contract value in', 'contract value', 'awarded value', 'value of contract',
    'contract amount', 'awarded amount'],
  contractDate: ['contract date', 'date of contract', 'date of award', 'award date', 'aoc date'],
  workOrderRef: ['work order no', 'work order number', 'contract no', 'contract number',
    'agreement no', 'loa no', 'letter of award no'],
  estimatedValue: ['tender value in', 'tender value', 'estimated contract value', 'estimated value', 'estimated cost'],
  tenderRef: ['tender reference number', 'reference number'],
  tenderId: ['tender id'],
  organisationChain: ['organisation chain', 'organization chain'],
  workDescription: ['work description', 'tender title', 'work item title'],
};

/**
 * Parse a GePNIC AOC detail page: its label/value rows (awarded bidder,
 * contract value/date, work order) and, when present, a bidders table carrying
 * each bidder's quoted amount and rank. Pure; merged onto the listing row.
 *
 * @param {string} html
 * @returns {object} fields to merge onto the AOC list row (empty object if none)
 */
export function parseAocDetail(html) {
  const $ = cheerio.load(html || '');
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
  const read = (names) => {
    const keys = [...values.keys()];
    for (const name of names) {
      const key = keys.find((k) => k === name) ?? keys.find((k) => k.startsWith(name)) ?? keys.find((k) => k.includes(name));
      if (key) return values.get(key);
    }
    return null;
  };

  const out = {};
  for (const [field, names] of Object.entries(AOC_LABELS)) {
    const v = read(names);
    if (v) out[field] = v;
  }

  const bidders = parseBiddersTable($);
  if (bidders.length) out.bidders = bidders;
  return out;
}

/**
 * Read a "list of bidders" / "financial evaluation" table: bidder name with,
 * where published, the quoted amount, rank and technical-qualification status.
 * Header-text driven, so column order does not matter.
 */
function parseBiddersTable($) {
  let table = $();
  $('table').each((_, t) => {
    if (table.length) return;
    const headerText = norm($(t).find('tr').first().text());
    if (/bidder name|name of bidder|name of the bidder|bidder\s*\/\s*firm/.test(headerText)) table = $(t);
  });
  if (!table.length) return [];

  // The bidders table carries its own header row (Bidder Name | Quoted Value |
  // Rank | Status); map those directly rather than via the AOC-listing header.
  const colIndex = {};
  table.find('tr').first().find('th, td').each((i, c) => { colIndex[norm($(c).text())] = i; });
  const keyOf = (...names) => {
    for (const name of names) {
      const key = Object.keys(colIndex).find((h) => h.includes(name));
      if (key !== undefined) return colIndex[key];
    }
    return -1;
  };
  const nameCol = keyOf('bidder name', 'name of bidder', 'name of the bidder', 'bidder', 'firm');
  const amountCol = keyOf('quoted', 'bid value', 'bid amount', 'evaluated', 'offered', 'amount');
  const rankCol = keyOf('rank', 'position', 'l-status', 'l status');
  const statusCol = keyOf('technical', 'qualified', 'status');
  if (nameCol < 0) return [];

  const out = [];
  const seen = new Set();
  table.find('tr').each((_, tr) => {
    const cells = $(tr).find('td');
    if (!cells.length || cells.length <= nameCol) return;
    const name = cleanText(cells.eq(nameCol).text());
    if (!name || /bidder name|name of bidder/i.test(name)) return; // header / blank
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);

    const rankText = rankCol >= 0 ? cleanText(cells.eq(rankCol).text()) : null;
    const rankMatch = rankText ? rankText.match(/l?-?\s*(\d+)/i) : null;
    const rank = rankMatch ? Number(rankMatch[1]) : null;
    const statusText = statusCol >= 0 ? norm(cells.eq(statusCol).text()) : '';
    // Negative first: "not qualified" / "disqualified" contain the substring
    // "qualif", so the positive test must not run before them.
    const technicallyQualified = /not\s*qualif|dis-?\s*qualif|reject|fail|non.?responsive/.test(statusText) ? false
      : /qualif|accept|\bpass\b|\byes\b|success|responsive/.test(statusText) ? true : null;

    out.push({
      name,
      amountText: amountCol >= 0 ? cleanText(cells.eq(amountCol).text()) : null,
      rank: Number.isInteger(rank) && rank > 0 ? rank : null,
      technicallyQualified,
    });
  });
  return out;
}
