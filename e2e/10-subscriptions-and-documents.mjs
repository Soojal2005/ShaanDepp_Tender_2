/**
 * Subscriptions, document building and payment, end to end in a browser.
 *
 * Walks the whole commercial path the way the two people involved would: a
 * visitor registers and asks for documents, staff approve and price, the
 * customer pays, and the subscription opens the area it paid for. Payments run
 * in test mode, so the gateway is simulated but every other step — the order,
 * the verification, the activation, the expiry dates — is the real code.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const base = 'http://localhost:5173';
const shots = path.resolve(process.env.E2E_OUT ?? 'e2e-output', '10-subscriptions-and-documents');
fs.mkdirSync(shots, { recursive: true });
const PASSWORD = 'Demo-Pass-2026';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? '  -> ' + detail : ''}`);
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
const page = await ctx.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[139]|Failed to load resource/.test(m.text())) consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));
const shot = (name, full = false) => page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: full });

async function login(email) {
  await page.goto(`${base}/login`);
  await page.fill('input[type=email]', email);
  await page.fill('input[type=password]', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForURL('**/app/**');
  await page.locator('.lang-pill button').first().click();   // start from English
  await page.waitForSelector('.sidebar-link-btn:has-text("Dashboard")');
}
async function logout() {
  await page.click('.top-user-pill');
  await page.click('[role=menuitem]:has-text("Sign out")');
  await page.waitForURL('**/login');
}

try {
  // ---- A. Registering, with the MSME questions and some documents ---------
  const stamp = Date.now();
  const email = `founder${stamp}@newco.test`;
  await page.goto(`${base}/get-started`);
  await page.fill('#gs-name', 'Nikhil Founder');
  await page.fill('#gs-company', `NewCo Engineering ${stamp}`);
  await page.fill('#gs-email', email);
  await page.fill('#gs-phone', '9876500123');
  await page.click('button:has-text("Send verification code")');
  await page.waitForSelector('#gs-otp');
  check('registration asks the MSME question', await page.locator('text=Do you have an MSME certificate?').isVisible());
  check('and offers the documents we can build', await page.locator('text=Documents you would like us to build').isVisible());

  const followUp = page.locator('text=Would you like us to help you obtain it?');
  check('the follow-up question is hidden until it is relevant', !(await followUp.isVisible()));
  await page.click('label:has-text("No, I don\'t have an MSME certificate")');
  await followUp.waitFor({ state: 'visible' });
  check('answering "no" reveals the offer of help', true);
  await page.click('label:has-text("Yes, I would like assistance")');
  await page.click('.onboard-doc:has-text("Digital Signature Certificate")');
  await page.click('.onboard-doc:has-text("GeM seller registration")');
  await shot('01-registration');
  check('document choices are optional and tickable', (await page.locator('.onboard-doc.on').count()) === 2);

  // ---- B. Staff approve it, and the requests appear ------------------------
  await login('admin@demo.test');
  check('staff see a client subscriptions area', await page.locator('a[href="/app/admin/subscriptions"]').isVisible());
  check('and a document requests area', await page.locator('a[href="/app/admin/documents"]').isVisible());

  await page.click('a[href="/app/admin/documents"]');
  await page.waitForURL('**/app/admin/documents');
  await page.waitForSelector('h2:has-text("Document requests")');
  await page.waitForSelector('.card');
  check('the document queue opens', true);
  await shot('02-admin-document-queue');

  // ---- C. A customer asks for documents from the portal -------------------
  await logout();
  await login('owner@demo.test');
  await page.click('a[href="/app/documents"]');
  await page.waitForURL('**/app/documents');
  await page.waitForSelector('h2:has-text("Build Document")');
  // The header renders before the catalogue arrives; wait for the data, not the page.
  await page.waitForSelector('.doc-pick');
  const services = await page.locator('.doc-pick').count();
  check('the catalogue is shown', services >= 5, `${services} services`);
  await page.click('.doc-pick:has-text("MSME")');
  await page.click('.doc-pick:has-text("ISO certification")');
  await page.fill('textarea', 'Needed for a tender closing this month.');
  await page.click('button:has-text("Send request")');
  await page.waitForSelector('.toast-success');
  await page.waitForSelector('table.table');
  const mine = await page.locator('table.table tbody tr').count();
  check('both requests are listed back to the customer', mine === 2, `${mine} rows`);
  await shot('03-build-document');

  // Asking again for one already open is refused, kindly.
  await page.click('.doc-pick:has-text("MSME")').catch(() => {});
  const takenDisabled = await page.locator('.doc-pick.taken').count();
  check('something already requested cannot be requested twice', takenDisabled >= 1, `${takenDisabled} disabled`);

  // ---- D. Asking for a subscription ---------------------------------------
  await page.click('a[href="/app/subscriptions"]');
  await page.waitForURL('**/app/subscriptions');
  await page.waitForSelector('.sub-plan-card');
  check('three plans are offered', (await page.locator('.sub-plan-card').count()) === 3);
  const webCard = page.locator('.sub-plan-card:has-text("Web Access")');
  check('the request button waits for a term to be chosen',
    await webCard.locator('button:has-text("Request this plan")').isDisabled());
  await webCard.locator('.opp-chip:has-text("Half-yearly")').click();
  await webCard.locator('button:has-text("Request this plan")').click();
  await page.waitForSelector('.toast-success');
  await page.waitForSelector('td:has-text("With our team for pricing")');
  check('the request shows as awaiting a price', true);
  check('and there is nothing to pay yet', (await page.locator('button:has-text("Pay now")').count()) === 0);
  await shot('04-customer-requested');

  // ---- E. Staff price it ---------------------------------------------------
  await logout();
  await login('admin@demo.test');
  await page.click('a[href="/app/admin/subscriptions"]');
  await page.waitForURL('**/app/admin/subscriptions');
  await page.waitForSelector('td:has-text("Awaiting price")');
  check('the request reaches the pricing queue', true);
  await page.click('button:has-text("Set price")');
  await page.waitForSelector('.modal');
  await page.fill('input[type=number]', '11800');
  await page.fill('.modal input.input:not([type=number])', 'Half-yearly, including GST');
  await page.click('.modal-footer button:has-text("Save price")');
  await page.waitForSelector('.toast-success');
  await page.waitForSelector('td:has-text("Priced, awaiting payment")');
  check('pricing is recorded and the status moves on', true);
  await shot('05-admin-priced');

  // ---- F. The customer pays -----------------------------------------------
  await logout();
  await login('owner@demo.test');
  await page.goto(`${base}/app/subscriptions`);
  await page.waitForSelector('button:has-text("Pay now")');
  check('the customer now sees the amount', await page.locator('td:has-text("11,800")').first().isVisible());
  await page.click('button:has-text("Pay now")');
  await page.waitForSelector('.modal:has-text("Test payment")');
  check('test mode stands in for the gateway', true);
  await shot('06-test-payment');
  await page.click('button:has-text("Simulate a successful payment")');
  await page.waitForSelector('.toast-success');

  await page.waitForSelector('.sub-active-card');
  const activeText = await page.locator('.sub-active-card').first().innerText();
  check('the subscription is active with its term', /Web Access/.test(activeText) && /18[0-3] days left/.test(activeText), activeText.replace(/\n/g, ' | '));
  check('the request is marked paid', await page.locator('td:has-text("Paid and active")').isVisible());
  await shot('07-active-subscription', true);

  // ---- G. What it unlocks --------------------------------------------------
  // Enforcement is off in this environment (the default), so this confirms the
  // paid area still serves normally. Refusal and admission under enforcement
  // are covered in backend/test/subscriptions.test.js, which runs with the gate on.
  await page.goto(`${base}/app/search`);
  await page.waitForSelector('h2:has-text("Live Tender Feed")');
  check('the area it pays for serves normally',
    await page.locator('.feed-filter-bar, .tender-feed-column, .state-box').first().isVisible());

  // ---- H. Staff see it running, with a colour-coded validity --------------
  await logout();
  await login('admin@demo.test');
  await page.goto(`${base}/app/admin/subscriptions`);
  await page.click('button[role=tab]:has-text("Active & expired")');
  await page.waitForSelector('td:has-text("Web Access")');
  const badge = page.locator('tbody tr:has-text("Web Access") .badge').first();
  const badgeClass = await badge.getAttribute('class');
  check('remaining validity is shown in green while there is plenty left',
    /badge-green/.test(badgeClass ?? ''), badgeClass ?? '');
  check('and it is a real day count', /\d+ days left/.test(await badge.innerText()), await badge.innerText());
  await shot('08-admin-active', true);

  check('no unexpected browser console errors', consoleErrors.length === 0, consoleErrors.join(' | '));
} catch (err) {
  check('script completed without throwing', false, err.message.split('\n').slice(0, 3).join(' / '));
  await shot('zz-failure', true);
} finally {
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}
