/**
 * Upcoming Projects & Live Tenders (/app/opportunities).
 *
 * Drives the report the way a subscriber would: arrive from the sidebar, read the
 * headline figures, change what they supply, read the figures behind a chart,
 * narrow to one level of government, and download the workbook. Also asserts the
 * thing the screen must never get wrong — that a forecast is labelled a forecast
 * and never mixed in with tenders that can be bid on.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

// exceljs lives with the API. Where it is not resolvable the download is still
// checked; the workbook's contents are asserted in backend/test/opportunities.test.js.
const ExcelJS = await import('exceljs').then((m) => m.default).catch(() => null);

const base = 'http://localhost:5173';
const shots = path.resolve(process.env.E2E_OUT ?? 'e2e-output', '09-opportunity-analytics');
fs.mkdirSync(shots, { recursive: true });
const PASSWORD = 'Demo-Pass-2026';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  -> ' + detail : ''}`);
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[13]|Failed to load resource/.test(m.text())) consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));
const shot = (name, full = false) => page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: full });

/** Press a button that re-runs the report, and wait for the new figures. */
const rerun = async (label) => {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/v1/opportunities') && r.request().method() === 'GET', { timeout: 60_000 }),
    page.click(`button:has-text("${label}")`),
  ]);
  if (!response.ok()) throw new Error(`report request failed: ${response.status()}`);
  // The screen holds the old figures at reduced opacity until the new ones land.
  await page.waitForFunction(() => !document.querySelector('[style*="opacity: 0.55"]'), null, { timeout: 60_000 });
};

try {
  await page.goto(`${base}/login`);
  await page.fill('input[type=email]', 'owner@demo.test');
  await page.fill('input[type=password]', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForURL('**/app/**');
  // The language is remembered on the account, so a previous run could leave it
  // in Hindi. Start from English, and hand it back that way at the end.
  await page.locator('.lang-pill button').first().click();
  await page.waitForSelector('.sidebar-link-btn:has-text("Dashboard")');

  // ---- A. Reachable from the sidebar --------------------------------------
  await page.click('.sidebar-link-btn:has-text("Projects & Pipeline")');
  await page.waitForURL('**/app/opportunities');
  await page.waitForSelector('h2:has-text("Upcoming Projects & Live Tenders")');
  await page.waitForSelector('.kpi-metric-card', { timeout: 60_000 });
  check('the report opens from the sidebar', true);

  // ---- B. Headline figures ------------------------------------------------
  const kpis = await page.locator('.kpi-metric-card').count();
  check('four headline figures', kpis === 4, `found ${kpis}`);
  const liveLabel = page.locator('.kpi-metric-card:has-text("Live tenders you can bid on")');
  const liveValue = Number((await liveLabel.locator('.kpi-big-value').textContent()).replace(/[^0-9]/g, ''));
  check('live tender count is a real figure', Number.isFinite(liveValue) && liveValue > 0, String(liveValue));
  const upcomingNote = await page.locator('.kpi-metric-card:has-text("Upcoming projects") .kpi-delta-positive').textContent();
  check('upcoming splits announced from expected', /announced/.test(upcomingNote) && /expected from past cycles/.test(upcomingNote), upcomingNote);
  await shot('01-report-top');

  // ---- C. Every chart drew something --------------------------------------
  const charts = page.locator('.analytics-widget-card');
  const chartCount = await charts.count();
  check('six chart cards', chartCount === 6, `found ${chartCount}`);
  let drawn = 0;
  for (let i = 0; i < chartCount; i++) {
    const bars = await charts.nth(i).locator('.recharts-rectangle').count();
    if (bars > 0) drawn++;
  }
  check('every chart card drew bars', drawn === chartCount, `${drawn} of ${chartCount} drew`);

  // Charts must be labelled for a screen reader, not left as a bare drawing.
  const labelled = await page.locator('.analytics-widget-card [role=img][aria-label]').count();
  check('every chart carries an accessible name', labelled === chartCount, `${labelled} of ${chartCount}`);

  // ---- D. The figures behind a chart are readable as text -----------------
  const levelCard = page.locator('.analytics-widget-card:has-text("Central vs State vs public sector")');
  await levelCard.locator('button:has-text("Figures")').click();
  await levelCard.locator('table').waitFor();
  const levelHeaders = await levelCard.locator('table thead th').allTextContents();
  check('the figures table lists live, announced and expected separately',
    levelHeaders.some((h) => /LIVE/i.test(h)) && levelHeaders.some((h) => /ANNOUNCED/i.test(h)) && levelHeaders.some((h) => /EXPECTED/i.test(h)),
    levelHeaders.join(' | '));
  await shot('02-figures-table');
  await levelCard.locator('button:has-text("Chart")').click();
  await levelCard.locator('.recharts-rectangle').first().waitFor();
  check('the toggle goes back to the chart', true);

  // ---- E. Live and upcoming are never mixed -------------------------------
  const upcomingCard = page.locator('.card:has(h3:has-text("Upcoming projects"))');
  const explain = await upcomingCard.locator('p.cell-sub').first().textContent();
  check('the upcoming panel says a forecast is a forecast',
    /not a tender you can bid on yet/.test(explain), explain?.slice(0, 80));
  check('the upcoming panel separates announced tenders from expected cycles',
    await upcomingCard.locator('text=/Expected next cycles/').isVisible());
  const liveCard = page.locator('.card:has(h3:has-text("Live tenders closing soonest"))');
  check('live tenders are in their own panel', await liveCard.isVisible());
  await page.locator('h3:has-text("Recurring procurement")').scrollIntoViewIfNeeded();
  await shot('03-pipeline-and-recurring', true);

  // ---- F. Recurring procurement is the evidence for the forecast ----------
  const recurring = page.locator('.card:has(h3:has-text("Recurring procurement")) table');
  const recurringRows = await recurring.locator('tbody tr').count();
  check('recurring cycles were found in the demo history', recurringRows > 0, `${recurringRows} rows`);
  const recurringHeaders = await recurring.locator('thead th').allTextContents();
  check('a cycle shows its gap and its next expected window',
    recurringHeaders.some((h) => /TYPICAL GAP/i.test(h)) && recurringHeaders.some((h) => /NEXT EXPECTED/i.test(h)),
    recurringHeaders.join(' | '));

  // ---- G. Changing what you supply re-runs the report ---------------------
  await page.locator('h3:has-text("What do you supply?")').scrollIntoViewIfNeeded();
  const keywordChart = page.locator('.analytics-widget-card:has-text("Live tenders by product line")');
  // Recharts v3 renders tick labels in a sibling group, not inside the axis group.
  const productLines = () => keywordChart.locator('.recharts-yAxis-tick-labels text').allTextContents();
  const before = await productLines();
  // Each removal re-renders the list, so handles taken up front go stale.
  while (await page.locator('.tag-chip button').count() > 0) await page.locator('.tag-chip button').first().click();
  await page.fill('.tag-box input', 'water');
  await page.keyboard.press('Enter');
  await rerun('Update report');
  const after = await productLines();
  check('changing what you supply re-scopes the report',
    before.length > 1 && after.length === 1 && after[0] === 'water',
    `${before.join(',')} -> ${after.join(',')}`);
  await shot('04-after-keyword-change');

  // ---- H. Narrowing to one level of government ---------------------------
  await page.click('.opp-chip:has-text("State Government")');
  await rerun('Update report');
  const levelRows = await page.locator('.analytics-widget-card:has-text("Central vs State") .recharts-yAxis-tick-labels text').allTextContents();
  check('a level filter narrows the report to that level',
    levelRows.length === 1 && /State Government/.test(levelRows[0]), levelRows.join(' | '));
  await shot('05-state-only');
  await rerun('Reset to my alert keywords');

  // ---- I. The workbook ----------------------------------------------------
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('a:has-text("Export report")'),
  ]);
  const file = path.join(shots, 'opportunity-pipeline.xlsx');
  await download.saveAs(file);
  check('the report downloads as a workbook',
    /^opportunity-pipeline-\d{4}-\d{2}-\d{2}\.xlsx$/.test(download.suggestedFilename()) && fs.statSync(file).size > 5000,
    download.suggestedFilename());
  if (ExcelJS) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const sheets = wb.worksheets.map((w) => w.name);
    check('the workbook carries every section of the report',
      ['Summary', 'Demand by keyword', 'Government level', 'Departments', 'States', 'Monthly activity',
        'Upcoming projects', 'Recurring cycles', 'Live tenders'].every((s) => sheets.includes(s)),
      sheets.join(', '));
    const figures = [];
    wb.getWorksheet('Summary').eachRow((row, n) => { if (n > 1) figures.push(String(row.getCell(1).value)); });
    check('the workbook summary names both upcoming kinds',
      figures.some((f) => /announced, bidding not yet open/.test(f)) && figures.some((f) => /expected from past cycles \(forecast\)/.test(f)),
      figures.slice(0, 3).join(' | '));
  } else {
    console.log('SKIP  workbook contents (exceljs not resolvable here; covered by the API test)');
  }

  // ---- J. Hindi ------------------------------------------------------------
  await page.locator('.lang-pill button').last().click();
  await page.waitForSelector('h2:has-text("आगामी परियोजनाएँ")');
  check('the report is translated', true);
  await shot('06-hindi', true);
  await page.locator('.lang-pill button').first().click();
  await page.waitForSelector('h2:has-text("Upcoming Projects")');

  check('no unexpected browser console errors', consoleErrors.length === 0, consoleErrors.join(' | '));
} catch (err) {
  check('script completed without throwing', false, err.message.split('\n')[0]);
  await shot('zz-failure', true);
} finally {
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}
