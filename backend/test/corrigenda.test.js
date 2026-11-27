/**
 * Corrigenda capture. The table has existed since the first migration and held
 * nothing, because nobody had written the capture side; these are the rules it
 * now follows.
 *
 * The fixtures are cut from the real markup read on 27 November 2026 --
 * etenders.gov.in's home-page corrigendum block and POWERGRID's published
 * tender listing -- including the parts that are easy to get wrong: nested
 * tables that restate their children's text, and a listing cell that holds
 * several amendments at once.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { parseCorrigendumList } from '../src/services/ingestion/sources/cppp/cppp.js';
import { normalizeCorrigendum, normalizeCpppTender } from '../src/services/ingestion/sources/cppp/normalize.js';
import { parsePowergridListing, parsePowergridCorrigendumDetail } from '../src/services/ingestion/sources/powergrid/powergrid.js';
import { corrigendumFromDocument, storeCorrigendaByRef, upsertCorrigendum } from '../src/services/ingestion/corrigenda.js';
import { SYSTEM, makeContext } from './helpers.js';

// The GePNIC home-page block, including the wrapper row that repeats every
// inner row's text (an artefact of the portal's nested tables) and the header.
const GEPNIC_HOME = `
<table><tr><td>Latest Corrigendum updates every 15 mins.</td></tr></table>
<table>
  <tr><td>Corrigendum Title</td><td>Reference No</td><td>Closing Date</td><td>Bid Opening Date</td></tr>
  <tr><td>1. AMENDMENT XV AND EXTENSION OF BID DUE DATE NHAI/Delhi/ROB 10-Dec-2026 11:00 AM</td></tr>
  <tr><td>1. AMENDMENT XV AND EXTENSION OF BID DUE DATE</td><td>NHAI/Delhi /ROB/VUP/NH-19/2026/e-file no. 247160</td><td>10-Dec-2026 11:00 AM</td><td>11-Dec-2026 11:30 AM</td></tr>
  <tr><td>2. Corrigendum V and Tender Documents</td><td>PROJ-33014(36)/1/2026-PIU/32008</td><td>15-Dec-2026 11:30 AM</td><td>16-Dec-2026 12:00 PM</td></tr>
  <tr><td>3. REPLIES TO PRE BID QUERIES</td><td>UPDIV-21013/268/2026-UP Division/E-324547</td><td>02-Dec-2026 11:00 AM</td><td>03-Dec-2026 11:30 AM</td></tr>
</table>`;

describe('GePNIC home-page corrigendum block', () => {
  it('reads every corrigendum with its tender reference and revised dates', () => {
    const rows = parseCorrigendumList(GEPNIC_HOME);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[0], {
      refNo: 'NHAI/Delhi /ROB/VUP/NH-19/2026/e-file no. 247160',
      title: '1. AMENDMENT XV AND EXTENSION OF BID DUE DATE',
      closingDate: '10-Dec-2026 11:00 AM',
      openingDate: '11-Dec-2026 11:30 AM',
    });
  });

  it('ignores the header and the wrapper rows that restate their children', () => {
    const rows = parseCorrigendumList(GEPNIC_HOME);
    assert.ok(!rows.some((r) => /^corrigendum title$/i.test(r.title)), 'header taken as data');
    assert.ok(!rows.some((r) => !r.refNo), 'a wrapper row became an entry');
  });

  it('returns nothing for a page without the block, rather than guessing', () => {
    assert.deepEqual(parseCorrigendumList('<table><tr><td>Latest Tenders</td></tr></table>'), []);
    assert.deepEqual(parseCorrigendumList(''), []);
  });
});

describe('normalizeCorrigendum', () => {
  it('strips the portal\'s row number, which changes as its list rolls over', () => {
    // Left in, the same corrigendum would look like a new one every 15 minutes.
    const a = normalizeCorrigendum({ subject: '1. REPLIES TO PRE BID QUERIES' });
    const b = normalizeCorrigendum({ subject: '7. REPLIES TO PRE BID QUERIES' });
    assert.equal(a.subject, 'REPLIES TO PRE BID QUERIES');
    assert.equal(a.subject, b.subject);
  });

  it('reads portal dates as IST', () => {
    const c = normalizeCorrigendum({ subject: 'Extension', revisedClosingDate: '10-Dec-2026 11:00 AM' });
    assert.equal(c.revisedClosingDate.toISOString(), '2026-12-10T05:30:00.000Z');
  });

  it('keeps a missing number and a missing issue date as null instead of inventing them', () => {
    const c = normalizeCorrigendum({ subject: 'Corrigendum V' });
    assert.equal(c.number, null);
    assert.equal(c.issueDate, null);
    assert.equal(c.revisedClosingDate, null);
  });

  it('refuses an entry with no subject', () => {
    assert.equal(normalizeCorrigendum({ number: '39998' }), null);
    assert.equal(normalizeCorrigendum({ subject: '  ' }), null);
    assert.equal(normalizeCorrigendum({}), null);
  });
});

// POWERGRID's listing: seven columns, the last holding every amendment for that
// tender as "<number> dated <date>", each number linking to its own page.
const PG_ROW = (corrigendumCell) => `
<table><tbody>
  <tr>
    <td>1</td><td>Roing-Pasighat</td>
    <td><i>NER/NT/W-CIVIL/DOM/H00/26/15962</i><br>Pile foundations</td>
    <td>Fri, 11-Dec-2026 04:00 PM / Sat, 12-Dec-2026 04:00 PM</td>
    <td>Fri, 13-Nov-2026 09:00 PM</td>
    <td><a href="view-published-tender-details.aspx?tid=aaaa1111-0000-0000-0000-000000000000">View</a></td>
    <td>${corrigendumCell}</td>
  </tr>
</tbody></table>`;

const PG_CORRIGENDUM_CELL = `
  <a href="view-published-corrigendum-details.aspx?cid=3e447626-6390-447a-912f-65cc84fb4086">39998</a> dated Wed, 25-Nov-2026 12:57 PM
  <a href="view-published-corrigendum-details.aspx?cid=83ab5faf-edea-4265-a1cc-2f0000000000">39953</a> dated Fri, 20-Nov-2026 10:50 AM`;

describe('POWERGRID corrigenda', () => {
  it('reads every amendment in the listing cell, with its number and issue date', () => {
    const [row] = parsePowergridListing(PG_ROW(PG_CORRIGENDUM_CELL));
    assert.equal(row.corrigenda.length, 2);
    assert.equal(row.corrigenda[0].number, '39998');
    assert.match(row.corrigenda[0].issueDate, /25-Nov-2026 12:57 PM/);
    assert.match(row.corrigenda[0].url, /corrigendum-details\.aspx\?cid=3e447626/);
    assert.equal(row.corrigenda[1].number, '39953');
  });

  it('leaves corrigenda empty for a tender that has none', () => {
    const [row] = parsePowergridListing(PG_ROW(''));
    assert.deepEqual(row.corrigenda, []);
  });

  const PG_CORRIGENDUM_PAGE = `
    <table>
      <tr><td>Tender Publication Date (*)</td><td>Fri, 13-Nov-2026 09:00 PM</td></tr>
      <tr><td>Bid Submission End Date (Soft Copy) (*)</td><td>Mon, 30-Nov-2026 11:00 AM</td></tr>
      <tr><td>Bid Open Date (*)</td><td>Mon, 30-Nov-2026 11:30 AM</td></tr>
      <tr><td>Remarks</td><td>PRANIT portal RFx: 5002005842</td></tr>
      <tr><td>File Name</td><td>Size (Kb)</td></tr>
    </table>
    <a href="../Files/7ad55522/3e447626/Letter_of_Extension-II.pdf">Letter_of_Extension-II.pdf</a>
    <a href="https://www.powergrid.in/sites/default/files/policy.pdf">Whistle Blower Policy</a>`;

  it('reads the revised dates and the amendment letter off the corrigendum page', () => {
    const d = parsePowergridCorrigendumDetail(PG_CORRIGENDUM_PAGE);
    assert.equal(d.revisedClosingDate, 'Mon, 30-Nov-2026 11:00 AM');
    assert.equal(d.revisedOpeningDate, 'Mon, 30-Nov-2026 11:30 AM');
    assert.equal(d.documents.length, 1, 'the site-wide policy PDF is not a corrigendum document');
    assert.equal(d.documents[0].name, 'Letter_of_Extension-II.pdf');
    assert.match(d.documents[0].url, /apps\.powergrid\.in\/pgciltenders\/Files\//);
  });

  it('names the amendment after its letter when the portal gives no subject', () => {
    const [row] = parsePowergridListing(PG_ROW(PG_CORRIGENDUM_CELL));
    Object.assign(row.corrigenda[0], parsePowergridCorrigendumDetail(PG_CORRIGENDUM_PAGE));
    const { record } = normalizeCpppTender({
      tenderId: 'T1', refNo: 'NER/NT/W-CIVIL/DOM/H00/26/15962', title: 'Pile foundations',
      closingDate: '11-Dec-2026 04:00 PM', ...row,
    });
    assert.equal(record.corrigenda.length, 2);
    const first = record.corrigenda[0];
    assert.equal(first.number, '39998');
    // "Letter_of_Extension-II.pdf" is the only description POWERGRID publishes.
    assert.equal(first.subject, 'Letter of Extension-II');
    assert.equal(first.revisedClosingDate.toISOString(), '2026-11-30T05:30:00.000Z');
    assert.equal(first.documents.length, 1);
    // The amendment with no page read still survives, from the listing alone.
    assert.equal(record.corrigenda[1].subject, 'Corrigendum 39953');
  });
});

describe('storing corrigenda', () => {
  let ctx;
  before(async () => { ctx = await makeContext(); });
  after(() => ctx.close());

  const tender = (refNo) => ctx.db.withContext(SYSTEM, async (q) => {
    const row = await q.one(
      `INSERT INTO tenders (provider_id, source_id, tender_no, title, status, has_documents)
       VALUES ('tenderbook', $1, $2, 'Road work', 'Open', false) RETURNING id`,
      [`S-${Math.random().toString(36).slice(2, 9)}`, refNo]
    );
    return row.id;
  });
  const listOf = (id) => ctx.db.withContext(SYSTEM, (q) => q.many(
    `SELECT corrigendum_number, subject, issue_date, revised_closing_date,
            (SELECT count(*)::int FROM corrigendum_documents d WHERE d.corrigendum_id = c.id) AS docs
       FROM tender_corrigenda c WHERE tender_id = $1 ORDER BY subject`, [id]));

  it('stores a corrigendum and its attachment', async () => {
    const id = await tender('REF/STORE/1');
    const c = normalizeCorrigendum({
      number: '39998', subject: 'Letter of Extension-II', issueDate: '25-Nov-2026 12:57 PM',
      revisedClosingDate: '30-Nov-2026 11:00 AM',
      documents: [{ name: 'Letter_of_Extension-II.pdf', url: 'https://apps.powergrid.in/pgciltenders/Files/a/b/x.pdf' }],
    });
    assert.equal(await ctx.db.withContext(SYSTEM, (q) => upsertCorrigendum(q, id, c)), 'inserted');
    const [stored] = await listOf(id);
    assert.equal(stored.corrigendum_number, '39998');
    assert.equal(stored.docs, 1);
    assert.ok(stored.revised_closing_date);
  });

  it('re-reading the same corrigendum updates it instead of duplicating it', async () => {
    const id = await tender('REF/STORE/2');
    const c = normalizeCorrigendum({ subject: 'REPLIES TO PRE BID QUERIES', revisedClosingDate: '02-Dec-2026 11:00 AM' });
    await ctx.db.withContext(SYSTEM, (q) => upsertCorrigendum(q, id, c));
    const again = await ctx.db.withContext(SYSTEM, (q) => upsertCorrigendum(q, id, c));
    assert.equal(again, 'updated');
    assert.equal((await listOf(id)).length, 1);
  });

  it('a later pass that saw less does not blank what an earlier pass captured', async () => {
    // The GePNIC list has no issue date; POWERGRID's has no revised dates. The
    // same corrigendum seen by both must end up with all of it.
    const id = await tender('REF/STORE/3');
    const subject = 'EXTENSION OF BID DUE DATE';
    await ctx.db.withContext(SYSTEM, (q) => upsertCorrigendum(q, id,
      normalizeCorrigendum({ subject, issueDate: '25-Nov-2026 12:57 PM' })));
    await ctx.db.withContext(SYSTEM, (q) => upsertCorrigendum(q, id,
      normalizeCorrigendum({ subject, revisedClosingDate: '30-Nov-2026 11:00 AM' })));
    const [stored] = await listOf(id);
    assert.ok(stored.issue_date, 'issue date was blanked by the second pass');
    assert.ok(stored.revised_closing_date, 'revised date was not added');
    assert.equal((await listOf(id)).length, 1);
  });

  it('matches a portal-wide list to tenders by reference number, ignoring case', async () => {
    const id = await tender('UPDIV-21013/268/2026-UP Division/E-324547');
    const entries = [
      { refNo: 'updiv-21013/268/2026-up division/e-324547', corrigendum: normalizeCorrigendum({ subject: '3. REPLIES TO PRE BID QUERIES', revisedClosingDate: '02-Dec-2026 11:00 AM' }) },
      { refNo: 'NOT/A/TENDER/WE/HOLD', corrigendum: normalizeCorrigendum({ subject: 'Something else' }) },
    ];
    const totals = await ctx.db.withContext(SYSTEM, (q) => storeCorrigendaByRef(q, 'tenderbook', entries));
    assert.deepEqual(totals, { inserted: 1, updated: 0, unmatched: 1 });
    const [stored] = await listOf(id);
    assert.equal(stored.subject, 'REPLIES TO PRE BID QUERIES');
  });

  it('a listing-only crawl of the tender does not erase its corrigenda', async () => {
    // Corrigenda arrive from a different pass than the tender's own crawl, so
    // unlike documents they must survive the tender being re-stored.
    const id = await tender('REF/STORE/4');
    await ctx.db.withContext(SYSTEM, (q) => upsertCorrigendum(q, id,
      normalizeCorrigendum({ subject: 'Amendment I' })));
    await ctx.db.withContext(SYSTEM, (q) => q.query(
      "UPDATE tenders SET title = 'Road work (re-crawled)' WHERE id = $1", [id]));
    assert.equal((await listOf(id)).length, 1);
  });
});

// Some portals never publish a corrigendum record but DO attach the amendment
// as a file. The file's existence is the department's own statement that the
// tender was amended, so it is captured as one.
describe('corrigenda found in the tender document list', () => {
  it('reads an amendment notice the portal published only as a file', () => {
    const c = corrigendumFromDocument({ name: 'corrigendum3766.pdf', doc_type: 'Additional Documents', url: 'http://portal.test/c.pdf' });
    assert.equal(c.subject, 'Corrigendum 3766');
    assert.equal(c.documents.length, 1, 'the file is attached so it can be downloaded');
  });

  it('sees the word even when the file name hides it behind punctuation', () => {
    // "_" is a word character, so there is no word boundary before
    // "Corrigendum" here -- the separators are normalised first.
    assert.equal(corrigendumFromDocument({ name: 'Aggrement_Corrigendum.pdf' }).subject, 'Aggrement Corrigendum');
    assert.equal(corrigendumFromDocument({ name: 'addendum-1.pdf' }).subject, 'Addendum-1');
  });

  it('lets the portal document type lead when the file name is ordinary', () => {
    const c = corrigendumFromDocument({ name: 'notice.pdf', doc_type: 'Corrigendum' });
    assert.equal(c.subject, 'Corrigendum: notice');
  });

  it('is not fooled by an amended DOCUMENT, which is not an amendment notice', () => {
    // These are real stored names. A standard bid document that has been
    // amended, or a revised technical bid, is the document itself.
    for (const name of ['SBDworksAmended.pdf', 'Technicalbid_Kalwarroad_Revised.pdf', 'NIT.pdf', 'BOQ_344823.xls']) {
      assert.equal(corrigendumFromDocument({ name }), null, `${name} should not be a corrigendum`);
    }
  });

  it('carries no file when the portal will not let us have one', () => {
    // A GePNIC corrigendum file is behind the CAPTCHA, so the corrigendum is
    // still recorded -- just without a download.
    const c = corrigendumFromDocument({ name: 'corrigendum3766.pdf', url: null });
    assert.deepEqual(c.documents, []);
  });

  it('ignores a document with no name', () => {
    assert.equal(corrigendumFromDocument({}), null);
    assert.equal(corrigendumFromDocument({ name: '   ' }), null);
  });
});
