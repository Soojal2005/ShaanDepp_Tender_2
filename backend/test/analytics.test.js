import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { getMarketOverview, marketOverview, refreshMarketOverview, _resetMarketOverviewCache } from '../src/services/analytics.js';
import { SYSTEM, makeContext, seedResults, seedTenders, resultDto, tenderDto } from './helpers.js';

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
