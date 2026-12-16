import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { similarAwards } from '../src/services/similarAwards.js';
import { SYSTEM, makeContext, resultDto, seedResults, seedTenders, tenderDto } from './helpers.js';

describe('similarAwards benchmark', () => {
  let ctx;
  let openTenderId;

  before(async () => {
    ctx = await makeContext();
    const ids = await seedTenders(ctx.db, [
      // The open tender we'll ask about.
      tenderDto({ authority: 'Public Works Department', state: 'Madhya Pradesh', category: 'Construction', tender_value: 4_000_000, dueInDays: 15 }),
    ]);
    openTenderId = ids[0];

    // 6 past awards: same department + category + state (strongest tier)
    await seedResults(ctx.db, Array.from({ length: 6 }, (_, i) => resultDto({
      authority: 'Public Works Department', state: 'Madhya Pradesh', category: 'Construction',
      tender_estimated_cost: 4_000_000 + i * 100_000,
      contract_value: 3_700_000 + i * 80_000,
      bidder_list: [
        { bidder_name: 'Alpha Infra', rank: 1, bid_amount: 3_700_000 + i * 80_000, technical_bid_status: 1, aoc_status: 1 },
        { bidder_name: 'Beta Builders', rank: 2, bid_amount: 3_900_000 + i * 80_000, technical_bid_status: 1, aoc_status: 2 },
      ],
    })));

    // 3 awards same category different dept/state (broader tiers, should NOT be picked since dept+cat+state has enough)
    await seedResults(ctx.db, Array.from({ length: 3 }, (_, i) => resultDto({
      authority: 'Health Ministry', state: 'Kerala', category: 'Construction',
      contract_value: 10_000_000 + i * 500_000,
    })));
  });
  after(async () => { await ctx.close(); });

  it('picks the strongest matching tier and reports its sample size', async () => {
    const b = await ctx.db.withContext(SYSTEM, (q) => similarAwards(q, openTenderId));
    assert.ok(b, 'expected a benchmark');
    assert.equal(b.matchLevel, 'dept_cat_state');
    assert.equal(b.sampleSize, 6);
  });

  it('computes a price benchmark from the matched awards', async () => {
    const b = await ctx.db.withContext(SYSTEM, (q) => similarAwards(q, openTenderId));
    assert.ok(b.priceBenchmark);
    assert.ok(b.priceBenchmark.median >= 3_700_000 && b.priceBenchmark.median <= 4_100_000);
    assert.equal(b.priceBenchmark.samples, 6);
  });

  it('lists top winners by frequency', async () => {
    const b = await ctx.db.withContext(SYSTEM, (q) => similarAwards(q, openTenderId));
    assert.ok(b.topWinners.length >= 1);
    assert.equal(b.topWinners[0].name, 'Alpha Infra');
    assert.equal(b.topWinners[0].count, 6);
  });

  it('includes recent awards for the UI table', async () => {
    const b = await ctx.db.withContext(SYSTEM, (q) => similarAwards(q, openTenderId));
    assert.ok(b.recentAwards.length >= 5);
    for (const a of b.recentAwards) {
      assert.ok(a.title);
      assert.equal(a.department, 'Public Works Department');
    }
  });

  it('returns null for a tender with no matching awards', async () => {
    const ids = await seedTenders(ctx.db, [
      tenderDto({ authority: 'Mystery Dept', state: 'Zoranistan', category: 'Rare Metal Mining', tender_value: 1, dueInDays: 10 }),
    ]);
    const b = await ctx.db.withContext(SYSTEM, (q) => similarAwards(q, ids[0]));
    assert.equal(b, null);
  });
});
