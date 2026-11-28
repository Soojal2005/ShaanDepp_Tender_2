/**
 * Pull the money fields a tender listing often omits — estimated value, EMD and
 * tender fee — out of the plain text of an NIT / tender-notice PDF.
 *
 * This is deterministic: a library of label patterns per field, then the shared
 * money parser on the text that follows the label. No model, no guessing from
 * prose. Government NIT templates vary by department, so the patterns are
 * intentionally broad; wrong or ambiguous reads are caught later by sanity
 * checks and sent to the review queue rather than written blindly.
 */
import { parseIndianMoney } from './money.js';

// How much text after a label we treat as "the value for this label". Table
// cells extracted from a PDF frequently land on the next line, so we allow the
// window to cross a newline (collapsed to a space) but keep it short.
const WINDOW = 80;

// A currency- or unit-marked amount, preferred inside a window because it is
// unambiguously money even when other numbers (percentages, item counts) sit
// nearby.
const MARKED = /(?:₹|rs\.?|inr)\s*\d[\d,]*(?:\.\d+)?\s*(?:crores?|lakhs?|lacs?|cr|lac)?|\d[\d,]*(?:\.\d+)?\s*(?:crores?|lakhs?|lacs?|\bcr\b|\blac\b)/i;

// Every phrasing an Indian tender notice is known to use for each figure.
// Departments write their own NITs, so the same number appears under a dozen
// names; a label this library does not know is a field the dossier shows as
// "Not Disclosed by Department" when the document plainly states it.
//
// Order matters: findField takes the first pattern that yields a number, so the
// unambiguous phrasings come first and the loosest ones last. Breadth is safe
// here only because of what follows extraction — the sanity bounds, the
// EMD-to-value ratio check, and writes that only ever fill a NULL column.
const LABELS = {
  estimatedValue: [
    // "Estimated Cost", "Estimated Contract Value", "Estimated Bid Value",
    // "Total Estimated Project Cost", "Estimated Cost put to Tender",
    // "Estimated Amount of Work", "Estimated Price".
    /Estimated\s+(?:Contract\s+|Bid\s+|Tender\s+|Project\s+|Work\s+|Order\s+|Total\s+)*(?:Cost|Value|Amount|Price)(?:\s+(?:of|put\s+to)\s+(?:the\s+)?(?:Work|Tender|Contract|Bid|Project)s?)?/i,
    // "Estd. Cost", "Est. Value" — the abbreviation is as common as the word.
    /Est(?:d)?\.?\s+(?:Cost|Value|Amount)/i,
    // "Amount Put to Tender", "Value put to bid", "Cost Put To Tender".
    /(?:Amount|Value|Cost)\s+Put\s+to\s+(?:the\s+)?(?:Tender|Bid|Work|Contract)s?/i,
    // "Probable Amount of Contract (PAC)" — the standard works-tender wording,
    // and the acronym on its own, which many NITs use in the table header.
    /Probable\s+Amount\s+of\s+(?:the\s+)?Contract/i,
    /\bPAC\b(?:\s*\(?\s*(?:Rs|INR|₹)?\s*\)?)?/i,
    // "ECV" — Estimated Contract Value, used throughout railway and PSU notices.
    /\bECV\b/i,
    /Value\s+of\s+(?:the\s+)?(?:Work|Tender|Contract|Bid|Procurement)s?/i,
    /Cost\s+of\s+(?:the\s+)?Works?/i,
    /(?:Total\s+|Approx(?:\.|imate)?\s+)?Contract\s+Value/i,
    /(?:Work|Project)\s+(?:Value|Cost)/i,
    /Tender\s+(?:Value|Amount)/i,
    /Bid\s+Value/i,
    /Approx(?:\.|imate)?\s+(?:Cost|Value|Amount)/i,
  ],
  emdAmount: [
    // "Earnest Money Deposit", "Earnest Money Amount", "Earnest Money".
    /Earnest\s+Money(?:\s+Deposit)?(?:\s+Amount)?/i,
    // "Bid Security", "Bid Security Amount", "Bid Security Deposit".
    // Deliberately NOT a bare "Security Deposit": that is the performance
    // security taken from the winner, a different and much larger number.
    /Bid\s+Security(?:\s+(?:Amount|Deposit|Declaration))?/i,
    /\bE\.?\s?M\.?\s?D\.?\b/i,
    /Bid\s+(?:Guarantee|Bond)/i,
    /Tender\s+Security/i,
  ],
  tenderFee: [
    // "Cost of Tender Document", "Price of Bid Document", "Cost of RFP Document".
    /(?:Cost|Price|Fee)\s+of\s+(?:the\s+)?(?:Tender|Bid|Bidding|RFP|RFQ|e-?Tender)?\s*Document(?:s)?/i,
    /(?:Tender|Bid|Bidding)\s+(?:Document\s+)?Fee/i,
    /Document\s+(?:Fee|Cost|Price|Download\s+Cost|Download\s+Fee)/i,
    // "Tender Processing Fee", "e-Tender Processing Fee", "Bidding Processing Fee".
    /(?:e-?Tender|Tender|Bid|Bidding)\s+Processing\s+Fee/i,
    /(?:Tender|Bid)\s+Form\s+(?:Cost|Price|Fee)/i,
  ],
};

// GeM bid documents (bidplus.gem.gov.in) are one fixed template that labels its
// figures exactly: "Estimated Bid Value in INR (Inclusive of all taxes) 6137280"
// and "EMD Amount 122800". Its eligibility boilerplate is full of value-ish prose
// — "turnover at least 400% of the bid estimated value", "Estimated Bid Value
// indicated above is being declared solely for guidance", "advertised bid value"
// — that the broad patterns above would misread (400 as the value, which then
// also makes the real EMD look implausible). So in a GeM document only GeM's own
// value label is trusted, and its EMD field is tried before the general ones.
// A GeM bid PDF always carries its bid number ("Bid Number : GEM/2026/B/8153983").
const GEM_DOCUMENT = /\bGEM\/\d{4}\/[A-Z]\/\d+\b/;
const GEM_LABELS = {
  // Both forms the portal actually uses, verified across live bid documents:
  //   "Estimated Bid Value in INR (Inclusive of all taxes) 5210850.96"
  //   "Estimated Bid Value 64000"
  // The second form is why this is not anchored on "in INR": requiring that
  // dropped the bare variant and showed no price on tenders whose PDF plainly
  // states one. The negative lookahead keeps refusing the boilerplate sentence
  // "Estimated Bid Value indicated above is being declared solely for ...",
  // which carries no figure of its own.
  estimatedValue: [/Estimated\s+Bid\s+Value(?!\s+indicated)(?:\s+in\s+INR(?:\s*\([^)]*\))?)?/i],
  emdAmount: [/\bEMD\s+Amount\b/i, ...LABELS.emdAmount],
  tenderFee: LABELS.tenderFee,
};

// GeM states the EMD position in its "EMD Detail" block in one of two ways: as
// an amount ("EMD Amount 20000"), or as a plain declaration that none is wanted
// ("EMD Detail ... /Required No"). Only the amount was ever read, so a bid whose
// document says in as many words that no EMD is required ended up showing
// "Not Disclosed by Department" -- which is not what the document says, and
// tells a bidder nothing. Verified against live bid documents on 28 Nov 2026:
// of nine sampled bids six carried this form, and on the live database three in
// four of the GeM bids already enriched had come away with no EMD figure
// (2,686 of 10,380), so this is the common case rather than an edge one.
//
// The block has to be delimited, because the ePBG block that follows it carries
// a "/Required No" row of its own; without the cut every bid would look
// EMD-free. The cut is the ePBG heading in either script -- the Hindi token
// comes first in the extracted text, and the Devanagari in these PDFs is
// mangled by the text layer, so both spellings are tried.
const GEM_EMD_BLOCK = /EMD\s+Detail([\s\S]{0,400}?)(?:ePBG|ईपीबीजी|$)/i;
const REQUIRED_NO = /Required\s*[:\-]?\s*No\b/i;

/**
 * True when a GeM bid document states that no EMD is required, rather than
 * simply omitting the figure. Only meaningful for a GeM document.
 * @param {string} text extracted PDF text
 */
export function gemEmdNotRequired(text) {
  if (!text || !GEM_DOCUMENT.test(text)) return false;
  const block = text.match(GEM_EMD_BLOCK);
  return Boolean(block && REQUIRED_NO.test(block[1]));
}

/** Find the money value attached to one label within the given text. */
function findField(text, patterns) {
  for (const label of patterns) {
    // A label phrase can appear more than once before its actual tabulated
    // value — e.g. a preamble sentence ("Tender fee may be paid along with...")
    // ahead of the real line item ("4 Tender Fees ... Rs. 3,540/-"). Try every
    // occurrence of this pattern, in order, and take the first one whose window
    // actually parses, rather than giving up after the first occurrence.
    const global = new RegExp(label.source, label.flags.includes('g') ? label.flags : `${label.flags}g`);
    let m;
    while ((m = global.exec(text))) {
      const start = m.index + m[0].length;
      const window = text.slice(start, start + WINDOW).replace(/[\r\n]+/g, ' ');
      // A value immediately introduced by ':' / '=' / '-' is the strongest signal.
      const trimmed = window.replace(/^\s*[:=.\-]*\s*/, '');
      // Prefer an unambiguously-marked amount anywhere in the window...
      const marked = trimmed.match(MARKED);
      const parsed = (marked && parseIndianMoney(marked[0])) || parseIndianMoney(trimmed);
      if (parsed) {
        return { rupees: parsed.rupees, unit: parsed.unit, label: m[0].trim(), snippet: `${m[0]}${window}`.trim().slice(0, 140) };
      }
      if (m.index === global.lastIndex) global.lastIndex++; // guard against a zero-width match
    }
  }
  return null;
}

/**
 * @param {string} text extracted PDF text
 * @returns {{ estimatedValue, emdAmount, tenderFee, emdNotRequired: boolean, matched: number }}
 *   each money field is `{ rupees, unit, label, snippet }` or null. `matched`
 *   counts what the document actually stated, so an explicit "no EMD required"
 *   counts as a reading rather than as nothing found.
 */
export function extractTenderFields(text) {
  if (!text || typeof text !== 'string') {
    return { estimatedValue: null, emdAmount: null, tenderFee: null, emdNotRequired: false, matched: 0 };
  }
  const labels = GEM_DOCUMENT.test(text) ? GEM_LABELS : LABELS;
  const estimatedValue = findField(text, labels.estimatedValue);
  const emdAmount = findField(text, labels.emdAmount);
  const tenderFee = findField(text, labels.tenderFee);
  // Only when no figure was found: an amount is the stronger statement, and a
  // bid that names one also carries the ePBG "/Required No" row nearby.
  const emdNotRequired = !emdAmount && gemEmdNotRequired(text);
  const matched = [estimatedValue, emdAmount, tenderFee].filter(Boolean).length + (emdNotRequired ? 1 : 0);
  return { estimatedValue, emdAmount, tenderFee, emdNotRequired, matched };
}
