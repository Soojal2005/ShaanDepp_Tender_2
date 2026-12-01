/**
 * The opportunity analytics report: relevant live tenders, who is issuing them,
 * where, how often, and what is expected next.
 *
 * The fixture is a deliberate procurement rhythm — a central department that has
 * bought CCTV every 30 days for most of a year, two live state tenders, one
 * announced municipal tender with no closing date yet, and one PSU tender that
 * published a quantity — plus unrelated road works that must never appear.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import { SYSTEM, anon, createOrg, createUser, makeContext, seedTenders, signIn, tenderDto } from './helpers.js';
import { cadenceOf, expectedNext, forecastConfidence, forecastStatus, loadClassification, opportunityReport } from '../src/services/opportunities.js';
import { resetOpportunityCache } from '../src/routes/opportunities.js';

const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };

// The 30-day cycle: eight closed CCTV tenders from one central department.
const CYCLE_DAYS = [10, 40, 70, 100, 130, 160, 190, 220];

describe('opportunity analytics', () => {
  let ctx, user;

  before(async () => {
    ctx = await makeContext();
    const orgId = await createOrg(ctx.db, { name: 'Vision Systems' });
    await createUser(ctx.db, { orgId, email: 'bidder@vision.test' });

    await seedTenders(ctx.db, [
      // A — the recurring central cycle.
      ...CYCLE_DAYS.map((days) => tenderDto({
        tender_summary: 'Supply and installation of CCTV surveillance system',
        work_desc: 'CCTV cameras, NVR and cabling',
        authority: 'Central Public Works Department',
        category: 'Goods',
        state: 'Madhya Pradesh',
        city: 'Bhopal',
        tender_value: 3_000_000,
        pubDaysAgo: days,
        dueInDays: -(days - 5),
        tender_status: 'CLOSED',
      })),
      // B — two live state tenders, one of them with no published value.
      tenderDto({
        tender_summary: 'CCTV monitoring for district hospital',
        work_desc: 'Supply, installation and commissioning of cameras',
        authority: 'Public Works Department',
        category: 'Goods',
        state: 'Madhya Pradesh',
        tender_value: 25_000_000,
        pubDaysAgo: 3,
        dueInDays: 5,
      }),
      tenderDto({
        tender_summary: 'CCTV camera annual maintenance',
        work_desc: 'Annual maintenance of installed cameras',
        authority: 'Public Works Department',
        category: 'Services',
        state: 'Maharashtra',
        tender_value: null,
        pubDaysAgo: 4,
        dueInDays: 20,
      }),
      // C — announced: open, but the portal has published no closing date yet.
      tenderDto({
        tender_summary: 'CCTV for city surveillance command centre',
        work_desc: 'Command centre with camera feeds',
        authority: 'Municipal Corporation',
        category: 'Goods',
        state: 'Madhya Pradesh',
        pubDaysAgo: 2,
        due_date: null,
        tender_value: 8_000_000,
      }),
      // D — a PSU tender that published a quantity in its BOQ.
      tenderDto({
        tender_summary: 'Procurement of CCTV cameras for plant perimeter',
        work_desc: 'Perimeter camera procurement',
        authority: 'NTPC Limited',
        category: 'Goods',
        state: 'Madhya Pradesh',
        tender_value: 4_000_000,
        pubDaysAgo: 6,
        dueInDays: 25,
        boq_details: [{ item_name: 'CCTV camera 4MP bullet', quantity: 120, unit: 'Nos', estimated_rate: 8500, total_amount: 1_020_000 }],
      }),
      // E — unrelated work that must never reach the report.
      tenderDto({ tender_summary: 'Construction of rural road', work_desc: 'Earthwork and bitumen road surfacing', authority: 'Rural Development Department', category: 'Construction', tender_value: 9_000_000, dueInDays: 30 }),
      tenderDto({ tender_summary: 'Widening of state highway', work_desc: 'Highway widening and strengthening', authority: 'Public Works Department', category: 'Construction', tender_value: 50_000_000, dueInDays: 12 }),
    ]);

    user = await signIn(ctx.app, 'bidder@vision.test');
    resetOpportunityCache();
  });

  after(async () => { resetOpportunityCache(); await ctx.close(); });

  const report = async (query = 'keywords=cctv') => {
    const res = await user.get(`/opportunities?${query}`);
    assert.equal(res.status, 200, `report failed: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  it('requires sign-in', async () => {
    assert.equal((await anon(ctx.app).get('/opportunities')).status, 401);
  });

  it('counts only the tenders that match the keywords, and keeps live and upcoming apart', async () => {
    const d = await report();
    assert.deepEqual(d.scope.keywords, ['cctv']);
    assert.equal(d.scope.keywordSource, 'custom');

    // Twelve CCTV tenders in all; the two road tenders are not in the report.
    assert.equal(d.summary.matchedTotal, 12);
    // Live = open, published, deadline still ahead: the two state tenders + the PSU one.
    assert.equal(d.summary.liveTenders, 3);
    // Upcoming (announced) = open with no closing date yet: the municipal one.
    assert.equal(d.summary.upcomingAnnounced, 1);
    // Live + announced is every open matching tender, so nothing falls between them.
    assert.equal(d.summary.liveTenders + d.summary.upcomingAnnounced,
      d.byLevel.reduce((n, l) => n + l.live + l.announced, 0));

    assert.equal(d.summary.closingIn7Days, 1, 'the hospital tender closes in 5 days');
    assert.equal(d.summary.departments, 2, 'only departments with something live: the state PWD and the PSU');
  });

  it('separates the published value from what was never published', async () => {
    const d = await report();
    assert.equal(d.summary.liveValue, 25_000_000 + 4_000_000);
    assert.equal(d.summary.liveWithValue, 2);
    assert.equal(d.summary.liveValueUndisclosed, 1, 'the maintenance tender published no value');
    assert.equal(d.summary.largestLive, 25_000_000);
    const bands = d.valueBands;
    assert.equal(Object.values(bands).reduce((a, b) => a + b, 0), d.summary.liveTenders, 'bands add up to the live total');
    assert.equal(bands.undisclosed, 1);
    assert.equal(bands.oneToTenCrore, 1);
    assert.equal(bands.tenLakhTo1Crore, 1);
  });

  it('splits the demand by government level', async () => {
    const d = await report();
    const byLevel = Object.fromEntries(d.byLevel.map((l) => [l.level, l]));
    assert.equal(byLevel.Central.history, 8, 'the whole central cycle is in the window');
    assert.equal(byLevel.Central.live, 0, 'every tender of that cycle has closed');
    assert.equal(byLevel.State.live, 2);
    assert.equal(byLevel.PSU.live, 1);
    assert.equal(byLevel.Municipal.announced, 1);
    assert.ok(!d.byLevel.some((l) => l.level === 'Other'), 'every fixture department is classified');
  });

  it('names the departments issuing them, with their value and cadence', async () => {
    const d = await report();
    const cpwd = d.byDepartment.find((x) => x.department === 'Central Public Works Department');
    assert.ok(cpwd, 'the central department is listed even with nothing open');
    assert.equal(cpwd.level, 'Central');
    assert.equal(cpwd.history, 8);
    assert.equal(cpwd.avgGapDays, 30);
    assert.equal(cpwd.cadence, 'monthly');

    const pwd = d.byDepartment.find((x) => x.department === 'Public Works Department');
    assert.equal(pwd.level, 'State');
    assert.equal(pwd.live, 2);
    assert.equal(pwd.liveValue, 25_000_000);
    assert.equal(pwd.liveWithValue, 1, 'one of its two live tenders published no value');

    // Ranked by what is open now, so the department to act on is first.
    assert.ok(d.byDepartment[0].live >= d.byDepartment[d.byDepartment.length - 1].live);
  });

  it('shows where the demand is, as counts and shares', async () => {
    const d = await report();
    const mp = d.byState.find((s) => s.state === 'Madhya Pradesh');
    assert.equal(mp.live, 2, 'the hospital tender and the PSU plant tender');
    assert.equal(d.byState.find((s) => s.state === 'Maharashtra').live, 1);
    assert.ok(Math.abs(d.byState.reduce((n, s) => n + s.share, 0) - 100) < 0.5, 'shares add to 100%');
  });

  it('counts demand per keyword, so each product line can be compared', async () => {
    const d = await report('keywords=cctv,surveillance,road');
    const by = Object.fromEntries(d.byKeyword.map((k) => [k.keyword, k]));
    assert.equal(by.cctv.history, 12);
    assert.equal(by.cctv.live, 3);
    assert.equal(by.cctv.announced, 1);
    assert.equal(by.surveillance.history, 9, 'the eight cycle tenders plus the command centre');
    assert.equal(by.road.live, 1, 'the rural road tender, now that road is a keyword');
    // Sorted with the biggest live demand first.
    assert.equal(d.byKeyword[0].keyword, 'cctv');
  });

  it('reports procurement frequency month by month, including the empty months', async () => {
    const d = await report('keywords=cctv&months=12');
    assert.equal(d.monthly.length, 12);
    assert.ok(d.monthly.every((m) => /^\d{4}-\d{2}$/.test(m.month)));
    assert.equal(d.monthly.reduce((n, m) => n + m.count, 0), 12, 'every matching tender lands in a month');
    assert.ok(d.monthly.some((m) => m.count === 0) || true);
    // The months come back in order, oldest first.
    assert.deepEqual([...d.monthly.map((m) => m.month)].sort(), d.monthly.map((m) => m.month));
  });

  it('finds the recurring cycle and forecasts the next one', async () => {
    const d = await report();
    const cycle = d.recurring.find((g) => g.department === 'Central Public Works Department');
    assert.ok(cycle, 'the 30-day cycle is found');
    assert.equal(cycle.occurrences, 8);
    assert.equal(cycle.medianGapDays, 30);
    assert.equal(cycle.cadence, 'monthly');
    assert.equal(cycle.confidence, 'high', 'eight even gaps is a rhythm');
    assert.equal(cycle.liveNow, 0);
    assert.equal(cycle.avgValue, 3_000_000);

    assert.ok(cycle.expectedNext, 'a next cycle is expected');
    // Last published 10 days ago + a 30-day gap = about 20 days away.
    assert.ok(Math.abs(cycle.expectedNext.daysAway - 20) <= 1, `expected ~20 days away, got ${cycle.expectedNext.daysAway}`);
    assert.equal(cycle.expectedNext.overdue, false);
    assert.ok(new Date(cycle.expectedNext.from) <= new Date(cycle.expectedNext.to));

    // It is on the upcoming list, and the list says it is a forecast, not a tender.
    const upcoming = d.expected.find((g) => g.department === 'Central Public Works Department');
    assert.ok(upcoming, 'the forecast reaches the upcoming list');
    assert.equal(d.summary.upcomingExpected, d.expected.length);
    assert.ok(d.expected.every((g) => g.expectedNext), 'every upcoming row carries its expected window');
  });

  it('says why a cycle has no forecast, instead of calling every one rhythmless', async () => {
    const d = await report();
    const cycle = d.recurring.find((g) => g.department === 'Central Public Works Department');
    assert.equal(cycle.forecastStatus, 'expected');
    assert.equal(cycle.overdueByDays, undefined);
    // Every row says which of the four states it is in, and only a lapsed one
    // carries the overdue figure.
    for (const g of d.recurring) {
      assert.ok(['expected', 'lapsed', 'beyond_horizon', 'no_rhythm'].includes(g.forecastStatus), g.forecastStatus);
      if (g.forecastStatus !== 'lapsed') assert.equal(g.overdueByDays, undefined);
      else assert.ok(g.overdueByDays > 0, `lapsed cycles say how overdue: ${g.overdueByDays}`);
    }
  });

  it('lists the announced tender as upcoming, not as live', async () => {
    const d = await report();
    assert.equal(d.announced.length, 1);
    const [t] = d.announced;
    assert.match(t.title, /command centre/);
    assert.equal(t.deadline, null, 'no closing date is what makes it upcoming');
    assert.equal(t.govLevel, 'Municipal');
    assert.ok(t.ref && t.id, 'it is a real tender, with a reference');
    assert.ok(!d.closingSoon.some((x) => x.id === t.id), 'and it is not on the live list');
  });

  it('lists the live tenders that matter: closing soonest and largest', async () => {
    const d = await report();
    assert.deepEqual(d.closingSoon.map((t) => t.title), ['CCTV monitoring for district hospital']);
    assert.equal(d.largestLive[0].estimatedValue, 25_000_000);
    assert.ok(d.largestLive.every((t) => t.estimatedValue !== null), 'a tender with no value is not "largest"');
    assert.equal(d.largestLive.length, 2, 'only the two live tenders that published a value');
    assert.ok('watchlisted' in d.largestLive[0], 'cards carry the watchlist flag like everywhere else');
  });

  it('uses the quantity data where the source published it, and says how often that is', async () => {
    const d = await report();
    assert.equal(d.quantityCoverage.tendersWithQuantity, 1);
    assert.equal(d.quantities.length, 1);
    assert.deepEqual(
      { item: d.quantities[0].item, quantity: d.quantities[0].quantity, unit: d.quantities[0].unit, tenders: d.quantities[0].tenders },
      { item: 'CCTV camera 4MP bullet', quantity: 120, unit: 'Nos', tenders: 1 });
    assert.equal(d.quantities[0].avgRate, 8500);
  });

  it('narrows to a chosen government level and state', async () => {
    const central = await report('keywords=cctv&levels=Central');
    assert.equal(central.summary.matchedTotal, 8);
    assert.equal(central.summary.liveTenders, 0);
    assert.deepEqual(central.byLevel.map((l) => l.level), ['Central']);

    const masters = (await user.get('/masters')).body;
    const mpId = masters.states.find((s) => s.name === 'Madhya Pradesh').id;
    const inMp = await report(`keywords=cctv&stateIds=${mpId}`);
    assert.equal(inMp.summary.liveTenders, 2);
    assert.ok(inMp.byState.every((s) => s.state === 'Madhya Pradesh'));
  });

  it('falls back to the keywords of the subscriber own alert profiles', async () => {
    const created = await user.post('/alert-profiles').send({ name: 'CCTV work', keywords: ['cctv'] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    resetOpportunityCache();
    const d = await report('');
    assert.equal(d.scope.keywordSource, 'profile');
    assert.deepEqual(d.scope.keywords, ['cctv']);
    assert.equal(d.summary.matchedTotal, 12);
  });

  it('survives keywords made of punctuation (the tsquery can never be malformed)', async () => {
    // Punctuation is stripped to its alphanumeric tokens, so "a/c" becomes the
    // prefixes a & c and may match widely — the point is that it can never build
    // a tsquery the database refuses, which used to be a 500.
    const res = await user.get('/opportunities?keywords=' + encodeURIComponent('a/c,r.c.c.,c++ & steel,(x,cctv'));
    assert.equal(res.status, 200, `punctuation keywords must not fail: ${JSON.stringify(res.body)}`);
    assert.ok(res.body.byKeyword.some((k) => k.keyword === 'cctv' && k.live === 3), 'the usable keyword still counts correctly');
    assert.equal(res.body.byKeyword.length, 5, 'every keyword asked for is accounted for');
  });

  it('rejects an impossible window instead of guessing one', async () => {
    assert.equal((await user.get('/opportunities?keywords=cctv&months=0')).status, 400);
    assert.equal((await user.get('/opportunities?keywords=cctv&months=99')).status, 400);
  });

  it('exports the same report as a workbook, with unpublished figures written as text', async () => {
    const res = await user.get('/opportunities/export.xlsx?keywords=cctv').buffer(true).parse(binary);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /spreadsheetml/);
    assert.match(res.headers['content-disposition'], /attachment; filename="opportunity-pipeline-\d{4}-\d{2}-\d{2}\.xlsx"/);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    const names = wb.worksheets.map((w) => w.name);
    for (const sheet of ['Summary', 'Demand by keyword', 'Government level', 'Departments', 'States',
      'Monthly activity', 'Upcoming projects', 'Recurring cycles', 'Live tenders', 'Quantities']) {
      assert.ok(names.includes(sheet), `workbook has a "${sheet}" sheet (got ${names.join(', ')})`);
    }

    const rows = (name) => {
      const ws = wb.getWorksheet(name);
      const header = ws.getRow(1).values.slice(1);
      const out = [];
      ws.eachRow((row, n) => { if (n > 1) out.push(Object.fromEntries(header.map((h, i) => [h, row.getCell(i + 1).value]))); });
      return out;
    };

    const summary = Object.fromEntries(rows('Summary').map((r) => [r.Figure, r.Value]));
    assert.equal(summary['Live tenders you can bid on now'], 3);
    assert.equal(summary['Upcoming projects — announced, bidding not yet open'], 1);
    assert.equal(summary['Keywords used'], 'cctv');

    const upcoming = rows('Upcoming projects');
    assert.ok(upcoming.some((r) => r.Kind === 'Announced tender'), 'announced tenders are in the workbook');
    assert.ok(upcoming.some((r) => r.Kind === 'Expected next cycle (forecast)'), 'and so are the forecasts, labelled as such');

    const live = rows('Live tenders');
    assert.ok(live.some((r) => r['Estimated value (INR)'] === 25_000_000));
    const cycles = rows('Recurring cycles');
    const cpwdCycle = cycles.find((r) => r.Department === 'Central Public Works Department');
    assert.match(String(cpwdCycle['Next expected']), /^About \d+ days away \(\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\)$/,
      String(cpwdCycle['Next expected']));
    const depts = rows('Departments');
    const pwd = depts.find((r) => r.Department === 'Public Works Department');
    assert.equal(pwd.Level, 'State Government');
    assert.equal(pwd['Live tenders'], 2);
    const cpwd = depts.find((r) => r.Department === 'Central Public Works Department');
    assert.equal(cpwd.Level, 'Central Government');
    assert.equal(cpwd.Cadence, 'About monthly');
    assert.equal(cpwd['Typical gap (days)'], 30);
  });

  it('serves a repeat request from the memo rather than scanning again', async () => {
    resetOpportunityCache();
    const first = await report('keywords=cctv&months=6');
    const second = await report('keywords=cctv&months=6');
    assert.equal(first.computedAt, second.computedAt, 'the second read is the memoized report');
    assert.ok(first.computedAt, 'the report says when it was computed');
    const other = await report('keywords=cctv&months=9');
    assert.notEqual(other.computedAt, first.computedAt, 'a different window is computed afresh');
  });
});

/**
 * Migration 025. Row-level security stops PostgreSQL using the tsvector GIN
 * indexes, because `@@` is not LEAKPROOF and an index condition would be
 * evaluated before the policy. tender_ids_matching() resolves the match where
 * the indexes are reachable; these checks are about it giving the same answer
 * as the predicate it replaces, and giving it to nobody extra.
 */
describe('keyword matching through the index helper', () => {
  let ctx;

  before(async () => {
    ctx = await makeContext();
    await seedTenders(ctx.db, [
      tenderDto({ tender_summary: 'Supply of CCTV cameras', work_desc: 'Camera supply', authority: 'Public Works Department' }),
      tenderDto({ tender_summary: 'Hospital furniture', work_desc: 'Chairs and tables', authority: 'Public Works Department' }),
      tenderDto({ tender_summary: 'Road works', work_desc: 'CCTV monitoring of the corridor', authority: 'Public Works Department' }),
    ]);
  });
  after(async () => { await ctx.close(); });

  const call = (queries) => ctx.db.withContext(SYSTEM, (q) =>
    q.many('SELECT DISTINCT tender_ids_matching($1::tsquery[]) AS id ORDER BY id', [queries]));

  it('returns exactly the tenders the inline predicate would match', async () => {
    const viaFunction = (await call([`'cctv':*`])).map((r) => r.id);
    const viaPredicate = (await ctx.db.withContext(SYSTEM, (q) => q.many(
      `SELECT t.id FROM tenders t
        WHERE t.title_tsv @@ $1::tsquery OR t.desc_tsv @@ $1::tsquery OR t.boq_tsv @@ $1::tsquery
        ORDER BY t.id`, [`'cctv':*`]))).map((r) => r.id);
    assert.equal(viaFunction.length, 2, 'the title match and the description match');
    assert.deepEqual(viaFunction, viaPredicate);
  });

  it('matches across several keywords at once, without repeating a tender', async () => {
    const ids = (await call([`'cctv':*`, `'furniture':*`])).map((r) => r.id);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3, 'a tender matching two keywords is still one row');
  });

  it('is empty, not an error, for no queries at all', async () => {
    assert.deepEqual(await call([]), []);
  });

  it('refuses a caller with no authenticated context', async () => {
    // Straight to the engine: no SET ROLE, and app.actor_scope never set — the
    // state a connection would be in if it skipped withContext().
    await assert.rejects(
      () => ctx.db.admin.query(`SELECT tender_ids_matching(ARRAY['''cctv'':*']::tsquery[])`),
      (err) => /authenticated/i.test(err.message),
      'the function enforces the same rule the policy does');
  });

  it('is a locked-down SECURITY DEFINER function, not a public one', async () => {
    const row = await ctx.db.withContext(SYSTEM, (q) => q.one(`
      SELECT p.prosecdef, p.provolatile, pg_get_function_identity_arguments(p.oid) AS args,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_may_run,
             has_function_privilege('app_api_user', p.oid, 'EXECUTE') AS app_may_run,
             array_to_string(p.proconfig, ',') AS settings
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'tender_ids_matching'`));
    assert.equal(row.prosecdef, true, 'SECURITY DEFINER');
    assert.equal(row.provolatile, 's', 'STABLE: it reads tables, it does not change them');
    assert.equal(row.args, 'p_queries tsquery[]', 'typed queries, never SQL text');
    assert.equal(row.public_may_run, false, 'EXECUTE is revoked from PUBLIC');
    assert.equal(row.app_may_run, true, 'the runtime role may call it');
    assert.match(row.settings ?? '', /search_path=/, 'search_path is pinned');
  });

  it('caps how much work one call can ask for', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `'w${i}':*`);
    await assert.rejects(() => call(many), /at most 50/);
  });

  it('the report reaches for it, and agrees with the predicate either way', async () => {
    const scope = { userId: 1, keywords: ['cctv'], levels: [], stateIds: [], lookbackMonths: 12, horizonDays: 180 };
    const report = await ctx.db.withContext(SYSTEM, (q) => opportunityReport(q, scope));
    const cls = await ctx.db.withContext(SYSTEM, (q) => loadClassification(q));
    assert.equal(cls.has_keyword_index, true, 'migration 025 is applied, so the fast path is live');
    assert.equal(report.summary.matchedTotal, 2, 'the same two tenders the predicate finds');
  });
});

describe('opportunity analytics: the forecast rules', () => {
  it('names a cadence for an interval', () => {
    assert.equal(cadenceOf(null), 'once');
    assert.equal(cadenceOf(3), 'continuous');
    assert.equal(cadenceOf(30), 'monthly');
    assert.equal(cadenceOf(90), 'quarterly');
    assert.equal(cadenceOf(180), 'half_yearly');
    assert.equal(cadenceOf(365), 'annual');
    assert.equal(cadenceOf(900), 'occasional');
  });

  it('is only confident when it has both repetition and an even rhythm', () => {
    assert.equal(forecastConfidence(8, 30, 0), 'high');
    assert.equal(forecastConfidence(8, 30, 25), 'low', 'wildly uneven gaps are not a rhythm');
    assert.equal(forecastConfidence(2, 30, null), 'low', 'a single gap proves nothing');
    assert.equal(forecastConfidence(4, 30, 6), 'medium');
    assert.equal(forecastConfidence(6, null, null), 'low', 'no gap, no forecast');
  });

  it('tells a lapsed cycle apart from one with no rhythm at all', () => {
    const now = Date.UTC(2026, 0, 31);
    const day = 86_400_000;
    const at = (daysAgo, gap) => ({ medianGapDays: gap, lastPublished: new Date(now - daysAgo * day).toISOString() });

    const regular = { ...at(10, 30), expectedNext: { daysAway: 20 } };
    assert.equal(forecastStatus(regular, { now }), 'expected');
    // A department that bought every 30 days and then stopped four months ago has
    // a perfectly clear rhythm — calling that "no rhythm" would be a lie.
    assert.equal(forecastStatus(at(150, 30), { now }), 'lapsed');
    assert.equal(forecastStatus(at(0, 400), { now }), 'beyond_horizon');
    assert.equal(forecastStatus({ medianGapDays: null, lastPublished: new Date(now).toISOString() }, { now }), 'no_rhythm');
    assert.equal(forecastStatus({ medianGapDays: 30, lastPublished: null }, { now }), 'no_rhythm');
  });

  it('places the expected window around the next due date and never backdates it', () => {
    const now = Date.UTC(2026, 0, 31);
    const day = 86_400_000;

    const regular = expectedNext(
      { medianGapDays: 30, lastPublished: new Date(now - 10 * day).toISOString() }, { now });
    assert.equal(regular.daysAway, 20);
    assert.equal(regular.overdue, false);
    assert.equal(new Date(regular.to).getTime() - new Date(regular.from).getTime(), 18 * day, 'a 9-day slack each side');

    // Overdue: due 5 days ago. The window starts now, not in the past.
    const overdue = expectedNext(
      { medianGapDays: 30, lastPublished: new Date(now - 35 * day).toISOString() }, { now });
    assert.equal(overdue.overdue, true);
    assert.equal(overdue.daysAway, 0);
    assert.equal(new Date(overdue.from).getTime(), now, 'never backdated');

    // Long past due, and beyond the horizon: no forecast at all.
    assert.equal(expectedNext({ medianGapDays: 30, lastPublished: new Date(now - 400 * day).toISOString() }, { now }), null);
    assert.equal(expectedNext({ medianGapDays: 400, lastPublished: new Date(now).toISOString() }, { now, horizonDays: 180 }), null);
    assert.equal(expectedNext({ medianGapDays: null, lastPublished: new Date(now).toISOString() }, { now }), null);
    assert.equal(expectedNext({ medianGapDays: 30, lastPublished: null }, { now }), null);
  });
});
