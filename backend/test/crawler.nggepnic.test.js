import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createNggepnicClient, mapAoc, mapDetail, mapListRow } from '../src/services/ingestion/sources/cppp/nggepnic.js';
import { normalizeCpppAward, normalizeCpppTender } from '../src/services/ingestion/sources/cppp/normalize.js';
import { seedCrawlerProviders } from '../src/db/seed.js';
import { createJobs } from '../src/jobs/definitions.js';
import { SYSTEM, makeContext } from './helpers.js';

// Shapes below are trimmed from live replies of eprocure.gov.in (14 Dec 2026) and
// from the portal's own page code (the AOC page reads bidsAocList as ONE object
// and bidsList as the awarded bidders).

const ROW = {
  serialNumber: 0, publishDate: '12-Dec-2026 03:30 PM', closingDate: '18-Jan-2027 05:00 PM', openingDate: '19-Jan-2027 05:00 PM',
  tenderTitle: 'Procurement of Fully Automated Haematology Analyser', tenderRefNo: '21/TC/MandE/LM/2026-27/St',
  tenderId: '2026_AIMSD_937586_1', orgDept: 'All India Institute of Medical Science-New Delhi||Store JPNATC',
  tenderBasicId: 'El2xWj13fWCxMZebg-Mzgg', workItemId: '_Jz0L_W-cBm13ljUAJpJVA',
};

const DETAIL = {
  tenderDetails: { tenderId: ROW.tenderId },
  tenderOtherInfo: {
    tenderBasicDetails: { tenderType: 'Global Tenders', tenderCategory: 'Goods', paymentMode: 'Offline', formOfContract: 'Buy', noOfCovers: 2, isAllowWithdrawl: 'Yes' },
    tenderWorkItemDetails: {
      workDescription: 'Fully Automated Haematology Analyser', preQualDetails: 'Please refer Tender documents', tenderValue: 'NA',
      location: 'JPNATC, AIIMS New Delhi-29', periodOfWork: 'NA', bidValidity: 270, tenderClass: 'Not Applicable', preBidMeetingDate: '22-Dec-2026 02:00 PM',
    },
    tenderFeeDetails: { tenderFee: '0.00', feePayableTo: 'Nil', exemptionAllowed: 'No' },
    emdfeeDetails: { emdAmount: '20,000', emdFeeType: 'fixed', emdPercentage: 'NA' },
    tenderCriticalDates: { docSaleStartDate: '12-Dec-2026 03:30 PM', bidSubStartDate: '05-Jan-2027 05:00 PM' },
    offlinePayments: [{ id: 1, paymentInstrument: 'Demand Draft' }],
    nitDocuments: [{ id: 1, documentName: 'Tendernotice_1.pdf', docSize: '120' }],
    workItemDocuments: [{ id: 1, documentType: 'BOQ', documentName: 'BOQ_985225.xls' }],
  },
};

const AOC_AWARDED = {
  tenderDetails: { tenderId: ROW.tenderId, tenderRefNo: ROW.tenderRefNo, tenderTitle: ROW.tenderTitle, orgChain: ROW.orgDept },
  bidsAocList: { contractDate: '05-Feb-2027', currencyName: 'INR', contractValue: '1,10,00,000', letterOfAward: 'LOA/2027/14' },
  bidsList: [{ bidNumber: 'B1', tendererName: 'Apex Infra Pvt Ltd', currencyName: 'INR', contractValue: '1,10,00,000' }],
};
const AOC_PENDING = { tenderDetails: { tenderId: ROW.tenderId }, bidsAocList: {}, bidsList: null };

/** A fake portal: handlers keyed by service path; returning 500 mimics "unknown id". */
function fakePortal(handlers, calls = []) {
  return async (url, init) => {
    const path = new URL(url).pathname.replace('/nggepnic_home_service', '');
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ path, body });
    const handler = handlers[path];
    if (!handler) return new Response('<html>Not Found</html>', { status: 404 });
    const out = await handler(body);
    if (out === 500) return new Response('{"error":"Failed"}', { status: 500 });
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}
const fast = { requestDelayMs: 0, retryDelayMs: 0, sleep: async () => {}, userAgent: 'test-agent' };
const orgList = (...names) => ({ dropdownList: names.map((stringValue, id) => ({ id, stringValue })) });

describe('nggepnic client: listing', () => {
  it('knows whether a portal serves the NextGen service', async () => {
    const yes = createNggepnicClient({ baseUrl: 'https://p.test', ...fast, fetchImpl: fakePortal({ '/activesearch/get-org-list': () => orgList('A') }) });
    const no = createNggepnicClient({ baseUrl: 'https://p.test', ...fast, fetchImpl: fakePortal({}) });
    assert.equal(await yes.supported(), true);
    assert.equal(await no.supported(), false, 'a 404 HTML page is not the JSON service');
  });

  it('maps a row to the DTO the normalizer reads, including publishedDate and workItemId', async () => {
    const dto = mapListRow(ROW, { state: 'Delhi' });
    assert.equal(dto.tenderId, '2026_AIMSD_937586_1');
    assert.equal(dto.publishedDate, '12-Dec-2026 03:30 PM');
    assert.equal(dto.workItemId, '_Jz0L_W-cBm13ljUAJpJVA');
    const { record, problems } = normalizeCpppTender(dto);
    assert.deepEqual(problems, []);
    assert.equal(record.sourceId, '2026_AIMSD_937586_1');
    assert.equal(record.workItemId, '_Jz0L_W-cBm13ljUAJpJVA');
    assert.equal(record.department, 'All India Institute of Medical Science-New Delhi');
    assert.equal(record.submissionDeadline.toISOString(), '2027-01-18T11:30:00.000Z', '05:00 PM IST');
    assert.ok(record.publishDate, 'publish date survives (the normalizer reads publishedDate)');
  });

  it('uses only page sizes the portal accepts, and asks for the count on the first request only', async () => {
    const calls = [];
    const many = Array.from({ length: 120 }, (_, i) => ({ ...ROW, tenderId: `T${i}`, workItemId: `W${i}` }));
    const fetchImpl = fakePortal({
      '/activesearch/get-org-list': () => orgList('Big Org'),
      '/home/front-end-latest-active-tenders-orgwise': (b) => ({ tendersCount: 120, frontEndLatestActiveTendersList: many.slice(b.offset, b.offset + b.limit) }),
    }, calls);
    const c = createNggepnicClient({ baseUrl: 'https://p.test', ...fast, fetchImpl });
    const all = [];
    for (let guard = 0; guard < 10; guard++) {
      const { content } = await c.tenders({ size: 100 });
      all.push(...content);
      if (content.length < 100) break;
    }
    assert.equal(all.length, 120);
    assert.equal(new Set(all.map((d) => d.tenderId)).size, 120, 'no tender is read twice');
    const listing = calls.filter((x) => x.path.endsWith('orgwise')).map((x) => x.body);
    assert.deepEqual(listing.map((b) => b.offset), [0, 50, 100]);
    assert.deepEqual(listing.map((b) => b.isCountRequest), [true, false, false]);
    assert.ok(listing.every((b) => [10, 20, 50].includes(b.limit)), 'the portal rejects any other page size');
  });

  it('skips an organisation the portal refuses, and gives up on a dead portal', async () => {
    const fetchImpl = fakePortal({
      '/activesearch/get-org-list': () => orgList('Bad', 'Good'),
      '/home/front-end-latest-active-tenders-orgwise': (b) => (b.org === 'Bad' ? 500 : { tendersCount: 1, frontEndLatestActiveTendersList: [ROW] }),
    });
    const c = createNggepnicClient({ baseUrl: 'https://p.test', ...fast, fetchImpl });
    const { content } = await c.tenders({ size: 100 });
    assert.equal(content.length, 1);
    assert.equal(c.report().orgErrors, 1);

    let n = 0;
    const dead = createNggepnicClient({
      baseUrl: 'https://p.test', ...fast,
      fetchImpl: async (url) => {
        if (String(url).endsWith('get-org-list')) return new Response(JSON.stringify(orgList('1', '2', '3', '4', '5', '6')), { status: 200 });
        n++; throw new Error('connection reset');
      },
    });
    await assert.rejects(() => dead.tenders({ size: 100 }), /connection reset/);
    assert.ok(n <= 5 * 3, 'stops after 5 consecutive failing organisations instead of hammering the portal');
  });

  it('stops at its time budget', async () => {
    let t = 0;
    const fetchImpl = fakePortal({
      '/activesearch/get-org-list': () => orgList('A', 'B', 'C'),
      '/home/front-end-latest-active-tenders-orgwise': () => ({ tendersCount: 1, frontEndLatestActiveTendersList: [ROW] }),
    });
    const c = createNggepnicClient({ baseUrl: 'https://p.test', ...fast, fetchImpl, maxRunMs: 1000, now: () => (t += 600) });
    await c.tenders({ size: 100 });
    assert.equal(c.report().stoppedBy, 'time budget');
  });
});

describe('nggepnic client: tender detail', () => {
  it('reads money, type and terms from the detail reply; "NA" stays null', () => {
    const d = mapDetail(DETAIL);
    assert.equal(d.category, 'Goods');
    assert.equal(d.emdAmount, '20,000');
    assert.equal(d.tenderValue, null, '"NA" is not a value');
    assert.equal(d.bidValidity, '270');
    assert.deepEqual(d.documents.map((x) => x.name), ['Tendernotice_1.pdf', 'BOQ_985225.xls']);
    assert.ok(d.documents.every((x) => x.url === null), 'file downloads are not public');
    const { record } = normalizeCpppTender({ ...mapListRow(ROW), ...d });
    assert.equal(record.emdAmount, 20000);
    assert.equal(record.estimatedValue, null, 'an unpublished value is never defaulted');
    assert.equal(record.tenderFee, 0);
    assert.equal(record.tenderType, 'Goods');
    assert.match(record.paymentTerms, /EMD type: fixed/);
  });

  it('opens details only for tenders not already detailed, up to the cap', async () => {
    const calls = [];
    const rows = [1, 2, 3, 4].map((i) => ({ ...ROW, tenderId: `T${i}`, workItemId: `W${i}` }));
    const fetchImpl = fakePortal({
      '/activesearch/get-org-list': () => orgList('A'),
      '/home/front-end-latest-active-tenders-orgwise': () => ({ tendersCount: 4, frontEndLatestActiveTendersList: rows }),
      '/home/tender-info-details': () => DETAIL,
    }, calls);
    const c = createNggepnicClient({
      baseUrl: 'https://p.test', ...fast, fetchImpl, fetchDetails: true, maxDetails: 2, knownSourceIds: new Set(['T1']),
    });
    const { content } = await c.tenders({ size: 100 });
    assert.equal(content.length, 4);
    assert.deepEqual(calls.filter((x) => x.path.endsWith('tender-info-details')).map((x) => x.body.workItemId), ['W2', 'W3']);
    assert.equal(content[1].emdAmount, '20,000');
    assert.equal(content[3].emdAmount, undefined, 'over the cap: listing-only, picked up on a later run');
  });
});

describe('nggepnic client: awards (AOC)', () => {
  it('turns an awarded reply into a stored-shape award', () => {
    const dto = mapAoc(AOC_AWARDED, { state: 'Delhi', sourcePortal: 'https://eprocure.gov.in', workItemId: 'W1' });
    const { record, problems } = normalizeCpppAward(dto);
    assert.deepEqual(problems, []);
    assert.equal(record.sourceId, '2026_AIMSD_937586_1');
    assert.equal(record.winnerName, 'Apex Infra Pvt Ltd');
    assert.equal(record.awardedValue, 11000000);
    assert.equal(record.workOrderRef, 'LOA/2027/14');
    assert.equal(record.bidders.length, 1);
    assert.equal(record.bidders[0].isL1, true);
    assert.equal(record.awardDate.toISOString().slice(0, 10), '2027-02-04', '05-Feb-2027 00:00 IST');
  });

  it('returns null for a tender with no award yet', () => {
    assert.equal(mapAoc(AOC_PENDING), null);
    assert.equal(mapAoc(null), null);
  });

  it('never stores a foreign-currency amount as rupees, and never invents an L1 among several awardees', () => {
    const usd = mapAoc({ ...AOC_AWARDED, bidsAocList: { ...AOC_AWARDED.bidsAocList, currencyName: 'USD' }, bidsList: [{ tendererName: 'Acme', currencyName: 'USD', contractValue: '5,000' }] });
    const a = normalizeCpppAward(usd).record;
    assert.equal(a.awardedValue, null);
    assert.equal(a.l1Amount, null);

    const split = mapAoc({ ...AOC_AWARDED, bidsList: [{ tendererName: 'A Ltd', contractValue: '400' }, { tendererName: 'B Ltd', contractValue: '600' }] });
    const s = normalizeCpppAward(split).record;
    assert.equal(s.winnerName, 'A Ltd; B Ltd');
    assert.equal(s.bidders.filter((b) => b.isL1).length, 0);
  });

  it('asks each id once, keeps only real awards, and reports every id it asked about', async () => {
    const fetchImpl = fakePortal({
      '/home/get-aoc-summary': (b) => (b.workItemId === 'AWARDED' ? AOC_AWARDED : b.workItemId === 'GONE' ? 500 : AOC_PENDING),
    });
    const c = createNggepnicClient({ baseUrl: 'https://p.test', ...fast, fetchImpl, workItemIds: ['AWARDED', 'PENDING', 'GONE', 'X4'], maxAocFetches: 3 });
    const { content } = await c.results({ page: 0 });
    assert.equal(content.length, 1);
    assert.deepEqual(c.checkedWorkItemIds(), ['AWARDED', 'PENDING', 'GONE'], 'capped at maxAocFetches; unawarded ids are still marked as asked');
    assert.deepEqual((await c.results({ page: 1 })).content, []);
  });
});

describe('crawl jobs use the NextGen engine', () => {
  let ctx;
  before(async () => {
    ctx = await makeContext();
    await ctx.db.withContext(SYSTEM, (q) => seedCrawlerProviders(q));
  });
  after(async () => { await ctx.close(); });

  const portals = [{ id: 'mp', name: 'MP', state: 'Madhya Pradesh', type: 'state_portal', baseUrl: 'https://mptenders.gov.in', appPath: '/nicgep/app', enabled: true }];
  const crawler = { enabled: true, engine: 'browser', intervalMinutes: 120, requestDelayMs: 0, fetchDetails: false, maxDetails: 0, nggepnic: { enabled: true, maxRunMs: 60000 }, results: { enabled: true, intervalMinutes: 720, maxDetails: 5 } };
  const closedRow = { ...ROW, tenderId: '2026_MPT_1_1', workItemId: 'WCLOSED', closingDate: '15-Nov-2026 03:00 PM' };

  it('stores tenders from the JSON engine with their workItemId, and falls back when the portal does not serve it', async () => {
    const fakeNgg = (served) => () => ({
      supported: async () => served,
      tenders: async ({ page = 0 } = {}) => ({ content: page > 0 ? [] : [mapListRow(closedRow)], totalElements: 1, totalPages: 0, page }),
      corrigenda: () => [],
    });
    const browserCalls = [];
    const makeCrawlerClient = () => { browserCalls.push(1); return { tenders: async () => ({ content: [], totalElements: 0, totalPages: 1, page: 0 }) }; };

    const on = createJobs(ctx.db, { crawler, portals, makeNggepnicClient: fakeNgg(true), makeCrawlerClient });
    const detail = await on['crawl-gepnic'].run();
    assert.equal(detail.results[0].engine, 'nggepnic');
    assert.equal(detail.inserted, 1);
    assert.equal(browserCalls.length, 0, 'the browser engine is not touched when the JSON engine serves the portal');
    const row = await ctx.db.withContext(SYSTEM, (q) => q.one(`SELECT work_item_id FROM tenders WHERE provider_id = 'mp' AND source_id = '2026_MPT_1_1'`));
    assert.equal(row.work_item_id, 'WCLOSED');

    const off = createJobs(ctx.db, { crawler, portals, makeNggepnicClient: fakeNgg(false), makeCrawlerClient });
    const fallback = await off['crawl-gepnic'].run();
    assert.equal(fallback.results[0].engine, 'browser');
    assert.equal(browserCalls.length, 1);
  });

  it('asks for the award of a closed tender once, records the check, and does not re-ask it straight away', async () => {
    let asked = 0;
    const makeNggepnicClient = (o) => {
      const checked = [];
      return {
        results: async ({ page = 0 } = {}) => {
          if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };
          asked += o.workItemIds.length;
          checked.push(...o.workItemIds);
          return { content: o.workItemIds.map((w) => mapAoc(AOC_AWARDED, { state: o.state, sourcePortal: o.baseUrl, workItemId: w })), totalElements: 1, totalPages: 1, page: 0 };
        },
        checkedWorkItemIds: () => checked,
      };
    };
    const jobs = createJobs(ctx.db, { crawler, portals, makeNggepnicClient });
    const first = await jobs['crawl-gepnic-results'].run();
    assert.equal(first.inserted, 1);
    assert.equal(asked, 1);

    const award = await ctx.db.withContext(SYSTEM, (q) => q.one(`SELECT winner_name, awarded_value::float8 AS v, state FROM historical_awards WHERE provider = 'mp'`));
    assert.equal(award.winner_name, 'Apex Infra Pvt Ltd');
    assert.equal(award.v, 11000000);
    assert.equal(award.state, 'Madhya Pradesh');
    const t = await ctx.db.withContext(SYSTEM, (q) => q.one(`SELECT aoc_checked_at FROM tenders WHERE provider_id = 'mp' AND work_item_id = 'WCLOSED'`));
    assert.ok(t.aoc_checked_at, 'the check is recorded');

    await jobs['crawl-gepnic-results'].run();
    assert.equal(asked, 1, 'an awarded tender, and one just checked, are not asked again');
  });

  it('does not re-ask a tender that is still unawarded until the recheck window passes', async () => {
    await ctx.db.withContext(SYSTEM, async (q) => {
      await q.query(`DELETE FROM historical_awards WHERE provider = 'mp'`);
      await q.query(`UPDATE tenders SET aoc_checked_at = now() - interval '1 day' WHERE provider_id = 'mp' AND work_item_id = 'WCLOSED'`);
    });
    let asked = 0;
    const makeNggepnicClient = (o) => ({
      results: async () => { asked += o.workItemIds.length; return { content: [], totalElements: 0, totalPages: 1, page: 0 }; },
      checkedWorkItemIds: () => o.workItemIds,
    });
    const jobs = createJobs(ctx.db, { crawler, portals, makeNggepnicClient, makeCrawlerClient: () => ({}) });
    await jobs['crawl-gepnic-results'].run();
    assert.equal(asked, 0, 'checked 1 day ago: inside the 4-day window');

    await ctx.db.withContext(SYSTEM, (q) => q.query(`UPDATE tenders SET aoc_checked_at = now() - interval '5 days' WHERE provider_id = 'mp'`));
    await jobs['crawl-gepnic-results'].run();
    assert.equal(asked, 1, 'checked 5 days ago: due again');
  });
});
