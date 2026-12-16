/**
 * The background jobs. Each job is a plain async function so it can be run by
 * the scheduler, by an administrator ("run now"), or by a test, and each run
 * is recorded in job_runs for the admin console.
 */
import { config } from '../config.js';
import { log } from '../log.js';
import { runDueDigests } from '../services/alerts/digest.js';
import { seedProfilesFromSearches } from '../services/alerts/searchSeed.js';
import { refreshMarketOverview } from '../services/analytics.js';
import { refreshForecastOverview } from '../services/forecast.js';
import { pollBounces } from '../services/mail/bounces.js';
import { createGraphClient } from '../services/mail/graph.js';
import { createSmtpClient } from '../services/mail/smtp.js';
import { drainQueue } from '../services/mail/sender.js';
import { button, emailShell, esc } from '../services/mail/html.js';
import { enqueueEmail } from '../services/mail/queue.js';
import { expireSubscriptions } from '../services/subscriptions.js';
import { runIngestion } from '../services/ingestion/runner.js';
import { storeCorrigendaByRef } from '../services/ingestion/corrigenda.js';
import { pruneExpiredTenders } from '../services/ingestion/prune.js';
import { createTenderbookClient } from '../services/ingestion/tenderbook.js';
import { createCpppClient } from '../services/ingestion/sources/cppp/cppp.js';
import { createCpppBrowserClient } from '../services/ingestion/sources/cppp/browser.js';
import { normalizeCorrigendum, normalizeCpppAward, normalizeCpppTender } from '../services/ingestion/sources/cppp/normalize.js';
import { createNggepnicClient } from '../services/ingestion/sources/cppp/nggepnic.js';
import { portalById, portalClientOptions, sweepPortals } from '../services/ingestion/sources/cppp/portals.js';
import { GEM_BASE_URL, createGemClient } from '../services/ingestion/sources/gem/gem.js';
import { normalizeGemTender } from '../services/ingestion/sources/gem/normalize.js';
import { normalizeGemAward } from '../services/ingestion/sources/gem/normalizeAward.js';
import { createGemResultsClient } from '../services/ingestion/sources/gem/results.js';
import { refreshGemAwardActivity } from '../services/gemAwardActivity.js';
import { createNprocureClient } from '../services/ingestion/sources/nprocure/nprocure.js';
import { createBiharClient } from '../services/ingestion/sources/bihar/bihar.js';
import { createVupadhiClient } from '../services/ingestion/sources/vupadhi/vupadhi.js';
import { createIsroClient } from '../services/ingestion/sources/isro/isro.js';
import { createPowergridClient } from '../services/ingestion/sources/powergrid/powergrid.js';
import { createHpclClient } from '../services/ingestion/sources/hpcl/hpcl.js';
import { createBpclClient } from '../services/ingestion/sources/bpcl/bpcl.js';
import { createCpwdClient } from '../services/ingestion/sources/cpwd/cpwd.js';
import { runEnrichment } from '../services/enrichment/runner.js';
import { generateForOrganizations } from '../services/bundle/index.js';
import { queueCaseReminders } from '../services/caseReminders.js';
import { queueWatchlistReminders } from '../services/reminders.js';

const SYSTEM = { scope: 'system' };
const GEM_PROVIDER_ID = 'gem';
// Bespoke adapters whose portal publishes a per-tender detail page worth
// opening for the fields its listing omits (money, pre-qualification).
const DETAIL_ADAPTERS = new Set(['powergrid', 'nprocure', 'vupadhi']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param db database
 * @param deps overridable collaborators (tests pass fakes)
 */
export function createJobs(db, deps = {}) {
  const {
    settings = config.mail,
    baseUrl = config.publicBaseUrl,
    // Pick the live transport by config: Hostinger SMTP (default) or Microsoft Graph.
    makeMailClient = () => (settings.dryRun ? null : settings.transport === 'smtp' ? createSmtpClient() : createGraphClient()),
    makeTenderbookClient = createTenderbookClient,
    tenderbook = config.tenderbook,
    crawler = config.crawler,
    enrichment = config.enrichment,
    prune = config.prune,
    gem = config.gem,
    makeGemClient = createGemClient,
    // NextGen GePNIC JSON client (tests inject a fake; a plain fake never opens the network).
    makeNggepnicClient = createNggepnicClient,
    // Compute + cache the GeM award-activity snapshot (tests inject a fake).
    refreshGemActivity = refreshGemAwardActivity,
    // PDF enrichment step of the GeM job (tests inject a fake).
    enrichGem = (opts) => runEnrichment(db, opts),
    // Build a crawler client for one portal. Most portals are GePNIC; some run
    // their own software and get a dedicated adapter (selected by portal.adapter).
    makeCrawlerClient = (portal, extra = {}) => {
      // nProcure takes the detail-capture options (see DETAIL_ADAPTERS): its
      // listing has the value but not the EMD.
      if (portal.adapter === 'nprocure') return createNprocureClient({ baseUrl: portal.baseUrl, state: portal.state, ...extra });
      if (portal.adapter === 'bihar') return createBiharClient({ baseUrl: portal.baseUrl, state: portal.state });
      // Vupadhi takes the detail-capture options (see DETAIL_ADAPTERS): the EMD
      // is only on each tender's own ViewTender page.
      if (portal.adapter === 'vupadhi') return createVupadhiClient({ baseUrl: portal.baseUrl, state: portal.state, ...extra });
      if (portal.adapter === 'isro') return createIsroClient({ baseUrl: portal.baseUrl, state: portal.state });
      // POWERGRID takes the detail-capture options (see DETAIL_ADAPTERS).
      if (portal.adapter === 'powergrid') return createPowergridClient({ baseUrl: portal.baseUrl, state: portal.state, ...extra });
      if (portal.adapter === 'hpcl') return createHpclClient({ baseUrl: portal.baseUrl, state: portal.state });
      if (portal.adapter === 'bpcl') return createBpclClient({ baseUrl: portal.baseUrl, state: portal.state });
      if (portal.adapter === 'cpwd') return createCpwdClient({ baseUrl: portal.baseUrl, state: portal.state });
      const opts = { ...portalClientOptions(portal), ...extra };
      return crawler.engine === 'http' ? createCpppClient(opts) : createCpppBrowserClient(opts);
    },
    // GeM is in the registry (provider row, document proxy, portal link) but has
    // its own job, so the shared sweep leaves it out.
    portals = sweepPortals(),
  } = deps;

  // Null-safe interval for the AOC results crawl (tests may pass a partial
  // `crawler` dep without a `results` block).
  const resultsIntervalMinutes = crawler.results?.intervalMinutes ?? 720;

  return {
    ingest: {
      label: 'Tender feed sync',
      description: 'Pulls new and changed tenders, then results, from Tenderbook.',
      enabled: tenderbook.enabled,
      // Recover a missed run after a cold start (see scheduler catch-up).
      catchUp: true,
      intervalMinutes: tenderbook.intervalMinutes,
      cron: tenderbook.intervalMinutes >= 60 ? `0 */${Math.max(1, Math.round(tenderbook.intervalMinutes / 60))} * * *` : `*/${tenderbook.intervalMinutes} * * * *`,
      async run() {
        const client = makeTenderbookClient();
        const tenders = await runIngestion(db, { kind: 'tenders', trigger: 'schedule', client });
        const results = await runIngestion(db, { kind: 'results', trigger: 'schedule', client });
        return { tenders: { status: tenders.status, inserted: tenders.inserted, updated: tenders.updated }, results: { status: results.status, inserted: results.inserted } };
      },
    },

    'crawl-gepnic': {
      label: 'Government portal crawl (GePNIC)',
      description: 'Reads the live tender listing from every enabled government portal (CPPP + state and PSU portals on NIC GePNIC): the portal\'s own captcha-free JSON listing on NextGen portals (also records each tender\'s workItemId for the results crawl), the browser listing on any portal that has not migrated.',
      enabled: crawler.enabled,
      // Recover a missed crawl after a cold start (see scheduler catch-up).
      catchUp: true,
      intervalMinutes: crawler.intervalMinutes,
      cron: crawler.intervalMinutes >= 60 ? `0 */${Math.max(1, Math.round(crawler.intervalMinutes / 60))} * * *` : `*/${crawler.intervalMinutes} * * * *`,
      timezone: 'Asia/Kolkata',
      async run({ only } = {}) {
        const targets = only ? portals.filter((p) => p.id === only) : portals;
        const results = [];
        let inserted = 0;
        let updated = 0;
        const gap = crawler.requestDelayMs ?? 1500;
        // These portals are slow and occasionally time out, so retry a portal once
        // before giving up, and pace between portals to stay polite.
        const crawlOnce = async (portal) => {
          // NextGen GePNIC first. The browser engine cannot read a migrated portal at
          // all, whereas the portal's own JSON listing needs no captcha and also
          // hands us each tender's workItemId (the key the results crawl needs).
          // A portal that does not serve it (not migrated, or a bespoke adapter)
          // falls through to the engine it used before.
          let nggClient = null;
          if (crawler.nggepnic?.enabled && !portal.adapter) {
            const known = crawler.fetchDetails
              ? await db.withContext(SYSTEM, (q) => q.many(
                `SELECT source_id FROM tenders WHERE provider_id = $1
                   AND (submission_deadline < now() OR eligibility_summary IS NOT NULL OR payment_terms IS NOT NULL)`,
                [portal.id]))
              : [];
            const candidate = makeNggepnicClient({
              baseUrl: portal.baseUrl,
              state: portal.state,
              fetchDetails: crawler.fetchDetails,
              maxDetails: crawler.maxDetails,
              knownSourceIds: new Set(known.map((r) => r.source_id)),
              maxRunMs: crawler.nggepnic.maxRunMs,
              requestDelayMs: crawler.requestDelayMs,
              timeoutMs: crawler.timeoutMs,
              userAgent: crawler.userAgent,
            });
            if (await candidate.supported()) nggClient = candidate;
          }
          // When detail-capture is on, fetch detail pages for tenders still missing
          // them: brand-new tenders AND open tenders crawled before (back-fill of the
          // money/category fields). Skip tenders already detailed (source_url set) or
          // already closed, so no run re-walks finished work; capped per run. Only
          // GePNIC portals do this — the custom adapters ignore these options.
          let extra = {};
          if (!nggClient && crawler.fetchDetails && (!portal.adapter || DETAIL_ADAPTERS.has(portal.adapter))) {
            // What counts as "already detailed" differs by portal. GePNIC has no
            // stable per-tender URL, so a stored source_url means its detail page
            // was read. The bespoke adapters build a per-tender source_url from
            // the listing itself, so for them that marker is always set and the
            // real question is whether the money came through.
            const done = await db.withContext(SYSTEM, (q) => q.many(
              portal.adapter
                  // The same trap as below, on the bespoke adapters. Counting
                  // ANY money field as "detailed" marked Gujarat's 3,926
                  // tenders done, because its LISTING already carries the
                  // estimated value for 91% of them -- so their detail page,
                  // the only place nProcure publishes the EMD and the payment
                  // terms, was never opened. The EMD is the field only the
                  // detail page can supply, so that is the marker.
                ? `SELECT source_id FROM tenders WHERE provider_id = $1
                     AND (submission_deadline < now() OR emd_amount IS NOT NULL)`
                  // "Detailed" has to mean "we got what the detail page holds",
                  // not merely "we opened it once". Keying this on source_url
                  // alone marked 44,860 open tenders done, including ~42,000
                  // read before the qualification and payment labels were added
                  // -- so those could never back-fill and stayed blank forever.
                  // A tender still missing its eligibility is not done.
                : `SELECT source_id FROM tenders WHERE provider_id = $1
                     AND (submission_deadline < now()
                          OR (source_url IS NOT NULL AND eligibility_summary IS NOT NULL))`,
              [portal.id]));
            extra = { fetchDetails: true, maxDetails: crawler.maxDetails, knownSourceIds: new Set(done.map((r) => r.source_id)) };
          }
          const client = nggClient ?? makeCrawlerClient(portal, extra);
          const normalize = (dto) => normalizeCpppTender(portal.state ? { state: portal.state, ...dto } : dto);
          const result = await runIngestion(db, { providerId: portal.id, kind: 'tenders', trigger: 'schedule', client, normalize });

          // Corrigenda, matched to stored tenders by the reference number the
          // portal's own corrigendum table shows. Separate from the tender
          // upsert because the list is portal-wide: it names tenders outside
          // the closing window this crawl walked, which is most of them.
          const rows = client.corrigenda?.() ?? [];
          if (rows.length) {
            const entries = rows.map((r) => ({
              refNo: r.refNo,
              corrigendum: normalizeCorrigendum({
                subject: r.title,
                revisedClosingDate: r.closingDate,
                revisedOpeningDate: r.openingDate,
              }),
            }));
            const stored = await db.withContext(SYSTEM, (q) => storeCorrigendaByRef(q, portal.id, entries));
            log.info('corrigenda stored', { portal: portal.id, ...stored });
            result.corrigenda = stored;
          }
          result.engine = nggClient ? 'nggepnic' : 'browser';
          return result;
        };
        for (const portal of targets) {
          let r = null;
          let error = null;
          for (let attempt = 0; attempt < 2 && (r === null || r.status === 'failed'); attempt++) {
            if (attempt) await sleep(gap * 2);
            try { r = await crawlOnce(portal); error = null; }
            catch (err) { error = err.message; r = null; log.warn('portal crawl error', { portal: portal.id, attempt, error: err.message }); }
          }
          if (r) { inserted += r.inserted; updated += r.updated; results.push({ portal: portal.id, engine: r.engine, status: r.status, inserted: r.inserted, updated: r.updated, errors: r.errors }); }
          else results.push({ portal: portal.id, status: 'failed', error });
          await sleep(gap);
        }
        const failed = results.filter((r) => r.status === 'failed').length;
        return { portals: targets.length, failed, inserted, updated, activity: inserted + updated, results };
      },
    },

    'crawl-gem': {
      label: 'GeM bid crawl',
      description: 'Reads the live bids on GeM (bidplus.gem.gov.in) one closing day at a time, resuming where the last run stopped, so every bid is picked up and refreshed (new bids, extended deadlines) every few hours; then reads EMD and estimated value from bid PDFs.',
      enabled: Boolean(crawler.enabled && gem.enabled),
      // Recover a missed crawl after a cold start (see scheduler catch-up).
      catchUp: true,
      intervalMinutes: gem.intervalMinutes,
      cron: gem.intervalMinutes >= 60 ? `0 */${Math.max(1, Math.round(gem.intervalMinutes / 60))} * * *` : `*/${gem.intervalMinutes} * * * *`,
      timezone: 'Asia/Kolkata',
      async run({ maxPages, enrichMaxDocs } = {}) {
        const portal = portalById(GEM_PROVIDER_ID);
        // Resume the sweep from the cursor the previous run reported (kept in its
        // ingestion_runs.health). No cursor yet = start at today's closing bids.
        const last = await db.withContext(SYSTEM, (q) => q.maybeOne(
          `SELECT health->'source'->'cursor' AS cursor FROM ingestion_runs
            WHERE provider_id = $1 AND kind = 'tenders' AND status <> 'running'
              AND health->'source'->'cursor' IS NOT NULL
            ORDER BY id DESC LIMIT 1`, [GEM_PROVIDER_ID]));
        const client = makeGemClient({
          baseUrl: portal?.baseUrl ?? GEM_BASE_URL,
          cursor: last?.cursor ?? null,
          maxPages: maxPages ?? gem.maxPages,
          requestDelayMs: gem.requestDelayMs,
          userAgent: crawler.userAgent,
          timeoutMs: crawler.timeoutMs,
        });
        const r = await runIngestion(db, {
          providerId: GEM_PROVIDER_ID, kind: 'tenders', trigger: 'schedule', client, normalize: normalizeGemTender,
          // The client paces its own requests and ends the run with a short batch.
          pageSize: 100, maxPages: 100_000, pageDelayMs: 0,
        });
        const sweep = client.report?.() ?? {};
        if (r.status === 'failed') throw new Error(`GeM crawl failed: ${r.error ?? r.warnings?.[0] ?? 'no bids were read'}`);

        // The listing publishes no money; each bid's public PDF carries the EMD and,
        // when the buyer discloses it, the estimated bid value. Fill those for the
        // GeM bids still missing them (bounded per run; failures never sink the crawl).
        const docs = enrichMaxDocs ?? gem.enrichMaxDocs;
        let enrichment = null;
        if (docs > 0) {
          try { enrichment = await enrichGem({ providerId: GEM_PROVIDER_ID, maxDocs: docs }); }
          catch (err) { log.warn('gem enrichment failed', { error: err.message }); enrichment = { error: err.message }; }
        }
        return {
          status: r.status, inserted: r.inserted, updated: r.updated, skipped: r.skipped, errors: r.errors,
          requests: sweep.requests, liveBids: sweep.total, bidsSeen: sweep.bidsSeen,
          skippedReverseAuctions: sweep.skippedReverseAuctions, daysVisited: sweep.daysVisited,
          cycleComplete: sweep.cycleComplete, stoppedBy: sweep.stoppedBy, cursor: sweep.cursor,
          enrichment,
          activity: r.inserted + r.updated + (enrichment?.filled ?? 0),
        };
      },
    },

    'gem-award-activity': {
      label: 'GeM award-activity snapshot',
      description: 'Counts awarded bids/RAs on GeM (bidplus.gem.gov.in) — overall, per tracked market category, and in a recent closing window — for the Reports & Analytics market signal. The listing shows WHICH bids were awarded login-free, but not the winner or the value (that view is gated), so this stores counts only, nothing per-bid. OFF by default.',
      enabled: Boolean(gem.enabled && gem.awardActivity?.enabled),
      // Recover a missed run after a cold start (see scheduler catch-up).
      catchUp: true,
      intervalMinutes: gem.awardActivity?.intervalMinutes ?? 1440,
      cron: (gem.awardActivity?.intervalMinutes ?? 1440) >= 60 ? `0 */${Math.max(1, Math.round((gem.awardActivity?.intervalMinutes ?? 1440) / 60))} * * *` : `*/${gem.awardActivity?.intervalMinutes ?? 1440} * * * *`,
      timezone: 'Asia/Kolkata',
      async run() {
        const portal = portalById(GEM_PROVIDER_ID);
        const snap = await refreshGemActivity({ baseUrl: portal?.baseUrl ?? GEM_BASE_URL, crawler, gem });
        const withRecent = snap.categories.filter((c) => (c.awardedRecent ?? 0) > 0).length;
        return {
          awardedTotal: snap.awardedTotal,
          recentAwarded: snap.recentAwarded,
          ongoingTotal: snap.ongoingTotal,
          categories: snap.categories.length,
          categoriesWithRecent: withRecent,
          recentDays: snap.recentDays,
          sessions: snap.sessions,
          activity: snap.categories.length,
        };
      },
    },

    'crawl-gem-results': {
      label: 'GeM awarded-bids results',
      description: 'Reads awarded bids from GeM (bidplus.gem.gov.in) using the same public listing endpoint with the awarded-bid filter. Records which department awarded which items and when. Winner name and awarded value are NOT available (login-gated) and stay NULL. OFF by default.',
      enabled: Boolean(gem.enabled && gem.results?.enabled),
      catchUp: true,
      intervalMinutes: gem.results?.intervalMinutes ?? 360,
      cron: (gem.results?.intervalMinutes ?? 360) >= 60 ? `0 */${Math.max(1, Math.round((gem.results?.intervalMinutes ?? 360) / 60))} * * *` : `*/${gem.results?.intervalMinutes ?? 360} * * * *`,
      timezone: 'Asia/Kolkata',
      async run({ maxPages: runMaxPages } = {}) {
        const portal = portalById(GEM_PROVIDER_ID);
        const last = await db.withContext(SYSTEM, (q) => q.maybeOne(
          `SELECT health->'source'->'cursor' AS cursor FROM ingestion_runs
            WHERE provider_id = $1 AND kind = 'results' AND status <> 'running'
              AND health->'source'->'cursor' IS NOT NULL
            ORDER BY id DESC LIMIT 1`, [GEM_PROVIDER_ID]));
        const client = createGemResultsClient({
          baseUrl: portal?.baseUrl ?? GEM_BASE_URL,
          cursor: last?.cursor ?? null,
          maxPages: runMaxPages ?? gem.results?.maxPages ?? 200,
          recentDays: gem.results?.recentDays ?? 180,
          requestDelayMs: gem.requestDelayMs,
          userAgent: crawler.userAgent,
          timeoutMs: crawler.timeoutMs,
        });
        const r = await runIngestion(db, {
          providerId: GEM_PROVIDER_ID, kind: 'results', trigger: 'schedule', client, normalize: normalizeGemAward,
          pageSize: 100, maxPages: 100_000, pageDelayMs: 0,
        });
        const sweep = client.report?.() ?? {};
        if (r.status === 'failed') throw new Error(`GeM results crawl failed: ${r.error ?? r.warnings?.[0] ?? 'no awards were read'}`);
        return {
          status: r.status, inserted: r.inserted, updated: r.updated, skipped: r.skipped, errors: r.errors,
          requests: sweep.requests, awardedBids: sweep.total, awardsSeen: sweep.awardsSeen,
          daysVisited: sweep.daysVisited, cycleComplete: sweep.cycleComplete, stoppedBy: sweep.stoppedBy,
          cursor: sweep.cursor, activity: r.inserted + r.updated,
        };
      },
    },

    'crawl-gepnic-results': {
      label: 'Government portal results crawl (AOC)',
      description: 'Reads Award-of-Contract (AOC) data from GePNIC portals (nggepnic JSON) and POWERGRID (public AOC listing with winner names, contract values and bidder counts). Never solves a captcha.',
      enabled: Boolean(crawler.enabled && crawler.results?.enabled),
      catchUp: true,
      intervalMinutes: resultsIntervalMinutes,
      cron: resultsIntervalMinutes >= 60 ? `0 */${Math.max(1, Math.round(resultsIntervalMinutes / 60))} * * *` : `*/${resultsIntervalMinutes} * * * *`,
      timezone: 'Asia/Kolkata',
      async run({ only } = {}) {
        const targets = (only ? portals.filter((p) => p.id === only) : portals).filter((p) => !p.adapter);
        const out = [];
        let inserted = 0;
        let updated = 0;
        const gap = crawler.requestDelayMs ?? 1500;
        const maxAocPerPortal = crawler.results?.maxDetails ?? 60;

        for (let i = 0; i < targets.length; i++) {
          const portal = targets[i];
          if (i) await sleep(gap);

          // nggepnic path: closed tenders whose workItemId we captured while they
          // were open, and that have no award stored. Awards appear weeks after a
          // tender closes, so each is re-asked at most every 4 days (aoc_checked_at)
          // for 150 days, newest-unchecked first; otherwise the same unawarded
          // tenders would use up the cap on every run.
          const closed = await db.withContext(SYSTEM, (q) => q.many(
            `SELECT t.work_item_id FROM tenders t
              WHERE t.provider_id = $1
                AND t.work_item_id IS NOT NULL
                AND t.submission_deadline < now()
                AND t.submission_deadline > now() - interval '150 days'
                AND (t.aoc_checked_at IS NULL OR t.aoc_checked_at < now() - interval '4 days')
                AND NOT EXISTS (
                  SELECT 1 FROM historical_awards a
                   WHERE a.provider = $1 AND a.source_tender_ref = t.source_id
                )
              ORDER BY t.aoc_checked_at NULLS FIRST, t.submission_deadline DESC
              LIMIT $2`,
            [portal.id, maxAocPerPortal]
          ));

          if (closed.length) {
            const nggClient = makeNggepnicClient({
              baseUrl: portal.baseUrl,
              state: portal.state,
              workItemIds: closed.map((r) => r.work_item_id),
              maxAocFetches: maxAocPerPortal,
              requestDelayMs: crawler.requestDelayMs,
              timeoutMs: crawler.timeoutMs,
              userAgent: crawler.userAgent,
            });
            const normalize = (dto) => normalizeCpppAward(portal.state ? { state: portal.state, ...dto } : dto);
            let r = null;
            let error = null;
            try { r = await runIngestion(db, { providerId: portal.id, kind: 'results', trigger: 'schedule', client: nggClient, normalize }); }
            catch (err) { error = err.message; log.warn('nggepnic results crawl error', { portal: portal.id, error: err.message }); }
            const asked = nggClient.checkedWorkItemIds?.() ?? [];
            if (asked.length) {
              await db.withContext(SYSTEM, (q) => q.query(
                `UPDATE tenders SET aoc_checked_at = now() WHERE provider_id = $1 AND work_item_id = ANY($2::text[])`,
                [portal.id, asked]));
            }
            if (r) {
              inserted += r.inserted; updated += r.updated;
              out.push({ portal: portal.id, engine: 'nggepnic', status: r.status, inserted: r.inserted, updated: r.updated, errors: r.errors, candidates: closed.length, note: r.warnings?.[0] ?? null });
            } else {
              out.push({ portal: portal.id, engine: 'nggepnic', status: 'failed', error, candidates: closed.length });
            }
            continue;
          }

          // Legacy browser fallback for portals where no workItemIds are stored yet.
          const client = makeCrawlerClient(portal);
          if (typeof client.results !== 'function') {
            out.push({ portal: portal.id, status: 'skipped', reason: 'no workItemIds stored and no browser AOC flow' });
            continue;
          }
          const normalize = (dto) => normalizeCpppAward(portal.state ? { state: portal.state, ...dto } : dto);
          let r = null;
          let error = null;
          for (let attempt = 0; attempt < 2 && !r; attempt++) {
            if (attempt) await sleep(gap);
            try { r = await runIngestion(db, { providerId: portal.id, kind: 'results', trigger: 'schedule', client, normalize }); error = null; }
            catch (err) { error = err.message; r = null; log.warn('portal results crawl error', { portal: portal.id, attempt, error: err.message }); }
          }
          if (r) {
            inserted += r.inserted; updated += r.updated;
            out.push({ portal: portal.id, engine: 'browser', status: r.status, inserted: r.inserted, updated: r.updated, errors: r.errors, note: r.warnings?.[0] ?? null });
          } else {
            out.push({ portal: portal.id, engine: 'browser', status: 'failed', error });
          }
        }

        // POWERGRID AOC: the public listing at view-published-aoc.aspx carries
        // winner names, contract values, and bidder counts — richer than any
        // NIC portal's captcha-free AOC endpoint. No workItemIds needed.
        const pgPortal = portals.find((p) => p.adapter === 'powergrid');
        if (pgPortal && (!only || only === pgPortal.id)) {
          if (out.length) await sleep(gap);
          const pgClient = makeCrawlerClient(pgPortal, {
            fetchDetails: true,
            maxDetails: maxAocPerPortal,
          });
          const normalize = (dto) => {
            const result = normalizeCpppAward(dto);
            if (dto.tenderGuid) result.record.sourceTenderRef = dto.tenderGuid;
            return result;
          };
          let r = null;
          let error = null;
          try { r = await runIngestion(db, { providerId: pgPortal.id, kind: 'results', trigger: 'schedule', client: pgClient, normalize }); }
          catch (err) { error = err.message; log.warn('powergrid aoc crawl error', { error: err.message }); }
          if (r) {
            inserted += r.inserted; updated += r.updated;
            out.push({ portal: pgPortal.id, engine: 'powergrid-aoc', status: r.status, inserted: r.inserted, updated: r.updated, errors: r.errors, note: r.warnings?.[0] ?? null });
          } else {
            out.push({ portal: pgPortal.id, engine: 'powergrid-aoc', status: 'failed', error });
          }
        }

        const failed = out.filter((r) => r.status === 'failed').length;
        return { portals: targets.length + (pgPortal && (!only || only === pgPortal.id) ? 1 : 0), failed, inserted, updated, activity: inserted + updated, results: out };
      },
    },

    'enrich-tenders': {
      label: 'Tender PDF enrichment',
      description: 'Reads estimated value, EMD and tender fee from tender notice PDFs to fill the money fields the listings omit, then discards the file.',
      enabled: enrichment.enabled,
      catchUp: true,
      intervalMinutes: enrichment.intervalMinutes,
      cron: enrichment.intervalMinutes >= 60 ? `0 */${Math.max(1, Math.round(enrichment.intervalMinutes / 60))} * * *` : `*/${enrichment.intervalMinutes} * * * *`,
      timezone: 'Asia/Kolkata',
      async run({ providerId, maxDocs } = {}) {
        const result = await runEnrichment(db, { providerId, maxDocs });
        return { ...result, activity: result.filled + result.review };
      },
    },

    'prune-expired-tenders': {
      label: 'Prune expired tenders',
      description: 'Deletes tenders whose deadline has passed, keeping any a user has watchlisted or raised a submission case for so those users still see them.',
      enabled: prune.enabled,
      catchUp: true,
      intervalMinutes: prune.intervalMinutes,
      cron: prune.intervalMinutes >= 60 ? `0 */${Math.max(1, Math.round(prune.intervalMinutes / 60))} * * *` : `*/${prune.intervalMinutes} * * * *`,
      timezone: 'Asia/Kolkata',
      async run() {
        const result = await pruneExpiredTenders(db, { graceDays: prune.graceDays });
        return { ...result, activity: result.deleted };
      },
    },

    digests: {
      label: 'Daily alert digests',
      description: 'Builds and queues each due alert profile (08:00 India time, retried every 15 minutes until done).',
      enabled: true,
      cron: '*/15 8-19 * * *',
      timezone: 'Asia/Kolkata',
      async run({ force = false } = {}) {
        const summary = await runDueDigests(db, { baseUrl, force });
        if (summary.failed) throw new Error(`${summary.failed} alert profile(s) failed: ${summary.errors.join('; ')}`);
        return { ...summary, activity: summary.emailsQueued };
      },
    },

    'refresh-market-analytics': {
      label: 'Refresh market analytics',
      description: 'Recomputes the whole-market Reports & Analytics figures and forecast into the in-process cache so the page loads instantly (every 20 minutes).',
      enabled: true,
      cron: '*/20 * * * *',
      quiet: true,
      async run() {
        const o = await refreshMarketOverview(db);
        const f = await refreshForecastOverview(db);
        return { tenders: o.kpi.total, forecastCycles: f.kpi.recurringCycles, activity: o.kpi.total };
      },
    },

    'seed-search-alerts': {
      label: 'Search-based alerts',
      description: 'Creates a starter daily alert from each subscriber\'s most frequent portal searches (once per subscriber).',
      enabled: true,
      cron: '30 6 * * *',
      timezone: 'Asia/Kolkata',
      quiet: true,
      async run() {
        const summary = await seedProfilesFromSearches(db);
        return { ...summary, activity: summary.created };
      },
    },

    'mail-drain': {
      label: 'Send queued email',
      description: 'Sends waiting messages without exceeding Microsoft limits.',
      enabled: true,
      cron: '*/30 * * * * *',
      quiet: true,
      async run() {
        const stats = await drainQueue(db, { client: makeMailClient(), settings });
        return { ...stats, activity: stats.sent + stats.dryRun + stats.failed + stats.retried };
      },
    },

    bounces: {
      label: 'Read delivery failures',
      description: 'Records bounced addresses from the sending mailbox so they are not mailed again.',
      // Bounce polling reads the Graph mailbox inbox; it only applies to the Graph transport.
      enabled: settings.pollBounces && !settings.dryRun && settings.transport === 'graph',
      cron: '*/10 * * * *',
      quiet: true,
      async run() {
        const result = await pollBounces(db, createGraphClient());
        return { ...result, activity: result.bounces };
      },
    },

    'weekly-bundle': {
      label: 'Monday analytical bundles',
      description: "Builds last week's report for every client organization (Monday 06:00 India time). Reports stay in the locker until released.",
      enabled: true,
      cron: '0 6 * * 1',
      timezone: 'Asia/Kolkata',
      async run({ periodStart } = {}) {
        const result = await generateForOrganizations(db, { periodStart });
        if (result.failed) throw new Error(`${result.failed} bundle(s) failed: ${result.errors.join('; ')}`);
        return { ...result, activity: result.generated };
      },
    },

    reminders: {
      label: 'Watchlist reminders',
      description: 'Reminds people about pre-bid meetings and deadlines of tenders they track.',
      enabled: true,
      cron: '5 * * * *',
      quiet: true,
      async run() {
        const result = await queueWatchlistReminders(db, { baseUrl });
        return { ...result, activity: result.emails };
      },
    },

    'case-reminders': {
      label: 'Submission desk reminders',
      description: 'Reminds the desk team about bid deadlines, due follow-ups and requests nobody owns.',
      enabled: true,
      cron: '10 * * * *',
      quiet: true,
      async run() {
        const result = await queueCaseReminders(db, { baseUrl });
        return { ...result, activity: result.emails };
      },
    },

    'key-expiry': {
      label: 'Data-feed key expiry check',
      description: 'Warns the operations mailbox when the Tenderbook key is about to expire.',
      enabled: Boolean(tenderbook.validTill),
      cron: '0 9 * * *',
      timezone: 'Asia/Kolkata',
      quiet: true,
      async run() {
        const daysLeft = Math.ceil((new Date(`${tenderbook.validTill}T23:59:59+05:30`).getTime() - Date.now()) / 86_400_000);
        if (daysLeft > 7 || !settings.opsAlertEmail) return { daysLeft, activity: 0 };
        const html = emailShell({
          title: 'Tender data key expiring',
          bodyHtml: `<p style="font-size:15px;"><b>The Tenderbook API key ${daysLeft < 0 ? 'has expired' : `expires in ${daysLeft} day(s)`}.</b></p>
            <p style="font-size:13px;">Tender data stops arriving when it lapses. Renew the subscription with the vendor and update TENDERBOOK_API_KEY on the server.</p>
            <p>${button('Open data feeds', `${baseUrl}/app/admin/ingestion`)}</p>`,
        });
        await db.withContext(SYSTEM, (q) => enqueueEmail(q, {
          kind: 'ops_alert', to: settings.opsAlertEmail, subject: `[procure-brain] Tenderbook key ${daysLeft < 0 ? 'expired' : `expires in ${daysLeft} day(s)`}`, html,
          idempotencyKey: `ops:key-expiry:${new Date().toISOString().slice(0, 10)}`,
        }));
        return { daysLeft, activity: 1 };
      },
    },

    /**
     * Mark lapsed subscriptions expired, and warn people whose term is nearly up.
     *
     * Access control does not depend on this job: `requireFeature` compares
     * `expires_at` with now() on every request, so a day when this does not run
     * never leaves a lapsed subscription working. What the job is for is the
     * lists and counts staff look at, and the warning emails.
     */
    'expire-subscriptions': {
      label: 'Subscription expiry',
      description: 'Marks lapsed subscriptions expired and emails people whose term ends soon.',
      enabled: true,
      cron: '20 4 * * *',
      timezone: 'Asia/Kolkata',
      quiet: true,
      async run() {
        return db.withContext(SYSTEM, async (q) => {
          const expired = await expireSubscriptions(q);

          // One warning per subscription per milestone. The idempotency key
          // carries the milestone, so the 30-day notice and the 7-day notice
          // are different emails and neither can be sent twice.
          let warned = 0;
          for (const days of [30, 7]) {
            const due = await q.many(
              `SELECT s.id, s.expires_at, sp.name AS plan_name, u.email, u.name, o.id AS org_id
                 FROM subscriptions s
                 JOIN subscription_plans sp ON sp.id = s.plan_id
                 JOIN users u ON u.id = s.user_id
                 JOIN organizations o ON o.id = s.organization_id
                WHERE s.status = 'active' AND u.is_active AND o.status = 'Active'
                  AND s.expires_at > now()
                  AND s.expires_at <= now() + ($1 || ' days')::interval`,
              [String(days)]
            );
            for (const row of due) {
              const when = new Date(row.expires_at).toISOString().slice(0, 10);
              const sent = await enqueueEmail(q, {
                orgId: row.org_id,
                kind: 'subscription_notice',
                to: row.email,
                subject: `Your ${row.plan_name} subscription ends on ${when}`,
                html: emailShell({
                  title: 'Your subscription is ending soon',
                  preheader: `${row.plan_name} ends on ${when}.`,
                  bodyHtml: `
                    <p style="font-size:15px;margin:0 0 12px;">Hello ${esc(row.name)},</p>
                    <p style="font-size:14px;margin:0 0 18px;">Your <b>${esc(row.plan_name)}</b> subscription ends on ${esc(when)}. To keep it running, ask for a renewal from your dashboard and we will send you the amount to pay.</p>
                    <p style="margin:0 0 18px;">${button('Open my subscriptions', `${baseUrl.replace(/\/$/, '')}/app/subscriptions`)}</p>`,
                }),
                idempotencyKey: `subscription-expiring:${row.id}:${days}`,
              });
              if (sent) warned += 1;
            }
          }
          return { expired, warned, activity: expired + warned };
        });
      },
    },

    housekeeping: {
      label: 'Housekeeping',
      description: 'Removes expired sessions and reset links, and old job history.',
      enabled: true,
      cron: '30 3 * * *',
      timezone: 'Asia/Kolkata',
      quiet: true,
      async run() {
        return db.withContext(SYSTEM, async (q) => {
          const sessions = await q.query(`DELETE FROM user_sessions WHERE expires_at < now() - interval '1 day'`);
          const tokens = await q.query(`DELETE FROM password_reset_tokens WHERE expires_at < now() - interval '7 days' OR used_at < now() - interval '7 days'`);
          const jobs = await q.query(`DELETE FROM job_runs WHERE started_at < now() - interval '60 days'`);
          return { sessions: sessions.rowCount, resetTokens: tokens.rowCount, jobRuns: jobs.rowCount, activity: 0 };
        });
      },
    },
  };
}

/** Run one job, recording it. Quiet jobs that did nothing leave no trace in the history. */
export async function runJob(db, jobs, name, { trigger = 'schedule', args } = {}) {
  const job = jobs[name];
  if (!job) throw new Error(`Unknown job: ${name}`);
  const runId = await db.withContext(SYSTEM, async (q) =>
    (await q.one(`INSERT INTO job_runs (job, trigger) VALUES ($1, $2) RETURNING id`, [name, trigger])).id);
  try {
    const detail = await job.run(args);
    const idle = job.quiet && !detail?.activity && trigger === 'schedule';
    await db.withContext(SYSTEM, (q) =>
      idle
        ? q.query('DELETE FROM job_runs WHERE id = $1', [runId])
        : q.query(`UPDATE job_runs SET status = 'success', detail = $2::jsonb, finished_at = now() WHERE id = $1`, [runId, JSON.stringify(detail ?? {})]));
    return { ok: true, detail };
  } catch (err) {
    log.error('job failed', { job: name, error: err.message });
    await db.withContext(SYSTEM, (q) =>
      q.query(`UPDATE job_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [runId, String(err.message).slice(0, 1000)]));
    return { ok: false, error: err.message };
  }
}
