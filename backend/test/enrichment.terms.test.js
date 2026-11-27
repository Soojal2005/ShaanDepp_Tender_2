/**
 * Terms extraction from a GeM bid document's text layer.
 *
 * The fixtures below are faithful to the real thing: GeM's PDF text layer is
 * bilingual, each Hindi word usually arrives doubled, and the Hindi renders as
 * font-substitution mojibake (Devanagari mixed with control characters). Both
 * fixtures were built from live GeM bid documents read on 27 November 2026 — one
 * services bid, one goods bid — so the parser is exercised against the shape it
 * actually meets in production, not a tidied-up version of it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractTenderTerms } from '../src/services/enrichment/terms.js';

// A services bid: publishes turnover, experience, relaxations and an ePBG block.
const GEM_SERVICES = [
  '\u0001बड \u0001बड \u0001ववरण \u0001ववरण / / Bid Details \u0001बड \u0001बड पेशकश पेशकश वैधता वैधता /Bid Offer Validity (From End Date) 180 (Days)',
  'मं ालय मं ालय /Ministry/State Name Madhya Pradesh',
  'Type of Bid Single Packet Bid',
  'उ0ह\u0013ं उ0ह\u0013ं /Minimum Average Annual Turnover of the bidder (For the last 3 Financial Years) 100 Lakh (s)',
  'अनुभव अनुभव के के वष% वष% /Years of Past Experience Required for same/similar service 2 Year (s)',
  'इसी इसी तरह तरह क\u0010 क\u0010 सेवाओं सेवाओं /Past Experience of Similar Services required Yes',
  'टन%ओवर टन%ओवर पा ता पा ता मानदंड मानदंड /Turnover eligibility criteria GeM verified turnover',
  'एमएसई एमएसई को को छूट छूट /MSE Relaxation for Years Of Experience and Turnover Yes | Complete',
  "'टाट%अप 'टाट%अप के के िलए िलए /Startup Relaxation for Years Of Experience and Turnover Yes | Complete",
  '\u0001वIेता \u0001वIेता से से मांगे मांगे /Document required from seller Certificate (Requested in ATC),OEM Authorization Certificate *In case of bunching, the seller must',
  'ईपीबीजी ईपीबीजी \u0001ववरण \u0001ववरण /ePBG Detail एडवाइजर\u0013 बOक /Advisory Bank PUNJAB NATIONAL BANK',
  'ईपीबीजी =ितशत (%) /ePBG Percentage(%) 5.00 ईपीबीजी क\u0010 आव;यक अविध /Duration of ePBG required (Months). 26 (a). जेम क\u0010 शत/',
  'परे\u0001षती परे\u0001षती /Name of states/ UT for geographical presence is required Delhi एडऑन एडऑन /Addon(s)',
  '\u0001बड सं?या / Bid Number : GEM/2026/B/8119822',
].join(' ');

// A goods bid: no turnover block, and a consignee table whose LAST column
// header is "Delivery Days" followed by the first row's serial number.
const GEM_GOODS = [
  '\u0001बड पेशकश वैधता /Bid Offer Validity (From End Date) 120 (Days)',
  'एमएसई /MSE Relaxation for Years Of Experience and Turnover Yes | Complete',
  'परे\u0001षती परे\u0001षती / / :रपो1टkग :रपो1टkग अिधकार\u0013 /Consignee Reporting/Officer मा ा मा ा /Quantity /Delivery Days',
  '1 Hemangi Yogesh Joshi 323303,NFC KOTA PLANT SITE, RAWATBHATTA 150 60 Spare For Dia. 45 Mm',
  'Bid Number : GEM/2026/B/8153983',
].join(' ');

describe('GeM bid-document terms extraction', () => {
  it('reads the qualification fields a services bid publishes', () => {
    const t = extractTenderTerms(GEM_SERVICES);
    assert.match(t.eligibility, /Minimum average annual turnover: 100 Lakh \(s\)/);
    assert.match(t.eligibility, /Years of past experience required: 2 Year \(s\)/);
    assert.match(t.eligibility, /Past experience of similar services: Yes/);
    assert.match(t.eligibility, /Turnover eligibility criteria: GeM verified turnover/);
    assert.match(t.eligibility, /MSE relaxation on experience and turnover: Yes \| Complete/);
    assert.match(t.eligibility, /Startup relaxation on experience and turnover: Yes \| Complete/);
  });

  it('never leaks the Hindi mojibake into a value', () => {
    const t = extractTenderTerms(GEM_SERVICES);
    for (const field of [t.eligibility, t.payment, t.delivery, t.penalty]) {
      if (field === null) continue;
      assert.doesNotMatch(field, /[ऀ-ॿ]/, 'no Devanagari may reach the dossier');
      assert.doesNotMatch(field, /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/, 'no control characters either');
    }
  });

  it('stops a document list where GeM\'s boilerplate begins', () => {
    const t = extractTenderTerms(GEM_SERVICES);
    assert.match(t.eligibility, /Documents required from seller: Certificate \(Requested in ATC\),OEM Authorization Certificate$/m);
    assert.doesNotMatch(t.eligibility, /In case of bunching/);
  });

  it('reports the ePBG block as the performance-security surface, named for what it is', () => {
    const t = extractTenderTerms(GEM_SERVICES);
    assert.match(t.penalty, /Performance guarantee \(ePBG\): 5\.00 % of contract value/);
    assert.match(t.penalty, /ePBG duration: 26 months/);
    assert.match(t.penalty, /ePBG advisory bank: PUNJAB NATIONAL BANK/);
  });

  it('reads bid validity and geographical presence as delivery terms', () => {
    const t = extractTenderTerms(GEM_SERVICES);
    assert.match(t.delivery, /Bid offer validity: 180 \(Days\)/);
    assert.match(t.delivery, /Geographical presence required: Delhi/);
  });

  it('leaves payment NULL when the template carries no payment field', () => {
    // GeM's standard bid document has no "Payment Timelines" row. A column with
    // nothing in it must stay NULL so the dossier can say so honestly, rather
    // than showing an empty heading.
    const t = extractTenderTerms(GEM_SERVICES);
    assert.equal(t.payment, null);
  });

  it('does NOT mistake the consignee table\'s "Delivery Days" header for a value', () => {
    // Regression guard. In a live goods bid the text layer reads
    // "... /Delivery Days 1 <consignee> ... 150 60", where 1 is the row's serial
    // number and 60 is the real delivery period. Capturing "1" would tell a
    // bidder the wrong deadline, which is worse than telling them nothing.
    const t = extractTenderTerms(GEM_GOODS);
    assert.doesNotMatch(t.delivery ?? '', /Delivery days/i);
    assert.match(t.delivery, /Bid offer validity: 120 \(Days\)/);
  });

  it('returns all-null for a document that publishes none of these fields', () => {
    const plain = 'Notice Inviting Tender. Sealed quotations are invited for repair of the office roof. Last date 20-12-2026.';
    const t = extractTenderTerms(plain);
    assert.deepEqual(t, { eligibility: null, payment: null, delivery: null, penalty: null, matched: 0 });
  });

  it('handles junk input without throwing', () => {
    for (const bad of [null, undefined, '', 42, {}]) {
      const t = extractTenderTerms(bad);
      assert.equal(t.matched, 0);
      assert.equal(t.eligibility, null);
    }
  });

  it('truncates a long prose value instead of flooding the column', () => {
    const long = `/Payment Timelines ${'Payments shall be released against verified invoices subject to deduction of statutory dues and recoveries. '.repeat(6)}`;
    const t = extractTenderTerms(long);
    assert.match(t.payment, /^Payment timelines: Payments shall be released/);
    assert.ok(t.payment.endsWith('…'), 'a cut value is marked as cut');
    assert.ok(t.payment.length < 400, `kept short, got ${t.payment.length}`);
  });
});
