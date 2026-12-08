import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { awardActivityPayload, fetchGemAwardActivity } from '../src/services/ingestion/sources/gem/awardActivity.js';
import { addDays, istDay } from '../src/services/ingestion/sources/gem/gem.js';
import {
  _resetGemAwardActivitySnapshot, getGemAwardActivitySnapshot, refreshGemAwardActivity, setGemAwardActivitySnapshot,
} from '../src/services/gemAwardActivity.js';

const NOW = Date.parse('2026-12-08T06:00:00Z');
const CATS = [
  { key: 'laptops', label: 'Laptops', type: 'goods', group: 'it-products', seed: ['laptop'] },
  { key: 'catering', label: 'Catering', type: 'service', group: 'facility-catering', seed: ['catering service'] },
  { key: 'buses', label: 'Buses', type: 'goods', group: 'automobiles', seed: ['bus'] },
  { key: 'err-cat', label: 'Boom', type: 'goods', group: 'it-products', seed: ['boom'] },
];

const ok = (body) => ({ ok: true, status: 200, headers: { getSetCookie: () => [], get: () => null }, text: async () => body });

/**
 * A faithful fake of GeM's session handshake: GET /all-bids hands out a CSRF
 * token (so createGemSession is exercised for real), POST /all-bids-data returns
 * a Solr count. `counts({term, recent, ongoing})` -> numFound, null => HTTP 404
 * ("no data" = 0). Terms in `failTerms` get an HTTP 500 (a retryable error).
 */
function fakeGem({ counts, failTerms = new Set(), throwOpen = false }) {
  const calls = { opens: 0, posts: 0 };
  const impl = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/all-bids')) {
      calls.opens++;
      if (throwOpen) throw new Error('network down');
      return { ok: true, status: 200, headers: { getSetCookie: () => ['sid=1; Path=/'], get: () => null }, text: async () => '<x>{"csrf_bd_gem_nk":"TESTTOKEN1234"}</x>' };
    }
    calls.posts++;
    const payload = JSON.parse(new URLSearchParams(opts.body).get('payload'));
    const term = payload.param.searchBid || '';
    const recent = Boolean(payload.filter.byEndDate?.from);
    const ongoing = payload.filter.bidStatusType === 'ongoing_bids';
    if (failTerms.has(term)) return { ok: true, status: 500, headers: { getSetCookie: () => [], get: () => null }, text: async () => '<html>busy</html>' };
    const n = counts({ term, recent, ongoing });
    if (n == null) return ok('{"code":404,"message":"No data found"}');
    return ok(JSON.stringify({ code: 200, response: { response: { numFound: n, start: 0, docs: [] } } }));
  };
  return { impl, calls };
}

const standardCounts = ({ term, recent, ongoing }) => {
  if (ongoing) return 300;
  if (term === '') return recent ? 5000 : 2_000_000;
  if (term === 'laptop') return recent ? 100 : 1000;
  if (term === 'catering service') return recent ? 500 : 600;
  if (term === 'bus') return null; // 404 => 0 awarded
  return 7; // unused
};

describe('awardActivityPayload', () => {
  it('builds the awarded filter by default', () => {
    const p = awardActivityPayload({});
    assert.equal(p.page, 1);
    assert.deepEqual(p.param, { searchBid: '', searchType: 'fullText' });
    assert.equal(p.filter.bidStatusType, 'bidrastatus');
    assert.equal(p.filter.byStatus, 'bid_awarded');
    assert.deepEqual(p.filter.byEndDate, { from: '', to: '' });
  });

  it('switches to the ongoing filter with no byStatus', () => {
    const p = awardActivityPayload({ status: 'ongoing' });
    assert.equal(p.filter.bidStatusType, 'ongoing_bids');
    assert.equal(p.filter.byStatus, undefined);
  });

  it('carries the search term and date window', () => {
    const p = awardActivityPayload({ searchBid: 'laptop', from: '2026-01-01', to: '2026-02-01' });
    assert.equal(p.param.searchBid, 'laptop');
    assert.deepEqual(p.filter.byEndDate, { from: '2026-01-01', to: '2026-02-01' });
  });
});

describe('fetchGemAwardActivity', () => {
  it('counts totals + per-category awarded and recent, and derives the window', async () => {
    const { impl, calls } = fakeGem({ counts: standardCounts, failTerms: new Set(['boom']) });
    const snap = await fetchGemAwardActivity({
      categories: CATS, fetchImpl: impl, requestDelayMs: 0, recentDays: 90, now: () => NOW, userAgent: 'test',
    });

    assert.equal(snap.source, 'gem');
    assert.equal(snap.awardedTotal, 2_000_000);
    assert.equal(snap.recentAwarded, 5000);
    assert.equal(snap.ongoingTotal, 300);
    assert.equal(snap.recentDays, 90);
    assert.equal(snap.window.to, istDay(NOW));
    assert.equal(snap.window.from, addDays(istDay(NOW), -90));
    assert.equal(snap.sessions, 1); // one session served every query
    // 3 totals + 2 per category x 4 categories = 11 POSTs, one GET to open.
    assert.equal(calls.posts, 11);
    assert.equal(calls.opens, 1);
  });

  it('ranks categories by recent activity, treats 404 as 0, and a failed query as null', async () => {
    const { impl } = fakeGem({ counts: standardCounts, failTerms: new Set(['boom']) });
    const snap = await fetchGemAwardActivity({
      categories: CATS, fetchImpl: impl, requestDelayMs: 0, now: () => NOW,
    });
    assert.deepEqual(snap.categories.map((c) => c.key), ['catering', 'laptops', 'buses', 'err-cat']);

    const bus = snap.categories.find((c) => c.key === 'buses');
    assert.equal(bus.awardedTotal, 0); // 404 = no data = 0, not null
    assert.equal(bus.awardedRecent, 0);

    const err = snap.categories.find((c) => c.key === 'err-cat');
    assert.equal(err.awardedTotal, null); // HTTP 500 swallowed -> null, run survives
    assert.equal(err.awardedRecent, null);
  });

  it('fails when GeM cannot be reached at all', async () => {
    const { impl } = fakeGem({ counts: standardCounts, throwOpen: true });
    await assert.rejects(
      () => fetchGemAwardActivity({ categories: CATS, fetchImpl: impl, requestDelayMs: 0, now: () => NOW }),
      /reach GeM|GeM/i
    );
  });
});

describe('gemAwardActivity cache', () => {
  afterEach(() => _resetGemAwardActivitySnapshot());

  it('stores and returns the snapshot', () => {
    assert.equal(getGemAwardActivitySnapshot(), null);
    setGemAwardActivitySnapshot({ awardedTotal: 5 });
    assert.deepEqual(getGemAwardActivitySnapshot(), { awardedTotal: 5 });
    _resetGemAwardActivitySnapshot();
    assert.equal(getGemAwardActivitySnapshot(), null);
  });

  it('refreshGemAwardActivity computes and caches via injected fetch', async () => {
    const { impl } = fakeGem({ counts: standardCounts });
    const snap = await refreshGemAwardActivity({
      gem: { requestDelayMs: 0, awardActivity: { recentDays: 90, maxCategories: 46 } },
      crawler: { userAgent: 'test', timeoutMs: 1000 },
      overrides: { categories: CATS, fetchImpl: impl, requestDelayMs: 0, now: () => NOW },
    });
    assert.equal(snap.awardedTotal, 2_000_000);
    assert.equal(getGemAwardActivitySnapshot(), snap);
  });
});
