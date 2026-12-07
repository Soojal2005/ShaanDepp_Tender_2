/**
 * The opportunity analytics endpoint: upcoming projects and live tenders for
 * what a subscriber sells, as figures, departments, places, cadence and a
 * forecast (see services/opportunities.js for what each number means).
 *
 * Keywords default to the subscriber's own — the keywords of their active alert
 * profiles, which registration seeded from their industry — so the report is
 * theirs without any set-up. They can narrow or widen the scope on the screen,
 * and the answer says which keywords it actually used.
 *
 * The report costs one sequential scan of the tender table on a database where
 * row-level security blocks the full-text indexes, which is ~20 s on the live
 * data today. It is therefore cached briefly per scope: the underlying tenders
 * only change when a crawl runs (hours apart), so a few minutes of staleness
 * costs nothing and the screen stays usable while filters are explored.
 */
import { Router } from 'express';
import ExcelJS from 'exceljs';
import { requireAuth, withUserDb } from '../auth/middleware.js';
import { asyncHandler } from '../errors.js';
import { seedForCategory } from '../content/marketCategories.js';
import { DEFAULTS, GOV_LEVELS, opportunityReport } from '../services/opportunities.js';
import { listView } from '../services/tenderSearch.js';
import { loadUserInterest } from '../services/userInterest.js';
import { parse, z } from '../validate.js';

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 60;
const cache = new Map();

/** Cached report, or compute and keep it. Keyed by the exact scope and reader. */
async function cached(key, build) {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return { ...hit.value, computedAt: hit.at };
  const value = await build();
  const at = new Date().toISOString();
  cache.set(key, { value, at, until: Date.now() + CACHE_TTL_MS });
  // Drop the oldest entries first (Map keeps insertion order).
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return { ...value, computedAt: at };
}

/** Clear the memo — used by the tests, and harmless elsewhere. */
export const resetOpportunityCache = () => cache.clear();

// Query parameters arrive as a single string, a repeated string, or a comma list.
const words = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : [v])
    .flatMap((s) => String(s).split(','))
    .map((s) => s.trim())
    .filter(Boolean));

const scopeSchema = z.object({
  keywords: words.optional(),
  // A GeM market-category key (content/marketCategories.js): when given, its seed
  // terms are the scope, so the pipeline report covers that whole product/service
  // line. Explicit `keywords` still win over it.
  marketCategory: z.string().trim().max(80).optional(),
  levels: words.optional(),
  stateIds: words.optional(),
  months: z.coerce.number().int().min(3).max(36).optional(),
});

/**
 * Work out the scope from the query and, when no keywords were asked for, from
 * the subscriber's own interest.
 */
async function resolveScope(q, userId, query) {
  const input = parse(scopeSchema, query);
  const asked = input.keywords !== undefined;
  const categorySeeds = input.marketCategory ? seedForCategory(input.marketCategory) : [];
  let keywords = input.keywords ?? [];
  let keywordSource = asked ? 'custom' : 'none';

  if (!asked && categorySeeds.length) {
    keywords = categorySeeds;
    keywordSource = 'category';
  } else if (!asked) {
    const interest = await loadUserInterest(q, userId);
    keywords = interest.keywords ?? [];
    keywordSource = keywords.length ? 'profile' : 'none';
  }
  // De-duplicate case-insensitively and cap, so one subscriber with a hundred
  // keywords cannot make the statement unbounded.
  const seen = new Set();
  keywords = keywords.filter((k) => {
    const low = k.toLowerCase();
    if (seen.has(low) || low.length > 80) return false;
    seen.add(low);
    return true;
  }).slice(0, DEFAULTS.maxKeywords);

  const levels = (input.levels ?? []).filter((l) => GOV_LEVELS.includes(l));
  const stateIds = [...new Set((input.stateIds ?? [])
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n > 0))].slice(0, 20);

  return {
    userId,
    keywords,
    marketCategory: input.marketCategory ?? null,
    levels,
    stateIds,
    lookbackMonths: input.months ?? DEFAULTS.lookbackMonths,
    horizonDays: DEFAULTS.horizonDays,
    keywordSource: keywords.length ? keywordSource : 'none',
  };
}

const cacheKey = (scope) => JSON.stringify([
  scope.userId, [...scope.keywords].sort(), [...scope.levels].sort(),
  [...scope.stateIds].sort((a, b) => a - b), scope.lookbackMonths,
]);

/** Build the report for a request, with the tender lists shaped like the rest of the app. */
async function buildFor(req) {
  return withUserDb(req, async (q) => {
    const scope = await resolveScope(q, req.auth.user.id, req.query);
    const report = await cached(cacheKey(scope), () => opportunityReport(q, scope));
    return {
      scope: {
        keywords: scope.keywords,
        keywordSource: scope.keywordSource,
        marketCategory: scope.marketCategory,
        levels: scope.levels,
        stateIds: scope.stateIds,
        lookbackMonths: scope.lookbackMonths,
        horizonDays: scope.horizonDays,
      },
      ...report,
      // The three tender lists go through the same view the search and dashboard
      // use, so a card on this screen behaves exactly like a card anywhere else.
      largestLive: report.largestLive.map((r) => ({ ...listView(r), govLevel: r.gov_level })),
      closingSoon: report.closingSoon.map((r) => ({ ...listView(r), govLevel: r.gov_level })),
      announced: report.announced.map((r) => ({ ...listView(r), govLevel: r.gov_level })),
    };
  });
}

const CADENCE_LABEL = {
  continuous: 'Continuous (weekly or faster)',
  monthly: 'About monthly',
  quarterly: 'About quarterly',
  half_yearly: 'About half-yearly',
  annual: 'About yearly',
  occasional: 'Occasional',
  once: 'Seen once in the window',
};
// Why a cycle has no date against it. "No rhythm" and "the date came and went"
// are different findings and the workbook must not confuse them.
const FORECAST_NOTE = {
  expected: (g) => `${g.expectedNext.overdue ? 'Due now' : `About ${g.expectedNext.daysAway} days away`}`
    + ` (${g.expectedNext.from.slice(0, 10)} to ${g.expectedNext.to.slice(0, 10)})`,
  lapsed: (g) => `Overdue by about ${g.overdueByDays} days — nothing published since`,
  beyond_horizon: () => 'Next turn falls beyond the forecast horizon',
  no_rhythm: () => 'Not enough history to forecast',
};
const LEVEL_LABEL = {
  Central: 'Central Government',
  State: 'State Government',
  PSU: 'Public-sector undertaking',
  Municipal: 'Municipal body',
  Other: 'Not classified',
};

export function opportunityRoutes() {
  const r = Router();
  r.use(requireAuth);

  r.get('/', asyncHandler(async (req, res) => {
    res.json(await buildFor(req));
  }));

  /**
   * The same report as a workbook, one sheet per question it answers. A figure
   * the source never published is written as text ("Not disclosed"), never as a
   * zero that could be mistaken for a real amount.
   */
  r.get('/export.xlsx', asyncHandler(async (req, res) => {
    const data = await buildFor(req);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="opportunity-pipeline-${stamp}.xlsx"`);

    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
    const money = (v) => (v === null || v === undefined ? 'Not disclosed' : Number(v));
    const date = (v) => (v ? new Date(v) : '');
    const liveRow = (t) => ({
      ref: t.ref, tenderId: t.tenderId ?? '', title: t.title, department: t.department ?? '',
      level: LEVEL_LABEL[t.govLevel] ?? t.govLevel, state: t.state ?? '',
      value: money(t.estimatedValue), published: date(t.publishDate), deadline: date(t.deadline),
      link: t.portalUrl ?? '',
    });

    const sheet = (name, columns, rows) => {
      const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = columns;
      ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B4F4A' } };
      ws.getRow(1).commit();
      for (const row of rows) ws.addRow(row).commit();
      ws.commit();
    };

    const s = data.summary;
    sheet('Summary', [
      { header: 'Figure', key: 'k', width: 46 },
      { header: 'Value', key: 'v', width: 34 },
    ], [
      { k: 'Keywords used', v: data.scope.keywords.join(', ') || 'All tenders (no keywords set)' },
      { k: 'Government levels', v: data.scope.levels.length ? data.scope.levels.map((l) => LEVEL_LABEL[l]).join(', ') : 'All' },
      { k: 'History window', v: `${data.scope.lookbackMonths} months` },
      { k: 'Forecast horizon', v: `${data.scope.horizonDays} days` },
      { k: 'Live tenders you can bid on now', v: s.liveTenders },
      { k: '— closing within 7 days', v: s.closingIn7Days },
      { k: '— closing within 72 hours', v: s.closingIn72Hours },
      { k: 'Published value of those live tenders (INR)', v: s.liveValue },
      { k: '— live tenders with no published value', v: s.liveValueUndisclosed },
      { k: 'Largest single live tender (INR)', v: money(s.largestLive) },
      { k: 'Upcoming projects — announced, bidding not yet open', v: s.upcomingAnnounced },
      { k: 'Upcoming projects — expected from past cycles (forecast)', v: s.upcomingExpected },
      { k: 'Departments buying this', v: s.departments },
      { k: 'States and union territories', v: s.states },
      { k: 'Tenders published in the window', v: s.publishedInWindow },
      { k: '— in the last 30 days', v: s.newLast30Days },
      { k: '— in the last 7 days', v: s.newLast7Days },
      { k: 'Recurring procurement cycles found', v: s.recurringCycles },
      { k: 'Tender data as of', v: date(s.dataAsOf) },
      { k: 'Report generated', v: new Date() },
    ]);

    sheet('Demand by keyword', [
      { header: 'Keyword', key: 'keyword', width: 30 },
      { header: 'Live tenders', key: 'live', width: 14 },
      { header: 'Announced (not yet open)', key: 'announced', width: 24 },
      { header: `Published in ${data.scope.lookbackMonths} months`, key: 'history', width: 26 },
      { header: 'Published value of live (INR)', key: 'liveValue', width: 28, style: { numFmt: '#,##0' } },
    ], data.byKeyword);

    sheet('Government level', [
      { header: 'Level', key: 'level', width: 28 },
      { header: 'Live tenders', key: 'live', width: 14 },
      { header: 'Announced', key: 'announced', width: 14 },
      { header: 'Published value of live (INR)', key: 'liveValue', width: 28, style: { numFmt: '#,##0' } },
      { header: 'Published in window', key: 'history', width: 20 },
    ], data.byLevel.map((x) => ({ ...x, level: LEVEL_LABEL[x.level] ?? x.level })));

    sheet('Departments', [
      { header: 'Department', key: 'department', width: 48 },
      { header: 'Level', key: 'level', width: 24 },
      { header: 'Live tenders', key: 'live', width: 13 },
      { header: 'Announced', key: 'announced', width: 12 },
      { header: 'Published value of live (INR)', key: 'liveValue', width: 28, style: { numFmt: '#,##0' } },
      { header: 'Live with no published value', key: 'noValue', width: 26 },
      { header: 'Largest tender seen (INR)', key: 'largest', width: 24 },
      { header: 'Published in window', key: 'history', width: 19 },
      { header: 'Tenders per month', key: 'perMonth', width: 18 },
      { header: 'Typical gap (days)', key: 'avgGapDays', width: 18 },
      { header: 'Cadence', key: 'cadence', width: 28 },
      { header: 'Last published', key: 'lastPublished', width: 18, style: { numFmt: 'dd-mmm-yyyy' } },
    ], data.byDepartment.map((d) => ({
      ...d,
      level: LEVEL_LABEL[d.level] ?? d.level,
      noValue: d.live - d.liveWithValue,
      largest: money(d.largest),
      avgGapDays: d.avgGapDays ?? 'Not enough history',
      cadence: CADENCE_LABEL[d.cadence] ?? d.cadence,
      lastPublished: date(d.lastPublished),
    })));

    sheet('States', [
      { header: 'State / UT', key: 'state', width: 32 },
      { header: 'Live tenders', key: 'live', width: 14 },
      { header: 'Announced', key: 'announced', width: 13 },
      { header: 'Share of live (%)', key: 'share', width: 18 },
      { header: 'Published value of live (INR)', key: 'liveValue', width: 28, style: { numFmt: '#,##0' } },
    ], data.byState.map((x) => ({ ...x, state: x.isOther ? `Other (${x.otherCount} more)` : x.state })));

    sheet('Monthly activity', [
      { header: 'Month', key: 'month', width: 12 },
      { header: 'Tenders published', key: 'count', width: 20 },
      { header: 'Of those, still live', key: 'live', width: 20 },
      { header: 'Published value (INR)', key: 'value', width: 24, style: { numFmt: '#,##0' } },
    ], data.monthly);

    sheet('Upcoming projects', [
      { header: 'Kind', key: 'kind', width: 30 },
      { header: 'Department', key: 'department', width: 44 },
      { header: 'What', key: 'what', width: 36 },
      { header: 'Level', key: 'level', width: 24 },
      { header: 'State', key: 'state', width: 22 },
      { header: 'Expected from', key: 'from', width: 16, style: { numFmt: 'dd-mmm-yyyy' } },
      { header: 'Expected to', key: 'to', width: 16, style: { numFmt: 'dd-mmm-yyyy' } },
      { header: 'Days away', key: 'daysAway', width: 12 },
      { header: 'Confidence', key: 'confidence', width: 13 },
      { header: 'Times in window', key: 'occurrences', width: 16 },
      { header: 'Cadence', key: 'cadence', width: 28 },
      { header: 'Open right now', key: 'liveNow', width: 16 },
      { header: 'Typical value (INR)', key: 'avgValue', width: 22 },
    ], [
      ...data.announced.map((t) => ({
        kind: 'Announced tender', department: t.department ?? '', what: t.title,
        level: LEVEL_LABEL[t.govLevel] ?? t.govLevel, state: t.state ?? '',
        from: date(t.publishDate), to: date(t.deadline), daysAway: '',
        confidence: 'Published by the portal', occurrences: '', cadence: '',
        liveNow: 'Not yet open', avgValue: money(t.estimatedValue),
      })),
      ...data.expected.map((g) => ({
        kind: 'Expected next cycle (forecast)', department: g.department, what: g.category,
        level: LEVEL_LABEL[g.level] ?? g.level, state: g.state ?? '',
        from: date(g.expectedNext.from), to: date(g.expectedNext.to),
        daysAway: g.expectedNext.daysAway, confidence: g.confidence,
        occurrences: g.occurrences, cadence: CADENCE_LABEL[g.cadence] ?? g.cadence,
        liveNow: g.liveNow ? `${g.liveNow} open now` : 'None open',
        avgValue: money(g.avgValue),
      })),
    ]);

    sheet('Recurring cycles', [
      { header: 'Department', key: 'department', width: 44 },
      { header: 'What', key: 'category', width: 34 },
      { header: 'Level', key: 'level', width: 24 },
      { header: 'Times in window', key: 'occurrences', width: 16 },
      { header: 'Typical gap (days)', key: 'medianGapDays', width: 18 },
      { header: 'Cadence', key: 'cadence', width: 28 },
      { header: 'First published', key: 'firstPublished', width: 16, style: { numFmt: 'dd-mmm-yyyy' } },
      { header: 'Last published', key: 'lastPublished', width: 16, style: { numFmt: 'dd-mmm-yyyy' } },
      { header: 'Open right now', key: 'liveNow', width: 15 },
      { header: 'Typical value (INR)', key: 'avgValue', width: 22 },
      { header: 'Largest (INR)', key: 'largest', width: 20 },
      { header: 'Forecast confidence', key: 'confidence', width: 20 },
      { header: 'Next expected', key: 'next', width: 34 },
    ], data.recurring.map((g) => ({
      ...g,
      level: LEVEL_LABEL[g.level] ?? g.level,
      medianGapDays: g.medianGapDays ?? 'Not enough history',
      cadence: CADENCE_LABEL[g.cadence] ?? g.cadence,
      firstPublished: date(g.firstPublished),
      lastPublished: date(g.lastPublished),
      avgValue: money(g.avgValue),
      largest: money(g.largest),
      next: FORECAST_NOTE[g.forecastStatus](g),
    })));

    sheet('Live tenders', [
      { header: 'Why listed', key: 'why', width: 18 },
      { header: 'Ref', key: 'ref', width: 12 },
      { header: 'Tender / bid ID', key: 'tenderId', width: 24 },
      { header: 'Title', key: 'title', width: 60 },
      { header: 'Department', key: 'department', width: 40 },
      { header: 'Level', key: 'level', width: 24 },
      { header: 'State', key: 'state', width: 20 },
      { header: 'Estimated value (INR)', key: 'value', width: 22 },
      { header: 'Published', key: 'published', width: 14, style: { numFmt: 'dd-mmm-yyyy' } },
      { header: 'Submission deadline', key: 'deadline', width: 20, style: { numFmt: 'dd-mmm-yyyy hh:mm' } },
      { header: 'Source link', key: 'link', width: 44 },
    ], [
      ...data.closingSoon.map((t) => ({ why: 'Closing soon', ...liveRow(t) })),
      ...data.largestLive.map((t) => ({ why: 'Largest value', ...liveRow(t) })),
    ]);

    sheet('Quantities', [
      { header: 'Item as published', key: 'item', width: 70 },
      { header: 'Unit', key: 'unit', width: 18 },
      { header: 'Total quantity', key: 'quantity', width: 16 },
      { header: 'Tenders', key: 'tenders', width: 10 },
      { header: 'Average rate (INR)', key: 'avgRate', width: 20 },
      { header: 'Total amount (INR)', key: 'totalAmount', width: 22 },
      { header: 'Last published', key: 'lastPublished', width: 16, style: { numFmt: 'dd-mmm-yyyy' } },
    ], data.quantities.map((x) => ({
      ...x,
      unit: x.unit ?? 'Not published',
      avgRate: money(x.avgRate),
      totalAmount: money(x.totalAmount),
      lastPublished: date(x.lastPublished),
    })));

    await wb.commit();
  }));

  return r;
}
