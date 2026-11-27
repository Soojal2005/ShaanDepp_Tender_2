/**
 * Reading terms out of an ORDINARY tender document.
 *
 * ./terms.js walks GeM's fixed label/value template. A state NIT has no such
 * pairs — it is prose under headings — so without this reader the eligibility
 * and payment clauses sitting in a PDF we already downloaded went unread.
 *
 * The rule that matters: a cut passage is only kept if it reads as English
 * prose. A GeM text layer is bilingual mojibake, and a paragraph cut from it
 * would put broken glyphs on the page; a blank is better.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractDocumentSections, isTenderSpecificDocument, readsAsProse } from '../src/services/enrichment/sections.js';

const NIT = `
NOTICE INVITING TENDER
Name of work: Construction of RCC drain at Ward 12

3. ELIGIBILITY CRITERIA
The bidder must have completed at least two similar works each costing not less
than Rs. 40 lakh in the last five years, and must hold a valid Class-I
registration with the Public Works Department. An average annual turnover of
Rs. 2 crore over the last three financial years is required.
Page 3 of 18

4. TERMS OF PAYMENT
Running account bills will be paid within 30 days of certification by the
Engineer-in-Charge. No advance payment shall be made against this contract.

5. PERIOD OF COMPLETION
The work shall be completed within 18 months from the date of issue of the work
order, including the monsoon period.

6. LIQUIDATED DAMAGES
Compensation for delay shall be levied at 0.5% of the contract value per week of
delay, subject to a maximum of 10% of the contract value.

7. SUBMISSION OF BIDS
Bids must be submitted online only.
`;

test('reads each clause from an ordinary NIT, keeping the department\'s own words', () => {
  const s = extractDocumentSections(NIT);
  assert.equal(s.matched, 4);
  assert.match(s.eligibility, /^ELIGIBILITY CRITERIA:/);
  assert.match(s.eligibility, /two similar works each costing not less than Rs. 40 lakh/);
  assert.match(s.payment, /within 30 days of certification/);
  assert.match(s.delivery, /within 18 months/);
  assert.match(s.penalty, /0\.5% of the contract value per week/);
});

test('stops at the next clause instead of running into it', () => {
  const s = extractDocumentSections(NIT);
  assert.doesNotMatch(s.eligibility, /TERMS OF PAYMENT/);
  assert.doesNotMatch(s.penalty, /SUBMISSION OF BIDS/);
});

test('drops the page furniture that survives PDF extraction', () => {
  assert.doesNotMatch(extractDocumentSections(NIT).eligibility, /Page 3 of 18/);
});

test('returns nothing when the document has no such headings', () => {
  const s = extractDocumentSections('A plain notice with no clause headings at all, just a few sentences of text.');
  assert.equal(s.matched, 0);
  assert.equal(s.eligibility, null);
});

test('refuses a heading with no body under it', () => {
  const s = extractDocumentSections('ELIGIBILITY CRITERIA\n\n4. TERMS OF PAYMENT\nPaid in 30 days by the Engineer-in-Charge after certification of the running bill.');
  assert.equal(s.eligibility, null, 'an empty heading became a value');
  assert.ok(s.payment, 'the clause that does have a body is still read');
});

test('refuses a passage that is not readable English', () => {
  // A GeM text layer: Devanagari mojibake, which must never reach the page.
  const mojibake = 'ELIGIBILITY CRITERIA \u0001म* म* खोजी खोजी गई गई -\'.ं/स -\'.ं/स पा0ता पा0ता मानदंड मानदंड \u0013अिधकार\u0013 \u0010';
  assert.equal(extractDocumentSections(mojibake).eligibility, null);
});

test('readsAsProse tells words from tables and glyph soup', () => {
  assert.equal(readsAsProse('The bidder must have completed at least two similar works in the last five years.'), true);
  assert.equal(readsAsProse('1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25'), false);
  assert.equal(readsAsProse('मानदंड मानदंड पा0ता पा0ता \u0001 \u0013 अिधकार अिधकार मूYयांकन मूYयांकन करण'), false);
  assert.equal(readsAsProse('short'), false);
});

test('refuses the standing attachments a portal puts on every tender', () => {
  // Tamil Nadu attaches "TN Tenders Act" to all 147 of its tenders; reading
  // clauses out of it would show a statute as this tender's own condition.
  for (const doc of [
    { name: 'TN Tenders Act' },
    { name: 'Transparency in Tenders Rules.pdf' },
    { name: 'SBDworks.pdf', doc_type: 'Standard Bid Document' },
    { name: 'Procurement Manual 2026.pdf' },
    { name: 'General Conditions of Contract.pdf' },
    { name: 'Instruction to Bidders.pdf' },
  ]) assert.equal(isTenderSpecificDocument(doc), false, `${doc.name} should be refused`);

  for (const doc of [
    { name: 'Tendernotice_1.pdf', doc_type: 'NIT' },
    { name: 'BOQ_344823.xls', doc_type: 'BOQ' },
    { name: 'Bid document GEM/2026/B/8153983' },
  ]) assert.equal(isTenderSpecificDocument(doc), true, `${doc.name} should be read`);
});

test('ignores empty and non-string input', () => {
  for (const bad of ['', null, undefined, 7]) {
    assert.equal(extractDocumentSections(bad).matched, 0);
  }
});

// --- clauses with no heading at all -----------------------------------------
// A GeM bid states its payment rule in the additional terms as a plain
// sentence, with no "TERMS OF PAYMENT" heading, and GeM's labelled template has
// no row for it either. The column sat NULL while the document said so in
// English. This is the text from a live bid document.
import { extractCuedClauses } from '../src/services/enrichment/sections.js';

const ATC = `Additional Terms and Conditions
7 . Payment shall be released only after submission of documentary evidence of
having Functional Service Centre. 8 . Certificate of the manufacturer is
required. Delivery shall be completed within 30 days of the supply order.
In case of delay the seller shall be liable to penalty at 0.5% per week.`;

test('reads a payment clause that has no heading above it', () => {
  const c = extractCuedClauses(ATC);
  assert.match(c.payment, /Payment shall be released only after submission/);
  assert.doesNotMatch(c.payment, /Certificate of the manufacturer/, 'ran past the end of the sentence');
});

test('reads delivery and penalty from their own sentences', () => {
  const c = extractCuedClauses(ATC);
  assert.match(c.delivery, /within 30 days of the supply order/);
  assert.match(c.penalty, /0\.5% per week/);
  assert.equal(c.matched, 3);
});

test('keeps only the columns asked for', () => {
  const c = extractCuedClauses(ATC, ['payment']);
  assert.ok(c.payment);
  assert.equal(c.delivery, null);
  assert.equal(c.penalty, null);
});

test('refuses a cue whose sentence is not readable prose', () => {
  const mojibake = 'भुगतान भुगतान /Payment shall be \u0001मा0ा \u0013 -\'.ं/स पा0ता मानदंड \u0010 करण.';
  assert.equal(extractCuedClauses(mojibake).payment, null);
});

test('finds nothing when the document never mentions these terms', () => {
  const c = extractCuedClauses('A notice about the supply of office stationery to the district office.');
  assert.equal(c.matched, 0);
  assert.equal(c.payment, null);
});

test('ignores empty and non-string input', () => {
  for (const bad of ['', null, undefined, 5]) assert.equal(extractCuedClauses(bad).matched, 0);
});
