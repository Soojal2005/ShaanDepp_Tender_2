import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createNggepnicClient } from '../src/services/ingestion/sources/cppp/nggepnic.js';
import { seedCrawlerProviders } from '../src/db/seed.js';
import { createJobs } from '../src/jobs/definitions.js';
import { SYSTEM, makeContext } from './helpers.js';

// A tender's detail is opened once. Every later run sees only the listing row,
// which must not erase what the detail reply gave.

const ROW = {
  publishDate: '12-Dec-2026 03:30 PM', closingDate: '18-Jan-2027 05:00 PM', openingDate: '19-Jan-2027 05:00 PM',
  tenderTitle: 'Haematology Analyser', tenderRefNo: '21/TC/LM/2026-27', tenderId: '2026_MPT_9_1',
  orgDept: 'Health Department||Stores', workItemId: 'W9',
};

const DETAIL = {
  tenderOtherInfo: {
    tenderBasicDetails: { tenderCategory: 'Goods', paymentMode: 'Offline' },
    tenderWorkItemDetails: {
      workDescription: 'Supply and installation of a fully automated haematology analyser',
      preQualDetails: 'Please refer tender documents', location: 'Bhopal', preBidMeetingDate: '22-Dec-2026 02:00 PM',
    },
    emdfeeDetails: { emdAmount: '20,000' },
    nitDocuments: [{ documentName: 'Tendernotice_1.pdf', docSize: '120' }],
  },
};

const portals = [{ id: 'mp', name: 'MP', state: 'Madhya Pradesh', type: 'state_portal', baseUrl: 'https://mptenders.gov.in', appPath: '/nicgep/app', enabled: true }];
const crawler = { enabled: true, engine: 'browser', intervalMinutes: 120, requestDelayMs: 0, fetchDetails: true, maxDetails: 5, nggepnic: { enabled: true, maxRunMs: 60000 }, results: { enabled: false } };

describe('a listing-only re-crawl', () => {
  let ctx;
  const listed = { ...ROW };
  let detailCalls = 0;
  before(async () => {
    ctx = await makeContext();
    await ctx.db.withContext(SYSTEM, (q) => seedCrawlerProviders(q));
  });
  after(async () => { await ctx.close(); });

  const fetchImpl = async (url) => {
    const reply = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (String(url).endsWith('get-org-list')) return reply({ dropdownList: [{ id: 0, stringValue: 'Health Department' }] });
    if (String(url).endsWith('tender-info-details')) { detailCalls++; return reply(DETAIL); }
    return reply({ tendersCount: 1, frontEndLatestActiveTendersList: [listed] });
  };
  const crawl = () => createJobs(ctx.db, {
    crawler, portals,
    makeNggepnicClient: (o) => createNggepnicClient({ ...o, requestDelayMs: 0, fetchImpl }),
  })['crawl-gepnic'].run();

  const stored = () => ctx.db.withContext(SYSTEM, async (q) => ({
    tender: await q.one(`SELECT title, description, category, city, prebid_date, emd_amount::float8 AS emd, has_documents,
                                submission_deadline, work_item_id
                           FROM tenders WHERE provider_id = 'mp' AND source_id = '2026_MPT_9_1'`),
    documents: (await q.many(`SELECT d.name FROM tender_documents d JOIN tenders t ON t.id = d.tender_id
                               WHERE t.source_id = '2026_MPT_9_1'`)).map((d) => d.name),
  }));

  it('keeps the detail-page fields and documents, and still applies listing changes', async () => {
    await crawl();
    const first = await stored();
    assert.deepEqual(first.documents, ['Tendernotice_1.pdf']);
    assert.ok(first.tender.prebid_date, 'the pre-bid date came from the detail reply');

    await crawl();
    assert.equal(detailCalls, 1, 'the detail is not fetched again');
    assert.deepEqual(await stored(), first);

    listed.closingDate = '25-Jan-2027 05:00 PM';
    await crawl();
    const extended = await stored();
    assert.equal(new Date(extended.tender.submission_deadline).toISOString(), '2027-01-25T11:30:00.000Z');
    assert.deepEqual(extended.documents, first.documents);
    assert.equal(extended.tender.description, first.tender.description);
    assert.deepEqual(extended.tender.prebid_date, first.tender.prebid_date);
  });
});
