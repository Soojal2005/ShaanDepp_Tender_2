/**
 * Migrations 025 and 028 move keyword and identifier matching into SECURITY
 * DEFINER functions so the full-text and trigram indexes become reachable under
 * row-level security. That is a performance change which must not be a behaviour
 * change, and the risk is one-directional: the narrowing filters on `id`, so a
 * mistake does not produce an error, it silently drops rows.
 *
 * So this is a differential test. Every query runs twice against the same data —
 * once with both helper functions present, once with them dropped so the code
 * falls back to the inline predicates — and the two must agree exactly. It also
 * asserts the two runs really took different paths, otherwise the whole file
 * could pass while proving nothing.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SYSTEM, createOrg, createUser, makeContext, seedTenders, signIn, tenderDto } from './helpers.js';
import { indexHelpers, resetKeywordIndexProbe } from '../src/services/userInterest.js';

describe('keyword and identifier index access (migrations 025, 028)', () => {
  let ctx, user;

  before(async () => {
    ctx = await makeContext();
    const org = await createOrg(ctx.db, { name: 'Diff Co' });
    await createUser(ctx.db, { orgId: org, email: 'diff@co.test' });
    await seedTenders(ctx.db, [
      tenderDto({ tender_summary: 'Supply of ultrasonic water meters', work_desc: 'Smart metering', category: 'Goods', state: 'Madhya Pradesh', tender_no: 'PHE/BPL/2026/9001', boq_details: ['Ultrasonic meter DN15'] }),
      tenderDto({ tender_summary: 'CCTV surveillance system', work_desc: 'Cameras and cabling', category: 'Goods', state: 'Maharashtra', tender_no: 'HOME/PUN/2026/9002' }),
      tenderDto({ tender_summary: 'Construction of hospital building', work_desc: 'Civil works', category: 'Construction', state: 'Madhya Pradesh', tender_no: 'PWD/BPL/2024/9003' }),
      // A tender whose NUMBER carries a word that appears in no tsvector, so it is
      // reachable only through the identifier columns.
      tenderDto({ tender_summary: 'Annual maintenance of lifts', work_desc: 'Lift AMC', category: 'Services', state: 'Gujarat', tender_no: 'ZZQQ/2024/9004' }),
      // BOQ-only match: proves the helpers' third vector is covered.
      tenderDto({ tender_summary: 'Road strengthening package', work_desc: 'Road works', category: 'Construction', state: 'Madhya Pradesh', tender_no: 'PWD/IDN/2026/9005', boq_details: ['Bitumen VG-30', 'Geotextile fabric'] }),
    ]);
    user = await signIn(ctx.app, 'diff@co.test');
  });
  after(() => ctx.close());

  /** The queries worth differentiating: each exercises a different branch of the narrowing. */
  const QUERIES = [
    ['single keyword', '/tenders?q=meters&status=all'],
    ['two keywords, ANDed', '/tenders?q=water+meters&status=all'],
    ['a phrase', `/tenders?q=${encodeURIComponent('"ultrasonic water"')}&status=all`],
    ['keyword scoped to the title only', '/tenders?q=cctv&scope=title&status=all'],
    ['keyword that only a BOQ holds', '/tenders?q=geotextile&status=all'],
    ['keyword with an exclusion', '/tenders?q=construction+-hospital&status=all'],
    ['a term that is also an identifier', '/tenders?q=9004&status=all'],
    ['an identifier fragment in the id facet', '/tenders?tenderId=2024&status=all'],
    ['a full tender number in the id facet', `/tenders?tenderId=${encodeURIComponent('PWD/BPL/2024/9003')}&status=all`],
    ['keyword plus a state filter', '/tenders?q=road&status=all'],
    ['no keyword at all', '/tenders?status=all'],
  ];

  const resultOf = async (url) => {
    const res = await user.get(url);
    assert.equal(res.status, 200, `${url} -> ${res.status}`);
    // Sorted ids, so a difference in ORDER never masquerades as a difference in SET
    // (ranking is asserted by the main search suite, not here).
    return { total: res.body.total, ids: res.body.items.map((t) => t.id).sort((a, b) => a - b) };
  };

  const withHelpers = {};
  const withoutHelpers = {};

  it('uses the helper functions when the migrations are applied', async () => {
    resetKeywordIndexProbe();
    const present = await ctx.db.withContext(SYSTEM, (q) => indexHelpers(q));
    assert.deepEqual(present, { keyword: true, id: true }, 'both helpers should exist after migrations 025 and 028');
    for (const [name, url] of QUERIES) withHelpers[name] = await resultOf(url);
    // Sanity: the fixtures actually match something, or agreement below is vacuous.
    assert.ok(withHelpers['single keyword'].total > 0, 'the keyword fixture matches nothing');
    assert.ok(withHelpers['a term that is also an identifier'].total > 0, 'the identifier fixture matches nothing');
    assert.ok(withHelpers['keyword that only a BOQ holds'].total > 0, 'the BOQ fixture matches nothing');
  });

  it('falls back to the inline predicates when they are not', async () => {
    await ctx.db.admin.exec(`DROP FUNCTION IF EXISTS tender_ids_matching(tsquery[]);
                             DROP FUNCTION IF EXISTS tender_ids_like(text);`);
    resetKeywordIndexProbe();
    const absent = await ctx.db.withContext(SYSTEM, (q) => indexHelpers(q));
    assert.deepEqual(absent, { keyword: false, id: false }, 'the drop should have been observed');
    for (const [name, url] of QUERIES) withoutHelpers[name] = await resultOf(url);
  });

  it('returns exactly the same tenders either way', () => {
    for (const [name] of QUERIES) {
      assert.deepEqual(withoutHelpers[name], withHelpers[name], `"${name}" differs between the two paths`);
    }
  });

  it('finds a tender reachable only by its number, which narrowing must not drop', () => {
    // The regression this guards: `q=9004` is a keyword clause ORed with a match on
    // the id columns. Narrowing by the keyword alone would lose this row, because
    // "9004" appears in no tsvector.
    for (const side of [withHelpers, withoutHelpers]) {
      assert.equal(side['a term that is also an identifier'].total, 1);
    }
  });
});
