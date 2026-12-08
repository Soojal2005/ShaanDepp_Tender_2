import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { looksLikeCaptcha, looksLikeNextGenShell, parseAocDetail, parseAocListPage } from '../src/services/ingestion/sources/cppp/aoc.js';
import { normalizeCpppAward } from '../src/services/ingestion/sources/cppp/normalize.js';
import { runIngestion } from '../src/services/ingestion/runner.js';
import { seedCrawlerProviders } from '../src/db/seed.js';
import { createJobs } from '../src/jobs/definitions.js';
import { SYSTEM, makeContext } from './helpers.js';

// --- Fixtures: representative GePNIC AOC HTML ------------------------------

// An AOC listing whose table carries the award columns inline.
const AOC_LIST_HTML = `
<html><body>
<table id="table">
  <tr>
    <th>S.No</th><th>e-Published Date</th><th>Bid Opening Date</th>
    <th>Title and Ref.No./Tender ID</th><th>Organisation Chain</th>
    <th>Awarded To</th><th>Contract Value</th><th>Contract Date</th>
  </tr>
  <tr>
    <td>1</td>
    <td>01-Oct-2026 05:00 PM</td>
    <td>20-Oct-2026 03:30 PM</td>
    <td><a href="/eprocure/app?page=FrontEndTenderStatus&amp;service=direct&amp;session=T&amp;component=%24DirectLink">Construction of rural road in Bhopal</a> [PWD/BHOPAL/2026/42][2026_PWD_123456_1]</td>
    <td>Madhya Pradesh Public Works Department||PWD Bhopal</td>
    <td>Apex Infra Pvt Ltd</td>
    <td>1,10,00,000</td>
    <td>25-Nov-2026</td>
  </tr>
  <tr>
    <td>2</td>
    <td>02-Oct-2026 11:00 AM</td>
    <td>21-Oct-2026 11:00 AM</td>
    <td><a href="javascript:void(0)">Supply of medical equipment</a> [HEALTH/2026/9][2026_HEALTH_654321_1]</td>
    <td>Ministry of Health and Family Welfare</td>
    <td>Medtech Suppliers Ltd</td>
    <td>45,00,000</td>
    <td>28-Nov-2026</td>
  </tr>
</table>
</body></html>`;

// An AOC detail page: label/value rows plus a bidders table.
const AOC_DETAIL_HTML = `
<html><body>
<table class="tablebg">
  <tr><td>Organisation Chain</td><td>Madhya Pradesh Public Works Department||PWD Bhopal</td></tr>
  <tr><td>Tender ID</td><td>2026_PWD_123456_1</td></tr>
  <tr><td>Contract Awarded To</td><td>Apex Infra Pvt Ltd</td></tr>
  <tr><td>Contract Value in &#8377;</td><td>1,10,00,000</td></tr>
  <tr><td>Contract Date</td><td>25-Nov-2026</td></tr>
  <tr><td>Work Order No</td><td>WO/2026/987</td></tr>
  <tr><td>Tender Value in &#8377;</td><td>1,25,00,000</td></tr>
</table>
<table class="list_table">
  <tr><th>S.No</th><th>Bidder Name</th><th>Quoted Value</th><th>Rank</th><th>Technical Status</th></tr>
  <tr><td>1</td><td>Apex Infra Pvt Ltd</td><td>1,10,00,000</td><td>L-1</td><td>Qualified</td></tr>
  <tr><td>2</td><td>Gupta Constructions</td><td>1,15,00,000</td><td>L-2</td><td>Qualified</td></tr>
  <tr><td>3</td><td>Cheap Co</td><td>1,00,00,000</td><td></td><td>Not Qualified</td></tr>
</table>
</body></html>`;

const CAPTCHA_HTML = `
<html><body>
<form>
  <p>Please enter the verification code shown in the image.</p>
  <img src="/eprocure/app?page=Captcha&amp;service=image" alt="captcha"/>
  <input type="text" name="captchaText"/>
</form>
</body></html>`;

describe('AOC list page parsing', () => {
  it('reads each awarded tender by header, splitting ref from tender id', () => {
    const rows = parseAocListPage(AOC_LIST_HTML, 'https://eprocure.gov.in');
    assert.equal(rows.length, 2);
    const [first] = rows;
    assert.equal(first.tenderId, '2026_PWD_123456_1');
    assert.equal(first.refNo, 'PWD/BHOPAL/2026/42');
    assert.equal(first.title, 'Construction of rural road in Bhopal');
    assert.equal(first.organisationChain, 'Madhya Pradesh Public Works Department||PWD Bhopal');
    assert.equal(first.awardedTo, 'Apex Infra Pvt Ltd');
    assert.equal(first.contractValue, '1,10,00,000');
    assert.equal(first.awardDate, '25-Nov-2026');
  });

  it('drops session-scoped and javascript detail links', () => {
    const rows = parseAocListPage(AOC_LIST_HTML, 'https://eprocure.gov.in');
    assert.equal(rows[0].detailUrl, null); // service=direct&session=&component=%24
    assert.equal(rows[1].detailUrl, null); // javascript:void(0)
  });

  it('returns nothing when the table is absent', () => {
    assert.deepEqual(parseAocListPage('<html><body><p>maintenance</p></body></html>'), []);
  });
});

describe('AOC detail page parsing', () => {
  it('reads awarded bidder, contract value/date and work order', () => {
    const d = parseAocDetail(AOC_DETAIL_HTML);
    assert.equal(d.awardedTo, 'Apex Infra Pvt Ltd');
    assert.equal(d.contractValue, '1,10,00,000');
    assert.equal(d.contractDate, '25-Nov-2026');
    assert.equal(d.workOrderRef, 'WO/2026/987');
    assert.equal(d.estimatedValue, '1,25,00,000');
  });

  it('reads the bidders table with amount, rank and qualification', () => {
    const { bidders } = parseAocDetail(AOC_DETAIL_HTML);
    assert.equal(bidders.length, 3);
    assert.deepEqual(
      bidders.map((b) => [b.name, b.rank, b.technicallyQualified]),
      [['Apex Infra Pvt Ltd', 1, true], ['Gupta Constructions', 2, true], ['Cheap Co', null, false]],
    );
  });
});

describe('captcha detection', () => {
  it('flags a NIC verification-code screen', () => {
    assert.equal(looksLikeCaptcha(CAPTCHA_HTML), true);
  });
  it('does not flag a normal AOC listing or detail page', () => {
    assert.equal(looksLikeCaptcha(AOC_LIST_HTML), false);
    assert.equal(looksLikeCaptcha(AOC_DETAIL_HTML), false);
  });
});

// A trimmed NextGen GePNIC (Angular SPA) home shell: the real markers the
// browser client keys on, verified live 08 Dec 2026.
const NEXTGEN_SHELL_HTML = `
<html><head><title>eProcurement System Government of India</title></head><body>
<script>
  var warName = "nggepnic_home_service/";
  function gotoPageTop(pageUrl){ window.location.href = '/' + '#' + pageUrl; }
</script>
<button>Results of Tenders</button>
</body></html>`;

describe('NextGen GePNIC detection', () => {
  it('flags the NextGen SPA shell', () => {
    assert.equal(looksLikeNextGenShell(NEXTGEN_SHELL_HTML), true);
  });
  it('does not flag a legacy Tapestry AOC listing/detail or empty input', () => {
    assert.equal(looksLikeNextGenShell(AOC_LIST_HTML), false);
    assert.equal(looksLikeNextGenShell(AOC_DETAIL_HTML), false);
    assert.equal(looksLikeNextGenShell(''), false);
    assert.equal(looksLikeNextGenShell(null), false);
  });
});

describe('normalizeCpppAward', () => {
  it('maps a listing+detail row to the award record, with L1 = awarded bidder', () => {
    const dto = {
      ...parseAocListPage(AOC_LIST_HTML, 'https://eprocure.gov.in')[0],
      ...parseAocDetail(AOC_DETAIL_HTML),
      state: 'Madhya Pradesh',
    };
    const { record, problems } = normalizeCpppAward(dto);
    assert.deepEqual(problems, []);
    assert.equal(record.sourceId, '2026_PWD_123456_1');
    assert.equal(record.tenderRef, 'PWD/BHOPAL/2026/42');
    assert.equal(record.winnerName, 'Apex Infra Pvt Ltd');
    assert.equal(record.awardedValue, 11000000);
    assert.equal(record.l1Amount, 11000000);
    assert.equal(record.l2BidderName, 'Gupta Constructions');
    assert.equal(record.l2Amount, 11500000);
    assert.equal(record.estimatedValue, 12500000);
    assert.equal(record.workOrderRef, 'WO/2026/987');
    assert.equal(record.rateStatus, 'present');
    assert.equal(record.bidderCount, 3);
    assert.equal(record.qualifiedCount, 2);
    assert.equal(record.department, 'Madhya Pradesh Public Works Department');
    assert.ok(record.awardDate instanceof Date);
  });

  it('leaves unpublished figures NULL and still records the award', () => {
    const { record, problems } = normalizeCpppAward({
      tenderId: '2026_X_1', refNo: 'NIT/X', title: 'Works', organisationChain: 'Dept X',
      awardedTo: 'Winner Co', // no value, no bidders table
    });
    assert.deepEqual(problems, []);
    assert.equal(record.winnerName, 'Winner Co');
    assert.equal(record.awardedValue, null);
    assert.equal(record.l1Amount, null);
    assert.equal(record.rateStatus, 'not_published');
    assert.equal(record.bidderCount, null);
    assert.equal(record.awardDate, null);
  });

  it('falls back to the rank-1 bidder when no "awarded to" is given', () => {
    const { record } = normalizeCpppAward({
      tenderId: '2026_Y_1', title: 'Road Y', organisationChain: 'PWD',
      bidders: [
        { name: 'Second Co', amountText: '90,00,000', rank: 2, technicallyQualified: true },
        { name: 'First Co', amountText: '80,00,000', rank: 1, technicallyQualified: true },
      ],
    });
    assert.equal(record.winnerName, 'First Co');
    assert.equal(record.awardedValue, 8000000);
    assert.equal(record.l2BidderName, 'Second Co');
  });
});

// --- End-to-end: the AOC rows flow through the real runner into the DB -----

function fakeAocClient(rows) {
  return {
    results: async ({ page = 0 } = {}) =>
      (page > 0
        ? { content: [], totalElements: rows.length, totalPages: 1, page }
        : { content: rows, totalElements: rows.length, totalPages: 1, page: 0 }),
    report: () => ({ aoc: { rows: rows.length, captcha: false } }),
  };
}

const sampleRows = () => [{
  tenderId: '2026_PWD_123456_1', refNo: 'PWD/BHOPAL/2026/42', title: 'Construction of rural road in Bhopal',
  organisationChain: 'Madhya Pradesh Public Works Department||PWD Bhopal', state: 'Madhya Pradesh',
  awardedTo: 'Apex Infra Pvt Ltd', contractValue: '1,10,00,000', awardDate: '25-Nov-2026', workOrderRef: 'WO/2026/987',
  bidders: [
    { name: 'Apex Infra Pvt Ltd', amountText: '1,10,00,000', rank: 1, technicallyQualified: true },
    { name: 'Gupta Constructions', amountText: '1,15,00,000', rank: 2, technicallyQualified: true },
  ],
}];

describe('AOC results ingestion (runner + store)', () => {
  let ctx;
  before(async () => {
    ctx = await makeContext();
    await ctx.db.withContext(SYSTEM, (q) => seedCrawlerProviders(q));
  });
  after(async () => { await ctx.close(); });

  it('writes a historical_award and its bidders, then dedups on re-run', async () => {
    const client = fakeAocClient(sampleRows());
    const normalize = (dto) => normalizeCpppAward({ state: 'Madhya Pradesh', ...dto });

    const first = await runIngestion(ctx.db, { providerId: 'cppp', kind: 'results', trigger: 'manual', client, normalize });
    assert.equal(first.inserted, 1);
    assert.notEqual(first.status, 'failed');

    const row = await ctx.db.withContext(SYSTEM, (q) =>
      q.one(`SELECT winner_name, awarded_value, l2_bidder_name, work_order_ref, bidder_count FROM historical_awards WHERE provider = 'cppp' AND source_id = '2026_PWD_123456_1'`));
    assert.equal(row.winner_name, 'Apex Infra Pvt Ltd');
    assert.equal(Number(row.awarded_value), 11000000);
    assert.equal(row.l2_bidder_name, 'Gupta Constructions');
    assert.equal(row.work_order_ref, 'WO/2026/987');

    const bidders = await ctx.db.withContext(SYSTEM, (q) =>
      q.many(`SELECT count(*)::int AS n FROM award_bidders b JOIN historical_awards a ON a.id = b.award_id WHERE a.provider = 'cppp'`));
    assert.equal(bidders[0].n, 2);

    // Re-running the identical payload changes nothing.
    const again = await runIngestion(ctx.db, { providerId: 'cppp', kind: 'results', trigger: 'manual', client: fakeAocClient(sampleRows()), normalize });
    assert.equal(again.inserted, 0);
    assert.equal(again.skipped, 1);
  });
});

describe('crawl-gepnic-results job wiring', () => {
  let ctx;
  before(async () => {
    ctx = await makeContext();
    await ctx.db.withContext(SYSTEM, (q) => seedCrawlerProviders(q));
  });
  after(async () => { await ctx.close(); });

  const portals = [{ id: 'cppp', name: 'CPPP', type: 'central_portal', baseUrl: 'https://eprocure.gov.in', appPath: '/eprocure/app', state: null }];

  it('is disabled unless both the crawler and the results flag are on', () => {
    const mk = (results, enabled = true) => createJobs(ctx.db, { crawler: { enabled, results }, portals })['crawl-gepnic-results'];
    assert.equal(mk({ enabled: false }).enabled, false);
    assert.equal(mk({ enabled: true }, false).enabled, false);
    assert.equal(mk({ enabled: true }).enabled, true);
  });

  it('runs the AOC crawl across GePNIC portals and stores the awards', async () => {
    const jobs = createJobs(ctx.db, {
      crawler: { enabled: true, requestDelayMs: 0, results: { enabled: true, intervalMinutes: 720, maxPages: 20, fetchDetails: false, maxDetails: 0 } },
      portals,
      makeCrawlerClient: () => fakeAocClient(sampleRows()),
    });
    const detail = await jobs['crawl-gepnic-results'].run();
    assert.equal(detail.portals, 1);
    assert.equal(detail.failed, 0);
    assert.equal(detail.inserted, 1);

    const n = await ctx.db.withContext(SYSTEM, (q) =>
      q.one(`SELECT count(*)::int AS n FROM historical_awards WHERE provider = 'cppp'`));
    assert.equal(n.n, 1);
  });
});
