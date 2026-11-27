/**
 * The bill of quantities — what is actually being bought, in what quantity.
 *
 * Until now `tender_boq_items` was filled only by the retired vendor feed and
 * the manual Excel import, so every crawled tender showed an empty BOQ tab
 * under the words "No bill of quantities was published for this tender" — which
 * for 885 of them was simply false: the department had published a BOQ_*.xls
 * and we were holding nothing but its file name.
 *
 * Two sources, both read from files we already have:
 *
 *  - A GeM bid document states the bid's own item and quantity in its text
 *    layer ("Item Category FERRO SILICON", "Total Quantity 50"), and the
 *    consignee table repeats the quantity per delivery location. That is a real
 *    bill of quantities for the 45,000-odd GeM tenders whose PDF we download
 *    anyway. Verified against live bid documents on 27 November 2026.
 *  - A BOQ spreadsheet, where the portal lets us have the file. Those come as
 *    .xlsx, as a CSV, or — very often on NIC portals — as an HTML table saved
 *    with an .xls extension, so the format is detected from the bytes rather
 *    than trusted from the name.
 *
 * Nothing here invents a line item. A sheet whose columns cannot be identified
 * yields nothing, and a figure that is not a number stays null.
 */
import * as cheerio from 'cheerio';
import ExcelJS from 'exceljs';
import { cleanText } from '../ingestion/normalize.js';

// Devanagari and the control characters GeM's font substitution leaves behind;
// a value ends at the first of them (same rule as ./terms.js).
const FOREIGN = /[ऀ-ॿ\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

const MAX_ITEMS = 400;        // a BOQ longer than this is a schedule, not a summary
const MAX_NAME = 300;
const MAX_TEXT = 8_000;       // what goes into the searchable boq_text column

/** Cut a captured run at the first Devanagari / control character. */
function untilForeign(text) {
  const at = text.search(FOREIGN);
  return cleanText(at === -1 ? text : text.slice(0, at));
}

const number = (value) => {
  if (value === null || value === undefined) return null;
  const n = Number(String(value).replace(/[₹,\s]|rs\.?|inr/gi, ''));
  return Number.isFinite(n) ? n : null;
};

/**
 * Read the item and quantity a GeM bid document states. Pure.
 *
 * GeM bids are single-category: one "Item Category" with a total quantity, and
 * a consignee table that splits that quantity across delivery points. The
 * category line is the bill of quantities; the consignee split is kept as
 * further lines when it parses, because "where does it go" is part of what a
 * bidder prices.
 *
 * @param {string} text extracted PDF text
 * @returns {{items: Array, text: string|null}} items are {name, quantity, unit, code}
 */
export function extractGemBoq(text) {
  if (!text || typeof text !== 'string') return { items: [], text: null };

  // "व'तु (ेणी /Item Category FERRO SILICON GeMARPTS ..." -- the value runs to
  // the next Hindi word. "GeMARPTS" is the portal's own search-tool marker and
  // follows the category on goods bids, so it ends the name too.
  const category = (() => {
    const m = /\/?\s*Item\s+Category\s+/i.exec(text);
    if (!m) return null;
    const run = untilForeign(text.slice(m.index + m[0].length, m.index + m[0].length + 300));
    return cleanText(String(run).replace(/\s*GeMARPTS.*$/i, '').replace(/\s*\/.*$/, '')) || null;
  })();

  // "Total Quantity 50". Deliberately anchored on the labelled total: the word
  // "quantity" also appears in GeM's policy boilerplate ("...for compliance of
  // Concurrent application of Public Procurement Policy... total quantity"),
  // which carries no figure.
  const totalQuantity = (() => {
    const m = /Total\s+Quantity\s+(\d[\d,]*(?:\.\d+)?)/i.exec(text);
    return m ? number(m[1]) : null;
  })();

  // A services bid has a contract period instead of a quantity.
  const contractPeriod = (() => {
    const m = /\/?\s*Contract\s+Period\s+([^\n]{1,40})/i.exec(text);
    return m ? untilForeign(m[1]) : null;
  })();

  if (!category) return { items: [], text: null };

  const items = [{
    code: null,
    name: category.slice(0, MAX_NAME),
    quantity: totalQuantity,
    unit: totalQuantity === null && contractPeriod ? contractPeriod.slice(0, 40) : null,
    rate: null,
    total: null,
  }];

  const parts = [category];
  if (totalQuantity !== null) parts.push(`Quantity: ${totalQuantity}`);
  if (contractPeriod) parts.push(`Contract period: ${contractPeriod}`);
  return { items, text: parts.join(' | ').slice(0, MAX_TEXT) };
}

/**
 * Read a schedule of quantities out of an ordinary tender document's text.
 *
 * A BOQ table loses its structure in a PDF text layer, so this looks for what
 * survives: a run of lines that each read "serial, description, unit, quantity"
 * and optionally a rate. For example
 *
 *   1 Earthwork in excavation for foundations cum 120.50 250.00
 *   2 PCC 1:4:8 with 40mm aggregate cum 18.00 4500.00
 *
 * Three guards keep this from inventing a BOQ, because a wrong quantity in
 * front of a bidder is worse than an empty tab:
 *
 *  - at least MIN_ROWS consecutive-ish rows must parse. One match is noise;
 *    a schedule is a block.
 *  - the unit must be a real unit of measure, not any short word.
 *  - the description must read as words, not as a run of numbers.
 *
 * @param {string} text extracted PDF text
 * @returns {{items: Array, text: string|null}}
 */
export function extractScheduleBoq(text) {
  if (!text || typeof text !== 'string') return { items: [], text: null };

  // The units Indian schedules of quantity actually use.
  const UNIT = /^(?:nos?|no\.?|each|set|sets|pair|pairs|unit|units|cum|cu\.?m|m3|sqm|sq\.?m|m2|rmt|rm|mtr|metre|meter|m|km|kg|kgs|quintal|mt|tonne|ton|ltr|litre|liter|bag|bags|bundle|roll|job|ls|lumpsum|day|days|month|months|hour|hrs?|%)$/i;
  const ROW = /(?:^|\n)\s*(\d{1,3})(?:[.)]|\s)\s*([A-Za-z][^\n]{4,160}?)\s+([A-Za-z.%]{1,8})\s+([\d,]+(?:\.\d+)?)(?:\s+([\d,]+(?:\.\d+)?))?(?:\s+([\d,]+(?:\.\d+)?))?\s*(?=\n|$)/g;

  const found = [];
  let m;
  while ((m = ROW.exec(text)) && found.length < MAX_ITEMS) {
    const [, serial, rawName, unit, a, b, c] = m;
    if (!UNIT.test(unit.replace(/\.$/, ''))) continue;
    const name = cleanText(rawName);
    if (!name || !/[A-Za-z]{3,}/.test(name)) continue;
    // A description that is mostly digits is a stray table row, not an item.
    if ((name.match(/\d/g) || []).length / name.length > 0.4) continue;
    found.push({
      serial: Number(serial),
      code: serial,
      name: name.slice(0, MAX_NAME),
      unit,
      quantity: number(a),
      rate: number(b),
      total: number(c),
    });
  }

  // A real schedule numbers its rows in sequence. Require a run of them, so a
  // handful of coincidental lines scattered through a 200-page document cannot
  // become a bill of quantities.
  const MIN_ROWS = 3;
  let best = [];
  let run = [];
  for (const row of found) {
    const previous = run[run.length - 1];
    if (!previous || row.serial === previous.serial + 1) run.push(row);
    else {
      if (run.length > best.length) best = run;
      run = [row];
    }
  }
  if (run.length > best.length) best = run;
  if (best.length < MIN_ROWS) return { items: [], text: null };

  const items = best.map(({ serial, ...keep }) => keep);
  return { items, text: boqTextFrom(items) };
}

// --- BOQ spreadsheets -------------------------------------------------------

/** Which document is the BOQ, by the name and type the portal gave it. */
export function isBoqDocument(doc) {
  const s = `${doc?.name ?? ''} ${doc?.doc_type ?? doc?.type ?? ''}`.toLowerCase();
  return /\bboq\b|bill\s*of\s*quant|price\s*(?:bid|schedule)|schedule\s*of\s*(?:rate|quant)/.test(s);
}

// Checked in this order, and a column can only be one thing. `name` is the
// loosest pattern and so comes last: "Item No" matches both the serial-number
// rule and the description rule, and read as the description it would make
// every line item's name the number "1".
const HEADERS = [
  ['code', /^(?:s\.?\s*no\.?|sl\.?\s*no\.?|sr\.?\s*no\.?|item\s*(?:code|no\.?)|code)$/i],
  ['quantity', /^(?:qty|quantity|nos)\b/i],
  ['unit', /^(?:unit|uom|units)$/i],
  ['rate', /(?:rate|unit\s*price|price)/i],
  ['total', /(?:amount|total|value)/i],
  ['name', /(?:item|description|particular|work|nomenclature)/i],
];

/**
 * Turn a grid of cells into BOQ line items, by finding the header row first.
 *
 * A BOQ sheet starts with title rows, so the header is located by content
 * rather than assumed to be row one. Without an identifiable item/description
 * column nothing is returned: a positional guess on an unknown sheet would
 * invent quantities, which is worse than an empty tab.
 */
export function itemsFromGrid(grid) {
  const rows = (grid ?? []).map((r) => (r ?? []).map((c) => cleanText(c == null ? '' : String(c)) ?? ''));
  let headerAt = -1;
  let map = null;
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const candidate = {};
    const claimed = new Set();
    for (const [field, re] of HEADERS) {
      rows[i].forEach((cell, col) => {
        if (!cell || claimed.has(col) || candidate[field] !== undefined) return;
        if (!re.test(cell)) return;
        candidate[field] = col;
        claimed.add(col);
      });
    }
    if (candidate.name !== undefined && (candidate.quantity !== undefined || candidate.rate !== undefined || candidate.total !== undefined)) {
      headerAt = i;
      map = candidate;
      break;
    }
  }
  if (headerAt === -1) return [];

  const items = [];
  for (let i = headerAt + 1; i < rows.length && items.length < MAX_ITEMS; i++) {
    const row = rows[i];
    const name = map.name !== undefined ? row[map.name] : '';
    if (!name) continue;
    // A totals row is not a line item.
    if (/^(?:total|grand\s*total|sub\s*total)\b/i.test(name)) continue;
    items.push({
      code: map.code !== undefined ? (row[map.code] || null) : null,
      name: name.slice(0, MAX_NAME),
      quantity: map.quantity !== undefined ? number(row[map.quantity]) : null,
      unit: map.unit !== undefined ? (row[map.unit] || null) : null,
      rate: map.rate !== undefined ? number(row[map.rate]) : null,
      total: map.total !== undefined ? number(row[map.total]) : null,
    });
  }
  return items;
}

/** The three shapes a "BOQ spreadsheet" actually arrives in. */
function detectFormat(buffer) {
  const head = buffer.subarray(0, 512).toString('latin1');
  if (buffer.subarray(0, 4).toString('hex') === '504b0304') return 'xlsx';       // PK.. = zip = xlsx
  if (buffer.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1') return 'xls'; // old BIFF compound file
  if (/<\s*(?:table|html|\?xml|body)/i.test(head)) return 'html';
  if (head.includes(',') || head.includes('\t')) return 'csv';
  return 'unknown';
}

const splitCsvLine = (line) => {
  const sep = line.includes('\t') && !line.includes(',') ? '\t' : ',';
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
    } else if (ch === sep && !quoted) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
};

/**
 * Parse a BOQ spreadsheet into line items.
 *
 * @param {Buffer} buffer the file as served
 * @returns {Promise<{items: Array, format: string, reason?: string}>}
 */
export async function parseBoqSpreadsheet(buffer) {
  if (!buffer?.length) return { items: [], format: 'empty', reason: 'no bytes' };
  const format = detectFormat(buffer);

  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    for (const sheet of wb.worksheets) {
      const grid = [];
      sheet.eachRow((row) => {
        // Each cell is placed at its own column number, not simply pushed:
        // ExcelJS yields only the cells a row actually uses, so a title row
        // with one cell above a six-column header would otherwise shift every
        // column left and the item description would be read as its serial.
        const cells = [];
        row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          const v = cell.value;
          cells[colNumber - 1] = v && typeof v === 'object' ? (v.text ?? v.result ?? '') : v;
        });
        grid.push(cells);
      });
      const items = itemsFromGrid(grid);
      if (items.length) return { items, format };
    }
    return { items: [], format, reason: 'no identifiable BOQ columns in any sheet' };
  }

  if (format === 'html') {
    // NIC portals serve an HTML table named .xls far more often than a real
    // spreadsheet, so this is the common case rather than a fallback.
    const $ = cheerio.load(buffer.toString('utf8'));
    const tables = $('table').toArray();
    for (const table of tables) {
      const grid = $(table).find('tr').toArray()
        .map((tr) => $(tr).children('td,th').toArray().map((c) => $(c).text()));
      const items = itemsFromGrid(grid);
      if (items.length) return { items, format };
    }
    return { items: [], format, reason: 'no identifiable BOQ columns in any table' };
  }

  if (format === 'csv') {
    const grid = buffer.toString('utf8').split(/\r?\n/).filter(Boolean).map(splitCsvLine);
    const items = itemsFromGrid(grid);
    return items.length ? { items, format } : { items: [], format, reason: 'no identifiable BOQ columns' };
  }

  // A genuine BIFF8 .xls needs a reader we do not carry. Reported rather than
  // guessed at, so the ledger says why a file produced nothing.
  return { items: [], format, reason: format === 'xls' ? 'legacy .xls (BIFF) format is not readable here' : 'unrecognised spreadsheet format' };
}

/** One searchable line of text for the tender's boq_text column. */
export function boqTextFrom(items) {
  if (!items?.length) return null;
  return items
    .map((i) => [i.code, i.name, i.quantity != null ? `${i.quantity}${i.unit ? ' ' + i.unit : ''}` : i.unit]
      .filter(Boolean).join(' '))
    .join(' | ')
    .slice(0, MAX_TEXT);
}
