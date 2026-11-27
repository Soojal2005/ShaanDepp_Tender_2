/**
 * Crawler client for Vupadhi Techno Services e-procurement portals.
 *
 * Both Telangana (tender.telangana.gov.in) and Andhra Pradesh
 * (tender.apeprocurement.gov.in) run the same Vupadhi platform: Java/Spring MVC
 * with jQuery, jCryption-encrypted form POSTs, session cookies + CSRF tokens.
 *
 * Strategy: use Playwright to load the homepage (which auto-establishes a session),
 * then scrape the tenders visible on the page. The homepage shows "Current Tenders",
 * "Upcoming Tenders", and "Corrigendums" tabs with a limited preview (~5-15 each).
 * We also attempt to click "More..." to get the full listing.
 *
 * For Telangana, a JSON corrigendum endpoint (hPageCorrigendumDetails.html) exists
 * and is fetched as a bonus.
 *
 * parseVupadhiTender is pure and exported for fixture-based tests.
 */
import * as cheerio from 'cheerio';
import { config } from '../../../../config.js';
import { log } from '../../../../log.js';
import { cleanText } from '../../normalize.js';
import { SourceError } from '../../tenderbook.js';

/**
 * Parse a single tender block from the Vupadhi homepage HTML.
 *
 * Each tender is inside a div with class "samer" (AP) or similar. The structure
 * contains: Tender ID, IFB/Tender No, closing date, description, and sometimes
 * a procurement ID in a viewtender() onclick handler.
 */
export function parseVupadhiTender(html, state) {
  const $ = cheerio.load(html);

  // Procurement ID from onclick="viewtender(848803)"
  const onclick = $('[onclick*="viewtender"]').attr('onclick') || '';
  const procId = (onclick.match(/viewtender\((\d+)\)/) || [])[1] || null;

  // Display tender ID: prefer coli-id class, then text of the viewtender link, then procurement ID.
  const displayId = cleanText($('.coli-id').text())
    || cleanText($('[onclick*="viewtender"]').text())
    || procId;

  // Tender/IFB number
  const tenderNo = cleanText($('.coli-tno').text())
    || cleanText($('.tno').text())
    || null;

  // Closing date (class coli-date, or in the date area)
  const closingDateRaw = cleanText($('.coli-date').text())
    || cleanText($('.date').text())
    || null;

  // Title/description
  const title = cleanText($('.tDesc').text())
    || cleanText($('.tender-desc').text())
    || cleanText($('p').last().text())
    || null;

  // Division/circle info (sometimes in the HTML)
  const department = cleanText($('.sCircle_Division').text())
    || cleanText($('.dept').text())
    || null;

  const tenderId = displayId || procId;

  return {
    tenderId,
    refNo: tenderNo,
    title,
    organisationChain: department,
    closingDate: closingDateRaw,
    tenderValue: null, // Not shown on the listing page
    // Needed to open the tender's own ViewTender page, which is the only place
    // the EMD appears. Not stored — it is the portal's internal handle.
    procId,
    state,
  };
}

/**
 * Parse one row of the full tender listing.
 *
 * Columns are matched by their header text, not by position: Telangana publishes
 * ten columns and Andhra Pradesh nine (it has no "Published" column), so fixed
 * indexes would silently read the wrong field on one of the two.
 */
export function parseVupadhiRow(headers, cells, state) {
  const at = (re) => {
    const i = headers.findIndex((h) => re.test(h));
    return i >= 0 ? cleanText(cells[i]) : null;
  };
  const tenderId = at(/tender\s*id/i);
  return {
    tenderId: tenderId || null,
    refNo: at(/notice\s*no|tender\s*no|ifb/i),
    title: at(/name\s*of\s*work|description|work/i),
    organisationChain: at(/department|circle|division|organisation/i),
    category: at(/category/i),
    publishedDate: at(/publish/i),
    closingDate: at(/clos/i),
    // "₹ 5,97,74,68,240" — toMoney understands the Indian grouping.
    tenderValue: at(/value|amount|cost/i),
    state,
  };
}

/**
 * Parse a Telangana corrigendum JSON entry into the same dto shape.
 */
export function parseVupadhiCorrigendum(obj, state) {
  return {
    tenderId: String(obj.nTenderID ?? obj.nProcurementID ?? ''),
    refNo: cleanText(obj.sTenderNo) || null,
    title: cleanText(obj.sNameOfWork) || null,
    organisationChain: cleanText(obj.sCircle_Division) || null,
    closingDate: obj.sMonth && obj.sDate
      ? `${obj.sDate}-${obj.sMonth}-${new Date().getFullYear()} ${cleanText(obj.sMins) || ''}`.trim()
      : null,
    tenderValue: null,
    state,
  };
}

async function launchChromium({ headless = true, launchImpl = null } = {}) {
  if (launchImpl) return launchImpl();
  let chromium;
  try { ({ chromium } = await import('playwright')); }
  catch { throw new SourceError('Playwright is not installed. Run `npm i playwright && npx playwright install chromium`.'); }
  return chromium.launch({ headless, executablePath: config.crawler?.chromiumPath || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
}

/**
 * Build the Vupadhi client for Telangana or Andhra Pradesh.
 * tenders({ page }) -> { content, totalElements, totalPages, page }.
 */
/**
 * Labels on Vupadhi's ViewTender page. Most of it is laid out as four-cell rows,
 * [label, value, label, value], so a plain pair walk reads them.
 */
const DETAIL_LABELS = {
  // Prefix, not exact: the same page carries both "Estimated Contract Value"
  // and "Estimated Contract Value(INR)", and some tenders show only the latter.
  // The alternatives are the other wordings Telangana and Andhra departments
  // use for the same row; "contract" is optional because several write plain
  // "Estimated Value" or "Estimated Cost".
  tenderValue: /^estimated\s*(?:contract|tender|bid)?\s*(?:value|cost|amount)/i,
  periodOfWork: /^period of completion/i,
  category: /^tender category$/i,
  tenderType: /^(?:tender type|bidding type)$/i,
  evaluationType: /^(?:tender )?evaluation type$/i,
  refNo: /^enquiry\/ifb\/tender notice number$/i,
};

/** "Rs.688000.00" as the portal writes it in the Bid Security table. */
const RUPEE_CELL = /^rs\.?\s*([\d,]+(?:\.\d+)?)$/i;

/**
 * Parse Vupadhi's ViewTender page. Pure, so it can be tested against real HTML.
 *
 * The EMD is the reason this exists. It is NOT a label/value pair: the portal
 * renders a "Bid Security Details" table with the headers
 *   Bid Security (INR) | Bid Security In Favour Of | Mode of Payment | EMD Applicable
 * and the figures on the row beneath, e.g.
 *   Rs.688000.00 | THE SINGARENI COLLIERIES COMPANY LIMITED | Online Payment,Challan Generation
 * so it has to be read positionally. Verified live on both Telangana and Andhra
 * portals, 27 November 2026.
 *
 * The page lists "Required Tender Documents" — what a bidder must upload — but
 * links no downloadable file, so no documents are returned.
 */
export function parseVupadhiDetail(html) {
  const $ = cheerio.load(html || '');
  const out = {};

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
  for (const [field, pattern] of Object.entries(DETAIL_LABELS)) {
    const key = [...values.keys()].find((k) => pattern.test(k));
    if (key) out[field] = values.get(key);
  }

  // The Bid Security block: find the table that carries its headers, then read
  // the first rupee cell beneath them.
  $('table').each((_, tbl) => {
    if (out.emdAmount) return;
    const text = $(tbl).text().replace(/\s+/g, ' ');
    if (!/bid security/i.test(text)) return;
    $(tbl).find('tr').each((__, tr) => {
      if (out.emdAmount) return;
      const cells = [];
      $(tr).children('td,th').each((___, c) => cells.push(cleanText($(c).text()) ?? ''));
      const at = cells.findIndex((c) => RUPEE_CELL.test(c));
      if (at < 0) return;
      out.emdAmount = (cells[at].match(RUPEE_CELL) || [])[1];
      // The columns that follow are, in order, who it is payable to and how.
      const payableTo = cells[at + 1];
      const mode = cells[at + 2];
      if (payableTo && !RUPEE_CELL.test(payableTo)) out.emdPayableTo = payableTo;
      if (mode && !RUPEE_CELL.test(mode)) out.paymentMode = mode;
    });
  });

  return out;
}

export function createVupadhiClient(opts = {}) {
  const {
    baseUrl,
    state,
    timeoutMs = config.crawler?.timeoutMs ?? 45_000,
    requestDelayMs = config.crawler?.requestDelayMs ?? 1_500,
    maxPages = config.crawler?.maxPages ?? 40,
    // Open each tender's ViewTender page for the EMD, which the listing never
    // carries. Bounded and paced like the other detail captures.
    fetchDetails = config.crawler?.fetchDetails ?? false,
    maxDetails = config.crawler?.maxDetails ?? 120,
    knownSourceIds = null,
    headless = true,
    launchImpl = null,
  } = opts;

  if (!baseUrl || !state) throw new Error('Vupadhi client requires baseUrl and state');

  async function tenders({ page = 0 } = {}) {
    if (page > 0) return { content: [], totalElements: 0, totalPages: 1, page };
    const browser = await launchChromium({ headless, launchImpl });
    try {
      const ctx = await browser.newContext({ locale: 'en-IN', ignoreHTTPSErrors: true });
      const pg = await ctx.newPage();
      pg.setDefaultTimeout(timeoutMs * 2);
      // The listing handler calls alert(); an unanswered dialog blocks the page.
      pg.on('dialog', (d) => d.accept().catch(() => {}));

      // Step 1: load the homepage (which may auto-redirect via JS POST to login.html).
      await pg.goto(`${baseUrl}/`, { waitUntil: 'networkidle', timeout: timeoutMs }).catch(() => {});
      // Give the page time to auto-submit and render
      await pg.waitForTimeout(3000);

      // Some Vupadhi portals auto-POST from / to login.html. If we're still on /,
      // try navigating directly to login.html.
      const currentUrl = pg.url();
      if (!currentUrl.includes('login')) {
        await pg.goto(`${baseUrl}/login.html`, { waitUntil: 'networkidle', timeout: timeoutMs }).catch(() => {});
        await pg.waitForTimeout(2000);
      }

      // Step 2: scrape tender blocks from the rendered page.
      const byId = new Map();

      // Extract tender blocks — try multiple selectors used by different Vupadhi versions.
      const tenderHtmlBlocks = await pg.evaluate(() => {
        const blocks = [];
        // AP uses .samer class, Telangana uses similar structure
        const selectors = ['.samer', '.tender-item', '.tender-block', '.tenderbox'];
        for (const sel of selectors) {
          document.querySelectorAll(sel).forEach((el) => blocks.push(el.outerHTML));
        }
        // If no blocks found, try to get individual tender containers from tab panels
        if (!blocks.length) {
          document.querySelectorAll('[class*="tender"], [id*="tender"]').forEach((el) => {
            if (el.querySelector('[onclick*="viewtender"]') || el.querySelector('.coli-id')) {
              blocks.push(el.outerHTML);
            }
          });
        }
        // Fallback: look for any element with viewtender onclick
        if (!blocks.length) {
          document.querySelectorAll('[onclick*="viewtender"]').forEach((el) => {
            const parent = el.closest('div') || el.parentElement;
            if (parent) blocks.push(parent.outerHTML);
          });
        }
        return blocks;
      }).catch(() => []);

      for (const html of tenderHtmlBlocks) {
        const dto = parseVupadhiTender(html, state);
        if (dto.tenderId && !byId.has(dto.tenderId)) byId.set(dto.tenderId, dto);
      }
      log.info('vupadhi homepage tenders scraped', { baseUrl, count: byId.size });

      // Step 3: open the full listing. The page's own "More" handler performs the
      // jCryption-encrypted POST to TenderDetailsHome.html, so we only have to get
      // that handler to run -- there is nothing to reimplement.
      await pg.evaluate(() => {
        // Telangana lays a modal over the page which swallows the click.
        for (const sel of ['#tgep-overlay', '#tgep-scope']) document.querySelector(sel)?.remove();
      }).catch(() => {});

      // The control is intermittent: Telangana lays a modal over it and Andhra
      // renders it zero-sized, so a click can land on neither. When it fails the
      // crawl falls back to the ~10 homepage preview blocks instead of the full
      // ~1,500-row listing, and no tender carries the handle its detail page
      // needs. Worth retrying rather than accepting a 1% crawl.
      let link = await pg.$('#viewCurrentall').catch(() => null);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) {
          log.warn('vupadhi retrying the full-listing control', { baseUrl, attempt });
          await pg.goto(`${baseUrl}/login.html`, { waitUntil: 'networkidle', timeout: timeoutMs }).catch(() => {});
          await pg.waitForTimeout(2500);
          await pg.evaluate(() => {
            for (const sel of ['#tgep-overlay', '#tgep-scope']) document.querySelector(sel)?.remove();
          }).catch(() => {});
          link = await pg.$('#viewCurrentall').catch(() => null);
        }
        if (!link) continue;
        const realClick = await link.click({ timeout: 10_000 }).then(() => true).catch(() => false);
        if (!realClick) {
          await pg.evaluate(() => document.querySelector('#viewCurrentall')
            ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))).catch(() => {});
        }
        await pg.waitForLoadState('networkidle', { timeout: timeoutMs }).catch(() => {});
        await pg.waitForTimeout(2500);
        // Did we actually reach a listing worth reading?
        const rowCount = await pg.evaluate(() => Math.max(0, ...[...document.querySelectorAll('table[id]')]
          .map((t) => t.querySelectorAll('tbody tr').length))).catch(() => 0);
        if (rowCount >= 10 && /TenderDetailsHome/i.test(pg.url())) break;
      }
      if (!/TenderDetailsHome/i.test(pg.url())) {
        log.warn('vupadhi full listing not reached after retries; keeping the homepage preview', { baseUrl, url: pg.url() });
      }

      // The listing is a DataTable whose id differs between the two portals, so
      // take the richest table on the page rather than hard-coding one.
      const tableId = await pg.evaluate(() => {
        let best = null; let bestRows = 0;
        for (const t of document.querySelectorAll('table[id]')) {
          const n = t.querySelectorAll('tbody tr').length;
          if (n > bestRows) { best = t.id; bestRows = n; }
        }
        return bestRows > 1 ? best : null;
      }).catch(() => null);

      if (tableId) {
        // Ask the table for bigger pages through its own API, so one pass covers
        // far more rows. Ignored on portals that pin the page length.
        await pg.evaluate((id) => {
          const jq = window.jQuery ?? window.$;
          jq?.(`#${id}`)?.DataTable?.().page.len(100).draw(false);
        }, tableId).catch(() => {});
        await pg.waitForTimeout(1500);

        const readPage = () => pg.evaluate((id) => {
          const t = document.getElementById(id);
          if (!t) return { headers: [], rows: [] };
          const txt = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
          return {
            headers: [...t.querySelectorAll('thead th')].map(txt),
            // Each row's own viewtender(procId) handle comes back with its text:
            // it is the only way to open that tender's page, where the EMD is.
            rows: [...t.querySelectorAll('tbody tr')].map((tr) => {
              // Each row's own handles. The full listing opens a tender with
              // viewBtn(a,b,c) and its documents with fnviewTenderDocuments(d,e);
              // the homepage preview blocks use viewtender(procId) instead.
              const view = tr.innerHTML.match(/viewBtn\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)\)/i);
              const docs = tr.innerHTML.match(/fnviewTenderDocuments\((\d+)\s*,\s*(\d+)\)/i);
              return {
                cells: [...tr.querySelectorAll('td')].map(txt),
                viewArgs: view ? view.slice(1).map(Number) : null,
                docArgs: docs ? docs.slice(1).map(Number) : null,
                procId: (tr.innerHTML.match(/viewtender\((\d+)\)/i) || [])[1] || null,
              };
            }),
          };
        }, tableId).catch(() => ({ headers: [], rows: [] }));

        for (let p = 0; p < maxPages; p++) {
          const { headers, rows } = await readPage();
          const before = byId.size;
          for (const row of rows) {
            const dto = parseVupadhiRow(headers, row.cells, state);
            if (row.procId) dto.procId = row.procId;
            if (row.viewArgs) dto.viewArgs = row.viewArgs;
            if (row.docArgs) dto.docArgs = row.docArgs;
            if (dto.tenderId && !byId.has(dto.tenderId)) byId.set(dto.tenderId, dto);
          }
          const advanced = await pg.evaluate((id) => {
            const next = document.getElementById(`${id}_next`);
            if (!next || /disabled/i.test(next.className)) return false;
            next.click();
            return true;
          }, tableId).catch(() => false);
          if (!advanced) break;
          if (byId.size === before && p > 0) break; // nothing new: end of the table
          await pg.waitForTimeout(Math.max(600, requestDelayMs / 2));
        }
        log.info('vupadhi full listing scraped', { baseUrl, table: tableId, total: byId.size });
      } else {
        log.warn('vupadhi full listing table not found; keeping homepage preview', { baseUrl });
      }

      // Step 4: for Telangana, try the corrigendum JSON endpoint (bonus data).
      if (baseUrl.includes('telangana')) {
        try {
          if (requestDelayMs > 0) await new Promise((r) => setTimeout(r, requestDelayMs));
          const corrigendumData = await pg.evaluate(async () => {
            // Get CSRF token from the page
            const csrfInput = document.querySelector('input[name="CSRFToken"]');
            const csrf = csrfInput?.value || '';
            const url = `/hPageCorrigendumDetails.html${csrf ? '?CSRFToken=' + csrf : ''}`;
            const res = await fetch(url, { headers: { Accept: 'application/json' } });
            if (!res.ok) return [];
            return res.json();
          }).catch(() => []);

          if (Array.isArray(corrigendumData)) {
            let marked = 0;
            for (const obj of corrigendumData) {
              const dto = parseVupadhiCorrigendum(obj, state);
              if (!dto.tenderId) continue;
              // The endpoint lists the tenders that HAVE a corrigendum, with the
              // revised closing date -- it carries no corrigendum number and no
              // subject of its own, so neither is invented. A tender already on
              // the listing gets the corrigendum attached to it; one we had not
              // seen is added, which is why this endpoint was wired up at all.
              const existing = byId.get(dto.tenderId);
              const target = existing ?? dto;
              target.corrigenda = [
                ...(target.corrigenda ?? []),
                { subject: 'Corrigendum', revisedClosingDate: dto.closingDate },
              ];
              if (!existing) byId.set(dto.tenderId, dto);
              marked += 1;
            }
            log.info('vupadhi corrigendum data fetched', { baseUrl, corrigendums: corrigendumData.length, marked });
          }
        } catch (e) {
          log.warn('vupadhi corrigendum fetch failed (non-fatal)', { error: e.message });
        }
      }

      const content = [...byId.values()];
      if (!content.length) throw new SourceError(`Vupadhi portal (${state}) returned no parseable tenders.`);

      // The EMD lives only on the ViewTender page, which the portal opens from
      // its own viewtender(procId) handler as a popup carrying a POST. We call
      // that handler rather than reconstructing the request, so the portal
      // builds and signs it exactly as it does for a visitor.
      let detailed = 0;
      if (fetchDetails) {
        // Which opener the page in front of us actually defines. The full listing
        // (TenderDetailsHome) has viewBtn; the homepage preview has viewtender.
        // Calling the absent one is a silent no-op that would otherwise burn the
        // whole detail budget on tenders we cannot open from here.
        const available = await pg.evaluate(() => ({
          viewBtn: typeof window.viewBtn === 'function',
          viewtender: typeof window.viewtender === 'function',
        })).catch(() => ({ viewBtn: false, viewtender: false }));
        log.info('vupadhi detail openers available', { baseUrl, ...available });
        let left = maxDetails;
        for (const dto of content) {
          if (left <= 0) break;
          const handle = dto.viewArgs && available.viewBtn ? { fn: 'viewBtn', args: dto.viewArgs }
            : dto.procId && available.viewtender ? { fn: 'viewtender', args: [Number(dto.procId)] }
              : null;
          if (!handle) continue; // not openable from this page; costs no budget
          if (knownSourceIds && knownSourceIds.has(dto.tenderId)) continue;
          left -= 1;
          let popup = null;
          try {
            const popupPromise = ctx.waitForEvent('page', { timeout: Math.min(20_000, timeoutMs) }).catch(() => null);
            await pg.evaluate(({ fn, args }) => { window[fn]?.(...args); }, handle).catch(() => {});
            popup = await popupPromise;
            // Only ever parse the popup. Falling back to the listing page would
            // read its column headers as if they were this tender's fields —
            // "Estimated Contract Value" is a header there — and quietly produce
            // a record that looks detailed but carries no EMD.
            if (!popup) {
              log.warn('vupadhi detail popup did not open', { tenderId: dto.tenderId });
              continue;
            }
            // viewBtn opens a BLANK popup and only then submits the form into
            // it, so 'domcontentloaded' resolves immediately on about:blank.
            // Wait for the real navigation instead of guessing a delay.
            await popup.waitForURL(/ViewTender/i, { timeout: Math.min(30_000, timeoutMs) })
              .catch(() => {});
            await popup.waitForLoadState('domcontentloaded').catch(() => {});
            await popup.waitForTimeout(800);
            const detail = parseVupadhiDetail(await popup.content());
            if (detail.emdAmount || detail.tenderValue) { Object.assign(dto, detail); detailed += 1; }
          } catch (err) {
            log.warn('vupadhi detail fetch failed', { tenderId: dto.tenderId, error: err.message });
          } finally {
            if (popup) await popup.close().catch(() => {});
            if (requestDelayMs) await new Promise((r) => setTimeout(r, requestDelayMs));
          }
        }
      }

      log.info('vupadhi crawl complete', { baseUrl, state, rows: content.length, detailed });
      return { content, totalElements: content.length, totalPages: 1, page: 0 };
    } finally {
      await browser.close().catch(() => {});
    }
  }

  return { tenders };
}
