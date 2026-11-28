import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractTenderFields } from '../src/services/enrichment/fields.js';

// A realistic-ish NIT body (key:value lines, as pdf text extraction tends to produce).
const NIT = `
NOTICE INVITING e-TENDER
Name of Work: Construction of RCC drain at Ward 12
Estimated Cost of Work : Rs. 1,50,00,000/-
Earnest Money Deposit (EMD) : Rs. 3,00,000/-
Cost of Tender Document : Rs. 5,000/-
Period of Completion : 18 Months
`;

test('extracts all three money fields from a typical NIT', () => {
  const f = extractTenderFields(NIT);
  assert.equal(f.estimatedValue.rupees, 15000000);
  assert.equal(f.emdAmount.rupees, 300000);
  assert.equal(f.tenderFee.rupees, 5000);
  assert.equal(f.matched, 3);
});

test('handles crore/lakh units and table-style line breaks', () => {
  const text = `Estimated Value\nRs. 2.5 Crore\nBid Security\n15.00 Lakh\nTender Fee\nRs 10,000`;
  const f = extractTenderFields(text);
  assert.equal(f.estimatedValue.rupees, 25000000);
  assert.equal(f.emdAmount.rupees, 1500000);
  assert.equal(f.tenderFee.rupees, 10000);
});

test('picks the rupee amount when EMD is given as a percentage with a value', () => {
  const f = extractTenderFields('Earnest Money: 2% of estimated cost (Rs. 3,00,000)');
  assert.equal(f.emdAmount.rupees, 300000);
});

// --- the synonym library -----------------------------------------------------
// Departments write their own notices, so the same figure appears under many
// names. Each case below is a phrasing real Indian tender notices use; a name
// the library does not know is a field the dossier wrongly reports as "Not
// Disclosed by Department". One test per phrasing, so a regression names itself.

const VALUE_SYNONYMS = [
  ['Estimated Cost', 'Estimated Cost : Rs. 45,00,000/-', 4500000],
  ['Estimated Value', 'Estimated Value Rs. 45,00,000', 4500000],
  ['Estimated Amount', 'Estimated Amount : 45,00,000', 4500000],
  ['Estimated Price', 'Estimated Price Rs 45,00,000', 4500000],
  ['Estimated Contract Value', 'Estimated Contract Value (INR) 45,00,000', 4500000],
  ['Estimated Bid Value', 'Estimated Bid Value : Rs.45,00,000', 4500000],
  ['Estimated Tender Value', 'Estimated Tender Value 45,00,000', 4500000],
  ['Estimated Project Cost', 'Total Estimated Project Cost : Rs. 45,00,000', 4500000],
  ['Estimated Cost of Work', 'Estimated Cost of Work Rs. 45,00,000', 4500000],
  ['Estimated Cost put to Tender', 'Estimated Cost put to Tender : Rs 45,00,000', 4500000],
  ['Estd. Cost', 'Estd. Cost Rs. 45,00,000', 4500000],
  ['Est. Value', 'Est. Value : 45,00,000', 4500000],
  ['Amount Put to Tender', 'Amount Put to Tender Rs. 45,00,000', 4500000],
  ['Value put to bid', 'Value put to the bid : 45,00,000', 4500000],
  ['Probable Amount of Contract', 'Probable Amount of Contract : Rs. 45,00,000', 4500000],
  ['PAC', 'PAC (Rs.) 45,00,000', 4500000],
  ['ECV', 'ECV : Rs. 45,00,000', 4500000],
  ['Value of Work', 'Value of Work Rs. 45,00,000', 4500000],
  ['Value of the Contract', 'Value of the Contract : 45,00,000', 4500000],
  ['Cost of Work', 'Cost of the Work Rs. 45,00,000', 4500000],
  ['Contract Value', 'Total Contract Value 45,00,000', 4500000],
  ['Work Value', 'Work Value : Rs. 45,00,000', 4500000],
  ['Project Cost', 'Project Cost Rs 45,00,000', 4500000],
  ['Tender Value', 'Tender Value in ₹ 45,00,000', 4500000],
  ['Tender Amount', 'Tender Amount : Rs. 45,00,000', 4500000],
  ['Bid Value', 'Bid Value (Rs.) 45,00,000', 4500000],
  ['Approx. Cost', 'Approx. Cost Rs. 45,00,000', 4500000],
  ['Approximate Value', 'Approximate Value : 45,00,000', 4500000],
];

for (const [name, text, expected] of VALUE_SYNONYMS) {
  test(`reads the estimated value labelled "${name}"`, () => {
    assert.equal(extractTenderFields(text).estimatedValue?.rupees, expected);
  });
}

const EMD_SYNONYMS = [
  ['Earnest Money Deposit', 'Earnest Money Deposit : Rs. 90,000/-', 90000],
  ['Earnest Money', 'Earnest Money Rs. 90,000', 90000],
  ['Earnest Money Amount', 'Earnest Money Amount 90,000', 90000],
  ['EMD', 'EMD : Rs. 90,000', 90000],
  ['E.M.D.', 'E.M.D. Rs 90,000', 90000],
  ['EMD Amount', 'EMD Amount (In INR) 90000', 90000],
  ['Bid Security', 'Bid Security : Rs. 90,000', 90000],
  ['Bid Security Amount', 'Bid Security Amount 90,000', 90000],
  ['Bid Security Deposit', 'Bid Security Deposit Rs. 90,000', 90000],
  ['Tender Security', 'Tender Security : 90,000', 90000],
  ['Bid Guarantee', 'Bid Guarantee Rs. 90,000', 90000],
];

for (const [name, text, expected] of EMD_SYNONYMS) {
  test(`reads the EMD labelled "${name}"`, () => {
    assert.equal(extractTenderFields(text).emdAmount?.rupees, expected);
  });
}

const FEE_SYNONYMS = [
  ['Tender Fee', 'Tender Fee : Rs. 1,000/-', 1000],
  ['Tender Document Fee', 'Tender Document Fee 1,000', 1000],
  ['Bid Document Fee', 'Bid Document Fee : Rs. 1,000', 1000],
  ['Cost of Tender Document', 'Cost of Tender Document Rs. 1,000', 1000],
  ['Price of Bid Document', 'Price of the Bid Document : 1,000', 1000],
  ['Document Cost', 'Document Cost Rs 1,000', 1000],
  ['Document Download Cost', 'Document Download Cost : Rs. 1,000', 1000],
  ['Tender Processing Fee', 'Tender Processing Fee Rs. 1,000', 1000],
  ['e-Tender Processing Fee', 'e-Tender Processing Fee : 1,000', 1000],
  ['Bidding Processing Fee', 'Bidding Processing Fee Rs. 1,000', 1000],
  ['Tender Form Cost', 'Tender Form Cost : Rs. 1,000', 1000],
];

for (const [name, text, expected] of FEE_SYNONYMS) {
  test(`reads the tender fee labelled "${name}"`, () => {
    assert.equal(extractTenderFields(text).tenderFee?.rupees, expected);
  });
}

test('does not mistake the performance security deposit for the EMD', () => {
  // Taken from the winner after award, and typically 5-10% of the contract --
  // reading it as the EMD would overstate what a bidder must pay to bid.
  const f = extractTenderFields('Security Deposit : Rs. 10,00,000 shall be furnished by the successful bidder.');
  assert.equal(f.emdAmount, null);
});

test('does not read a bare percentage as the EMD', () => {
  const f = extractTenderFields('EMD : 2% of the estimated cost of work');
  // 2 is not a rupee amount; the sanity layer would reject it anyway, but it
  // should never get that far.
  assert.ok(f.emdAmount === null || f.emdAmount.rupees > 2, `got ${JSON.stringify(f.emdAmount)}`);
});

// --- GeM bid documents -------------------------------------------------------
// A GeM document is recognised by its bid number and read with GeM's own
// labels. It writes the estimated value in TWO forms, and a user found a live
// tender showing no price because only the first was accepted.
const GEM_ID = 'बड सं?या / Bid Number : GEM/2026/B/8153983';

test('reads the GeM estimated value written the long way, "in INR (Inclusive of all taxes)"', () => {
  const f = extractTenderFields(`${GEM_ID} अनुमािनत /Estimated Bid Value in INR (Inclusive of all taxes) 5210850.96 ईएमड /EMD Amount 104217`);
  assert.equal(f.estimatedValue.rupees, 5210850.96);
  assert.equal(f.emdAmount.rupees, 104217);
});

test('reads the GeM estimated value written bare, with no "in INR" at all', () => {
  // The exact shape of the live document the user opened: the figure follows
  // the label directly, and the next label is Devanagari.
  const f = extractTenderFields(`${GEM_ID} Estimated Bid Value 64000 मूYयांकन /Evaluation Method Total value wise evaluation`);
  assert.equal(f.estimatedValue.rupees, 64000);
});

test('still refuses the GeM boilerplate sentence, which states no figure of its own', () => {
  const f = extractTenderFields(`${GEM_ID} Estimated Bid Value indicated above is being declared solely for the purpose of guidance on EMD amount and for determining the Eligibility Criteria related to Turnover, Past Performance and Project / Past Experience.`);
  assert.equal(f.estimatedValue, null);
});

test('prefers the real GeM figure over the boilerplate wherever it appears', () => {
  const both = `${GEM_ID} Estimated Bid Value indicated above is being declared solely for guidance on turnover of 400% of the bid value. अनुमािनत /Estimated Bid Value 2750000 EMD Amount 55000`;
  const f = extractTenderFields(both);
  assert.equal(f.estimatedValue.rupees, 2750000);
  assert.equal(f.emdAmount.rupees, 55000);
});

test('returns nulls when nothing matches', () => {
  const f = extractTenderFields('This document has no money fields at all.');
  assert.equal(f.estimatedValue, null);
  assert.equal(f.emdAmount, null);
  assert.equal(f.tenderFee, null);
  assert.equal(f.matched, 0);
});

// --- GeM's "no EMD required" declaration -------------------------------------
// Taken from the live bid documents (28 Nov 2026). GeM writes the EMD position
// one of two ways: an amount, or a "/Required No" row. The ePBG block that
// follows carries its own "/Required No", which is why the EMD block is cut at
// the ePBG heading -- in the extracted text the Hindi token comes first.
const GEM_NO_EMD = `${GEM_ID}
ईएमड ववरण /EMD Detail आवQयकता /Required No ईपीबीजी ईपीबीजी ववरण ववरण /ePBG Detail आवQयकता /Required No
Estimated Bid Value indicated above is being declared solely for the purpose of guidance.`;

const GEM_WITH_EMD = `${GEM_ID}
ईएमड ववरण /EMD Detail 2 / 10 EMD Amount 20000 ईपीबीजी ववरण /ePBG Detail आवQयकता /Required No
ePBG Percentage(%) 5.00`;

test('reads a GeM bid that states no EMD is required', () => {
  const f = extractTenderFields(GEM_NO_EMD);
  assert.equal(f.emdAmount, null);
  assert.equal(f.emdNotRequired, true);
  // It counts as something the document said, so the run is not recorded as
  // "no fields found" and the tender stops claiming nothing was disclosed.
  assert.equal(f.matched, 1);
});

test('does not mistake the ePBG "Required No" for the EMD one', () => {
  const f = extractTenderFields(GEM_WITH_EMD);
  assert.equal(f.emdAmount.rupees, 20000);
  assert.equal(f.emdNotRequired, false, 'an amount is the stronger statement');
});

test('only reads the no-EMD declaration out of a GeM document', () => {
  // The same wording in a non-GeM document is not GeM's fixed template, so it
  // is not treated as one.
  const f = extractTenderFields('EMD Detail /Required No');
  assert.equal(f.emdNotRequired, false);
});
