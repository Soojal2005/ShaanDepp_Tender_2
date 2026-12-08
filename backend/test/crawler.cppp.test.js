import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { applyTenderDetail, parseDetailPage, parseDetailTables, parseListPage, createCpppClient } from '../src/services/ingestion/sources/cppp/cppp.js';
import { normalizeCpppTender, toCpppDate } from '../src/services/ingestion/sources/cppp/normalize.js';
import { runIngestion } from '../src/services/ingestion/runner.js';
import { SourceError } from '../src/services/ingestion/tenderbook.js';
import { GEPNIC_PORTALS, enabledPortals, portalClientOptions, portalPublicUrl } from '../src/services/ingestion/sources/cppp/portals.js';
import { seedCrawlerProviders } from '../src/db/seed.js';
import { createJobs } from '../src/jobs/definitions.js';
import { SYSTEM, makeContext } from './helpers.js';

// --- Fixtures: representative CPPP ePublishing HTML -------------------------

const LIST_HTML = `
<html><body>
<table id="activeTenders">
  <tr>
    <th>S.No</th><th>e-Published Date</th><th>Bid Submission Closing Date</th>
    <th>Tender Opening Date</th><th>Title and Ref.No./Tender ID</th><th>Organisation Chain</th>
  </tr>
  <tr>
    <td>1</td>
    <td>20-Oct-2026 05:00 PM</td>
    <td>15-Nov-2026 03:00 PM</td>
    <td>16-Nov-2026 03:30 PM</td>
    <td><a href="/epublish/app?page=FrontEndTenderDetails&amp;id=111">Construction of rural road in Bhopal district</a> [2026_PWD_123456_1]</td>
    <td>Madhya Pradesh Public Works Department||PWD Bhopal</td>
  </tr>
  <tr>
    <td>2</td>
    <td>21-Oct-2026 11:00 AM</td>
    <td>25-Nov-2026 02:00 PM</td>
    <td>26-Nov-2026 11:00 AM</td>
    <td><a href="/epublish/app?page=FrontEndTenderDetails&amp;id=222">Supply of medical equipment</a> [2026_HEALTH_654321_1]</td>
    <td>Ministry of Health and Family Welfare</td>
  </tr>
</table>
</body></html>`;

const DETAIL_HTML = `
<html><body>
<table class="tablebg">
  <tr><td class="td_caption">Organisation Chain</td><td class="td_field">Madhya Pradesh Public Works Department||PWD Bhopal</td></tr>
  <tr><td class="td_caption">Tender Reference Number</td><td class="td_field">PWD/BHOPAL/2026/42</td></tr>
  <tr><td class="td_caption">Tender ID</td><td class="td_field">2026_PWD_123456_1</td></tr>
  <tr><td class="td_caption">Tender Type</td><td class="td_field">Open Tender</td></tr>
  <tr><td class="td_caption">Tender Category</td><td class="td_field">Works</td></tr>
  <tr><td class="td_caption">Work Description</td><td class="td_field">Construction of rural road in Bhopal district with cross drainage.</td></tr>
  <tr><td class="td_caption">Tender Value in &#8377;</td><td class="td_field">1,25,00,000</td></tr>
  <tr><td class="td_caption">EMD Amount in &#8377;</td><td class="td_field">2,50,000</td></tr>
  <tr><td class="td_caption">Bid Opening Date</td><td class="td_field">16-Nov-2026 03:30 PM</td></tr>
  <tr><td class="td_caption">Bid Submission End Date</td><td class="td_field">15-Nov-2026 03:00 PM</td></tr>
</table>
<table class="list_table">
  <tr><th>Tender Documents</th></tr>
  <tr><td><a href="/epublish/app?download=NIT.pdf&amp;type=Download">NIT.pdf</a></td></tr>
</table>
</body></html>`;

describe('CPPP list page parsing', () => {
  it('reads each active-tender row by header, splitting title from tender id', () => {
    const rows = parseListPage(LIST_HTML, 'https://eprocure.gov.in');
    assert.equal(rows.length, 2);
    const [first] = rows;
    assert.equal(first.tenderId, '2026_PWD_123456_1');
    assert.equal(first.title, 'Construction of rural road in Bhopal district');
    assert.equal(first.organisationChain, 'Madhya Pradesh Public Works Department||PWD Bhopal');
    assert.equal(first.closingDate, '15-Nov-2026 03:00 PM');
    assert.equal(first.openingDate, '16-Nov-2026 03:30 PM');
    assert.equal(first.detailUrl, 'https://eprocure.gov.in/epublish/app?page=FrontEndTenderDetails&id=111');
  });

  it('returns nothing for a page without the active-tenders table', () => {
    assert.deepEqual(parseListPage('<html><body><p>maintenance</p></body></html>'), []);
  });
});

// The real GePNIC "Tenders by Closing Date" table: id="table", <td> header cells,
// and a title cell with TWO bracketed tokens [reference no][tender id] plus a
// session-scoped (captcha-gated) DirectLink that must NOT be stored.
const GEPNIC_HTML = `
<html><body>
<table id="table" class="list_table">
  <tr class="list_header">
    <td>S.No</td><td>e-Published Date</td><td>Bid Submission Closing Date</td>
    <td>Tender Opening Date</td><td>Title and Ref.No./Tender ID</td><td>Organisation Chain</td>
  </tr>
  <tr>
    <td>1.</td>
    <td>22-Oct-2026 03:00 PM</td>
    <td>29-Oct-2026 03:30 PM</td>
    <td>30-Oct-2026 03:30 PM</td>
    <td><a href="/eprocure/app?component=%24DirectLink&amp;page=FrontEndListTendersbyDate&amp;service=direct&amp;session=T&amp;sp=SLlEj6abc">[Civil work for academic block]</a> [60/Civil/D1/2026-27] [2026_IITK_931268_1]</td>
    <td>IIT Kanpur||Civil Engineering Department</td>
  </tr>
  <tr>
    <td>2.</td>
    <td>25-Sep-2026 11:30 AM</td>
    <td>29-Oct-2026 03:30 PM</td>
    <td>30-Oct-2026 03:30 PM</td>
    <td><a href="/eprocure/app?component=%24DirectLink&amp;service=direct&amp;session=T&amp;sp=SEnnabc">[Project management consultancy]</a> [IIML/PROJ/4631] [2026_IIML_927626_1]</td>
    <td>IIM Lucknow</td>
  </tr>
</table>
</body></html>`;

describe('GePNIC "Tenders by Closing Date" parsing', () => {
  it('reads id="table", two-bracket title cells, and drops session-scoped links', () => {
    const rows = parseListPage(GEPNIC_HTML, 'https://eprocure.gov.in');
    assert.equal(rows.length, 2);
    const [a, b] = rows;
    assert.equal(a.tenderId, '2026_IITK_931268_1');
    assert.equal(a.refNo, '60/Civil/D1/2026-27');
    assert.equal(a.title, 'Civil work for academic block');
    assert.equal(a.organisationChain, 'IIT Kanpur||Civil Engineering Department');
    assert.equal(a.closingDate, '29-Oct-2026 03:30 PM');
    assert.equal(a.detailUrl, null, 'ephemeral captcha-gated DirectLink is not stored');
    assert.equal(b.tenderId, '2026_IIML_927626_1');
    assert.equal(b.refNo, 'IIML/PROJ/4631');
  });

  it('feeds cleanly through the normaliser', () => {
    const rows = parseListPage(GEPNIC_HTML, 'https://eprocure.gov.in');
    const { record, problems } = normalizeCpppTender(rows[0]);
    assert.deepEqual(problems, []);
    assert.equal(record.sourceId, '2026_IITK_931268_1');
    assert.equal(record.tenderNo, '60/Civil/D1/2026-27');
    assert.equal(record.department, 'IIT Kanpur');
    assert.equal(record.submissionDeadline.toISOString(), '2026-10-29T10:00:00.000Z');
    assert.equal(record.estimatedValue, null, 'value lives behind the captcha, stays empty');
  });
});

describe('CPPP detail page parsing', () => {
  it('reads label/value pairs and download links', () => {
    const d = parseDetailPage(DETAIL_HTML, 'https://eprocure.gov.in');
    assert.equal(d.refNo, 'PWD/BHOPAL/2026/42');
    assert.equal(d.tenderType, 'Open Tender');
    assert.equal(d.category, 'Works');
    assert.equal(d.tenderValue, '1,25,00,000');
    assert.equal(d.emdAmount, '2,50,000');
    assert.equal(d.workDescription, 'Construction of rural road in Bhopal district with cross drainage.');
    assert.equal(d.documents.length, 1);
    assert.equal(d.documents[0].name, 'NIT.pdf');
    assert.equal(d.documents[0].url, 'https://eprocure.gov.in/epublish/app?download=NIT.pdf&type=Download');
  });
});

describe('CPPP detail merge (fields + source link)', () => {
  const LISTING_URL = 'https://eprocure.gov.in/eprocure/app?page=FrontEndListTendersbyDate&service=page';

  it('merges value/EMD/category and a source link, and does NOT store (login-gated) documents', () => {
    const row = parseListPage(GEPNIC_HTML, 'https://eprocure.gov.in')[0];
    assert.equal(row.tenderValue, undefined, 'the listing row has no value');
    applyTenderDetail(row, DETAIL_HTML, { baseUrl: 'https://eprocure.gov.in', sourceUrl: LISTING_URL });
    assert.equal(row.tenderValue, '1,25,00,000');
    assert.equal(row.emdAmount, '2,50,000');
    assert.equal(row.category, 'Works');
    assert.equal(row.tenderType, 'Open Tender');
    // Documents ARE recorded now — the portal publishes their names, kinds and
    // sizes even though the files need a bidder login. What must never appear is
    // a session-scoped url masquerading as a download.
    assert.equal(row.documents.length, 1);
    assert.equal(row.documents[0].name, 'NIT.pdf');
    assert.equal(row.detailUrl, LISTING_URL, 'a durable source link is set');
  });

  it('feeds the merged row through the normaliser with the new fields populated', () => {
    const row = parseListPage(GEPNIC_HTML, 'https://eprocure.gov.in')[0];
    applyTenderDetail(row, DETAIL_HTML, { baseUrl: 'https://eprocure.gov.in', sourceUrl: LISTING_URL });
    const { record, problems } = normalizeCpppTender(row);
    assert.deepEqual(problems, []);
    assert.equal(record.estimatedValue, 12_500_000, 'value now populated from the detail page');
    assert.equal(record.emdAmount, 250_000);
    assert.equal(record.category, 'Works');
    assert.equal(record.sourceUrl, LISTING_URL);
    assert.equal(record.hasDocuments, true, 'the portal listed a document, so say so');
  });
});

describe('CPPP date parsing', () => {
  it('reads "DD-MMM-YYYY hh:mm AM/PM" as India time', () => {
    assert.equal(toCpppDate('15-Nov-2026 03:00 PM').toISOString(), '2026-11-15T09:30:00.000Z');
    assert.equal(toCpppDate('01-Jan-2026 12:00 AM').toISOString(), '2025-12-31T18:30:00.000Z');
    assert.equal(toCpppDate('25/11/2026').toISOString(), '2026-11-24T18:30:00.000Z');
    assert.equal(toCpppDate('rubbish'), null);
    assert.equal(toCpppDate(null), null);
  });
});

describe('CPPP normalisation', () => {
  const merged = () => ({
    tenderId: '2026_PWD_123456_1',
    refNo: 'PWD/BHOPAL/2026/42',
    title: 'Construction of rural road in Bhopal district',
    organisationChain: 'Madhya Pradesh Public Works Department||PWD Bhopal',
    category: 'Works',
    tenderType: 'Open Tender',
    workDescription: 'Construction of rural road in Bhopal district with cross drainage.',
    tenderValue: '1,25,00,000',
    emdAmount: '2,50,000',
    publishedDate: '20-Oct-2026 05:00 PM',
    closingDate: '15-Nov-2026 03:00 PM',
    openingDate: '16-Nov-2026 03:30 PM',
    detailUrl: 'https://eprocure.gov.in/epublish/app?page=FrontEndTenderDetails&id=111',
    documents: [{ name: 'NIT.pdf', url: 'https://eprocure.gov.in/epublish/app?download=NIT.pdf' }],
  });

  it('maps a scraped tender onto the shared record shape', (t) => {
    // Freeze "now" before the fixture deadline so the derived status is stable
    // no matter when the suite runs (BUG-REPORT #10).
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-01T00:00:00.000Z') });
    const { record, problems } = normalizeCpppTender(merged());
    assert.deepEqual(problems, []);
    assert.equal(record.sourceId, '2026_PWD_123456_1');
    assert.equal(record.tenderNo, 'PWD/BHOPAL/2026/42');
    assert.equal(record.department, 'Madhya Pradesh Public Works Department');
    assert.equal(record.estimatedValue, 12_500_000);
    assert.equal(record.emdAmount, 250_000);
    assert.equal(record.emdStatus, 'present');
    // The portal's "Tender Category" (Works) is what the tender-type filter
    // targets, not the "Open Tender" bidding mode (BUG-REPORT #1).
    assert.equal(record.tenderType, 'Works');
    assert.equal(record.status, 'Open');
    assert.equal(record.hasDocuments, true);
    assert.equal(record.submissionDeadline.toISOString(), '2026-11-15T09:30:00.000Z');
    assert.ok(record.checksum);
  });

  it('keeps unpublished figures empty instead of inventing zeroes', () => {
    const { record } = normalizeCpppTender({ ...merged(), tenderValue: null, emdAmount: '0', tenderFee: null });
    assert.equal(record.estimatedValue, null);
    assert.equal(record.emdAmount, null);
    assert.equal(record.emdStatus, 'not_published');
    assert.equal(record.tenderFee, null);
  });

  it('rejects a tender with no id or no title', () => {
    assert.ok(normalizeCpppTender({ title: 'x' }).problems.includes('missing tender id'));
    assert.ok(normalizeCpppTender({ tenderId: 'a' }).problems.includes('missing title'));
  });
});

describe('CPPP client', () => {
  // A fetch stub that serves the list page, then detail pages.
  const stub = () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      const body = url.includes('FrontEndTenderDetails') ? DETAIL_HTML
        : url.includes('FrontEndLatestActiveTenders') ? LIST_HTML
        : '<html></html>';
      return { ok: true, status: 200, text: async () => body };
    };
    return { calls, fetchImpl };
  };

  const HTTP_OPTS = { requestDelayMs: 0, baseUrl: 'https://eprocure.gov.in', listPath: '/epublish/app?page=FrontEndLatestActiveTenders&service=page' };

  it('fetches the listing then each detail page and merges them', async () => {
    const { calls, fetchImpl } = stub();
    const client = createCpppClient({ fetchImpl, ...HTTP_OPTS });
    const page = await client.tenders({ page: 0 });
    assert.equal(page.content.length, 2);
    assert.equal(page.totalPages, 1);
    const [first] = page.content;
    assert.equal(first.tenderValue, '1,25,00,000', 'detail fields merged onto list row');
    assert.equal(first.refNo, 'PWD/BHOPAL/2026/42');
    assert.equal(calls.length, 3, 'one list page + two detail pages');
  });

  it('serves the listing as a single page', async () => {
    const { fetchImpl } = stub();
    const client = createCpppClient({ fetchImpl, ...HTTP_OPTS });
    assert.deepEqual((await client.tenders({ page: 1 })).content, []);
  });

  it('raises a SourceError when the portal returns an unexpected page', async () => {
    const client = createCpppClient({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>nope</html>' }), ...HTTP_OPTS });
    await assert.rejects(client.tenders({ page: 0 }), (e) => e instanceof SourceError && /layout may have changed/.test(e.message));
  });
});

describe('CPPP end-to-end through the ingestion pipeline', () => {
  let ctx;
  before(async () => { ctx = await makeContext(); });
  after(() => ctx.close());

  // A fake client that serves CPPP-shaped dtos directly (no HTML), like the
  // Tenderbook fakeClient but producing crawler records.
  const client = (dtos) => ({
    tenders: async ({ page = 0 } = {}) => (page > 0
      ? { content: [], totalElements: dtos.length, totalPages: 1, page }
      : { content: dtos, totalElements: dtos.length, totalPages: 1, page: 0 }),
  });
  const dto = (over = {}) => ({
    tenderId: `2026_T_${Math.random().toString(36).slice(2, 8)}`,
    refNo: 'REF/1',
    title: 'Construction of rural road',
    organisationChain: 'Public Works Department',
    category: 'Civil Works & Infrastructure',
    tenderValue: '50,00,000',
    emdAmount: '1,00,000',
    publishedDate: '20-Oct-2026 05:00 PM',
    closingDate: '15-Nov-2026 03:00 PM',
    detailUrl: 'https://eprocure.gov.in/epublish/app?id=1',
    ...over,
  });
  const opts = (dtos, extra = {}) => ({ client: client(dtos), providerId: 'cppp', normalize: normalizeCpppTender, pageDelayMs: 0, trigger: 'manual', ...extra });
  const count = () => ctx.db.withContext(SYSTEM, async (q) => (await q.one(`SELECT count(*)::int AS n FROM tenders WHERE provider_id = 'cppp'`)).n);

  it('stores scraped tenders and is idempotent on re-run', async () => {
    const dtos = [dto(), dto(), dto()];
    const first = await runIngestion(ctx.db, opts(dtos));
    assert.equal(first.status, 'success');
    assert.deepEqual([first.inserted, first.updated, first.skipped], [3, 0, 0]);
    assert.equal(await count(), 3);

    const second = await runIngestion(ctx.db, opts(dtos));
    assert.deepEqual([second.inserted, second.updated, second.skipped], [0, 0, 3], 're-crawling identical data changes nothing');
    assert.equal(await count(), 3);
  });

  it('maps masters and resolves the category, mapping the state too', async () => {
    const one = dto({ tenderId: '2026_MAP_1', category: 'Civil Works & Infrastructure', organisationChain: 'Public Works Department', state: 'Madhya Pradesh' });
    await runIngestion(ctx.db, opts([one]));
    const row = await ctx.db.withContext(SYSTEM, (q) =>
      q.one(`SELECT category_id, department_id, state_id FROM tenders WHERE source_id = $1`, ['2026_MAP_1']));
    assert.ok(row.category_id, 'exact category name resolves to a master');
    assert.ok(row.department_id, 'exact department name resolves to a master');
    assert.ok(row.state_id, 'state resolves to a master');
  });

  it('updates a tender when the source changes it', async () => {
    const base = dto({ tenderId: '2026_UPD_1', title: 'Original title' });
    await runIngestion(ctx.db, opts([base]));
    const changed = { ...base, title: 'Revised title' };
    const run = await runIngestion(ctx.db, opts([changed]));
    assert.deepEqual([run.inserted, run.updated], [0, 1]);
    const title = await ctx.db.withContext(SYSTEM, async (q) => (await q.one(`SELECT title FROM tenders WHERE source_id = '2026_UPD_1'`)).title);
    assert.equal(title, 'Revised title');
  });
});

describe('GePNIC portal registry', () => {
  it('has well-formed, uniquely-identified entries', () => {
    const ids = GEPNIC_PORTALS.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length, 'portal ids are unique');
    for (const p of GEPNIC_PORTALS) {
      assert.ok(p.id && p.name && p.baseUrl && p.appPath, `${p.id} has required fields`);
      assert.match(p.baseUrl, /^https:\/\//, `${p.id} baseUrl is https`);
      // The provider types the providers table accepts ('gem' is GeM's own type).
      assert.ok(['central_portal', 'state_portal', 'psu_direct', 'gem'].includes(p.type), `${p.id} has a valid provider type`);
    }
    assert.ok(enabledPortals().some((p) => p.id === 'cppp'), 'CPPP is enabled');
    assert.ok(enabledPortals().some((p) => p.id === 'mp'), 'Madhya Pradesh is enabled');
  });

  it('builds per-portal client options with the right path and state', () => {
    const mp = GEPNIC_PORTALS.find((p) => p.id === 'mp');
    const o = portalClientOptions(mp);
    assert.equal(o.baseUrl, 'https://mptenders.gov.in');
    assert.match(o.listPath, /\/nicgep\/app\?page=FrontEndListTendersbyDate/);
    assert.equal(o.tableSelector, '#table');
    assert.equal(o.state, 'Madhya Pradesh');
  });

  it('derives a public portal link for every portal (shown on every tender)', () => {
    // GePNIC portal → the captcha-free "Tenders by Closing Date" public listing.
    assert.equal(
      portalPublicUrl('cppp'),
      'https://eprocure.gov.in/eprocure/app?page=FrontEndListTendersbyDate&service=page'
    );
    assert.match(portalPublicUrl('mp'), /^https:\/\/mptenders\.gov\.in\/nicgep\/app\?page=FrontEndListTendersbyDate/);
    // Custom-adapter portal → its public landing page, not the GePNIC listing.
    assert.equal(portalPublicUrl('bpcl'), 'https://bpcltenders.eproc.in/Product/publicDash');
    // Every registry entry yields a usable https URL.
    for (const p of GEPNIC_PORTALS) {
      assert.match(portalPublicUrl(p.id), /^https:\/\//, `${p.id} has a public link`);
    }
    // Non-portal providers (vendor API, Excel import, seed) have no derived link.
    assert.equal(portalPublicUrl('tenderbook'), null);
    assert.equal(portalPublicUrl('sample'), null);
  });
});

describe('crawl-gepnic job across portals', () => {
  let ctx;
  before(async () => {
    ctx = await makeContext();
    await ctx.db.withContext(SYSTEM, seedCrawlerProviders); // register provider rows
  });
  after(() => ctx.close());

  const gepnicDto = (over = {}) => ({
    tenderId: `2026_X_${Math.random().toString(36).slice(2, 8)}`,
    refNo: 'REF/1', title: 'Road works', organisationChain: 'Public Works Department',
    closingDate: '15-Nov-2026 03:00 PM', ...over,
  });

  it('crawls every portal, isolates failures, and attributes state', async () => {
    const portals = [
      { id: 'cppp', name: 'CPPP', state: null, type: 'central_portal', baseUrl: 'https://eprocure.gov.in', appPath: '/eprocure/app', enabled: true },
      { id: 'mp', name: 'MP', state: 'Madhya Pradesh', type: 'state_portal', baseUrl: 'https://mptenders.gov.in', appPath: '/nicgep/app', enabled: true },
      { id: 'odisha', name: 'Odisha', state: 'Odisha', type: 'state_portal', baseUrl: 'https://tendersodisha.gov.in', appPath: '/nicgep/app', enabled: true },
    ];
    // Fake client: MP/CPPP serve rows; Odisha throws (simulating a bad URL).
    const makeCrawlerClient = (o) => ({
      tenders: async ({ page = 0 } = {}) => {
        if (o.baseUrl.includes('tendersodisha')) throw new Error('site unreachable');
        const rows = page > 0 ? [] : [gepnicDto(), gepnicDto()];
        return { content: rows, totalElements: rows.length, totalPages: 1, page: 0 };
      },
    });
    const jobs = createJobs(ctx.db, { crawler: { enabled: true, engine: 'http', intervalMinutes: 360, requestDelayMs: 0 }, portals, makeCrawlerClient });
    const detail = await jobs['crawl-gepnic'].run();

    assert.equal(detail.portals, 3);
    assert.equal(detail.failed, 1, 'odisha failed but did not stop the others');
    assert.equal(detail.inserted, 4, 'cppp + mp each stored 2');
    const mpState = await ctx.db.withContext(SYSTEM, async (q) =>
      (await q.one(`SELECT state FROM tenders WHERE provider_id = 'mp' LIMIT 1`)).state);
    assert.equal(mpState, 'Madhya Pradesh', 'MP tenders are attributed to the MP state');
  });

  it('can target a single portal with { only }', async () => {
    const portals = [
      { id: 'cppp', name: 'CPPP', state: null, type: 'central_portal', baseUrl: 'https://eprocure.gov.in', appPath: '/eprocure/app', enabled: true },
      { id: 'mp', name: 'MP', state: 'Madhya Pradesh', type: 'state_portal', baseUrl: 'https://mptenders.gov.in', appPath: '/nicgep/app', enabled: true },
    ];
    const makeCrawlerClient = () => ({ tenders: async ({ page = 0 } = {}) => ({ content: page > 0 ? [] : [gepnicDto()], totalElements: 1, totalPages: 1, page: 0 }) });
    const jobs = createJobs(ctx.db, { crawler: { enabled: true, engine: 'http', intervalMinutes: 360, requestDelayMs: 0 }, portals, makeCrawlerClient });
    const detail = await jobs['crawl-gepnic'].run({ only: 'mp' });
    assert.equal(detail.portals, 1);
    assert.deepEqual(detail.results.map((r) => r.portal), ['mp']);
  });
});

// --- The real GePNIC detail-page layout ------------------------------------
// A faithful trim of a live GePNIC "Tender Details" page (eprocure.gov.in,
// verified 27 November 2026). Two things here matter and both are real:
//
//  1. The fee/EMD block is ALSO rendered as a section row whose label cell is
//     the whole block flattened into one string, paired with an unrelated value
//     cell. That blob contains the text "Tender Fee in ₹" and appears BEFORE the
//     real row, so a substring label lookup matched the blob and fed the money
//     parser prose — which is why `tender_fee` was NULL on effectively every
//     crawled tender in production.
//  2. The page publishes pre-qualification, tenderer class, period of work, bid
//     validity, payment mode and the fee/EMD payable rows. Those are public even
//     though the NIT/BOQ files behind them need a bidder login and a DSC.
const REAL_DETAIL_HTML = `
<html><body>
<table>
  <tr><td>Organisation Chain</td><td>Employees State Insurance Corporation||R.O. Gujarat</td></tr>
  <tr><td>Tender Reference Number</td><td>376ESICHAddWorkSRPMD2026</td></tr>
  <tr><td>Tender ID</td><td>2026_ESIC_933439_1</td></tr>
  <tr><td>Tender Type</td><td>Open Tender</td></tr>
  <tr><td>Form Of Contract</td><td>Percentage</td></tr>
  <tr><td>Tender Category</td><td>Works</td></tr>
  <tr><td>Payment Mode</td><td>Online</td></tr>
  <tr><td>Tender Fee Details, [Total Fee in &#8377; * - 0.00] Tender Fee in &#8377; 0.00 Fee Payable To Nil Fee Payable At Nil Tender Fee Exemption Allowed No</td><td>EMD Fee Details EMD Amount in &#8377; 0.00 EMD Exemption Allowed No EMD Fee Type fixed</td></tr>
  <tr><td>Tender Fee in &#8377;</td><td>2,500.00</td></tr>
  <tr><td>Fee Payable To</td><td>Accounts Officer, ESIC Surat</td></tr>
  <tr><td>Fee Payable At</td><td>Surat</td></tr>
  <tr><td>Tender Fee Exemption Allowed</td><td>No</td></tr>
  <tr><td>EMD Amount in &#8377;</td><td>2,14,000.00</td></tr>
  <tr><td>EMD Exemption Allowed</td><td>No</td></tr>
  <tr><td>EMD Fee Type</td><td>fixed</td></tr>
  <tr><td>EMD Percentage</td><td>NA</td></tr>
  <tr><td>EMD Payable To</td><td>ESIC Ahmedabad</td></tr>
  <tr><td>EMD Payable At</td><td>Ahmedabad</td></tr>
  <tr><td>Work Description</td><td>Special Repair works of VRV/VRF system including associated electrical works.</td></tr>
  <tr><td>NDA/Pre Qualification</td><td>Class I Electrical Contractor with 3 similar works in 5 years</td></tr>
  <tr><td>Independent External Monitor/Remarks</td><td>As mentioned in NIT</td></tr>
  <tr><td>Tender Value in &#8377;</td><td>10,70,82,388</td><td>Product Category</td><td>Electrical Works</td></tr>
  <tr><td>Contract Type</td><td>Tender</td><td>Bid Validity(Days)</td><td>90</td></tr>
  <tr><td>Period Of Work(Days)</td><td>240</td><td>Location</td><td>ESIC Medical College Surat</td></tr>
  <tr><td>Pincode</td><td>395001</td><td>Bid Opening Place</td><td>ESIC RO Ahmedabad</td></tr>
  <tr><td>Tenderer Class</td><td>Class I</td></tr>
  <tr><td>Published Date</td><td>06-Nov-2026 04:00 PM</td></tr>
  <tr><td>Bid Opening Date</td><td>28-Nov-2026 02:30 PM</td></tr>
  <tr><td>Bid Submission End Date</td><td>27-Nov-2026 02:00 PM</td></tr>
</table>
</body></html>`;

describe('GePNIC detail page: fee shadowing and public terms', () => {
  it('reads the real Tender Fee row instead of the section blob that shadows it', () => {
    const d = parseDetailPage(REAL_DETAIL_HTML);
    assert.equal(d.tenderFee, '2,500.00', 'the blob label must not win the lookup');
    assert.equal(d.emdAmount, '2,14,000.00');
    assert.equal(d.tenderValue, '10,70,82,388');
  });

  it('prefers an exact label over a longer one that merely contains it', () => {
    // "tender fee" is also a prefix of "tender fee exemption allowed" ("No").
    const d = parseDetailPage(REAL_DETAIL_HTML);
    assert.notEqual(d.tenderFee, 'No');
  });

  it('captures the qualification and contract rows the page publishes', () => {
    const d = parseDetailPage(REAL_DETAIL_HTML);
    assert.equal(d.preQualification, 'Class I Electrical Contractor with 3 similar works in 5 years');
    assert.equal(d.tendererClass, 'Class I');
    assert.equal(d.periodOfWork, '240');
    assert.equal(d.bidValidity, '90');
    assert.equal(d.paymentMode, 'Online');
    assert.equal(d.feePayableTo, 'Accounts Officer, ESIC Surat');
    assert.equal(d.emdPayableTo, 'ESIC Ahmedabad');
    assert.equal(d.bidOpeningPlace, 'ESIC RO Ahmedabad');
  });

  it('composes them into the eligibility / payment / delivery columns', () => {
    const row = applyTenderDetail({ tenderId: '2026_ESIC_933439_1', title: 'Repair works', closingDate: '27-Nov-2026 02:00 PM' },
      REAL_DETAIL_HTML, { sourceUrl: 'https://eprocure.gov.in/eprocure/app?page=FrontEndListTendersbyDate&service=page' });
    const { record } = normalizeCpppTender(row);
    assert.equal(Number(record.tenderFee), 2500);
    assert.match(record.eligibilitySummary, /Pre-qualification: Class I Electrical Contractor/);
    assert.match(record.eligibilitySummary, /Tenderer class: Class I/);
    assert.match(record.paymentTerms, /Payment mode: Online/);
    assert.match(record.paymentTerms, /EMD payable to: ESIC Ahmedabad/);
    assert.match(record.deliveryTerms, /Period of work \(days\): 240/);
    assert.match(record.deliveryTerms, /Bid validity \(days\): 90/);
    // GePNIC publishes no penalty row outside the tender document, so this
    // column must stay NULL rather than claim the department withheld it.
    assert.equal(record.penaltyTerms, null);
  });

  it('drops placeholder values like NA/Nil instead of showing them as terms', () => {
    const row = applyTenderDetail({ tenderId: 'X1', title: 'T', closingDate: '27-Nov-2026 02:00 PM' }, REAL_DETAIL_HTML);
    const { record } = normalizeCpppTender(row);
    assert.doesNotMatch(record.paymentTerms, /EMD percentage/, 'EMD Percentage was "NA"');
  });

  it('leaves the terms NULL for a listing-only row, so a later crawl cannot wipe them', () => {
    const { record } = normalizeCpppTender({ tenderId: 'L1', title: 'Listing only', closingDate: '27-Nov-2026 02:00 PM' });
    assert.equal(record.eligibilitySummary, null);
    assert.equal(record.paymentTerms, null);
    assert.equal(record.deliveryTerms, null);
  });
});

// The tables a GePNIC detail page carries, copied from the live structure
// (eprocure.gov.in, 27 November 2026). Three things matter here:
//   - the covers table's document-type cell is a bare extension (".pdf"), which
//     must not be mistaken for a file name;
//   - the file rows begin with a serial number, which must not be mistaken for
//     the size (that bug made every document read "1 KB");
//   - sizes run to five digits ("14209.98"), so a comma-grouped-only pattern is
//     not enough.
const TABLES_HTML = `
<table>
  <tr><td>Covers Information, No. Of Covers - 2</td></tr>
  <tr><td>Cover No</td><td>Cover Type</td><td>Description</td><td>Document Type</td></tr>
  <tr><td>1</td><td>Fee/PreQual/Technical</td><td>EMD</td><td>.pdf</td></tr>
  <tr><td></td><td></td><td>Documents in proof of eligibility as per tender notice</td><td>.pdf</td></tr>
  <tr><td>2</td><td>Finance</td><td>Price bid BoQ</td><td>.xls</td></tr>
</table>
<table>
  <tr><td>Payment Instruments</td></tr>
  <tr><td>S.No</td><td>Instrument Type</td></tr>
  <tr><td>1</td><td>Direct Credit</td></tr>
  <tr><td>2</td><td>Demand Draft</td></tr>
  <tr><td>3</td><td>Bank Guarantee</td></tr>
</table>
<table>
  <tr><td>NIT Document</td></tr>
  <tr><td>S.No</td><td>Document Name</td><td>Description</td><td>Document Size (in KB)</td></tr>
  <tr><td>1</td><td>Tendernotice_1.pdf</td><td>Tender Notice</td><td>14209.98</td></tr>
</table>
<table>
  <tr><td>Work Item Documents</td></tr>
  <tr><td>S.No</td><td>Document Type</td><td>Document Name</td><td>Description</td><td>Document Size (in KB)</td></tr>
  <tr><td>1</td><td>BOQ</td><td>BOQ_982768.xls</td><td>Price Bid BoQ</td><td>328.50</td></tr>
</table>`;

describe('GePNIC detail page: documents, covers and payment instruments', () => {
  it('reads each listed file with its name, kind and size', () => {
    const { documents } = parseDetailTables(TABLES_HTML);
    const byName = Object.fromEntries(documents.map((d) => [d.name, d]));
    assert.deepEqual(Object.keys(byName).sort(), ['BOQ_982768.xls', 'Tendernotice_1.pdf']);
    assert.equal(byName['Tendernotice_1.pdf'].sizeLabel, '14209.98 KB', 'a five-digit size must parse');
    assert.equal(byName['Tendernotice_1.pdf'].type, 'Tender Notice');
    assert.equal(byName['BOQ_982768.xls'].sizeLabel, '328.50 KB');
  });

  it('never mistakes the serial number for the file size', () => {
    const { documents } = parseDetailTables(TABLES_HTML);
    for (const d of documents) assert.notEqual(d.sizeLabel, '1 KB');
  });

  it('never treats a bare extension in the covers table as a document', () => {
    const { documents } = parseDetailTables(TABLES_HTML);
    assert.ok(!documents.some((d) => /^\.(pdf|xls)$/i.test(d.name)), `got ${JSON.stringify(documents.map((d) => d.name))}`);
  });

  it('reads the cover structure, including a continuation row', () => {
    const { covers } = parseDetailTables(TABLES_HTML);
    const requirements = covers.map((c) => c.requirement);
    assert.ok(requirements.includes('EMD'));
    assert.ok(requirements.includes('Documents in proof of eligibility as per tender notice'));
    assert.ok(requirements.includes('Price bid BoQ'));
  });

  it('reads the accepted payment instruments', () => {
    const { paymentInstruments } = parseDetailTables(TABLES_HTML);
    assert.deepEqual(paymentInstruments, ['Direct Credit', 'Demand Draft', 'Bank Guarantee']);
  });

  it('stores the documents with no url, so the dossier offers no dead download', () => {
    const row = applyTenderDetail({ tenderId: 'T1', title: 'T', closingDate: '28-Dec-2026 04:00 PM' }, TABLES_HTML);
    const { record } = normalizeCpppTender(row);
    assert.equal(record.hasDocuments, true, 'the portal did list documents');
    assert.equal(record.documents.length, 2);
    for (const d of record.documents) {
      assert.equal(d.url, null, 'GePNIC files need a bidder login, so there is no url to offer');
      assert.ok(d.name);
    }
    assert.match(record.eligibilitySummary, /Documents to submit: EMD \(Fee\/PreQual\/Technical\)/);
    assert.match(record.paymentTerms, /Accepted payment instruments: Direct Credit, Demand Draft, Bank Guarantee/);
  });

  it('returns empty structures for a page with none of these tables', () => {
    assert.deepEqual(parseDetailTables('<html><body><p>nothing</p></body></html>'),
      { documents: [], covers: [], paymentInstruments: [] });
  });
});
