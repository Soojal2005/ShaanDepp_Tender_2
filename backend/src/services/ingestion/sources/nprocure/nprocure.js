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

/**
 * Labels on nProcure's "View NIT" page. The listing publishes only the estimated
 * contract value, so everything else a bidder needs — the EMD above all — lives
 * here. Verified live on 27 November 2026: POST /view-nit-home with nothing but
 * the tender id returns this page; the `_csrf` field the listing renders is the
 * literal word "token" and is not required.
 */
const DETAIL_LABELS = {
  // nProcure's own wording is "Estimated Cost Value" on some tenders and
  // "Estimated Contract Value" on others; the rest of the alternation covers
  // the Gujarat departments that write the row their own way.
  tenderValue: /^estimated\s*(?:cost|contract|tender|bid)?\s*(?:value|cost|amount)/i,
  emdAmount: /^(?:bid security\/?emd|emd\/?bid security|earnest money)/i,
  tenderFee: /^bidding processing fee(?!\s+payable)/i,
  feePayableTo: /^bidding processing fee payable to/i,
  feePayableAt: /^bidding processing fee payable at/i,
  emdPayableTo: /payable to/i,
  emdPayableAt: /payable at/i,
  feeExemption: /^tender fee exempted/i,
};

const MONEY_FIELDS = new Set(['tenderValue', 'emdAmount', 'tenderFee']);

const NO_VALUE = /^(?:na|n\/a|nil|none|-{1,2}|0(?:\.0+)?(?:\s*inr\.?\s*\(\s*\))?)$/i;

/**
 * Parse nProcure's View NIT page. Pure, so it can be tested against real HTML.
 *
 * Money arrives as "1,136,400 INR. ()" — the trailing unit and empty bracket are
 * the portal's own formatting and the shared money parser reads through them.
 * Documents are listed with public /common/download links, which are returned
 * so a caller can decide what to do with them.
 */
export function parseNprocureDetail(html) {
  const $ = cheerio.load(html || '');
  const values = new Map();
  $('tr').each((_, tr) => {
    const cells = $(tr).children('td,th');
    for (let i = 0; i + 1 < cells.length; i += 2) {
      const label = cleanText(cells.eq(i).text());
      const value = cleanText(cells.eq(i + 1).text());
      if (!label || !value || label.length > 70) continue;
      if (!values.has(label)) values.set(label, value);
    }
  });

  const out = {};
  for (const [field, pattern] of Object.entries(DETAIL_LABELS)) {
    // "payable to"/"payable at" appear under both the fee and the EMD, so the
    // fee's own keys are matched first and then excluded.
    const key = [...values.keys()].find((k) => pattern.test(k)
      && !(field.startsWith('emd') && /processing fee/i.test(k)));
    if (!key) continue;
    const value = values.get(key);
    if (NO_VALUE.test(value)) continue;
    // The portal writes money as "1,136,400 INR. ()". The shared money
    // coercion strips the currency words but not that trailing bracket, so the
    // whole value would read as NaN and be dropped. Hand it the bare figure.
    if (MONEY_FIELDS.has(field)) {
      const figure = (value.match(/\d[\d,]*(?:\.\d+)?/) || [])[0];
      if (!figure) continue;
      out[field] = figure;
      continue;
    }
    out[field] = value;
  }

  const documents = [];
  const seen = new Set();
  $('a[href*="/common/download" i]').each((_, a) => {
    const href = $(a).attr('href') ?? '';
    const name = cleanText($(a).text())
      ?? cleanText(decodeURIComponent((href.match(/[?&]name=([^&]+)/) || [])[1] ?? ''));
    if (!name || seen.has(name)) return;
    seen.add(name);
    documents.push({ name, type: 'Tender Document', href });
  });
  if (documents.length) out.documents = documents;

  return out;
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
    // Open each tender's View NIT page for the fields the listing omits — the
    // EMD above all. Bounded and paced like the GePNIC detail capture.
    fetchDetails = config.crawler?.fetchDetails ?? false,
    maxDetails = config.crawler?.maxDetails ?? 120,
    knownSourceIds = null,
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

      // The listing carries the estimated value but no EMD. One POST per tender
      // to its View NIT page fills the EMD, the processing fee, where each is
      // payable and the document list. Done inside this browser context because
      // the portal serves an incomplete certificate chain, which a plain HTTPS
      // client refuses (UNABLE_TO_VERIFY_LEAF_SIGNATURE).
      let detailed = 0;
      if (fetchDetails) {
        let left = maxDetails;
        for (const dto of content) {
          if (left <= 0) break;
          if (!dto.tenderId) continue;
          if (knownSourceIds && knownSourceIds.has(dto.tenderId)) continue;
          left -= 1;
          try {
            const res = await ctx.request.post(`${baseUrl}/view-nit-home`, {
              form: { tenderid: dto.tenderId },
              timeout: drawTimeoutMs,
              maxRedirects: 5,
            });
            const detail = parseNprocureDetail((await res.body()).toString('utf8'));
            if (Object.keys(detail).length) { Object.assign(dto, detail); detailed += 1; }
          } catch (err) {
            log.warn('nprocure detail fetch failed', { tenderId: dto.tenderId, error: err.message });
          }
          if (requestDelayMs) await new Promise((r) => setTimeout(r, requestDelayMs));
        }
      }

      log.info('nprocure crawl complete', { baseUrl, rows: content.length, detailed });
      return { content, totalElements: content.length, totalPages: 1, page: 0 };
    } finally {
      await browser.close().catch(() => {});
    }
  }

  return { tenders };
}
