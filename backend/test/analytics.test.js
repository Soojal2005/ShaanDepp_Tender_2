import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  getInterestOverview, getMarketOverview, marketOverview, refreshMarketOverview,
  _resetInterestOverviewCache, _resetMarketOverviewCache,
} from '../src/services/analytics.js';
import { resetKeywordIndexProbe } from '../src/services/userInterest.js';
import { SYSTEM, createOrg, createUser, makeContext, seedResults, seedTenders, resultDto, tenderDto } from './helpers.js';

describe('market analytics overview', () => {
  let ctx;
  before(async () => {
    ctx = await makeContext();
    await seedTenders(ctx.db, [
      tenderDto({ authority: 'Public Works Department', state: 'Madhya Pradesh', category: 'Construction', tender_value: 500_000, dueInDays: 10 }),
      tenderDto({ authority: 'Public Works Department', state: 'Madhya Pradesh', category: 'Construction', tender_value: 5_000_000, dueInDays: 20 }),
      tenderDto({ authority: 'Health Ministry', state: 'Kerala', category: 'Medical Equipment', tender_value: 50_000_000, dueInDays: 5 }),
      tenderDto({ authority: 'Railways', state: 'Uttar Pradesh', category: 'Works', tender_value: 200_000_000, dueInDays: 40 }),
      tenderDto({ authority: 'Railways', state: 'Uttar Pradesh', category: 'Works', tender_value: null, dueInDays: 30 }),
    ]);
  });
  after(async () => { await ctx.close(); });

  it('computes catalogue KPIs, leaderboards and value bands', async () => {
    const o = await ctx.db.withContext(SYSTEM, (q) => marketOverview(q));
    assert.equal(o.kpi.total, 5);
    assert.equal(o.kpi.open, 5);
    assert.equal(o.kpi.withValue, 4);
    assert.ok(o.kpi.totalValue >= 255_000_000);
    assert.ok(o.kpi.statesCovered >= 3);

    // Leaderboards present and ordered by count.
    assert.ok(o.topDepartments.length >= 3);
    const pwd = o.topDepartments.find((d) => d.label === 'Public Works Department');
    assert.equal(pwd.count, 2);
    assert.ok(o.topStates.some((s) => s.label === 'Uttar Pradesh' && s.count === 2));

    // One tender per band + one undisclosed.
    assert.equal(o.valueBands.under10L, 1);
    assert.equal(o.valueBands.l10to1cr, 1);
    assert.equal(o.valueBands.cr1to10cr, 1);
    assert.equal(o.valueBands.over10cr, 1);
    assert.equal(o.valueBands.undisclosed, 1);

    // Biggest live opportunity first.
    assert.ok(o.closingHighValue.length >= 1);
    assert.equal(o.closingHighValue[0].estimatedValue, 200_000_000);

    // Monthly publish trend has at least the current month.
    assert.ok(o.trend.length >= 1);
    assert.ok(o.trend.every((m) => /^\d{4}-\d{2}$/.test(m.month)));

    // No awards yet.
    assert.equal(o.results.total, 0);
    assert.deepEqual(o.results.topWinners, []);
  });

  it('includes the results summary once awards exist', async () => {
    await seedResults(ctx.db, [resultDto(), resultDto()]);
    const o = await ctx.db.withContext(SYSTEM, (q) => marketOverview(q));
    assert.equal(o.results.total, 2);
    assert.ok(o.results.totalAwarded > 0);
    assert.ok(o.results.topWinners.length >= 1);
  });
});

describe('market analytics cache', () => {
  let ctx;
  before(async () => {
    ctx = await makeContext();
    _resetMarketOverviewCache();
    await seedTenders(ctx.db, [tenderDto({ dueInDays: 10 }), tenderDto({ dueInDays: 20 })]);
  });
  after(async () => { await ctx.close(); _resetMarketOverviewCache(); });

  it('computes once, serves the cached payload to later requests, and refreshes on demand', async () => {
    const first = await getMarketOverview(ctx.db);
    assert.equal(first.kpi.total, 2);
    assert.ok(first.cachedAt, 'payload carries the cache timestamp');

    const second = await getMarketOverview(ctx.db);
    assert.equal(second.cachedAt, first.cachedAt, 'a fresh cache is reused without recomputing');

    await new Promise((r) => setTimeout(r, 5));
    await refreshMarketOverview(ctx.db);
    const third = await getMarketOverview(ctx.db);
    assert.ok(new Date(third.cachedAt) > new Date(first.cachedAt), 'a forced refresh replaces the cached copy');
  });
});

describe('interest-scoped analytics (the "In my interest" toggle)', () => {
  let ctx, orgId, saleel, idle;

  const addProfile = (userId, { keywords = [], stateIds = [] }) =>
    ctx.db.withContext(SYSTEM, (q) => q.query(
      `INSERT INTO alert_profiles (organization_id, user_id, name, keywords, state_ids, status)
       VALUES ($1, $2, 'Test profile', $3::text[], $4::int[], 'active')`,
      [orgId, userId, keywords, stateIds]));

  const stateId = (name) =>
    ctx.db.withContext(SYSTEM, (q) => q.one('SELECT id FROM states WHERE name = $1', [name])).then((r) => r.id);

  const scoped = (userId) =>
    ctx.db.withContext({ scope: 'tenant', orgId, userId }, (q) => getInterestOverview(q, userId));

  before(async () => {
    ctx = await makeContext();
    resetKeywordIndexProbe();
    _resetInterestOverviewCache();
    orgId = await createOrg(ctx.db, { name: 'Interest Co' });
    saleel = await createUser(ctx.db, { orgId, email: 'saleel@interest.test', role: 'subscriber' });
    idle = await createUser(ctx.db, { orgId, email: 'idle@interest.test', role: 'subscriber' });

    // Three "solar" tenders in Kerala, two "road" tenders in Madhya Pradesh.
    await seedTenders(ctx.db, [
      tenderDto({ tender_summary: 'Supply of solar panels', work_desc: 'Rooftop solar installation', state: 'Kerala', tender_value: 20_000_000, dueInDays: 15 }),
      tenderDto({ tender_summary: 'Solar street lighting', work_desc: 'Solar lighting works', state: 'Kerala', tender_value: 3_000_000, dueInDays: 25 }),
      tenderDto({ tender_summary: 'Solar water pumps', work_desc: 'Solar pump supply', state: 'Kerala', tender_value: 800_000, dueInDays: 40 }),
      tenderDto({ tender_summary: 'Construction of road', work_desc: 'Bitumen road works', state: 'Madhya Pradesh', tender_value: 50_000_000, dueInDays: 10 }),
      tenderDto({ tender_summary: 'Road widening', work_desc: 'Road widening works', state: 'Madhya Pradesh', tender_value: 9_000_000, dueInDays: 20 }),
    ]);
  });
  after(async () => { await ctx.close(); _resetInterestOverviewCache(); resetKeywordIndexProbe(); });

  it('reports no interest for a subscriber who has set no alert profiles', async () => {
    const o = await scoped(idle);
    assert.equal(o.scope, 'interest');
    assert.equal(o.hasInterest, false);
    assert.equal(o.kpi, undefined, 'no market figures leak into an unscoped-but-interest request');
  });

  it('narrows every tender figure to the keywords in the subscriber\'s profile', async () => {
    await addProfile(saleel, { keywords: ['solar'] });
    const o = await scoped(saleel);
    assert.equal(o.scope, 'interest');
    assert.equal(o.hasInterest, true);
    assert.deepEqual(o.interest.keywords, ['solar']);
    // Only the three solar tenders, never the two road ones.
    assert.equal(o.kpi.total, 3, 'exactly the solar tenders');
    assert.ok(o.topStates.every((s) => s.label === 'Kerala'), 'all in Kerala');
    assert.ok(!o.categories.concat(o.topDepartments).some((x) => /road|widening/i.test(x.label ?? '')),
      'nothing from the road tenders appears');
    // The biggest solar opportunity is the ₹2 Cr one, not the ₹5 Cr road tender.
    assert.equal(o.closingHighValue[0]?.estimatedValue, 20_000_000);
  });

  it('also narrows by the profile\'s states', async () => {
    const mp = await stateId('Madhya Pradesh');
    const roadUser = await createUser(ctx.db, { orgId, email: 'roads@interest.test', role: 'subscriber' });
    await addProfile(roadUser, { stateIds: [mp] });
    const o = await scoped(roadUser);
    assert.equal(o.hasInterest, true);
    assert.equal(o.kpi.total, 2, 'only the two Madhya Pradesh tenders');
    assert.ok(o.topStates.every((s) => s.label === 'Madhya Pradesh'));
  });

  it('scopes the awards summary to the interest too', async () => {
    // One solar award, one road award.
    await seedResults(ctx.db, [
      resultDto({ work_desc: 'Supply of solar panels', state: 'Kerala' }),
      resultDto({ work_desc: 'Construction of road', state: 'Madhya Pradesh' }),
    ]);
    _resetInterestOverviewCache(); // awards changed under the same interest signature
    const o = await scoped(saleel);
    assert.equal(o.results.total, 1, 'only the solar award is in this subscriber\'s interest');
  });

  it('is identical to the whole-market view when scoping is not asked for', async () => {
    const whole = await ctx.db.withContext(SYSTEM, (q) => marketOverview(q));
    assert.equal(whole.kpi.total, 5, 'unscoped still sees every tender');
  });
});
