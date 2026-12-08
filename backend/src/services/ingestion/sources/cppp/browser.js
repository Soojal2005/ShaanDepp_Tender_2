/**
 * Browser-backed fetch layer for the CPPP crawler.
 *
 * The NIC ePublishing portal establishes a server session and renders the
 * active-tenders table with JavaScript, so a plain HTTP GET is turned away with
 * an error/redirect page. A real headless browser (Playwright) navigates the
 * site the way a person's browser would — establishing the session and running
 * the page's own scripts — and then hands us the fully-rendered HTML.
 *
 * Crucially, the HTML parsing is unchanged: we reuse parseListPage /
 * parseDetailPage from cppp.js. This file only swaps *how* the HTML is obtained.
 * Playwright is a genuine browser performing normal navigation; we do not spoof
 * identity or defeat any protection.
 *
 * Playwright is imported lazily so the backend runs normally when the crawler is
 * off and the browser binary is not installed.
 */
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { SourceError } from '../../tenderbook.js';
import { applyTenderDetail, parseCorrigendumList, parseListPage } from './cppp.js';
import { looksLikeCaptcha, looksLikeNextGenShell, parseAocDetail, parseAocListPage } from './aoc.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Build a GePNIC crawler client that fetches with a real browser. It reads the
 * captcha-free "Tenders by Closing Date" listing (#table) and walks the pager a
 * few pages deep. Tender *detail* pages are captcha-gated, so only the listing
 * fields are collected (id, ref, title, organisation, dates) — enough for an
 * aggregated tender index. Same interface as createCpppClient.
 *
 * This works unchanged for every GePNIC portal (CPPP, state portals, NTPC, …) —
 * just point baseUrl at the portal.
 */
export function createCpppBrowserClient(opts = {}) {
  const c = config.crawler?.cppp ?? {};
  const {
    baseUrl = c.baseUrl ?? 'https://eprocure.gov.in',
    startPath = c.startPath ?? '/eprocure/app',
    listLinkText = c.listLinkText ?? 'Tenders by Closing Date',
    listPath = c.listPath ?? '/eprocure/app?page=FrontEndListTendersbyDate&service=page',
    closingWindowLink = c.closingWindowLink ?? 'Closing within 14 days',
    tableSelector = c.tableSelector ?? '#table',
    state = null, // the portal's state, stamped onto every row for master mapping
    timeoutMs = config.crawler?.timeoutMs ?? 45_000,
    requestDelayMs = config.crawler?.requestDelayMs ?? 1_500,
    maxPages = config.crawler?.maxPages ?? 3,
    // Detail-page capture (CRAWLER_FETCH_DETAILS). When on, each NEW tender's
    // detail page is opened in the live session to fill estimated value, EMD,
    // fee, category and a source link. `knownSourceIds` marks the tenders
    // already stored, so only new ones are fetched, up to `maxDetails` per run.
    fetchDetails = config.crawler?.fetchDetails ?? false,
    maxDetails = config.crawler?.maxDetails ?? 60,
    knownSourceIds = null,
    // Award-of-Contract (results) crawl settings. The page path, link text and
    // table id are provisional and configurable (CRAWLER_CPPP_AOC_*) because
    // they could not be verified against a live portal at author time; see
    // aoc.js. The job that calls results() is OFF until that verification pass.
    aocPath = config.crawler?.cppp?.aocPath ?? '/eprocure/app?page=WebTenderStatusLists&service=page',
    aocLinkText = config.crawler?.cppp?.aocLink ?? 'Results of Tenders',
    aocTableSelector = config.crawler?.cppp?.aocTableSelector ?? tableSelector,
    resultsMaxPages = config.crawler?.results?.maxPages ?? 20,
    resultsFetchDetails = config.crawler?.results?.fetchDetails ?? true,
    resultsMaxDetails = config.crawler?.results?.maxDetails ?? 60,
    headless = true,
    launchImpl = null, // tests inject a fake { launch } here
  } = opts;

  // Filled by tenders() from the portal home page; read back by corrigenda().
  let lastCorrigenda = [];
  // Filled by results(); surfaced through report() into the run's health json.
  let aocReport = null;

  async function getBrowser() {
    if (launchImpl) return launchImpl();
    let chromium;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      throw new SourceError('Playwright is not installed. Run `npm i playwright && npx playwright install chromium`.');
    }
    // In the container we use the system Chromium (CRAWLER_CHROMIUM_PATH) and must
    // disable the sandbox (no setuid helper as a non-root user). Locally the path
    // is empty, so Playwright's own browser is used with the same safe flags.
    return chromium.launch({
      headless,
      executablePath: config.crawler?.chromiumPath || undefined,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
  }

  async function tenders({ page = 0 } = {}) {
    if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };

    const browser = await getBrowser();
    try {
      const ctx = await browser.newContext({ locale: 'en-IN' });
      const pg = await ctx.newPage();

      // The portal is slow and occasionally serves an interstitial, so wait on
      // 'commit', let it settle, then wait for the data table. Retry a couple of
      // times, and fall back to following the menu link from the app home.
      const listUrl = new URL(listPath, baseUrl).toString();
      const windowLink = () => pg.getByRole('link', { name: new RegExp(closingWindowLink, 'i') }).first();
      const settle = async () => {
        await pg.waitForLoadState('domcontentloaded', { timeout: timeoutMs }).catch(() => {});
        await pg.waitForTimeout(2500);
        return windowLink().count().then((n) => n > 0).catch(() => false);
      };
      let onListing = false;
      for (let attempt = 0; attempt < 2 && !onListing; attempt++) {
        if (attempt) await sleep(requestDelayMs);
        await pg.goto(listUrl, { waitUntil: 'commit', timeout: timeoutMs }).catch(() => {});
        onListing = await settle();
      }
      if (!onListing) {
        await pg.goto(new URL(startPath, baseUrl).toString(), { waitUntil: 'commit', timeout: timeoutMs }).catch(() => {});
        await pg.waitForTimeout(2000);
        const link = pg.getByRole('link', { name: new RegExp(listLinkText, 'i') }).first();
        if (await link.count().catch(() => 0)) await link.click({ timeout: timeoutMs }).catch(() => {});
        onListing = await settle();
      }

      // The listing opens on "Closing Today", which renders an empty table on
      // Sundays and holidays and otherwise only covers the next few hours. The
      // wider window is what carries tenders still open when someone reads them.
      if (onListing) {
        await windowLink().click({ timeout: timeoutMs }).catch(() => {});
        await pg.waitForFunction(
          (sel) => (document.querySelector(sel)?.querySelectorAll('tr').length ?? 0) > 1,
          tableSelector,
          { timeout: timeoutMs },
        ).catch(() => {});
      } else {
        await pg.waitForSelector(`${tableSelector} tr`, { timeout: timeoutMs }).catch(() => {});
      }

      const byId = new Map();
      const absorb = (html) => {
        for (const row of parseListPage(html, baseUrl, { tableSelector })) {
          if (state && !row.state) row.state = state;
          if (row.tenderId && !byId.has(row.tenderId)) byId.set(row.tenderId, row);
        }
      };

      // Detail-page capture. For each new tender on the *current* listing page,
      // open its detail link in a fresh tab of the same session (so the portal
      // session cookie carries), parse the extra fields, and merge them onto the
      // row. Links are read while the page is live, because GePNIC's are
      // session-scoped. Any single failure is logged and skipped — the
      // listing-level row is still stored, so this can never regress the crawl.
      const listingUrl = new URL(listPath, baseUrl).toString();
      let detailsLeft = fetchDetails ? maxDetails : 0;
      const detailed = new Set();
      const fetchPageDetails = async () => {
        if (detailsLeft <= 0) return;
        const links = await pg.$$eval(`${tableSelector} tr`, (trs) => trs.map((tr) => {
          const a = tr.querySelector('a[href]');
          if (!a) return null;
          const text = (tr.innerText || '').replace(/\s+/g, ' ');
          const tokens = (text.match(/\[([^\]]+)\]/g) || []).map((t) => t.slice(1, -1).trim()).filter(Boolean);
          if (!tokens.length) return null;
          return { tenderId: tokens[tokens.length - 1], href: a.href };
        }).filter(Boolean)).catch(() => []);
        for (const { tenderId, href } of links) {
          if (detailsLeft <= 0) break;
          const row = byId.get(tenderId);
          if (!row || detailed.has(tenderId)) continue;
          if (knownSourceIds && knownSourceIds.has(tenderId)) continue; // new tenders only
          detailed.add(tenderId);
          detailsLeft--;
          let dp;
          try {
            dp = await ctx.newPage();
            await dp.goto(href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
            await dp.waitForTimeout(600);
            applyTenderDetail(row, await dp.content(), { baseUrl, sourceUrl: listingUrl });
          } catch (err) {
            log.warn('gepnic detail fetch failed', { baseUrl, tenderId, error: err.message });
          } finally {
            if (dp) await dp.close().catch(() => {});
            if (requestDelayMs) await sleep(requestDelayMs);
          }
        }
      };

      absorb(await pg.content());
      if (!byId.size) {
        // Tell a changed portal apart from a window that genuinely holds nothing.
        // A table that rendered but carries only its header row means no tender is
        // closing in the period, which is normal for a smaller portal; a missing
        // table means the flow or layout moved and someone should look.
        const headerOnly = await pg.$eval(tableSelector, (t) => t.querySelectorAll('tr').length > 0).catch(() => false);
        if (!headerOnly) {
          // Tell a migrated portal apart from a genuine layout change. The NIC
          // portals have moved to NextGen GePNIC (an SPA), which replaced the
          // captcha-free "Tenders by Closing Date" listing with a captcha-gated
          // search — so this browser flow can no longer read it. Say so plainly.
          if (looksLikeNextGenShell(await pg.content())) {
            throw new SourceError('Portal migrated to NextGen GePNIC (SPA): the captcha-free "Tenders by Closing Date" listing no longer exists — tenders are now behind a captcha-gated search, which this crawler does not solve.');
          }
          throw new SourceError('GePNIC listing rendered no tender rows. The portal flow or layout may have changed.');
        }
        log.info('gepnic listing empty for this closing window', { baseUrl });
        return { content: [], totalElements: 0, totalPages: 1, page: 0 };
      }
      if (fetchDetails) await fetchPageDetails();

      // Walk the pager within the same session. GePNIC shows a sliding window of
      // page numbers, so prefer the next page number's link and fall back to the
      // pager's forward arrow, which is present for as long as pages remain --
      // hunting only for the number ends the walk early once the window shifts.
      for (let p = 2; p <= maxPages; p++) {
        const href = await pg.$$eval('a', (as, n) => {
          const numbered = as.find((x) => new RegExp(`[?&]sp=${n}(?:&|$)`).test(x.href) && /sp=A/i.test(x.href));
          if (numbered) return numbered.href;
          const forward = as.find((x) => /TablePages\.linkFwd/i.test(x.href));
          return forward ? forward.href : null;
        }, p).catch(() => null);
        if (!href) break;

        // A navigation that fails leaves the previous page in place, which would
        // otherwise look exactly like "this page added nothing new", so retry
        // before treating an unchanged tally as the end of the listing.
        const before = byId.size;
        let loaded = false;
        for (let attempt = 0; attempt < 2 && !loaded; attempt++) {
          if (requestDelayMs) await sleep(requestDelayMs);
          loaded = await pg.goto(href, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).then(() => true).catch(() => false);
        }
        if (!loaded) break;
        await pg.waitForSelector(`${tableSelector} tr`, { timeout: timeoutMs }).catch(() => {});
        absorb(await pg.content());
        if (fetchDetails) await fetchPageDetails();
        if (byId.size === before) break; // end of list
      }

      // The portal's home page carries a "Latest Corrigendum" table -- the only
      // CAPTCHA-free corrigendum source on this network (the portal's own
      // Corrigendum page is a search form that lists nothing until a visitor
      // types a verification code). It costs one extra page load per portal,
      // identifies tenders by reference number, and is read last so a failure
      // here can never cost us the listing we already have.
      try {
        await pg.goto(new URL(startPath, baseUrl).toString(), { waitUntil: 'commit', timeout: timeoutMs });
        await pg.waitForTimeout(2500);
        lastCorrigenda = parseCorrigendumList(await pg.content());
        log.info('gepnic corrigendum block read', { baseUrl, corrigenda: lastCorrigenda.length });
      } catch (err) {
        log.warn('gepnic corrigendum block unavailable', { baseUrl, error: err.message });
      }

      const content = [...byId.values()];
      log.info('gepnic crawl complete', { baseUrl, rows: content.length });
      return { content, totalElements: content.length, totalPages: 1, page: 0 };
    } finally {
      await browser.close().catch(() => {});
    }
  }

  /**
   * Read the portal's PUBLIC Award-of-Contract (AOC) listing — who won each
   * tender and, where the portal publishes it, the contract value and bidders.
   * Same client interface as tenders(): returns { content, totalElements,
   * totalPages, page } so it drops straight into runIngestion({ kind: 'results' }).
   *
   * Captcha policy: if the AOC listing (or an AOC detail page) is a NIC
   * verification-code screen, we DO NOT solve it. We record that in report() and
   * return what we have (usually nothing), so the run shows a clear warning
   * instead of silently failing or crossing the captcha line.
   */
  async function results({ page = 0 } = {}) {
    if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };
    aocReport = { rows: 0, detailsFetched: 0, captcha: false, nextgen: false, note: null };

    const browser = await getBrowser();
    try {
      const ctx = await browser.newContext({ locale: 'en-IN' });
      const pg = await ctx.newPage();

      const aocUrl = new URL(aocPath, baseUrl).toString();
      const settle = async () => {
        await pg.waitForLoadState('domcontentloaded', { timeout: timeoutMs }).catch(() => {});
        await pg.waitForTimeout(2500);
      };

      // Load the portal home first. On legacy Tapestry portals this establishes
      // the server session the AOC page needs and carries the "Results of
      // Tenders" menu link; on the modern portals it is the NextGen GePNIC SPA
      // shell, which tells us straight away that there is no captcha-free AOC
      // listing to read (NextGen gates results behind a verification code).
      await pg.goto(new URL(startPath, baseUrl).toString(), { waitUntil: 'commit', timeout: timeoutMs }).catch(() => {});
      await settle();
      if (looksLikeNextGenShell(await pg.content())) {
        aocReport.nextgen = true;
        aocReport.captcha = true;
        aocReport.note = 'Portal runs NextGen GePNIC: its public "Results of Tenders" (Award of Contract) view is a captcha-gated search, so there is no captcha-free listing to read. Skipped — we never solve captchas.';
        log.info('gepnic AOC is NextGen / captcha-gated; skipping', { baseUrl });
        return { content: [], totalElements: 0, totalPages: 1, page: 0 };
      }

      // Legacy Tapestry: follow the AOC menu link ("Results of Tenders") by its
      // visible text, falling back to the configured deep link.
      const hasRows = async () => pg.$eval(aocTableSelector, (t) => t.querySelectorAll('tr').length > 1).catch(() => false);
      const link = pg.getByRole('link', { name: new RegExp(aocLinkText, 'i') }).first();
      if (await link.count().catch(() => 0)) {
        await link.click({ timeout: timeoutMs }).catch(() => {});
        await settle();
      }
      if (!(await hasRows())) {
        await pg.goto(aocUrl, { waitUntil: 'commit', timeout: timeoutMs }).catch(() => {});
        await settle();
      }

      // Captcha gate: never solved. Back off and report it.
      if (looksLikeCaptcha(await pg.content())) {
        aocReport.captcha = true;
        aocReport.note = 'AOC listing is behind a verification code (captcha); not read — we never solve captchas.';
        log.info('gepnic AOC listing is captcha-gated; skipping', { baseUrl });
        return { content: [], totalElements: 0, totalPages: 1, page: 0 };
      }

      const byId = new Map();
      const absorb = (html) => {
        for (const row of parseAocListPage(html, baseUrl, { tableSelector: aocTableSelector })) {
          if (state && !row.state) row.state = state;
          if (row.tenderId && !byId.has(row.tenderId)) byId.set(row.tenderId, row);
        }
      };
      absorb(await pg.content());

      if (!byId.size) {
        // A table that rendered only its header means this portal simply has no
        // AOC rows on this view; a missing table means the layout/path moved.
        const headerOnly = await pg.$eval(aocTableSelector, (t) => t.querySelectorAll('tr').length > 0).catch(() => false);
        aocReport.note = headerOnly
          ? 'No AOC rows on the listing for this portal.'
          : 'AOC listing table not found — the page path or layout may differ for this portal (see CRAWLER_CPPP_AOC_PATH).';
        log.info('gepnic AOC listing empty', { baseUrl, headerOnly });
        return { content: [], totalElements: 0, totalPages: 1, page: 0 };
      }

      // Walk the pager within the same session (same sliding-window scheme as
      // the tender listing).
      for (let p = 2; p <= resultsMaxPages; p++) {
        const href = await pg.$$eval('a', (as, n) => {
          const numbered = as.find((x) => new RegExp(`[?&]sp=${n}(?:&|$)`).test(x.href) && /sp=A/i.test(x.href));
          if (numbered) return numbered.href;
          const forward = as.find((x) => /TablePages\.linkFwd/i.test(x.href));
          return forward ? forward.href : null;
        }, p).catch(() => null);
        if (!href) break;
        const before = byId.size;
        let loaded = false;
        for (let attempt = 0; attempt < 2 && !loaded; attempt++) {
          if (requestDelayMs) await sleep(requestDelayMs);
          loaded = await pg.goto(href, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).then(() => true).catch(() => false);
        }
        if (!loaded) break;
        await pg.waitForSelector(`${aocTableSelector} tr`, { timeout: timeoutMs }).catch(() => {});
        absorb(await pg.content());
        if (byId.size === before) break; // end of list
      }

      // Detail capture: open each AOC row's own page in the live session for the
      // awarded bidder, contract value and the bidders table. The FIRST captcha
      // stops all detail fetching — the listing-level award rows are still kept.
      if (resultsFetchDetails) {
        let left = resultsMaxDetails;
        const links = await pg.$$eval(`${aocTableSelector} tr`, (trs) => trs.map((tr) => {
          const a = tr.querySelector('a[href]');
          if (!a) return null;
          const text = (tr.innerText || '').replace(/\s+/g, ' ');
          const tokens = (text.match(/\[([^\]]+)\]/g) || []).map((t) => t.slice(1, -1).trim()).filter(Boolean);
          if (!tokens.length) return null;
          return { tenderId: tokens[tokens.length - 1], href: a.href };
        }).filter(Boolean)).catch(() => []);
        for (const { tenderId, href } of links) {
          if (left <= 0 || aocReport.captcha) break;
          const row = byId.get(tenderId);
          if (!row) continue;
          left--;
          let dp;
          try {
            dp = await ctx.newPage();
            await dp.goto(href, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
            await dp.waitForTimeout(600);
            const html = await dp.content();
            if (looksLikeCaptcha(html)) {
              aocReport.captcha = true;
              aocReport.note = 'AOC detail pages are captcha-gated; listing-level awards kept, bidder/value not read.';
              log.info('gepnic AOC detail is captcha-gated; stopping detail capture', { baseUrl });
            } else {
              const detail = parseAocDetail(html);
              for (const [k, v] of Object.entries(detail)) if (v !== null && v !== undefined && v !== '') row[k] = v;
              aocReport.detailsFetched++;
            }
          } catch (err) {
            log.warn('gepnic AOC detail fetch failed', { baseUrl, tenderId, error: err.message });
          } finally {
            if (dp) await dp.close().catch(() => {});
            if (requestDelayMs) await sleep(requestDelayMs);
          }
        }
      }

      const content = [...byId.values()];
      aocReport.rows = content.length;
      log.info('gepnic AOC crawl complete', { baseUrl, rows: content.length, details: aocReport.detailsFetched });
      return { content, totalElements: content.length, totalPages: 1, page: 0 };
    } finally {
      await browser.close().catch(() => {});
    }
  }

  /**
   * The corrigenda read from the portal home page during the last `tenders()`
   * call. The crawl job matches them to stored tenders by reference number,
   * which also reaches tenders outside the closing window this crawl walked.
   */
  const corrigenda = () => lastCorrigenda;

  // Progress from the last results() call, kept with the run (ingestion_runs.health).
  const report = () => (aocReport ? { aoc: aocReport } : null);

  return { tenders, corrigenda, results, report };
}
