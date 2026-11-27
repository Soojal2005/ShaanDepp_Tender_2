/**
 * Pull the qualification and contract terms a GeM bid document publishes into
 * the four text columns the dossier shows: eligibility, payment, delivery and
 * penalty.
 *
 * Why this is label-driven and not section-driven. A GeM bid PDF's text layer
 * is bilingual, and the Hindi half arrives as font-substitution mojibake —
 * Devanagari codepoints interleaved with control characters, each word usually
 * doubled. The only stable anchor is the English half of each
 * "<hindi> <hindi> /English Label <value>" pair, and a value reliably ends
 * where the next Hindi run begins. So we read discrete label -> value pairs and
 * compose a short, readable summary per column. We deliberately do NOT slice
 * paragraphs out of that text layer: a prose cut would carry the mojibake
 * straight into the UI, which is worse than showing nothing.
 *
 * Verified against live GeM bid documents on 27 November 2026 (one services
 * bid, one goods bid). Labels absent from a given bid are skipped, and a column
 * with no pairs stays NULL rather than becoming an empty heading. Note that
 * "Payment Timelines", "Penalty" and "Liquidated Damages" are NOT present in
 * every GeM template — the performance-security surface is the ePBG block, so
 * that is what the penalty column carries, named for what it actually is.
 */
import { cleanText } from '../ingestion/normalize.js';

// Devanagari, plus the control characters GeM's font substitution leaves in the
// text layer. A value ends at the first of these.
const FOREIGN = /[ऀ-ॿ\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

// Longest composed text we will write into one column. Generous for a handful
// of short pairs, small enough that a runaway capture cannot flood the page.
const MAX_FIELD = 2_000;

/**
 * One readable pair per entry.
 * - `re`    matches the English label; the value is whatever follows it.
 * - `max`   how much text after the label can belong to the value.
 * - `value` optional: narrow the capture (e.g. digits only) when the label sits
 *           inside a wider table and the plain run-to-Hindi rule would swallow
 *           the neighbouring cells.
 * - `stop`  optional: cut the value where known boilerplate begins.
 */
const TERMS = {
  eligibility: [
    { label: 'Minimum average annual turnover', re: /Minimum\s+Average\s+Annual\s+Turnover\s+of\s+the\s+bidder\s*(?:\([^)]*\))?/i, max: 60 },
    { label: 'Years of past experience required', re: /Years\s+of\s+Past\s+Experience\s+Required\s+for\s+same\/similar\s+service/i, max: 40 },
    { label: 'Past experience of similar services', re: /Past\s+Experience\s+of\s+Similar\s+Services\s+required/i, max: 30 },
    { label: 'Turnover eligibility criteria', re: /Turnover\s+eligibility\s+criteria/i, max: 60 },
    { label: 'MSE relaxation on experience and turnover', re: /MSE\s+Relaxation\s+for\s+Years\s+Of\s+Experience\s+and\s+Turnover/i, max: 40 },
    { label: 'Startup relaxation on experience and turnover', re: /Startup\s+Relaxation\s+for\s+Years\s+Of\s+Experience\s+and\s+Turnover/i, max: 40 },
    { label: 'Documents required from seller', re: /Document\s+required\s+from\s+seller/i, max: 240, stop: /\*\s*In\s+case/i },
    { label: 'MSE purchase preference', re: /MSE\s+Purchase\s+Preference/i, max: 24, value: /^(Yes|No)/i },
    { label: 'Make-in-India (MII) preference', re: /MII\s+(?:Compliance|Purchase\s+Preference)/i, max: 24, value: /^(Yes|No)/i },
    // Only when a real percentage follows. The phrase also appears in GeM's
    // boilerplate ("...Past Performance and Project / Past Experience etc. This
    // has no relevance..."), which carries no value and must not be captured.
    { label: 'Past performance required', re: /Past\s+Performance/i, max: 20, value: /^(\d{1,3}\s*%)/ },
  ],
  payment: [
    { label: 'Payment timelines', re: /Payment\s+Timelines?/i, max: 300 },
    { label: 'Advance payment', re: /Advance\s+Payment\s+(?:to\s+be\s+made|required)/i, max: 120 },
  ],
  delivery: [
    { label: 'Bid offer validity', re: /Bid\s+Offer\s+Validity\s*(?:\([^)]*\))?/i, max: 30 },
    { label: 'Geographical presence required', re: /Name\s+of\s+states\/\s*UT\s+for\s+geographical\s+presence\s+is\s+required/i, max: 80 },
    { label: 'Bid type', re: /Type\s+of\s+Bid/i, max: 30, value: /^((?:Single|Two)\s+Packet\s+Bid)/i },
    { label: 'Evaluation method', re: /Evaluation\s+Method/i, max: 60 },
    { label: 'Time for technical clarifications', re: /Time\s+allowed\s+for\s+Technical\s+Clarifications(?:\s+during\s+technical\s+evaluation)?/i, max: 24 },
    // Deliberately NOT extracted: "Delivery Days". It is the last column header
    // of the consignee table, not a label with its own value — the number that
    // follows it in the text layer is the first data row's serial number. A
    // live goods bid read "Delivery Days 1 <consignee> ... 150 60", where the
    // real delivery period was 60 days and the capture would have said 1.
    // Telling a bidder the wrong delivery deadline is worse than telling them
    // nothing, and the column's position cannot be recovered from flat text.
  ],
  penalty: [
    { label: 'Performance guarantee (ePBG)', re: /ePBG\s+Percentage\s*\(\s*%\s*\)/i, max: 20, value: /^(\d{1,3}(?:\.\d+)?)\b/, unit: '% of contract value' },
    { label: 'ePBG duration', re: /Duration\s+of\s+ePBG\s+required\s*\(\s*months?\s*\)\.?/i, max: 20, value: /^(\d{1,3})\b/, unit: 'months' },
    { label: 'ePBG advisory bank', re: /Advisory\s+Bank/i, max: 60, stop: /Schedule\s*\d/i },
    { label: 'Arbitration clause', re: /Arbitration\s+Clause/i, max: 24, value: /^(Yes|No)/i },
    { label: 'Mediation clause', re: /Mediation\s+Clause/i, max: 24, value: /^(Yes|No)/i },
  ],
};

/**
 * Read forward from `from` until the next Hindi run, a hard cap, or a stop
 * phrase.
 * @returns {{ value: string, cut: boolean }} `cut` is true only when the hard
 *   cap ended the value, i.e. the real value continues past what we kept. It is
 *   measured on the raw capture, before whitespace is collapsed — collapsing
 *   shortens the string and would otherwise hide the fact that we truncated.
 */
function valueAfter(text, from, max, stop) {
  let raw = '';
  for (let i = from; i < text.length && raw.length < max; i++) {
    if (FOREIGN.test(text[i])) break;
    raw += text[i];
  }
  let cut = raw.length >= max;
  if (stop) {
    const parts = raw.split(stop);
    if (parts.length > 1) cut = false; // the stop phrase ended it, so nothing is missing
    raw = parts[0];
  }
  // Collapse the newlines a PDF table leaves behind, then drop the separator
  // characters that sit between a label and its value.
  const value = (cleanText(raw) ?? '').replace(/^[\s:=.\-|]+/, '').replace(/[\s'"|:;,.\-/?!*+=~`^&]+$/, '').trim();
  return { value, cut };
}

/** A value worth showing: has real content, not a stray separator or a bare unit. */
function isUsable(value) {
  if (!value || value.length < 1) return false;
  if (!/[A-Za-z0-9]/.test(value)) return false;
  return !/^(?:n\/?a|nil|none|not\s+applicable)$/i.test(value);
}

/** Find the first occurrence of this label that actually carries a value. */
function readPair(text, entry) {
  const flags = entry.re.flags.includes('g') ? entry.re.flags : `${entry.re.flags}g`;
  const global = new RegExp(entry.re.source, flags);
  let m;
  while ((m = global.exec(text))) {
    const read = valueAfter(text, m.index + m[0].length, entry.max, entry.stop);
    // A narrowed capture takes only what its own pattern allows, so it is never
    // "truncated" in the sense that matters to the reader.
    const value = entry.value ? (read.value.match(entry.value)?.[1] ?? '') : read.value;
    if (isUsable(value)) {
      const truncated = !entry.value && read.cut;
      return { label: entry.label, value: `${value}${entry.unit ? ` ${entry.unit}` : ''}${truncated ? '…' : ''}` };
    }
    if (m.index === global.lastIndex) global.lastIndex++; // guard against a zero-width match
  }
  return null;
}

/**
 * @param {string} text extracted PDF text
 * @returns {{ eligibility, payment, delivery, penalty, matched: number }}
 *   each field is a short "Label: value" block, or null when the document
 *   published none of that column's fields.
 */
export function extractTenderTerms(text) {
  const empty = { eligibility: null, payment: null, delivery: null, penalty: null, matched: 0 };
  if (!text || typeof text !== 'string') return empty;

  const out = {};
  let matched = 0;
  for (const [field, entries] of Object.entries(TERMS)) {
    const pairs = [];
    for (const entry of entries) {
      const pair = readPair(text, entry);
      if (pair) pairs.push(pair);
    }
    matched += pairs.length;
    out[field] = pairs.length ? pairs.map((p) => `${p.label}: ${p.value}`).join('\n').slice(0, MAX_FIELD) : null;
  }
  return { ...out, matched };
}
