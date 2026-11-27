import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createNprocureClient, parseNprocureRow } from '../src/services/ingestion/sources/nprocure/nprocure.js';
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

  it('feeds through the shared normaliser with value and deadline populated', () => {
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
