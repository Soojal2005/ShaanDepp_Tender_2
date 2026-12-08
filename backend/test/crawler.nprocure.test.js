import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createNprocureClient, parseNprocureDetail, parseNprocureRow } from '../src/services/ingestion/sources/nprocure/nprocure.js';
import { normalizeCpppTender } from '../src/services/ingestion/sources/cppp/normalize.js';

// A real row from POST /beforeLoginTenderTableList (shape { "1","2","3" }).
const ROW = {
  '1': 'NIT-25 of 2026-27',
  '2': `<html><body><span style="color:#f44336;">R&B-Kheda R&B Division Nadiad<form action='/view-nit-home' method='POST'><input type='hidden' name='_csrf' value='token'><input type='hidden' name='tenderid' id='tenderid_361219' value='361219'/><a href='#' class='edit1'>Tender Id :361219</a></form></span><span style="color:#FF9933;"><form action='/view-nit-home' method='POST'><input type='hidden' name='tenderid' value='361219'/><a href='#'><strong>Name Of Work :</strong>Repairing & Renovation of Existing Godown at Matar (Taluka Matar) District Kheda</a></form></span><p style="color:#FF9933;"> Estimated Contract Value : 11619514.78</p><p style="color:#000000;"> Last Date & Time For Submission : 16-11-2026 18:00:00</p></body></html>`,
  '3': "<form action='/view-nit-document'><a href='#'>Total No:7 </a></form>",
};

describe('nProcure (Gujarat) row parsing', () => {
  it('extracts id, notice no, department, title, value and deadline', () => {
    const dto = parseNprocureRow(ROW);
    assert.equal(dto.tenderId, '361219');
    assert.equal(dto.refNo, 'NIT-25 of 2026-27');
    assert.equal(dto.organisationChain, 'R&B-Kheda R&B Division Nadiad');
    assert.equal(dto.title, 'Repairing & Renovation of Existing Godown at Matar (Taluka Matar) District Kheda');
    assert.equal(dto.tenderValue, '11619514.78');
    assert.equal(dto.closingDate, '16-11-2026 18:00:00');
    assert.equal(dto.state, 'Gujarat');
  });

  it('feeds through the shared normaliser with value and deadline populated', (t) => {
    // Freeze "now" before the fixture deadline so status is stable (BUG-REPORT #10).
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-01T00:00:00.000Z') });
    const { record, problems } = normalizeCpppTender(parseNprocureRow(ROW));
    assert.deepEqual(problems, []);
    assert.equal(record.sourceId, '361219');
    assert.equal(record.tenderNo, 'NIT-25 of 2026-27');
    assert.equal(record.estimatedValue, 11_619_514.78);
    assert.equal(record.state, 'Gujarat');
    assert.equal(record.submissionDeadline.toISOString(), '2026-11-16T12:30:00.000Z'); // 18:00 IST
    assert.equal(record.status, 'Open');
  });

  it('rejects a row with no tender id', () => {
    assert.ok(parseNprocureRow({ '1': 'X', '2': '<html><body>nothing</body></html>', '3': '' }).tenderId === null);
  });
});

/**
 * A stand-in for the browser. The real portal reloads itself every ~11 seconds,
 * which destroyed the context the old adapter read its rows from; the client now
 * captures the table's own response through request interception instead. This
 * fake drives that path: calling evaluate() stands for the table firing its
 * request, and the route handler is handed the JSON the portal returns.
 */
function fakeBrowser({ payloads, onEvaluate } = {}) {
  const calls = { goto: 0, evaluate: 0, routed: [] };
  const browser = {
    calls,
    close: async () => {},
    newContext: async () => ({
      newPage: async () => {
        let handler = null;
        return {
          setDefaultTimeout() {},
          async route(pattern, h) { calls.routed.push(pattern); handler = h; },
          async goto() { calls.goto += 1; },
          async waitForFunction() { return true; },
          async evaluate(_fn, arg) {
            calls.evaluate += 1;
            if (onEvaluate) onEvaluate(arg);
            for (const body of payloads) {
              // eslint-disable-next-line no-await-in-loop
              await handler({
                fetch: async () => ({ status: () => 200, text: async () => body }),
                fulfill: async () => {},
                continue: async () => {},
              });
            }
          },
        };
      },
    }),
  };
  return browser;
}

const payloadOf = (rows, total) => JSON.stringify({ recordsFiltered: total ?? rows.length, data: rows });

describe('nProcure client (captures the table response, surviving the self-reload)', () => {
  it('parses every row out of the intercepted payload', async () => {
    const rows = [ROW, { ...ROW, '1': 'NIT-26 of 2026-27', '2': ROW['2'].replace(/361219/g, '361220') }];
    const browser = fakeBrowser({ payloads: [payloadOf(rows, 2)] });
    const client = createNprocureClient({ launchImpl: async () => browser });
    const res = await client.tenders({ page: 0 });
    assert.equal(res.content.length, 2);
    assert.deepEqual(res.content.map((d) => d.tenderId).sort(), ['361219', '361220']);
    assert.ok(browser.calls.routed.some((p) => /beforeLoginTenderTableList/.test(p)), 'the table request must be intercepted');
  });

  it('asks the table for the whole list in one draw', async () => {
    let askedFor = null;
    const browser = fakeBrowser({ payloads: [payloadOf([ROW], 1)], onEvaluate: (arg) => { askedFor = arg; } });
    await createNprocureClient({ launchImpl: async () => browser }).tenders({ page: 0 });
    assert.ok(askedFor >= 3800, `one request should cover the whole table, asked for ${askedFor}`);
  });

  it('prefers the full payload over the ten-row refresh the page keeps making', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({
      ...ROW, '1': `NIT-${i}`, '2': ROW['2'].replace(/361219/g, String(400000 + i)),
    }));
    // The small refresh payload arrives first, the full one after.
    const browser = fakeBrowser({ payloads: [payloadOf(many.slice(0, 2), 12), payloadOf(many, 12)] });
    const res = await createNprocureClient({ launchImpl: async () => browser }).tenders({ page: 0 });
    assert.equal(res.content.length, 12);
  });

  it('raises a SourceError when nothing parseable came back', async () => {
    const browser = fakeBrowser({ payloads: [payloadOf([], 0)] });
    await assert.rejects(
      () => createNprocureClient({ launchImpl: async () => browser, timeoutMs: 1000 }).tenders({ page: 0 }),
      /no parseable tenders/,
    );
  });
});

// nProcure's "View NIT" page, reached with POST /view-nit-home and nothing but a
// tender id (the _csrf field the listing renders is the literal word "token" and
// is not required). Labels and the money formatting are copied from the live
// page, read on 27 November 2026 — note "1,136,400 INR. ()", whose trailing unit
// and empty bracket defeat the shared money coercion if passed through raw.
const DETAIL_HTML = `<table>
  <tr><td>Estimated Cost Value</td><td>113635645.17 INR. ()</td></tr>
  <tr><td>Bidding Processing Fee ( OFFLINE)</td><td>18,000 INR. ()</td></tr>
  <tr><td>Bidding Processing Fee Payable to</td><td>Executive Engineer, P.H.works Division</td></tr>
  <tr><td>Bidding Processing Fee Payable at</td><td>Khambhaliya</td></tr>
  <tr><td>Tender Fee Exempted</td><td>No</td></tr>
  <tr><td>Bid Security/EMD/Proposal Security INR ( OFFLINE)</td><td>1,136,400 INR. ()</td></tr>
  <tr><td>Bid Security/EMD/Proposal Security INR Payable to</td><td>Executive Engineer, P.H. Works Division</td></tr>
  <tr><td>Bid Security/EMD/Proposal Security INR Payable at</td><td>Khambhaliya</td></tr>
  <tr><td><a href="/common/download?uid=abc-123&name=2.0%20volume%201%20B%20GCC%201.pdf">2.0 volume 1 B GCC 1.pdf</a></td><td>x</td></tr>
  <tr><td><a href="/common/download?uid=def-456&name=Price%20Bid.pdf">Price Bid.pdf</a></td><td>x</td></tr>
</table>`;

describe('nProcure View NIT page (the EMD the listing omits)', () => {
  it('reads value, EMD and fee as bare figures the money parser can take', () => {
    const d = parseNprocureDetail(DETAIL_HTML);
    assert.equal(d.tenderValue, '113635645.17');
    assert.equal(d.emdAmount, '1,136,400');
    assert.equal(d.tenderFee, '18,000');
  });

  it('keeps the fee and the EMD payable details apart', () => {
    const d = parseNprocureDetail(DETAIL_HTML);
    assert.equal(d.feePayableAt, 'Khambhaliya');
    assert.match(d.feePayableTo, /P\.H\.works Division/);
    assert.match(d.emdPayableTo, /P\.H\. Works Division/);
    assert.notEqual(d.emdPayableTo, d.feePayableTo, 'the two are different offices on this tender');
  });

  it('lists the documents the page links', () => {
    const d = parseNprocureDetail(DETAIL_HTML);
    assert.equal(d.documents.length, 2);
    assert.deepEqual(d.documents.map((x) => x.name), ['2.0 volume 1 B GCC 1.pdf', 'Price Bid.pdf']);
  });

  it('stores real money once merged onto the listing row', () => {
    const dto = { ...parseNprocureRow(ROW), ...parseNprocureDetail(DETAIL_HTML) };
    const { record } = normalizeCpppTender(dto);
    assert.equal(Number(record.estimatedValue), 113635645.17);
    assert.equal(Number(record.emdAmount), 1136400);
    assert.equal(record.emdStatus, 'present');
    assert.equal(Number(record.tenderFee), 18000);
    // The files are public but the portal serves an incomplete certificate
    // chain, so they are listed without a url rather than offered as a download
    // our proxy would fail to fetch.
    assert.equal(record.hasDocuments, true);
    for (const doc of record.documents) assert.equal(doc.url, null);
  });

  it('returns nothing for a page without those rows', () => {
    assert.deepEqual(parseNprocureDetail('<html><body><p>nothing</p></body></html>'), {});
  });
});
