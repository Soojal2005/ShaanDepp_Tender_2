import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import { SYSTEM, anon, createOrg, createUser, makeContext, seedTenders, signIn, tenderDto } from './helpers.js';

const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };
const titles = (res) => res.body.items.map((t) => t.title).sort();

describe('tender search', () => {
  let ctx, user, otherOrgUser, ids, masters;

  before(async () => {
    ctx = await makeContext();
    const orgA = await createOrg(ctx.db, { name: 'Org A' });
    const orgB = await createOrg(ctx.db, { name: 'Org B' });
    await createUser(ctx.db, { orgId: orgA, email: 'a@a.test' });
    await createUser(ctx.db, { orgId: orgA, email: 'a2@a.test' });
    await createUser(ctx.db, { orgId: orgB, email: 'b@b.test' });

    const list = [
      tenderDto({ tender_summary: 'Supply and installation of ultrasonic water meters with AMR', work_desc: 'Smart metering', authority: 'Public Health Engineering Department', category: 'Goods', state: 'Madhya Pradesh', city: 'Bhopal', tender_value: 12_000_000, dueInDays: 10, boq_details: ['Flow sensor', 'Ultrasonic meter DN15'] }),
      tenderDto({ tender_summary: 'Water meters with CCTV surveillance', work_desc: 'Meters and cameras', authority: 'Public Health Engineering Department', category: 'Goods', state: 'Maharashtra', city: 'Pune', tender_value: 3_000_000, dueInDays: 15 }),
      tenderDto({ tender_summary: 'Construction of 100-bed hospital building', work_desc: 'Civil and MEP', authority: 'Public Works Department', category: 'Construction', state: 'Madhya Pradesh', city: 'Bhopal', tender_value: 485_000_000, dueInDays: 2, pubDaysAgo: 1, tender_no: 'PWD/BPL/2026/118' }),
      tenderDto({ tender_summary: 'Four laning of NH-48 highway section', work_desc: 'Highway works', authority: 'National Highways Authority of India (NHAI)', category: 'Construction', state: 'Gujarat', city: 'Vadodara', tender_value: 25_000_000, dueInDays: 30, boq_details: ['Bitumen VG-30', 'RCC M30'] }),
      tenderDto({ tender_summary: 'Repair of rural road under PMGSY', work_desc: 'Road repair', authority: 'Rural Development Department', category: 'Construction', state: 'Madhya Pradesh', city: 'Sehore', tender_value: null, dueInDays: 5 }),
      tenderDto({ tender_summary: 'Painting of old buildings', authority: 'Public Works Department', category: 'Construction', state: 'Madhya Pradesh', tender_value: 500_000, dueInDays: -10, tender_status: 'CLOSED', pubDaysAgo: 40 }),
      tenderDto({ tender_summary: 'Supply of laptops', authority: 'Sugar Federation', category: 'It And Telecommunications', state: 'Maharashtra', tender_value: 800_000, dueInDays: 12 }),
      tenderDto({ tender_summary: 'Solar rooftop 4.125 MW grid-connected plant', authority: 'Solar Energy Corporation Of India', category: 'Solar Power Plants', state: 'Rajasthan', tender_value: 300_000_000, dueInDays: 25 }),
      tenderDto({ tender_summary: 'Road widening works', work_desc: 'Construction of road', authority: 'Public Works Department', category: 'Construction', state: 'Madhya Pradesh', tender_value: 7_000_000, dueInDays: 18 }),
      tenderDto({ tender_summary: 'Bridge approach', work_desc: 'Includes road embankment and road signage', authority: 'Public Works Department', category: 'Construction', state: 'Madhya Pradesh', tender_value: 9_000_000, dueInDays: 22 }),
      tenderDto({ tender_summary: 'School building repair', authority: 'Public Works Department', category: 'Construction', state: 'Madhya Pradesh', tender_value: 2_000_000, dueInDays: 28 }),
      tenderDto({ tender_summary: 'Culvert construction', authority: 'Public Works Department', category: 'Construction', state: 'Madhya Pradesh', tender_value: 1_500_000, dueInDays: 35 }),
    ];
    // Only the first five tenders carry a deliberate city; the rest are filler in Indore.
    list.forEach((d, i) => { if (i > 4) d.city = 'Indore'; });
    ids = await seedTenders(ctx.db, list);
    user = await signIn(ctx.app, 'a@a.test');
    otherOrgUser = await signIn(ctx.app, 'b@b.test');
    masters = (await user.get('/masters')).body;
  });
  after(() => ctx.close());

  const search = (qs = '', client = user) => client.get(`/tenders?${qs}`);
  const idOf = (name, list) => list.find((m) => m.name === name).id;

  describe('text', () => {
    it('requires a signed-in user', async () => {
      assert.equal((await anon(ctx.app).get('/tenders')).status, 401);
    });

    it('matches word prefixes, so "meter" finds "meters"', async () => {
      assert.deepEqual(titles(await search('q=meter')), ['Supply and installation of ultrasonic water meters with AMR', 'Water meters with CCTV surveillance']);
    });

    it('requires every term to match, in any chosen scope', async () => {
      assert.equal((await search('q=water+meter')).body.total, 2);
      assert.equal((await search('q=water+hospital')).body.total, 0);
    });

    it('excludes terms with a leading minus and with the exclusion field', async () => {
      const expected = ['Supply and installation of ultrasonic water meters with AMR'];
      assert.deepEqual(titles(await search('q=meter+-cctv')), expected);
      assert.deepEqual(titles(await search('q=meter&exclude=cctv')), expected);
      assert.deepEqual(titles(await search('q=meter&exclude=surveillance,camera')), expected, 'exclusion covers description text too');
    });

    it('matches quoted phrases only when the words are adjacent and in order', async () => {
      assert.equal((await search(`q=${encodeURIComponent('"water meters"')}`)).body.total, 2);
      assert.equal((await search(`q=${encodeURIComponent('"meters water"')}`)).body.total, 0);
    });

    it('limits matching to the chosen scope (title, description, BOQ)', async () => {
      assert.deepEqual(titles(await search('q=bitumen&scope=boq')), ['Four laning of NH-48 highway section']);
      assert.equal((await search('q=bitumen&scope=title')).body.total, 0);
      assert.equal((await search('q=bitumen&scope=description')).body.total, 0);
      assert.equal((await search('q=bitumen')).body.total, 1, 'all scopes by default');
      assert.deepEqual(titles(await search('q=cameras&scope=description')), ['Water meters with CCTV surveillance']);
      assert.equal((await search('q=cameras&scope=title')).body.total, 0);
    });

    it('finds numbers, hyphenated codes and tender numbers', async () => {
      assert.equal((await search('q=4.125')).body.total, 1);
      assert.equal((await search('q=NH-48')).body.total, 1);
      assert.deepEqual(titles(await search(`q=${encodeURIComponent('PWD/BPL/2026/118')}`)), ['Construction of 100-bed hospital building']);
    });

    it('ranks title matches above description-only matches', async () => {
      const res = await search('q=road&sort=relevance');
      const order = res.body.items.map((t) => t.title);
      assert.ok(order.indexOf('Repair of rural road under PMGSY') < order.indexOf('Bridge approach'), order.join(' | '));
    });

    it('survives hostile and malformed input without errors', async () => {
      for (const q of [`'; DROP TABLE tenders; --`, 'a & b | !c (', '\\\\', '"unterminated', '-', '*:*', ':::', '<->', 'x'.repeat(290), '😀', 'ट्रांसफॉर्मर']) {
        const res = await search(`q=${encodeURIComponent(q)}`);
        assert.equal(res.status, 200, `q=${q.slice(0, 20)} gave ${res.status}`);
      }
      assert.ok((await ctx.db.withContext(SYSTEM, (q) => q.one('SELECT count(*)::int AS n FROM tenders'))).n >= 12);
    });
  });

  describe('filters', () => {
    it('filters by department, state and category ids (several at once)', async () => {
      const pwd = idOf('Public Works Department', masters.departments);
      const phed = idOf('Public Health Engineering Department', masters.departments);
      const mp = idOf('Madhya Pradesh', masters.states);
      const cat = idOf('Civil Works & Infrastructure', masters.categories);
      assert.equal((await search(`departmentIds=${pwd}`)).body.items.every((t) => t.department === 'Public Works Department'), true);
      assert.equal((await search(`departmentIds=${pwd}&departmentIds=${phed}&status=all`)).body.total, 8);
      assert.equal((await search(`departmentIds=${pwd},${phed}&status=all`)).body.total, 8, 'comma lists work too');
      assert.equal((await search(`departmentIds=${pwd},${phed}`)).body.total, 7, 'the closed tender is left out by default');
      assert.ok((await search(`stateIds=${mp}`)).body.items.every((t) => t.state === 'Madhya Pradesh'));
      assert.ok((await search(`categoryIds=${cat}`)).body.total >= 7);
    });

    it('filters by city', async () => {
      const mp = masters.states.find((s) => s.name === 'Madhya Pradesh').id;
      const { cities } = (await user.get(`/masters/cities?stateId=${mp}`)).body;
      const bhopal = cities.find((c) => c.name === 'Bhopal').id;
      assert.equal((await search(`cityIds=${bhopal}`)).body.total, 2);
    });

    it('applies value ranges only to tenders that publish a value', async () => {
      const res = await search('valueMin=10000000&status=all');
      assert.ok(res.body.items.every((t) => t.estimatedValue >= 10_000_000));
      assert.ok(!res.body.items.some((t) => t.estimatedValue === null), 'undisclosed values are not treated as zero or as a match');
      assert.equal((await search('valueMin=1000000&valueMax=3000000')).body.total, 3);
    });

    it('splits open, closing-soon and closed tenders', async () => {
      assert.deepEqual(titles(await search('status=closing_soon')), ['Construction of 100-bed hospital building']);
      assert.deepEqual(titles(await search('status=closed')), ['Painting of old buildings']);
      const open = await search('status=open&pageSize=100');
      assert.ok(!open.body.items.some((t) => t.title === 'Painting of old buildings'));
      assert.equal((await search('status=all')).body.total, 12);
    });

    it('filters by publish and deadline dates', async () => {
      const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      assert.deepEqual(titles(await search(`deadlineFrom=${day(1)}&deadlineTo=${day(3)}`)), ['Construction of 100-bed hospital building']);
      assert.deepEqual(titles(await search(`publishFrom=${day(-1)}&publishTo=${day(0)}&status=all`)), ['Construction of 100-bed hospital building']);
    });

    it('filters by tender type', async () => {
      assert.equal((await search('tenderTypes=works')).body.total, 11);
      assert.equal((await search('tenderTypes=goods')).body.total, 0);
    });

    it('rejects malformed filters instead of ignoring them', async () => {
      for (const qs of ['valueMin=abc', 'page=0', 'pageSize=500', 'status=bogus', 'deadlineFrom=tomorrow', 'departmentIds=x', 'scope=everything']) {
        assert.equal((await search(qs)).status, 400, qs);
      }
    });
  });

  describe('order, paging, facets', () => {
    it('orders by deadline, value and publish date', async () => {
      const byDeadline = (await search('sort=deadline')).body.items.map((t) => t.deadline);
      assert.deepEqual(byDeadline, [...byDeadline].sort());
      const byValue = (await search('sort=value&status=all')).body.items;
      assert.equal(byValue[0].title, 'Construction of 100-bed hospital building');
      assert.equal(byValue[byValue.length - 1].estimatedValue, null, 'undisclosed values sort last');
    });

    it('pages results with correct totals', async () => {
      const first = await search('pageSize=5&page=1&status=all');
      const last = await search('pageSize=5&page=3&status=all');
      assert.deepEqual([first.body.total, first.body.pages, first.body.items.length, last.body.items.length], [12, 3, 5, 2]);
      const seen = new Set();
      for (const p of [1, 2, 3]) (await search(`pageSize=5&page=${p}&status=all`)).body.items.forEach((t) => seen.add(t.id));
      assert.equal(seen.size, 12, 'no tender repeated or skipped across pages');
    });

    it('returns facet counts that respect the other filters', async () => {
      const res = await search('facets=1&q=meter');
      const depts = Object.fromEntries(res.body.facets.departments.map((d) => [d.label, d.count]));
      assert.deepEqual(depts, { 'Public Health Engineering Department': 2 });
      const all = await search('facets=1&status=all');
      assert.equal(all.body.facets.departments.find((d) => d.label === 'Public Works Department').count, 6);
      // A facet ignores its own filter so the user can still see the alternatives.
      const phed = idOf('Public Health Engineering Department', masters.departments);
      const withFilter = await search(`facets=1&status=all&departmentIds=${phed}`);
      assert.ok(withFilter.body.facets.departments.length > 1);
    });
  });

  describe('tender detail and watchlist', () => {
    it('returns full detail with documents and BOQ, and 404 for unknown ids', async () => {
      const res = await user.get(`/tenders/${ids[3]}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.tender.ref, `TND-${String(ids[3]).padStart(6, '0')}`);
      assert.deepEqual(res.body.tender.boqItems.map((b) => b.name), ['Bitumen VG-30', 'RCC M30']);
      assert.equal(res.body.tender.documents[0].name, 'NIT.pdf');
      assert.equal(res.body.tender.documents[0].downloadable, false, 'no link is offered when the source gave none');
      assert.equal((await user.get('/tenders/99999999')).status, 404);
      assert.equal((await user.get('/tenders/abc')).status, 400);
    });

    it('shows missing figures as null, never zero', async () => {
      const t = (await user.get(`/tenders/${ids[4]}`)).body.tender;
      assert.equal(t.estimatedValue, null);
      const closed = (await user.get(`/tenders/${ids[5]}`)).body.tender;
      assert.equal(closed.status, 'Closed');
    });

    it('lets a user watch, annotate and unwatch a tender', async () => {
      assert.equal((await user.put(`/tenders/${ids[0]}/watch`).send({ notes: 'Call PHED engineer' })).status, 204);
      const detail = (await user.get(`/tenders/${ids[0]}`)).body.tender;
      assert.equal(detail.watchlisted, true);
      assert.equal(detail.watchNotes, 'Call PHED engineer');
      assert.deepEqual(titles(await search('watchlisted=true&status=all')), ['Supply and installation of ultrasonic water meters with AMR']);
      assert.equal((await search(`q=meter`)).body.items.find((t) => t.id === ids[0]).watchlisted, true);

      assert.equal((await user.delete(`/tenders/${ids[0]}/watch`)).status, 204);
      assert.equal((await search('watchlisted=true&status=all')).body.total, 0);
      assert.equal((await user.put('/tenders/99999999/watch').send({})).status, 404);
    });

    it('keeps each person\'s watchlist private, even inside one organization', async () => {
      await user.put(`/tenders/${ids[2]}/watch`).send({});
      const colleague = await signIn(ctx.app, 'a2@a.test');
      assert.equal((await colleague.get('/tenders?watchlisted=true&status=all')).body.total, 0);
      assert.equal((await otherOrgUser.get('/tenders?watchlisted=true&status=all')).body.total, 0);
      assert.equal((await otherOrgUser.get(`/tenders/${ids[2]}`)).body.tender.watchlisted, false);
      await user.delete(`/tenders/${ids[2]}/watch`);
    });
  });

  describe('saved searches', () => {
    it('saves, lists and deletes a named filter combination', async () => {
      const created = await user.post('/saved-searches').send({ name: 'MP roads', filters: { q: 'road', status: 'open', stateIds: [1], junk: 'ignored' } });
      assert.equal(created.status, 201);
      assert.equal(created.body.search.filters.q, 'road');
      assert.equal('junk' in created.body.search.filters, false, 'unknown keys are dropped');
      const list = await user.get('/saved-searches');
      assert.deepEqual(list.body.searches.map((s) => s.name), ['MP roads']);
      assert.equal((await user.delete(`/saved-searches/${created.body.search.id}`)).status, 204);
      assert.equal((await user.delete(`/saved-searches/${created.body.search.id}`)).status, 404);
    });

    it('keeps saved searches private to their owner', async () => {
      const mine = await user.post('/saved-searches').send({ name: 'Private', filters: { q: 'solar' } });
      assert.equal((await otherOrgUser.get('/saved-searches')).body.searches.length, 0);
      assert.equal((await otherOrgUser.delete(`/saved-searches/${mine.body.search.id}`)).status, 404);
      await user.delete(`/saved-searches/${mine.body.search.id}`);
    });

    it('validates what is saved and caps how many', async () => {
      assert.equal((await user.post('/saved-searches').send({ name: '', filters: {} })).status, 400);
      assert.equal((await user.post('/saved-searches').send({ name: 'Bad', filters: { valueMin: 'abc' } })).status, 400);
      for (let i = 0; i < 50; i++) await user.post('/saved-searches').send({ name: `S${i}`, filters: {} });
      assert.equal((await user.post('/saved-searches').send({ name: 'One too many', filters: {} })).status, 409);
      for (const s of (await user.get('/saved-searches')).body.searches) await user.delete(`/saved-searches/${s.id}`);
    });
  });

  describe('Excel export', () => {
    it('exports exactly the filtered list, with unpublished figures written as text', async () => {
      const res = await user.get('/tenders/export.xlsx?status=all').buffer(true).parse(binary);
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'], /spreadsheetml/);
      assert.match(res.headers['content-disposition'], /attachment; filename="tenders-\d{4}-\d{2}-\d{2}\.xlsx"/);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.body);
      const ws = wb.getWorksheet('Tenders');
      assert.equal(ws.actualRowCount, 13, 'header + 12 tenders');
      const header = ws.getRow(1).values.slice(1);
      assert.deepEqual(header.slice(0, 4), ['Ref', 'Tender number', 'Tender / bid ID', 'Title']);
      const rows = [];
      ws.eachRow((row, n) => { if (n > 1) rows.push(Object.fromEntries(header.map((h, i) => [h, row.getCell(i + 1).value]))); });
      const rural = rows.find((r) => r.Title === 'Repair of rural road under PMGSY');
      assert.equal(rural['Estimated value (INR)'], 'Not disclosed');
      assert.equal(rows.find((r) => r.Title === 'Four laning of NH-48 highway section')['Estimated value (INR)'], 25_000_000);
    });

    it('applies the same filters as the screen', async () => {
      const res = await user.get('/tenders/export.xlsx?q=meter').buffer(true).parse(binary);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.body);
      assert.equal(wb.getWorksheet('Tenders').actualRowCount, 3);
    });
  });

  describe('dashboard', () => {
    it('computes figures from the data, counting undisclosed values separately', async () => {
      const res = await user.get('/dashboard');
      assert.equal(res.status, 200);
      const { kpis, byDepartment, byState, monthly, valueBands, closingSoon } = res.body;
      assert.equal(kpis.openTenders, 11);
      assert.equal(kpis.openValueUndisclosed, 1);
      assert.equal(kpis.openWithValue + kpis.openValueUndisclosed, kpis.openTenders);
      assert.equal(kpis.closingSoon, 1);
      assert.equal(kpis.openValueKnown, 12_000_000 + 3_000_000 + 485_000_000 + 25_000_000 + 800_000 + 300_000_000 + 7_000_000 + 9_000_000 + 2_000_000 + 1_500_000);
      assert.equal(Object.values(valueBands).reduce((a, b) => a + b, 0), kpis.openTenders, 'bands add up to the open total');
      assert.equal(valueBands.undisclosed, 1);
      assert.equal(monthly.length, 6);
      assert.equal(monthly.reduce((a, m) => a + m.count, 0), 12);
      assert.ok(Math.abs(byState.reduce((a, s) => a + s.share, 0) - 100) < 0.5);
      assert.equal(byDepartment[0].label, 'Public Works Department');
      assert.deepEqual(closingSoon.map((t) => t.title), ['Construction of 100-bed hospital building']);
      assert.equal(kpis.matchedToAlertsThisWeek, 0);
      assert.ok(res.body.dataAsOf);
    });

    it('returns personalized "for you" blocks and observes the value range from the user\'s searches', async () => {
      const base = await user.get('/dashboard');
      assert.equal(base.status, 200);
      assert.ok(base.body.interest, 'has an interest block');
      for (const key of ['bestMatches', 'latestInterest', 'closingInterest', 'savedClosing']) {
        assert.ok(Array.isArray(base.body[key]), `${key} is an array`);
      }
      // The value band is never asked for — it is observed from the value filters the
      // user actually searches with. Run one such search (with a text term so it is
      // logged), then it shows up on the dashboard.
      await user.get('/tenders?q=hospital&valueMin=1000000&valueMax=50000000&page=1');
      const after = await user.get('/dashboard');
      assert.equal(after.body.interest.valueMin, 1_000_000);
      assert.equal(after.body.interest.valueMax, 50_000_000);
    });

    it('does not error when an alert keyword contains punctuation (tsquery safety)', async () => {
      const created = await user.post('/alert-profiles').send({ name: 'Punny', keywords: ['a/c', 'r.c.c.', 'c++ & steel', '(x'] });
      assert.equal(created.status, 201);
      const res = await user.get('/dashboard');
      assert.equal(res.status, 200, `dashboard must not 500 on punctuation keywords: ${JSON.stringify(res.body)}`);
      assert.ok(Array.isArray(res.body.bestMatches));
    });

    it('records a recently viewed tender and surfaces it on the dashboard', async () => {
      const list = await user.get('/tenders');
      const id = list.body.items[0]?.id;
      assert.ok(id, 'there is a tender to open');
      await user.get(`/tenders/${id}`); // opening the detail records the view
      const res = await user.get('/dashboard');
      assert.ok(res.body.recentlyViewed.some((t) => t.id === id), 'recently viewed includes the opened tender');
    });

    it('requires sign-in', async () => {
      assert.equal((await anon(ctx.app).get('/dashboard')).status, 401);
    });
  });

  // Searching by an identifier. Three different ids reach a user: the portal's
  // own Tender / Bid ID (what the dossier tells them to copy and paste into the
  // source portal), the department's reference / NIT number, and our own TND
  // reference. All three have to find the tender, or the id on the screen is
  // useless for looking anything up.
  //
  // These tenders are seeded last, after the dashboard tests that assert exact
  // catalogue counts.
  describe('tender ID search and filter', () => {
    let gepnicId;
    before(async () => {
      [gepnicId] = await seedTenders(ctx.db, [
        tenderDto({
          tender_id: '2026_PWD_123456_1',
          tender_no: 'PWD/IDN/2026/4471',
          tender_summary: 'Strengthening of approach embankment at Dewas',
          city: 'Indore',
          dueInDays: 26,
        }),
        tenderDto({
          tender_id: 'GEM/2026/B/8153983',
          tender_no: 'GEM/2026/B/8153983',
          tender_summary: 'Supply of office furniture to the district collectorate',
          city: 'Indore',
          dueInDays: 27,
        }),
      ]);
    });

    const foundTitles = async (qs) => titles(await search(qs));

    it("finds a tender by the portal's own tender ID", async () => {
      assert.deepEqual(await foundTitles('tenderId=2026_PWD_123456_1'), ['Strengthening of approach embankment at Dewas']);
    });

    it('finds a tender by a GeM bid number, whatever case it is typed in', async () => {
      const expected = ['Supply of office furniture to the district collectorate'];
      assert.deepEqual(await foundTitles(`tenderId=${encodeURIComponent('GEM/2026/B/8153983')}`), expected);
      assert.deepEqual(await foundTitles(`tenderId=${encodeURIComponent('gem/2026/b/8153983')}`), expected, 'case-insensitive');
    });

    it("finds a tender by the department's reference number", async () => {
      assert.deepEqual(await foundTitles(`tenderId=${encodeURIComponent('PWD/IDN/2026/4471')}`), ['Strengthening of approach embankment at Dewas']);
    });

    it('accepts part of an id, since people paste the tail of a long NIT number', async () => {
      assert.deepEqual(await foundTitles('tenderId=123456'), ['Strengthening of approach embankment at Dewas']);
      assert.deepEqual(await foundTitles(`tenderId=${encodeURIComponent('IDN/2026')}`), ['Strengthening of approach embankment at Dewas']);
    });

    it('finds a tender by our own TND reference, padded or not', async () => {
      const expected = ['Strengthening of approach embankment at Dewas'];
      assert.deepEqual(await foundTitles(`tenderId=TND-${String(gepnicId).padStart(6, '0')}`), expected);
      assert.deepEqual(await foundTitles(`tenderId=TND-${gepnicId}`), expected, 'padding is optional');
      assert.deepEqual(await foundTitles(`tenderId=tnd${gepnicId}`), expected, 'case and separator are optional');
    });

    it('narrows rather than widens: the id filter ANDs with the other filters', async () => {
      assert.equal((await search('tenderId=2026_PWD_123456_1&q=embankment')).body.total, 1);
      assert.equal((await search('tenderId=2026_PWD_123456_1&q=furniture')).body.total, 0, 'id and keyword must both match');
      assert.equal((await search('tenderId=2026_PWD_123456_1&valueMin=900000000')).body.total, 0);
    });

    it('also accepts an id pasted into the keyword box', async () => {
      assert.deepEqual(await foundTitles('q=2026_PWD_123456_1'), ['Strengthening of approach embankment at Dewas']);
      assert.deepEqual(await foundTitles(`q=${encodeURIComponent('PWD/IDN/2026/4471')}`), ['Strengthening of approach embankment at Dewas']);
    });

    it('refuses a value under three characters instead of scanning the catalogue', async () => {
      // A fragment that short cannot use the trigram indexes, so it would be a
      // sequential scan over every tender -- triggered by a single keystroke.
      // The limit is enforced rather than quietly ignored, so a caller is told.
      for (const value of ['2', '20']) {
        const res = await search(`tenderId=${value}`);
        assert.equal(res.status, 400, `tenderId=${value} should be rejected`);
      }
      assert.equal((await search('tenderId=123')).status, 200, 'three characters is enough');
    });

    it('returns nothing, rather than everything, for an id that matches no tender', async () => {
      assert.equal((await search('tenderId=2026_NOSUCH_999999_9')).body.total, 0);
    });

    it('treats LIKE wildcards in the id as literal characters', async () => {
      // Unescaped, "%" is "anything", so "%%%" would return the whole
      // catalogue and "2026_PWD%" would match the GePNIC id below.
      assert.equal((await search(`tenderId=${encodeURIComponent('%%%')}`)).body.total, 0);
      assert.equal((await search(`tenderId=${encodeURIComponent('2026_PWD%')}`)).body.total, 0);
      // Unescaped, "_" is "any one character", so "2026_PWD" would also match
      // "2026-PWD" or "2026xPWD". Taken literally it matches only the
      // GePNIC-style id that really contains those underscores.
      assert.deepEqual(titles(await search('tenderId=2026_PWD')), ['Strengthening of approach embankment at Dewas']);
      assert.equal((await search('tenderId=2026-PWD')).body.total, 0, 'the underscore is not a wildcard');
    });

    it('survives hostile input in the id filter', async () => {
      for (const v of [`'; DROP TABLE tenders; --`, '\\', 'x'.repeat(130), '😀', '../../etc/passwd']) {
        const res = await search(`tenderId=${encodeURIComponent(v)}`);
        assert.ok(res.status === 200 || res.status === 400, `tenderId=${v.slice(0, 15)} gave ${res.status}`);
      }
      assert.ok((await ctx.db.withContext(SYSTEM, (q) => q.one('SELECT count(*)::int AS n FROM tenders'))).n >= 14);
    });

    it('carries the id filter into the Excel export', async () => {
      const res = await user.get('/tenders/export.xlsx?tenderId=2026_PWD_123456_1').buffer().parse(binary);
      assert.equal(res.status, 200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.body);
      const sheet = wb.worksheets[0];
      const rows = [];
      sheet.eachRow((row, n) => { if (n > 1) rows.push(row); });
      assert.equal(rows.length, 1, 'export holds exactly the one matching tender');
    });
  });
});
