import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePowergridListing, parsePowergridDetail, createPowergridClient } from '../src/services/ingestion/sources/powergrid/powergrid.js';
import { normalizeCpppTender } from '../src/services/ingestion/sources/cppp/normalize.js';

// A faithful trim of the real apps.powergrid.in/pgciltenders/u/view-published-tender.aspx
// table (verified 2026-11-21): # | Location | Ref/Title | Closing/Opening | Published | View | Corrig.
const HTML = `
<table><thead><tr>
  <th># </th><th>Tender Location</th><th>Tender Ref No / Tender Title</th>
  <th>Doc Collection Upto / Tender Opening at</th><th>Published At</th>
  <th>Tender Details</th><th>Corrigendum</th>
</tr></thead><tbody>
  <tr align="center">
    <td>1</td>
    <td width="15%">Angul, Odisha</td>
    <td width="20%"><font color='red'><i>ER2/NT/S-MISC/DOM/EC4/26/15714</i></font> / <br>Rate Contract for Refilling of Argon, Hydrogen &amp; Zero Air gasses [Spec.no: ODP/BB/C&amp;M-4759/GeM-121/26-27]</td>
    <td data-order="2026-12-11 04:00:00">Fri, 11-Dec-2026 04:00 PM / <br><font color='red'>Sat, 12-Dec-2026 04:00 PM</font></td>
    <td data-order="2026-11-20 07:12:00">Fri, 20-Nov-2026 07:12 PM</td>
    <td><a href="view-published-tender-details.aspx?tid=40a25391-0092-4d70-9d9b-fa727160068a">View</a></td>
    <td></td>
  </tr>
  <tr align="center">
    <td>2</td>
    <td width="15%">Shahjahanpur</td>
    <td width="20%"><font color='red'><i>ER2/NT/S-MAN/DOM/EC4/26/15712</i></font> / <br>Engagement of Un-skilled Manpower for Material Handling</td>
    <td data-order="2026-12-05 04:00:00">Fri, 05-Dec-2026 04:00 PM / <br><font color='red'>Mon, 08-Dec-2026 04:00 PM</font></td>
    <td data-order="2026-11-20 07:08:00">Fri, 20-Nov-2026 07:08 PM</td>
    <td><a href="view-published-tender-details.aspx?tid=aaaa1111-0092-4d70-9d9b-fa727160aaaa">View</a></td>
    <td></td>
  </tr>
  <tr><td colspan="7">No records</td></tr>
</tbody></table>`;

describe('POWERGRID published-tenders parsing', () => {
  it('extracts tid, ref, title, location, dates and an absolute detail url', () => {
    const rows = parsePowergridListing(HTML, { baseUrl: 'https://apps.powergrid.in' });
    assert.equal(rows.length, 2);
    const [a] = rows;
    assert.equal(a.tenderId, '40a25391-0092-4d70-9d9b-fa727160068a'); // stable GUID
    assert.equal(a.refNo, 'ER2/NT/S-MISC/DOM/EC4/26/15714');
    assert.match(a.title, /^Rate Contract for Refilling of Argon/);
    assert.ok(!a.title.includes('ER2/NT/S-MISC'), 'the ref number is stripped out of the title');
    assert.equal(a.location, 'Angul, Odisha');
    assert.equal(a.closingDate, 'Fri, 11-Dec-2026 04:00 PM');
    assert.equal(a.openingDate, 'Sat, 12-Dec-2026 04:00 PM');
    assert.equal(a.publishedDate, 'Fri, 20-Nov-2026 07:12 PM');
    assert.equal(a.detailUrl, 'https://apps.powergrid.in/pgciltenders/u/view-published-tender-details.aspx?tid=40a25391-0092-4d70-9d9b-fa727160068a');
  });

  it('feeds through the shared normaliser with deadline, open status and no made-up money', (t) => {
    // Freeze "now" before the fixture deadline so status is stable (BUG-REPORT #10).
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-01T00:00:00.000Z') });
    const [a] = parsePowergridListing(HTML, { baseUrl: 'https://apps.powergrid.in' });
    const { record, problems } = normalizeCpppTender(a);
    assert.deepEqual(problems, []);
    assert.equal(record.sourceId, '40a25391-0092-4d70-9d9b-fa727160068a');
    assert.equal(record.tenderNo, 'ER2/NT/S-MISC/DOM/EC4/26/15714');
    assert.equal(record.department, 'Power Grid Corporation of India (POWERGRID)');
    // 11-Dec-2026 04:00 PM IST -> 10:30 UTC
    assert.equal(record.submissionDeadline.toISOString(), '2026-12-11T10:30:00.000Z');
    assert.equal(record.status, 'Open');
    assert.equal(record.estimatedValue, null);
    assert.equal(record.emdStatus, 'not_published');
  });

  it('client requests the chosen window and returns parsed content', async () => {
    let called = '';
    const fetchImpl = async (url) => { called = url; return { ok: true, status: 200, text: async () => HTML }; };
    // fetchDetails off so this exercises the listing request on its own; the
    // detail-capture behaviour has its own tests below.
    const client = createPowergridClient({ fetchImpl, dt: 'onemonth', fetchDetails: false });
    const res = await client.tenders({ page: 0 });
    assert.match(called, /\/pgciltenders\/u\/view-published-tender\.aspx\?dt=onemonth$/);
    assert.equal(res.content.length, 2);
    assert.deepEqual(await client.tenders({ page: 1 }), { content: [], totalElements: 0, totalPages: 1, page: 1 });
  });

  it('throws a SourceError when the table has no parseable rows', async () => {
    const client = createPowergridClient({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<table><tbody></tbody></table>' }) });
    await assert.rejects(() => client.tenders({ page: 0 }), /no parseable rows/);
  });
});

// A faithful trim of a real per-tender detail page
// (view-published-tender-details.aspx?tid=..., verified live 27 November 2026).
// Labels are bilingual "English / हिंदी" and the money sits in plain 2-column
// rows. Note Tender Value "0": POWERGRID prints a zero rather than omitting the
// row, and a zero is not a published value.
const DETAIL_HTML = `
<table>
  <tr><td>Tender Reference No (Specification No.) / निविदा</td><td>NR3/NT/G-OFFEQ/DOM/CP1/26/15935</td></tr>
  <tr><td>Tender Description / निविदा विवरण</td><td>Supply of D.C. Earth Fault relays</td></tr>
  <tr><td>Pre Qualification Criteria / पूर्व</td><td>Three similar supplies in the last five years</td></tr>
  <tr><td>Location of Work / कार्य</td><td>ODISHA</td></tr>
  <tr><td>Pin Code / पिन कोड</td><td>751016</td></tr>
  <tr><td>Tender Fee / निविदा शुल्क</td><td>2500</td></tr>
  <tr><td>Tender Value / निविदा मूल्य</td><td>0</td></tr>
  <tr><td>Tender Emd / निविदा ई.एम.डी</td><td>99000</td></tr>
  <tr><td>Pre Bid Meeting Date / प्री-बिड</td><td>Mon, 07-Dec-2026 11:00 AM</td></tr>
  <tr><td>Bid Open Date / बोली</td><td>Sun, 13-Dec-2026 11:00 AM</td></tr>
  <tr><td>Product Category / उत्पाद</td><td>Electrical</td></tr>
  <tr><td>Tender Type / निविदा प्रकार</td><td>Open</td></tr>
  <tr><td>Form of Contract / अनुबंध</td><td>Supply</td></tr>
  <tr><td>Remarks / टिप्पणी</td><td>NA</td></tr>
</table>`;

describe('POWERGRID detail page (the money the index omits)', () => {
  it('reads the money, pre-qualification and category from the bilingual labels', () => {
    const d = parsePowergridDetail(DETAIL_HTML);
    assert.equal(d.emdAmount, '99000');
    assert.equal(d.tenderFee, '2500');
    assert.equal(d.tenderValue, '0');
    assert.equal(d.preQualification, 'Three similar supplies in the last five years');
    assert.equal(d.category, 'Electrical');
    assert.equal(d.tenderType, 'Open');
    assert.equal(d.formOfContract, 'Supply');
    assert.equal(d.pincode, '751016');
  });

  it('skips placeholder values rather than storing them', () => {
    const d = parsePowergridDetail(DETAIL_HTML);
    assert.ok(!('remarks' in d));
  });

  it('feeds the merged row through the normaliser, with a zero value left NULL', () => {
    const [row] = parsePowergridListing(HTML, { baseUrl: 'https://apps.powergrid.in' });
    Object.assign(row, parsePowergridDetail(DETAIL_HTML));
    const { record } = normalizeCpppTender(row);
    assert.equal(Number(record.emdAmount), 99000);
    assert.equal(record.emdStatus, 'present');
    assert.equal(Number(record.tenderFee), 2500);
    // POWERGRID prints "0" for an undisclosed value; it must not become a real figure.
    assert.equal(record.estimatedValue, null);
    assert.equal(record.category, 'Electrical');
    assert.match(record.eligibilitySummary, /Pre-qualification: Three similar supplies/);
  });

  it('captures the tender documents POWERGRID serves publicly', () => {
    // Every detail page also carries an ABSOLUTE link to a site-wide
    // "Whistle Blower & Fraud Prevention Policy" PDF on www.powergrid.in. That is
    // not a tender document and must not be attached to the tender.
    const html = `<table>
      <tr><td>Tender Emd</td><td>99000</td></tr>
      <tr><td><a href="https://www.powergrid.in/sites/default/files/code_of_conduct_policies/Whistle_Blower_Fraud_Prevention_Policy.pdf">Whistle Blower Policy</a></td></tr>
      <tr><td><a href="../Files/59d0ce2e/Final_Published_GeM_Bid.pdf">Final_Published_GeM_Bid.pdf</a></td></tr>
      <tr><td><a href="../Files/59d0ce2e/Volume-I.zip">Volume-I.zip</a></td></tr>
    </table>`;
    const d = parsePowergridDetail(html, { baseUrl: 'https://apps.powergrid.in' });
    assert.equal(d.documents.length, 2, 'the site-wide policy PDF is not a tender document');
    const names = d.documents.map((x) => x.name);
    assert.deepEqual(names, ['Final_Published_GeM_Bid.pdf', 'Volume-I.zip']);
    for (const doc of d.documents) {
      assert.match(doc.url, /^https:\/\/apps\.powergrid\.in\/pgciltenders\/Files\//);
    }
    assert.equal(d.documents[0].type, 'Tender Document');
    assert.equal(d.documents[1].type, 'Bid document bundle');
  });

  it('carries those documents through the normaliser as downloadable', () => {
    const html = '<table><tr><td><a href="../Files/abc/Bidding_Doc.zip">Bidding_Doc.zip</a></td></tr></table>';
    const row = { tenderId: 'T1', title: 'T', closingDate: '28-Dec-2026 04:00 PM' };
    Object.assign(row, parsePowergridDetail(html, { baseUrl: 'https://apps.powergrid.in' }));
    const { record } = normalizeCpppTender(row);
    assert.equal(record.hasDocuments, true);
    assert.equal(record.documents.length, 1);
    assert.ok(record.documents[0].url, 'a public file keeps its url so the proxy can serve it');
  });

  it('returns nothing for an empty or unrecognised page', () => {
    assert.deepEqual(parsePowergridDetail(''), {});
    assert.deepEqual(parsePowergridDetail('<html><body><p>maintenance</p></body></html>'), {});
  });

  it('fetches detail pages only for tenders whose money we do not have', async () => {
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      return { ok: true, status: 200, text: async () => (url.includes('details') ? DETAIL_HTML : HTML) };
    };
    const rows = parsePowergridListing(HTML, { baseUrl: 'https://apps.powergrid.in' });
    const allKnown = createPowergridClient({
      fetchImpl, fetchDetails: true, requestDelayMs: 0,
      knownSourceIds: new Set(rows.map((r) => r.tenderId)),
    });
    await allKnown.tenders({});
    assert.equal(seen.filter((u) => u.includes('details')).length, 0,
      'tenders whose money we already have are not re-fetched');

    // With nothing known, every row's detail page is read and the money lands.
    seen.length = 0;
    const fresh = createPowergridClient({ fetchImpl, fetchDetails: true, requestDelayMs: 0 });
    const res = await fresh.tenders({});
    assert.equal(seen.filter((u) => u.includes('details')).length, rows.length);
    assert.equal(res.content[0].emdAmount, '99000');
  });
});
