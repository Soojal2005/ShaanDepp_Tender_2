import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { runEnrichment } from '../src/services/enrichment/runner.js';
import { SYSTEM, makeContext } from './helpers.js';

/** Insert an Open tender with one document and the given (possibly NULL) money fields. */
async function tenderWithDoc(db, { estimated = null, emd = null, fee = null, docName = 'NIT Document', url = 'http://portal.test/nit.pdf' } = {}) {
  return db.withContext(SYSTEM, async (q) => {
    const row = await q.one(
      `INSERT INTO tenders (provider_id, source_id, title, status, has_documents, estimated_value, emd_amount, tender_fee)
       VALUES ('tenderbook', $1, 'Road work', 'Open', true, $2, $3, $4) RETURNING id`,
      [`S-${Math.random().toString(36).slice(2, 9)}`, estimated, emd, fee]
    );
    if (url) await q.query('INSERT INTO tender_documents (tender_id, name, url) VALUES ($1,$2,$3)', [row.id, docName, url]);
    return row.id;
  });
}

const money = (db, id) => db.withContext(SYSTEM, (q) =>
  q.one('SELECT estimated_value, emd_amount, emd_status, tender_fee FROM tenders WHERE id = $1', [id]));
const ledger = (db, id) => db.withContext(SYSTEM, (q) =>
  q.maybeOne('SELECT status, fields_filled FROM tender_enrichment WHERE tender_id = $1', [id]));
const terms = (db, id) => db.withContext(SYSTEM, (q) =>
  q.one('SELECT eligibility_summary, payment_terms, delivery_terms, penalty_terms FROM tenders WHERE id = $1', [id]));

const NIT = 'Estimated Cost of Work : Rs. 1,50,00,000/- Earnest Money Deposit : Rs. 3,00,000/- Cost of Tender Document : Rs. 5,000/-';

// A GeM bid document, bilingual the way the real text layer is (see
// test/enrichment.terms.test.js for the full fixtures and why it looks like this).
const GEM_BID = [
  '\u0001बड सं?या / Bid Number : GEM/2026/B/1234567',
  'पेशकश पेशकश वैधता वैधता /Bid Offer Validity (From End Date) 180 (Days)',
  'अनुमािनत अनुमािनत /Estimated Bid Value in INR (Inclusive of all taxes) 4637018.71',
  'ईएमड\u0013 ईएमड\u0013 /EMD Amount 92740',
  'उ0ह\u0013ं उ0ह\u0013ं /Minimum Average Annual Turnover of the bidder (For the last 3 Financial Years) 100 Lakh (s)',
  'एमएसई एमएसई /MSE Relaxation for Years Of Experience and Turnover Yes | Complete',
  'ईपीबीजी /ePBG Percentage(%) 5.00 अविध अविध /Duration of ePBG required (Months). 26 (a). जेम',
].join(' ');

// A fake downloader/extractor so no network or real PDF is touched.
const fakeFetch = (checksum = 'sum1') => async () => ({ ok: true, buffer: Buffer.from('x'), checksum, bytes: 1, contentType: 'application/pdf' });
const fakeText = (text, hasText = true) => async () => ({ text, hasText, pages: 1, totalPages: 1 });
const opts = (over = {}) => ({ requestDelayMs: 0, fetchPdf: fakeFetch(), extractText: fakeText(NIT), ...over });

describe('tender PDF enrichment runner', () => {
  let ctx;
  before(async () => { ctx = await makeContext(); });
  after(async () => { await ctx.close(); });

  it('fills all three money fields from a clean NIT and records a filled ledger row', async () => {
    const id = await tenderWithDoc(ctx.db);
    const totals = await runEnrichment(ctx.db, opts());
    assert.ok(totals.filled >= 1);
    const m = await money(ctx.db, id);
    assert.equal(Number(m.estimated_value), 15000000);
    assert.equal(Number(m.emd_amount), 300000);
    assert.equal(m.emd_status, 'present');
    assert.equal(Number(m.tender_fee), 5000);
    const l = await ledger(ctx.db, id);
    assert.equal(l.status, 'filled');
    assert.deepEqual([...l.fields_filled].sort(), ['emdAmount', 'estimatedValue', 'tenderFee']);
  });

  it('never overwrites a value the listing already has', async () => {
    const id = await tenderWithDoc(ctx.db, { estimated: 99999999 });
    await runEnrichment(ctx.db, opts());
    const m = await money(ctx.db, id);
    assert.equal(Number(m.estimated_value), 99999999); // listing value preserved
    assert.equal(Number(m.tender_fee), 5000);          // blank one still filled
  });

  it('sends an out-of-range EMD to review instead of writing it', async () => {
    const id = await tenderWithDoc(ctx.db);
    // EMD 60L on a 1.5Cr value = 40%, well outside the plausible band.
    const text = 'Estimated Cost : Rs. 1,50,00,000 Earnest Money Deposit : Rs. 60,00,000 Cost of Tender Document : Rs. 5,000';
    await runEnrichment(ctx.db, opts({ extractText: fakeText(text) }));
    const m = await money(ctx.db, id);
    assert.equal(m.emd_amount, null);                  // flagged, not written
    assert.equal(Number(m.estimated_value), 15000000); // the good ones still filled
    const l = await ledger(ctx.db, id);
    assert.equal(l.status, 'review');
  });

  it('marks a scanned (no-text) PDF for review and writes nothing', async () => {
    const id = await tenderWithDoc(ctx.db);
    await runEnrichment(ctx.db, opts({ extractText: fakeText('', false) }));
    const m = await money(ctx.db, id);
    assert.equal(m.estimated_value, null);
    assert.equal((await ledger(ctx.db, id)).status, 'no_text');
  });

  it('is idempotent: a filled tender is not reconsidered on the next run', async () => {
    await tenderWithDoc(ctx.db);
    const first = await runEnrichment(ctx.db, opts());
    assert.ok(first.considered >= 1);
    const second = await runEnrichment(ctx.db, opts());
    // Everything filled/review/no_text at the current version is excluded.
    assert.equal(second.considered, 0);
  });

  it('fills the qualification and contract terms from a GeM bid document', async () => {
    const id = await tenderWithDoc(ctx.db, { docName: 'Bid document GEM/2026/B/1234567' });
    await runEnrichment(ctx.db, opts({ extractText: fakeText(GEM_BID) }));
    const t = await terms(ctx.db, id);
    assert.match(t.eligibility_summary, /Minimum average annual turnover: 100 Lakh \(s\)/);
    assert.match(t.eligibility_summary, /MSE relaxation on experience and turnover: Yes \| Complete/);
    assert.match(t.delivery_terms, /Bid offer validity: 180 \(Days\)/);
    assert.match(t.penalty_terms, /Performance guarantee \(ePBG\): 5\.00 % of contract value/);
    // GeM's template has no payment row, so this column stays NULL and the
    // dossier can say so honestly.
    assert.equal(t.payment_terms, null);
    // The money fields come from the same document in the same pass.
    const m = await money(ctx.db, id);
    assert.equal(Number(m.estimated_value), 4637018.71);
    assert.equal(Number(m.emd_amount), 92740);
    const l = await ledger(ctx.db, id);
    assert.equal(l.status, 'filled');
    assert.ok(l.fields_filled.includes('eligibilitySummary'), `got ${l.fields_filled}`);
    assert.ok(l.fields_filled.includes('penaltyTerms'), `got ${l.fields_filled}`);
  });

  // --- documents with no url, only a stored copy -----------------------------
  // On the ~45 GePNIC portals the bid document has no fetchable url: it comes
  // out only after a user answers the portal's verification code, and is then
  // kept in tender_document_files. That stored copy is the ONLY public
  // statement of the estimated value and EMD for those tenders, so enrichment
  // has to read it — without any network call and without a second CAPTCHA.
  async function tenderWithStoredDoc(db, { contentType = 'application/pdf', bytes = Buffer.from('%PDF-1.4 stored') } = {}) {
    return db.withContext(SYSTEM, async (q) => {
      const t = await q.one(
        `INSERT INTO tenders (provider_id, source_id, title, status, has_documents)
         VALUES ('tenderbook', $1, 'Drain work', 'Open', true) RETURNING id`,
        [`S-${Math.random().toString(36).slice(2, 9)}`]
      );
      // url IS NULL, exactly as the GePNIC crawler stores it.
      const d = await q.one('INSERT INTO tender_documents (tender_id, name, url) VALUES ($1,$2,NULL) RETURNING id', [t.id, 'NIT Document']);
      await q.query(
        `INSERT INTO tender_document_files (document_id, tender_id, content_type, size_bytes, checksum, bytes)
         VALUES ($1,$2,$3,$4,'relay-sum',$5)`,
        [d.id, t.id, contentType, bytes.length, bytes]
      );
      return t.id;
    });
  }

  it('reads a relayed document that has no url, and fetches nothing', async () => {
    const id = await tenderWithStoredDoc(ctx.db);
    const refuse = async () => { throw new Error('the network must not be touched for a stored copy'); };
    const totals = await runEnrichment(ctx.db, opts({ fetchPdf: refuse, extractText: fakeText(NIT) }));
    assert.equal(totals.fromStore, 1);
    assert.equal(totals.downloaded, 0);
    const m = await money(ctx.db, id);
    assert.equal(Number(m.estimated_value), 15000000);
    assert.equal(Number(m.emd_amount), 300000);
    assert.equal((await ledger(ctx.db, id)).status, 'filled');
  });

  it('refuses a stored copy that is a zip bundle rather than a pdf', async () => {
    const id = await tenderWithStoredDoc(ctx.db, { contentType: 'application/zip', bytes: Buffer.from('PK\u0003\u0004zip') });
    const totals = await runEnrichment(ctx.db, opts({ extractText: fakeText(NIT) }));
    assert.equal(totals.fromStore, 0);
    const l = await ledger(ctx.db, id);
    assert.equal(l.status, 'failed');
    assert.equal((await money(ctx.db, id)).estimated_value, null);
  });

  it('leaves a tender with neither a url nor a stored copy out of the candidate set', async () => {
    await ctx.db.withContext(SYSTEM, async (q) => {
      const t = await q.one(
        `INSERT INTO tenders (provider_id, source_id, title, status, has_documents)
         VALUES ('tenderbook', $1, 'Listed but not released', 'Open', true) RETURNING id`,
        [`S-${Math.random().toString(36).slice(2, 9)}`]
      );
      await q.query('INSERT INTO tender_documents (tender_id, name, url) VALUES ($1,$2,NULL)', [t.id, 'NIT Document']);
    });
    const totals = await runEnrichment(ctx.db, opts());
    // No 'no_doc' ledger row is written and no slot is burned on it.
    assert.equal(totals.noDoc, 0);
  });

  it('never overwrites terms that are already stored', async () => {
    const id = await tenderWithDoc(ctx.db, { docName: 'Bid document GEM/2026/B/7654321' });
    await ctx.db.withContext(SYSTEM, (q) =>
      q.query("UPDATE tenders SET eligibility_summary = 'Captured from the portal' WHERE id = $1", [id]));
    await runEnrichment(ctx.db, opts({ extractText: fakeText(GEM_BID) }));
    const t = await terms(ctx.db, id);
    assert.equal(t.eligibility_summary, 'Captured from the portal'); // kept
    assert.match(t.delivery_terms, /Bid offer validity/);            // blank one still filled
  });
  // --- the bill of quantities ------------------------------------------------
  it('fills the BOQ from a GeM bid document, and flags the tender as having one', async () => {
    const id = await tenderWithDoc(ctx.db, { docName: 'Bid document GEM/2026/B/1234567' });
    const GEM_BOQ = `${GEM_BID} कुल कुल मा0ा मा0ा /Total Quantity 11500 व'तु व'तु (ेणी (ेणी /Item Category Stable Bleaching Powder GeMARPTS`;
    const totals = await runEnrichment(ctx.db, opts({ extractText: fakeText(GEM_BOQ) }));
    assert.ok(totals.boqFilled >= 1, `boqFilled was ${totals.boqFilled}`);
    const row = await ctx.db.withContext(SYSTEM, (q) => q.one(
      'SELECT boq_text, has_boq FROM tenders WHERE id = $1', [id]));
    assert.match(row.boq_text, /Stable Bleaching Powder/);
    assert.equal(row.has_boq, true);
    const items = await ctx.db.withContext(SYSTEM, (q) => q.many(
      'SELECT item_name, quantity FROM tender_boq_items WHERE tender_id = $1', [id]));
    assert.equal(items.length, 1);
    assert.equal(items[0].item_name, 'Stable Bleaching Powder');
    assert.equal(Number(items[0].quantity), 11500);
    assert.ok((await ledger(ctx.db, id)).fields_filled.includes('boqText'));
  });

  it('reads a BOQ spreadsheet when the bid document states no items', async () => {
    // The NIT carries money but no item list; the tender's BOQ_*.xls does. On a
    // GePNIC portal that file arrives through the relay, so it has no url.
    const id = await ctx.db.withContext(SYSTEM, async (q) => {
      const t = await q.one(
        `INSERT INTO tenders (provider_id, source_id, title, status, has_documents)
         VALUES ('tenderbook', $1, 'Drain work', 'Open', true) RETURNING id`,
        [`S-${Math.random().toString(36).slice(2, 9)}`]
      );
      await q.query('INSERT INTO tender_documents (tender_id, name, url) VALUES ($1,$2,$3)',
        [t.id, 'NIT Document', 'http://portal.test/nit.pdf']);
      const d = await q.one('INSERT INTO tender_documents (tender_id, name, doc_type, url) VALUES ($1,$2,$3,NULL) RETURNING id',
        [t.id, 'BOQ_344823.xls', 'BOQ']);
      const sheet = Buffer.from(`<table>
        <tr><th>S.No</th><th>Item Description</th><th>Qty</th><th>Unit</th></tr>
        <tr><td>1</td><td>Supply of ductile iron pipes</td><td>300</td><td>metre</td></tr>
      </table>`, 'utf8');
      await q.query(
        `INSERT INTO tender_document_files (document_id, tender_id, content_type, size_bytes, checksum, bytes)
         VALUES ($1,$2,'application/vnd.ms-excel',$3,'boq-sum',$4)`,
        [d.id, t.id, sheet.length, sheet]
      );
      return t.id;
    });
    await runEnrichment(ctx.db, opts({ extractText: fakeText(NIT) }));
    const items = await ctx.db.withContext(SYSTEM, (q) => q.many(
      'SELECT item_name, quantity, unit FROM tender_boq_items WHERE tender_id = $1', [id]));
    assert.equal(items.length, 1, 'the BOQ spreadsheet was not read');
    assert.equal(items[0].item_name, 'Supply of ductile iron pipes');
    assert.equal(Number(items[0].quantity), 300);
    assert.equal(items[0].unit, 'metre');
  });

  it('leaves a tender that already has BOQ lines alone', async () => {
    const id = await tenderWithDoc(ctx.db, { docName: 'Bid document GEM/2026/B/9999999' });
    await ctx.db.withContext(SYSTEM, async (q) => {
      await q.query("UPDATE tenders SET boq_text = 'From the portal', has_boq = true WHERE id = $1", [id]);
      await q.query("INSERT INTO tender_boq_items (tender_id, item_name) VALUES ($1, 'Captured earlier')", [id]);
    });
    const GEM_BOQ = `${GEM_BID} /Total Quantity 50 /Item Category Something else GeMARPTS`;
    await runEnrichment(ctx.db, opts({ extractText: fakeText(GEM_BOQ) }));
    const row = await ctx.db.withContext(SYSTEM, (q) => q.one('SELECT boq_text FROM tenders WHERE id = $1', [id]));
    assert.equal(row.boq_text, 'From the portal');
    const items = await ctx.db.withContext(SYSTEM, (q) => q.many('SELECT item_name FROM tender_boq_items WHERE tender_id = $1', [id]));
    assert.deepEqual(items.map((i) => i.item_name), ['Captured earlier']);
  });
  it('records a GeM bid that states no EMD is required', async () => {
    const id = await tenderWithDoc(ctx.db, { docName: 'Bid document GEM/2026/B/5550001' });
    const NO_EMD = [
      'बड सं?या / Bid Number : GEM/2026/B/5550001',
      'ईएमड ववरण /EMD Detail आवQयकता /Required No',
      'ईपीबीजी ववरण /ePBG Detail आवQयकता /Required No',
    ].join(' ');
    await runEnrichment(ctx.db, opts({ extractText: fakeText(NO_EMD) }));
    const row = await money(ctx.db, id);
    // No figure to write, but the document's answer is recorded, so the dossier
    // says "Not required" instead of claiming the department disclosed nothing.
    assert.equal(row.emd_amount, null);
    assert.equal(row.emd_status, 'exempted');
    const led = await ledger(ctx.db, id);
    assert.equal(led.status, 'filled');
    assert.ok(led.fields_filled.includes('emdStatus'));
  });
});

// Its own database, so only this test's tenders are candidates and the budget
// split can be asserted exactly.
describe('enrichment budget across providers', () => {
  let ctx;
  before(async () => { ctx = await makeContext(); });
  after(async () => { await ctx.close(); });

  it('shares the run budget between providers instead of giving it all to one', async () => {
    // The live shape: one provider dwarfs the rest. Ordering candidates purely
    // by deadline gave it every slot of every run, so no other provider's
    // document was ever read -- measured on production, all 10,745 enrichment
    // records were GeM while POWERGRID and ISRO had fetchable PDFs untouched.
    const mk = (provider, n) => ctx.db.withContext(SYSTEM, async (q) => {
      await q.query(
        `INSERT INTO providers (id, name, type, sync_frequency_minutes) VALUES ($1, $1, 'central_portal', 0)
         ON CONFLICT (id) DO NOTHING`, [provider]);
      for (let i = 0; i < n; i++) {
        const row = await q.one(
          `INSERT INTO tenders (provider_id, source_id, title, status, has_documents, submission_deadline)
           VALUES ($1, $2, 'Work', 'Open', true, now() + make_interval(hours => $3)) RETURNING id`,
          [provider, `${provider}-fair-${i}`, i + 1]
        );
        await q.query('INSERT INTO tender_documents (tender_id, name, url) VALUES ($1,$2,$3)',
          [row.id, 'NIT Document', `http://portal.test/${provider}-${i}.pdf`]);
      }
    });
    // "bulky" also holds the four soonest deadlines, so a deadline-only order
    // would spend the whole budget on it.
    await mk('bulky', 8);
    await mk('small', 2);

    await runEnrichment(ctx.db, {
      requestDelayMs: 0,
      maxDocs: 4,
      fetchPdf: async () => ({ ok: true, buffer: Buffer.from('x'), checksum: 'c', bytes: 1, contentType: 'application/pdf' }),
      extractText: async () => ({ text: 'nothing parseable here', hasText: true, pages: 1, totalPages: 1 }),
    });

    const rows = await ctx.db.withContext(SYSTEM, (q) => q.many(
      `SELECT t.provider_id, count(*)::int AS n
         FROM tender_enrichment e JOIN tenders t ON t.id = e.tender_id
        GROUP BY t.provider_id ORDER BY t.provider_id`));
    const byProvider = Object.fromEntries(rows.map((r) => [r.provider_id, r.n]));
    assert.equal(Object.values(byProvider).reduce((a, b) => a + b, 0), 4, 'the budget was spent');
    assert.equal(byProvider.small, 2, 'the smaller provider cleared rather than being starved');
    assert.equal(byProvider.bulky, 2);
  });
});
