/**
 * Crawler client for Gujarat's nProcure portal (tender.nprocure.com, "eProc-Suite").
 *
 * nProcure is NOT GePNIC: its public tender list comes from a JSON endpoint
 * (POST /beforeLoginTenderTableList) whose request parameters are AES-encrypted
 * in the browser. Rather than reproduce that crypto, we load the page and drive
 * its own jQuery DataTable through its pages, collecting the raw row objects the
 * server returns — the page does the encryption for us. No login, no captcha.
 *
 * Each row is reshaped (parseNprocureRow) into the same dto shape the shared
 * normalizer (normalizeCpppTender) already understands, so Gujarat tenders flow
 * through the identical normalize -> upsert pipeline as every other portal.
 *
 * parseNprocureRow is pure and exported for fixture-based tests.
 */
import * as cheerio from 'cheerio';
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { cleanText } from '../../normalize.js';
import { SourceError } from '../../tenderbook.js';

/**
 * Turn one raw DataTables row ({ "1": noticeNo, "2": htmlBlob, "3": docs }) into
 * a dto for normalizeCpppTender.
 */
export function parseNprocureRow(row, state = 'Gujarat') {
  const refNo = cleanText(row['1']);
  const $ = cheerio.load(row['2'] || '');
  const text = $('body').text().replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

  const tenderId = cleanText($('input[name="tenderid"]').first().attr('value'))
    ?? (text.match(/Tender Id\s*:?\s*(\d+)/i) || [])[1] ?? null;
  const department = cleanText((text.match(/^(.*?)\s*Tender Id\s*:/i) || [])[1]);
  const title = cleanText((text.match(/Name Of Work\s*:?\s*(.*?)\s*(?:Corrigendum\s*:|Estimated Contract Value|Last Date|$)/i) || [])[1]);
  const tenderValue = (text.match(/Estimated Contract Value\s*:?\s*([\d.,]+)/i) || [])[1] ?? null;
  // "16-11-2026 18:00:00" (DD-MM-YYYY) — toCpppDate handles this.
  const closingDate = (text.match(/Last Date (?:&|and) Time For Submission\s*:?\s*([0-9]{1,2}-[0-9]{1,2}-[0-9]{4}[ 0-9:]*)/i) || [])[1]?.trim() ?? null;

  return { tenderId, refNo, title, organisationChain: department, closingDate, tenderValue, state };
}

async function launchChromium({ headless = true, launchImpl = null } = {}) {
  if (launchImpl) return launchImpl();
  let chromium;
  try { ({ chromium } = await import('playwright')); }
  catch { throw new SourceError('Playwright is not installed. Run `npm i playwright && npx playwright install chromium`.'); }
  return chromium.launch({ headless, executablePath: config.crawler?.chromiumPath || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
}

/**
 * Build the nProcure client. Same interface as the other crawlers:
 * tenders({ page }) -> { content, totalElements, totalPages, page }.
 */
export function createNprocureClient(opts = {}) {
  const {
    baseUrl = 'https://tender.nprocure.com',
    state = 'Gujarat',
    timeoutMs = config.crawler?.timeoutMs ?? 45_000,
    requestDelayMs = config.crawler?.requestDelayMs ?? 1_500,
    // One draw for the whole table. The portal reports ~3,750 live tenders, so
    // this is sized well above that; the server returns whatever it has.
    bulkLen = 4000,
    // Below this many rows we keep waiting, so a stray 10-row refresh payload
    // is never mistaken for the full table.
    pageLen = 50,
    headless = true,
    launchImpl = null,
  } = opts;

  // Timeout for a single DataTable draw (AJAX round-trip + render). Long enough
  // for slow portal responses; short enough to fail fast on broken draws.
  const drawTimeoutMs = Math.max(30_000, timeoutMs);

  async function tenders({ page = 0 } = {}) {
    if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };
    const browser = await launchChromium({ headless, launchImpl });
    try {
      // ignoreHTTPSErrors: nProcure serves an incomplete certificate chain (the
      // Bihar portal has the same fault, see sources/bihar). Without this the
      // request interception below cannot re-issue the table request at all.
      // Everything read here is public, unauthenticated tender data.
      const ctx = await browser.newContext({ locale: 'en-IN', ignoreHTTPSErrors: true });
      const pg = await ctx.newPage();
      pg.setDefaultTimeout(timeoutMs * 2);

      // Capture the table's own response by intercepting the request it makes.
      // This is what makes the crawl survive the portal's self-reload: we never
      // have to read anything out of a page context that is about to be torn
      // down. The page still builds and signs its own request; we only read the
      // reply, which is plain JSON.
      const payloads = [];
      await pg.route('**/beforeLoginTenderTableList*', async (route) => {
        try {
          const response = await route.fetch();
          const body = await response.text();
          payloads.push(body);
          await route.fulfill({ response, body });
        } catch (err) {
          log.warn('nprocure table response capture failed', { error: err.message });
          await route.continue().catch(() => {});
        }
      });

      await pg.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
      const ready = await pg.waitForFunction(
        () => window.jQuery && window.jQuery.fn.DataTable && window.jQuery('#DataTables_Table_0').length && window.jQuery.fn.dataTable.isDataTable('#DataTables_Table_0'),
        { timeout: timeoutMs },
      ).then(() => true).catch(() => false);
      if (!ready) throw new SourceError('nProcure tender table did not initialise. The portal layout may have changed.');

      // Ask the table for everything in one draw, through its own public API —
      // one request is also politer than paging 3,700 rows ten at a time. Fired
      // without awaiting the draw event: the portal reloads itself every ~11s,
      // which destroys the JS context, and the response arrives on the route
      // above either way.
      await pg.evaluate((len) => {
        const dt = window.jQuery('#DataTables_Table_0').DataTable();
        dt.page.len(len).draw(false);
      }, bulkLen).catch((err) => log.warn('nprocure bulk draw request failed', { error: err.message }));

      // Collect from the captured payloads until we hold everything the portal
      // says it has. The page refreshes itself and re-requests its default ten
      // rows, so several payloads arrive; the big one is the one we want, and
      // `recordsFiltered` tells us when we have it all.
      const byId = new Map();
      const deadline = Date.now() + drawTimeoutMs;
      let reportedTotal = 0;
      let sawPayload = false;
      while (Date.now() < deadline) {
        for (const body of payloads.splice(0)) {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch { continue; }
          sawPayload = true;
          reportedTotal = Math.max(reportedTotal, Number(parsed?.recordsFiltered ?? parsed?.iTotalRecords ?? 0) || 0);
          for (const row of parsed?.data ?? []) {
            const dto = parseNprocureRow(row, state);
            if (dto.tenderId && !byId.has(dto.tenderId)) byId.set(dto.tenderId, dto);
          }
        }
        // The portal answered and says it has nothing: stop rather than sitting
        // out the whole window waiting for rows that are not coming.
        if (sawPayload && reportedTotal === 0) break;
        // A few rows can be duplicates of one another, so settle for most of the
        // reported total rather than insisting on an exact match.
        if (reportedTotal && byId.size >= reportedTotal * 0.99) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (reportedTotal && byId.size < reportedTotal * 0.5) {
        log.warn('nprocure captured far fewer rows than the portal reports', { captured: byId.size, reportedTotal });
      }

      const content = [...byId.values()];
      if (!content.length) throw new SourceError('nProcure returned no parseable tenders.');
      log.info('nprocure crawl complete', { baseUrl, rows: content.length });
      return { content, totalElements: content.length, totalPages: 1, page: 0 };
    } finally {
      await browser.close().catch(() => {});
    }
  }

  return { tenders };
}
