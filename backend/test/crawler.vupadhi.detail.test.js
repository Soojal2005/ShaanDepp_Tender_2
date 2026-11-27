/**
 * Vupadhi's ViewTender page — the only place Telangana and Andhra publish the EMD.
 *
 * The fixture mirrors the live page read on 27 November 2026. Two parts of its
 * shape matter and are easy to get wrong:
 *
 *  - Most fields are FOUR-cell rows, [label, value, label, value].
 *  - The EMD is NOT a label/value pair. The portal renders a "Bid Security
 *    Details" table with its headers on one row and the figures on the next, so
 *    a pair walk reads header-to-header and silently returns
 *    "Bid Security (INR)" => "Bid Security In Favour Of".
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseVupadhiDetail } from '../src/services/ingestion/sources/vupadhi/vupadhi.js';
import { normalizeCpppTender } from '../src/services/ingestion/sources/cppp/normalize.js';

const DETAIL_HTML = `
<table>
  <tr><td>Tender ID</td><td>750767</td><td>Enquiry/IFB/Tender Notice Number</td><td>E1426O0167</td></tr>
  <tr><td>Tender Type</td><td>OPEN</td><td>Estimated Contract Value</td><td>68700000.00</td></tr>
  <tr><td>Tender Category</td><td>SERVICES</td><td>Currency Type</td><td>(INR)</td></tr>
  <tr><td>Package number</td><td>N/A</td><td>Period of Completion/ Delivery Period (in months)</td><td>12</td></tr>
  <tr><td>Default Currency</td><td>Indian Rupee - INR</td><td>Evaluation Type</td><td>Item Wise</td></tr>
</table>
<table>
  <tr><td>Bid Security Details</td></tr>
  <tr><th>Bid Security (INR)</th><th>Bid Security In Favour Of</th><th>Mode of Payment</th><th>EMD Applicable</th></tr>
  <tr><td>Rs.688000.00</td><td>THE SINGARENI COLLIERIES COMPANY LIMITED</td><td>Online Payment,Challan Generation</td><td></td></tr>
</table>`;

describe('Vupadhi ViewTender page (Telangana / Andhra)', () => {
  it('reads the EMD out of the Bid Security table, not from a label pair', () => {
    const d = parseVupadhiDetail(DETAIL_HTML);
    assert.equal(d.emdAmount, '688000.00');
    assert.equal(d.emdPayableTo, 'THE SINGARENI COLLIERIES COMPANY LIMITED');
    assert.equal(d.paymentMode, 'Online Payment,Challan Generation');
  });

  it('never mistakes the table headers for the figures', () => {
    const d = parseVupadhiDetail(DETAIL_HTML);
    assert.notEqual(d.emdAmount, 'Bid Security In Favour Of');
    assert.doesNotMatch(String(d.emdPayableTo), /Mode of Payment/);
  });

  it('reads the four-cell rows around it', () => {
    const d = parseVupadhiDetail(DETAIL_HTML);
    assert.equal(d.tenderValue, '68700000.00');
    assert.equal(d.refNo, 'E1426O0167');
    assert.equal(d.category, 'SERVICES');
    assert.equal(d.tenderType, 'OPEN');
    assert.equal(d.periodOfWork, '12');
    assert.equal(d.evaluationType, 'Item Wise');
  });

  it('stores real money once merged onto the listing row', () => {
    const dto = {
      tenderId: '750767', refNo: 'E1426O0167', title: 'Transportation of coal',
      closingDate: '17/12/2026 03:00 PM', state: 'Telangana',
      ...parseVupadhiDetail(DETAIL_HTML),
    };
    const { record } = normalizeCpppTender(dto);
    assert.equal(Number(record.estimatedValue), 68700000);
    assert.equal(Number(record.emdAmount), 688000);
    assert.equal(record.emdStatus, 'present');
    assert.match(record.paymentTerms, /EMD payable to: THE SINGARENI/);
  });

  it('returns nothing for a page without those tables', () => {
    assert.deepEqual(parseVupadhiDetail('<html><body><p>nothing</p></body></html>'), {});
    assert.deepEqual(parseVupadhiDetail(''), {});
  });

  it('ignores a Bid Security table that carries no figure', () => {
    const noFigure = `<table><tr><td>Bid Security Details</td></tr>
      <tr><th>Bid Security (INR)</th><th>Bid Security In Favour Of</th></tr>
      <tr><td>N/A</td><td>N/A</td></tr></table>`;
    const d = parseVupadhiDetail(noFigure);
    assert.equal(d.emdAmount, undefined);
  });
});
