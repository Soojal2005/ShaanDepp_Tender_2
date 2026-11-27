/**
 * Read terms out of an ORDINARY tender document — one that is not a GeM bid.
 *
 * ./terms.js reads GeM's fixed template by label, which is right for GeM and
 * useless anywhere else: a state NIT is prose under headings, written by the
 * department, with no label/value pairs to walk. So this module finds the
 * heading and takes the passage under it.
 *
 * Why prose slicing is safe here and deliberately refused for GeM: a GeM text
 * layer is bilingual and its Hindi half arrives as font-substitution mojibake,
 * so any paragraph cut carries that garbage into the page. An ordinary NIT's
 * text layer is clean English. This module therefore checks that what it cut
 * actually reads as English before keeping it, and returns nothing when it does
 * not — a blank is better than a wall of broken glyphs.
 *
 * Nothing here summarises or paraphrases. The passage is the department's own
 * words, trimmed of page furniture, with its own heading kept so a reader can
 * see where it came from.
 */
import { cleanText } from '../ingestion/normalize.js';

const MAX_FIELD = 2_000;   // same ceiling as ./terms.js
const MIN_PASSAGE = 60;    // shorter than this is a heading with no body
const MAX_SCAN = 6_000;    // how far past a heading we will look for its end

/**
 * Headings departments actually use, per column. The first heading that yields
 * a usable passage wins, so the most specific wording comes first.
 */
const SECTIONS = {
  eligibility: [
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(ELIGIBILITY\s+(?:CRITERIA|CONDITIONS|REQUIREMENTS?)|ELIGIBLE\s+BIDDERS?)\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(QUALIFICATION\s+(?:CRITERIA|REQUIREMENTS?)|QUALIFYING\s+REQUIREMENTS?)\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(PRE[\s-]*QUALIFICATION(?:\s+(?:CRITERIA|REQUIREMENTS?|DETAILS))?)\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(MINIMUM\s+ELIGIBILITY(?:\s+CRITERIA)?)\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(TECHNICAL\s+ELIGIBILITY|FINANCIAL\s+ELIGIBILITY)\b/i,
  ],
  payment: [
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(TERMS\s+OF\s+PAYMENT|PAYMENT\s+(?:TERMS|SCHEDULE|CONDITIONS))\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(MODE\s+OF\s+PAYMENT)\b/i,
  ],
  delivery: [
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(COMPLETION\s+(?:PERIOD|TIME)|PERIOD\s+OF\s+COMPLETION|TIME\s+(?:OF|FOR)\s+COMPLETION)\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(DELIVERY\s+(?:PERIOD|SCHEDULE|TERMS))\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(SCOPE\s+OF\s+WORK)\b/i,
  ],
  penalty: [
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(LIQUIDATED\s+DAMAGES|PENALTY\s+(?:CLAUSE|FOR\s+DELAY)|PENALTIES)\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(COMPENSATION\s+FOR\s+DELAY)\b/i,
    /(?:^|\n)\s*(?:\d+[.)]\s*)?(PERFORMANCE\s+(?:SECURITY|GUARANTEE))\b/i,
  ],
};

// Where a passage ends: the next numbered or capitalised clause heading. Kept
// deliberately broad, because stopping early loses detail while stopping late
// pulls in a neighbouring clause — and the length cap bounds the damage either
// way.
const NEXT_HEADING = /(?:\n|\s)\s*(?:\d{1,2}(?:\.\d{1,2})*[.)]\s+[A-Z]|[A-Z][A-Z\s]{8,}[:\n])/;

// Page furniture that survives text extraction and means nothing to a reader.
const FURNITURE = [
  /Page\s+\d+\s+of\s+\d+/gi,
  /^\s*\d+\s*$/gm,
  /Signature\s+of\s+(?:the\s+)?(?:Bidder|Tenderer|Contractor)/gi,
  /\[?\s*Seal\s*(?:and|&)?\s*Signature\s*\]?/gi,
];

/**
 * Does this read as English prose a person can use?
 *
 * The test is deliberately crude and cheap: enough letters to be words, not
 * mostly digits or punctuation, and almost no characters outside Latin. That is
 * what separates a department's clause from a mojibake run or a stray table.
 */
export function readsAsProse(text) {
  const s = String(text ?? '');
  if (s.length < MIN_PASSAGE) return false;
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  if (letters / s.length < 0.45) return false;
  const foreign = (s.match(/[^\x09\x0A\x0D\x20-\x7E]/g) || []).length;
  if (foreign / s.length > 0.02) return false;
  // Real prose has spaces between words; a collapsed table does not.
  const words = s.split(/\s+/).filter((w) => /[A-Za-z]{2,}/.test(w));
  return words.length >= 8;
}

/** Trim page furniture and collapse the whitespace PDF extraction leaves. */
function tidy(passage) {
  let out = passage;
  for (const re of FURNITURE) out = out.replace(re, ' ');
  return cleanText(out.replace(/\s+/g, ' ')) ?? '';
}

/**
 * Take the passage under one heading.
 * @returns {{heading:string, body:string}|null}
 */
function readSection(text, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const global = new RegExp(pattern.source, flags);
  let m;
  while ((m = global.exec(text))) {
    const heading = cleanText(m[1]) ?? '';
    const from = m.index + m[0].length;
    const window = text.slice(from, from + MAX_SCAN);
    const end = window.search(NEXT_HEADING);
    const body = tidy(window.slice(0, end === -1 ? MAX_SCAN : end));
    if (readsAsProse(body)) {
      return { heading: heading.replace(/\s+/g, ' '), body: body.slice(0, MAX_FIELD) };
    }
    if (m.index === global.lastIndex) global.lastIndex++; // zero-width guard
  }
  return null;
}

/**
 * Read the qualification and contract terms out of an ordinary tender document.
 *
 * Same return shape as extractTenderTerms, so the runner can use either against
 * whichever document it happens to be holding.
 *
 * @param {string} text extracted PDF text
 * @returns {{eligibility, payment, delivery, penalty, matched:number}}
 */
export function extractDocumentSections(text) {
  const empty = { eligibility: null, payment: null, delivery: null, penalty: null, matched: 0 };
  if (!text || typeof text !== 'string') return empty;

  const out = {};
  let matched = 0;
  for (const [field, patterns] of Object.entries(SECTIONS)) {
    let found = null;
    for (const pattern of patterns) {
      found = readSection(text, pattern);
      if (found) break;
    }
    if (found) {
      matched += 1;
      // The heading is kept so the reader can see which clause this is, and
      // that these are the department's words rather than our summary.
      out[field] = `${found.heading}: ${found.body}`.slice(0, MAX_FIELD);
    } else out[field] = null;
  }
  return { ...out, matched };
}

/**
 * Is this document about THIS tender, or is it a standing reference the portal
 * attaches to everything?
 *
 * Tamil Nadu attaches "TN Tenders Act" to all 147 of its tenders; other
 * portals attach a standard bid document, a procurement manual or a set of
 * guidelines. Reading clauses out of those and showing them as a particular
 * tender's eligibility would put the same boilerplate on hundreds of tenders
 * and present a statute as the department's own condition. Their money and
 * labels are safe to read -- those are pinned to a label and sanity-checked --
 * but a prose clause is not, so the section reader refuses them.
 */
export function isTenderSpecificDocument(doc) {
  const name = `${doc?.name ?? ''} ${doc?.doc_type ?? doc?.type ?? ''}`.toLowerCase();
  if (!name.trim()) return false;
  return !/\bact\b|\brules?\b|\bmanual\b|guideline|\bsbd\b|standard\s*bid|general\s*condition|\bgcc\b|\bgfr\b|transparency|code\s*of\s*conduct|policy|instruction\s*to\s*bidder|\bitb\b/.test(name);
}

/**
 * Clauses that carry no heading at all.
 *
 * A GeM bid states its payment rule in the additional terms as a plain
 * sentence -- "Payment shall be released only after submission of documentary
 * evidence of having a Functional Service Centre." -- with no "TERMS OF
 * PAYMENT" heading above it, so the heading reader cannot see it and the
 * labelled reader has no row for it. The column then sat NULL while the
 * document said so in English.
 *
 * So: find the cue, take the sentence it belongs to, and keep it only if it
 * reads as prose. One sentence, the department's own, never stitched together
 * from several places.
 */
const CUES = {
  payment: [
    /\bpayments?\s+(?:shall|will|would|is\s+to|are\s+to)\s+be\b/i,
    /\bpayment\s+(?:terms|timelines?)\s*(?::|shall|will)/i,
    /\badvance\s+payment\b/i,
  ],
  delivery: [
    /\bdelivery\s+(?:shall|will|is\s+to|period\s+(?:shall|will|is))\b/i,
    /\b(?:completion|delivery)\s+period\s+(?:shall|will|is)\b/i,
  ],
  penalty: [
    /\b(?:penalty|liquidated\s+damages)\s+(?:shall|will|of|at|@)\b/i,
    /\bshall\s+be\s+liable\s+(?:to|for)\s+(?:a\s+)?penalt/i,
  ],
};

const MAX_SENTENCE = 400;

// A sentence ends at a full stop that is followed by space or nothing. NOT at
// any period: "penalty at 0.5% per week" would otherwise be cut to "penalty at
// 0.", which puts a truncated figure in front of a bidder — worse than showing
// no clause at all.
const TERMINATOR = /\.(?=\s|$)/g;

/** The sentence around a position, bounded so a missing full stop cannot run away. */
function sentenceAround(text, at) {
  // Walk terminators to find the last one before the cue.
  let from = 0;
  TERMINATOR.lastIndex = 0;
  let m;
  while ((m = TERMINATOR.exec(text)) && m.index < at) from = m.index + 1;
  const start = at - from > MAX_SENTENCE ? at - 80 : from;

  const window = text.slice(start, start + MAX_SENTENCE);
  TERMINATOR.lastIndex = Math.max(0, at - start);
  const end = TERMINATOR.exec(window);
  return tidy(window.slice(0, end ? end.index + 1 : MAX_SENTENCE));
}

/**
 * Read clauses that have no heading, for the columns a heading reader missed.
 *
 * @param {string} text extracted PDF text
 * @param {string[]} [fields] which columns to look for; defaults to all cued ones
 * @returns {{payment, delivery, penalty, matched:number}}
 */
export function extractCuedClauses(text, fields = Object.keys(CUES)) {
  const out = { payment: null, delivery: null, penalty: null, matched: 0 };
  if (!text || typeof text !== 'string') return out;

  for (const field of fields) {
    for (const cue of CUES[field] ?? []) {
      const m = cue.exec(text);
      if (!m) continue;
      const sentence = sentenceAround(text, m.index);
      if (!readsAsProse(sentence)) continue;
      out[field] = sentence.slice(0, MAX_FIELD);
      out.matched += 1;
      break;
    }
  }
  return out;
}
