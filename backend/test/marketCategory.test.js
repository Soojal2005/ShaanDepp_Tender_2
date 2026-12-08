/**
 * Market categories: the curated GeM product/service catalogue that drives the
 * "Browse by category" picker on Tender Results, the category-scoped bid analysis
 * (from the live tenders/bids catalogue), and the matching enrichment.
 *
 * What these tests pin down:
 *   - the catalogue is internally sound and the frontend mirror cannot drift from
 *     the backend on the keys/labels/groups the picker renders;
 *   - a category returns EVERY award of that product/service, not only those that
 *     name it one particular way (the OR-over-seeds completeness the user asked for);
 *   - a category scopes the live-bid analysis correctly;
 *   - category keywords reach the matching engine through the industry seeds;
 *   - the interest-based dashboard (and profile-driven bid analysis) is computed
 *     per subscriber and never leaks one user's interest or saved items to another.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { anon, createOrg, createUser, makeContext, seedResults, seedTenders, signIn, resultDto, tenderDto } from './helpers.js';
import {
  MARKET_CATEGORIES, MARKET_GROUPS, categoryByKey, distinctiveSeeds, distinctiveSeedsForIndustry, seedForCategory,
} from '../src/content/marketCategories.js';
import { INDUSTRIES, seedKeywordsForIndustry } from '../src/content/industries.js';
import { resetOpportunityCache } from '../src/routes/opportunities.js';
import * as feMod from '../../src/content/marketCategories.js';

describe('market category catalogue', () => {
  it('has unique keys and every category rolls up to a real industry', () => {
    const keys = MARKET_CATEGORIES.map((c) => c.key);
    assert.equal(new Set(keys).size, keys.length, 'category keys are unique');
    const industries = new Set(INDUSTRIES.map((i) => i.value));
    const groups = new Set(MARKET_GROUPS.map((g) => g.key));
    for (const c of MARKET_CATEGORIES) {
      assert.ok(industries.has(c.industry), `${c.key} → unknown industry "${c.industry}"`);
      assert.ok(groups.has(c.group), `${c.key} → unknown group "${c.group}"`);
      assert.ok(c.seed.length > 0, `${c.key} has at least one seed`);
    }
  });

  it('keeps distinctive seeds and drops floody single words', () => {
    assert.deepEqual(distinctiveSeeds(['desktop computer', 'desktop', 'computer']), ['desktop computer', 'desktop']);
    assert.deepEqual(distinctiveSeeds(['gel pen', 'pen']), ['gel pen']);
    // A phrase is always distinctive; a non-floody single word is kept.
    assert.deepEqual(distinctiveSeeds(['tractor']), ['tractor']);
    assert.deepEqual(distinctiveSeeds(['manpower outsourcing', 'manpower', 'outsourcing']), ['manpower outsourcing', 'manpower', 'outsourcing']);
  });

  it('rolls a category\'s distinctive seeds up into its industry, deduped', () => {
    const forVehicles = distinctiveSeedsForIndustry('Vehicles & Transport Services');
    assert.ok(forVehicles.includes('utility vehicle'));
    assert.ok(forVehicles.includes('bus hiring'));
    assert.ok(!forVehicles.includes('car'), 'the floody single word "car" is not folded into matching');
    assert.ok(!forVehicles.includes('bus'), 'nor "bus"');
    assert.equal(new Set(forVehicles).size, forVehicles.length, 'no duplicates');
  });

  it('wires category keywords into the matching seeds for an industry', () => {
    const seeds = seedKeywordsForIndustry('Information Technology & Hardware');
    // base industry seeds are still present…
    assert.ok(seeds.includes('laptop') && seeds.includes('printer'));
    // …plus the distinctive category seeds that roll up to IT.
    assert.ok(seeds.includes('desktop computer'), 'desktop-computers category seed reached IT matching');
    assert.ok(seeds.includes('enterprise email'), 'email-messaging category seed reached IT matching');
    assert.equal(new Set(seeds.map((s) => s.toLowerCase())).size, seeds.length, 'deduped');
  });

  it('seedForCategory returns the broad seeds (unknown key → empty)', () => {
    assert.deepEqual(seedForCategory('manpower-outsourcing'), ['manpower outsourcing', 'manpower', 'outsourcing']);
    assert.deepEqual(seedForCategory('does-not-exist'), []);
    assert.equal(categoryByKey('does-not-exist'), null);
  });

  it('the frontend mirror matches the backend on keys, labels and groups', () => {
    const feCats = feMod.MARKET_CATEGORIES;
    const feGroups = feMod.MARKET_GROUPS;
    const pick = (c) => ({ key: c.key, label: c.label, group: c.group, type: c.type });
    assert.deepEqual(feCats.map(pick), MARKET_CATEGORIES.map(pick), 'category rows mirror byte-for-byte');
    assert.deepEqual(feGroups, MARKET_GROUPS.map((g) => ({ key: g.key, label: g.label, type: g.type })), 'groups mirror');
  });
});

describe('tender results scoped by market category', () => {
  let ctx, user;
  before(async () => {
    ctx = await makeContext();
    const orgId = await createOrg(ctx.db, { name: 'Bidder Co' });
    await createUser(ctx.db, { orgId, email: 'bidder@cat.test' });
    await seedResults(ctx.db, [
      // Names the service outright — matches "manpower outsourcing", "manpower", "outsourcing".
      resultDto({ tender_result_id: 'R-1', work_desc: 'Manpower outsourcing services for the secretariat', category: 'Services' }),
      // Only reachable through the BROAD "outsourcing" seed — proves OR-over-seeds completeness.
      resultDto({ tender_result_id: 'R-2', work_desc: 'Outsourcing of housekeeping staff', category: 'Services' }),
      // Unrelated: must never appear under this category.
      resultDto({ tender_result_id: 'R-3', work_desc: 'Construction of rural road', category: 'Works' }),
    ]);
    user = await signIn(ctx.app, 'bidder@cat.test');
  });
  after(async () => { await ctx.close(); });

  it('returns EVERY award of the product/service, however it is phrased', async () => {
    const res = await user.get('/results?marketCategory=manpower-outsourcing');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.total, 2, 'both the named and the broadly-matched award are fetched');
    const titles = res.body.items.map((i) => i.title).sort();
    assert.deepEqual(titles, ['Manpower outsourcing services for the secretariat', 'Outsourcing of housekeeping staff']);
    assert.ok(!res.body.items.some((i) => /road/i.test(i.title)), 'the unrelated award is excluded');
  });

  it('a category with no matching award returns an empty, not an error', async () => {
    const res = await user.get('/results?marketCategory=cpvc-pipe');
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 0);
  });

  it('an unknown category key does not filter anything out', async () => {
    const res = await user.get('/results?marketCategory=not-a-real-key');
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 3, 'all three awards remain visible');
  });

  it('rate analysis accepts the category filter', async () => {
    const res = await user.get('/results/analysis/rates?marketCategory=manpower-outsourcing');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.overall.awards, 2);
  });
});

describe('live-bid analysis scoped by market category', () => {
  let ctx, user;
  before(async () => {
    ctx = await makeContext();
    const orgId = await createOrg(ctx.db, { name: 'Vision Co' });
    await createUser(ctx.db, { orgId, email: 'ops@cat.test' });
    await seedTenders(ctx.db, [
      tenderDto({ tender_summary: 'Manpower outsourcing for district office', work_desc: 'Outsourced manpower deployment', category: 'Services', dueInDays: 20 }),
      tenderDto({ tender_summary: 'Security manpower outsourcing contract', work_desc: 'Outsourcing of security manpower', category: 'Services', dueInDays: 15 }),
      tenderDto({ tender_summary: 'Construction of road', work_desc: 'Road works', category: 'Works', dueInDays: 25 }),
    ]);
    user = await signIn(ctx.app, 'ops@cat.test');
    resetOpportunityCache();
  });
  after(async () => { resetOpportunityCache(); await ctx.close(); });

  it('scopes the pipeline report to the category seeds', async () => {
    const res = await user.get('/opportunities?marketCategory=manpower-outsourcing');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.scope.keywordSource, 'category');
    assert.equal(res.body.scope.marketCategory, 'manpower-outsourcing');
    assert.deepEqual(res.body.scope.keywords, ['manpower outsourcing', 'manpower', 'outsourcing']);
    assert.equal(res.body.summary.matchedTotal, 2, 'the two manpower tenders, not the road one');
  });

  it('an explicit keyword list still wins over the category', async () => {
    const res = await user.get('/opportunities?keywords=road&marketCategory=manpower-outsourcing');
    assert.equal(res.status, 200);
    assert.equal(res.body.scope.keywordSource, 'custom');
    assert.deepEqual(res.body.scope.keywords, ['road']);
    assert.equal(res.body.summary.matchedTotal, 1, 'the road tender');
  });
});

describe('interest-based dashboard and bid analysis are per-subscriber', () => {
  let ctx, cctvUser, furnUser, cctvTenderId;
  before(async () => {
    ctx = await makeContext();
    const orgA = await createOrg(ctx.db, { name: 'Alpha Surveillance' });
    const orgB = await createOrg(ctx.db, { name: 'Beta Furnishers' });
    await createUser(ctx.db, { orgId: orgA, email: 'alpha@cat.test' });
    await createUser(ctx.db, { orgId: orgB, email: 'beta@cat.test' });
    const ids = await seedTenders(ctx.db, [
      tenderDto({ tender_summary: 'Supply and installation of CCTV cameras', work_desc: 'CCTV surveillance system', category: 'Goods', dueInDays: 20 }),
      tenderDto({ tender_summary: 'CCTV monitoring for hospital', work_desc: 'camera monitoring', category: 'Goods', dueInDays: 10 }),
      tenderDto({ tender_summary: 'Office furniture — chairs and tables', work_desc: 'furniture supply', category: 'Goods', dueInDays: 18 }),
      tenderDto({ tender_summary: 'Classroom desking and executive tables', work_desc: 'furniture for schools', category: 'Goods', dueInDays: 12 }),
    ]);
    cctvTenderId = ids[0];

    cctvUser = await signIn(ctx.app, 'alpha@cat.test');
    furnUser = await signIn(ctx.app, 'beta@cat.test');
    assert.equal((await cctvUser.post('/alert-profiles').send({ name: 'CCTV', keywords: ['cctv'] })).status, 201);
    assert.equal((await furnUser.post('/alert-profiles').send({ name: 'Furniture', keywords: ['furniture'] })).status, 201);
    resetOpportunityCache();
  });
  after(async () => { resetOpportunityCache(); await ctx.close(); });

  it('each dashboard shows the subscriber their OWN interest, not the other\'s', async () => {
    const a = (await cctvUser.get('/dashboard')).body;
    const b = (await furnUser.get('/dashboard')).body;
    assert.ok(a.interest.hasInterest && b.interest.hasInterest);

    const titlesA = a.bestMatches.map((t) => t.title).join(' | ');
    const titlesB = b.bestMatches.map((t) => t.title).join(' | ');
    assert.ok(a.bestMatches.length > 0 && /CCTV/i.test(titlesA), `CCTV user sees CCTV: ${titlesA}`);
    assert.ok(!/furniture|desking/i.test(titlesA), `CCTV user does not see furniture: ${titlesA}`);
    assert.ok(b.bestMatches.length > 0 && /furniture|desking/i.test(titlesB), `Furniture user sees furniture: ${titlesB}`);
    assert.ok(!/CCTV/i.test(titlesB), `Furniture user does not see CCTV: ${titlesB}`);
  });

  it('saved (watchlisted) tenders are isolated per user (row-level security)', async () => {
    assert.ok([200, 204].includes((await cctvUser.put(`/tenders/${cctvTenderId}/watch`).send({})).status), 'saving a tender succeeds');
    const a = (await cctvUser.get('/dashboard')).body;
    const b = (await furnUser.get('/dashboard')).body;
    assert.equal(a.kpis.watchlisted, 1, 'the CCTV user sees their own saved tender');
    assert.equal(b.kpis.watchlisted, 0, 'the furniture user sees none of it');
  });

  it('profile-driven bid analysis (no category) uses each subscriber\'s own keywords', async () => {
    const a = (await cctvUser.get('/opportunities')).body;
    const b = (await furnUser.get('/opportunities')).body;
    assert.equal(a.scope.keywordSource, 'profile');
    assert.deepEqual(a.scope.keywords, ['cctv']);
    assert.equal(b.scope.keywordSource, 'profile');
    assert.deepEqual(b.scope.keywords, ['furniture']);
    assert.equal(a.summary.matchedTotal, 2, 'two CCTV tenders');
    assert.equal(b.summary.matchedTotal, 2, 'two furniture tenders');
  });
});
