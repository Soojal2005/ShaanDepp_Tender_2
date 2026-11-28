/**
 * Back-fill the fields a listing omits -- the money (estimated value, EMD,
 * tender fee) and the qualification / contract terms -- by reading the tender's
 * NIT or bid PDF. For each candidate tender: pick the most
 * notice-like document, download it into memory, pull the text layer, run the
 * deterministic field patterns, sanity-check the numbers, fill only the columns
 * that are still NULL, and record the outcome in `tender_enrichment`. A PDF
 * fetched over the network is never stored — only the few extracted numbers and
 * a checksum survive.
 *
 * Two kinds of document reach this code. Most are a public url we can fetch.
 * The rest are copies already in `tender_document_files`, put there when a user
 * answered a GePNIC portal's verification code through the relay: on those
 * ~45 portals the bid document is the ONLY public statement of the estimated
 * value and EMD, and it has no fetchable url at all. Reading those stored bytes
 * costs no network call and no second CAPTCHA, so one user's answer fills the
 * money for that tender for everyone.
 *
 * Everything that touches the network or a PDF is injectable so the pipeline can
 * be tested end to end without either.
 */
import { createHash } from 'node:crypto';
import { config } from '../../config.js';
import { log } from '../../log.js';
import { downloadPdf } from './fetch.js';
import { extractPdfText } from './pdfText.js';
import { extractTenderFields } from './fields.js';
import { extractTenderTerms } from './terms.js';
import { boqTextFrom, extractGemBoq, extractScheduleBoq, isBoqDocument, parseBoqSpreadsheet } from './boq.js';
import { extractCuedClauses, extractDocumentSections, isTenderSpecificDocument } from './sections.js';
import { corrigendumFromDocument, upsertCorrigendum } from '../ingestion/corrigenda.js';
import { normalizeCorrigendum } from '../ingestion/sources/cppp/normalize.js';
import { assessFields } from './sanity.js';

const SYSTEM = { scope: 'system' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Bump this when the parser/patterns change so already-processed tenders are
// reconsidered on the next run.
// v2: also reads the qualification / contract terms (see ./terms.js), so every
// tender processed by v1 is worth a second pass.
// v3: also reads documents stored by the relay, and knows the two forms GeM
// writes its estimated value in (a tender whose PDF states "Estimated Bid Value
// 64000", with no "in INR", used to show no price at all). Every row ledgered at
// v1 or v2 — including the 'no_doc' rows written before stored copies counted —
// is worth another pass.
// v4: also fills the bill of quantities -- from the bid document's own item and
// quantity, or from a BOQ spreadsheet where the portal releases the file. Every
// tender processed at v3 or earlier has an empty BOQ tab and is worth revisiting.
// v5: also reads an ordinary tender document's own clause headings (so a state
// NIT's eligibility and payment terms are read, not just GeM's labelled
// template), a schedule of quantities printed inside the document, and an
// amendment the portal published only as a file.
// v6: merges the three term readers per COLUMN rather than taking only the
// first that matched, so a column absent from one template is filled from the
// document's own prose. Every tender processed earlier is worth another pass.
// v7: reads a GeM document's "EMD Detail ... /Required No" as the statement it
// is -- no EMD is required -- instead of leaving the column NULL and letting the
// dossier claim the department disclosed nothing. On a live sample of nine bids
// six carried this form, so every tender processed at v6 or earlier is worth
// revisiting.
export const EXTRACTOR_VERSION = 7;

/**
 * Choose the document most likely to be the tender notice (NIT).
 *
 * A document is readable if it has a url we can fetch OR a stored copy. A
 * stored copy is preferred over a url: the bytes are already here, so it needs
 * no request to the portal at all.
 */
export function pickDocument(docs) {
  const score = (d) => {
    const s = `${d.name || ''} ${d.doc_type || ''}`.toLowerCase();
    let v = 0;
    if (/\bnit\b|notice|invit/.test(s)) v += 5;
    if (/tender\s*doc|bid\s*doc|e-?tender|dtp|detailed/.test(s)) v += 3;
    if (/corrigend|addend|amend/.test(s)) v -= 3;
    if (/boq|bill of quant|schedule/.test(s)) v -= 1;
    if (/\.pdf(\?|$)/.test((d.url || '').toLowerCase())) v += 1;
    if (d.stored) v += 2;
    return v;
  };
  return [...docs].filter((d) => d.url || d.stored).sort((a, b) => score(b) - score(a))[0] || null;
}

const CANDIDATES_SQL = `
  SELECT t.id, t.provider_id, t.submission_deadline,
         t.estimated_value, t.emd_amount, t.emd_status, t.tender_fee,
         t.eligibility_summary, t.payment_terms, t.delivery_terms, t.penalty_terms,
         t.boq_text,
         e.extractor_version AS e_version, e.status AS e_status,
         e.doc_checksum AS e_checksum, e.attempts AS e_attempts
    FROM tenders t
    LEFT JOIN tender_enrichment e ON e.tender_id = t.id
   WHERE t.has_documents = true
     -- has_documents only means the source LISTED documents. A GePNIC portal
     -- lists its files but hands them over only behind its verification code,
     -- so those rows carry no url and there is nothing here to fetch -- unless
     -- a user has already brought one through the relay, in which case the
     -- bytes are in tender_document_files and reading them is free. Requiring
     -- one or the other keeps tenders with neither out of the candidate set,
     -- where they would burn a slot and leave a 'no_doc' ledger row behind.
     AND EXISTS (SELECT 1 FROM tender_documents d
                   LEFT JOIN tender_document_files f ON f.document_id = d.id
                  WHERE d.tender_id = t.id
                    AND (d.url IS NOT NULL OR f.document_id IS NOT NULL))
     AND t.status = 'Open'
     AND (t.estimated_value IS NULL OR t.emd_amount IS NULL OR t.tender_fee IS NULL
          OR t.eligibility_summary IS NULL OR t.payment_terms IS NULL
          OR t.delivery_terms IS NULL OR t.penalty_terms IS NULL
          OR t.boq_text IS NULL)
     AND ($1::text IS NULL OR t.provider_id = $1)
     AND (e.tender_id IS NULL
          OR e.extractor_version < $2
          OR (e.status = 'failed' AND e.attempts < 3))`;

// Take the run's budget a slice at a time from each provider that has work,
// rather than simply the soonest-closing candidates overall.
//
// Ordering purely by deadline hands the entire budget to whichever provider has
// the most candidates. GeM has ~41,600 open bids against a few hundred for every
// other source combined, so its bids filled every slot of every run: measured on
// the live database, all 10,745 enrichment records were GeM and not one
// POWERGRID or ISRO document had ever been read, though both publish fetchable
// PDFs. Interleaving by per-provider rank clears the small providers almost
// immediately while GeM still takes the bulk of the budget, because once the
// others run out of candidates the remaining slices are all its own.
const ORDER_FAIR = `
   ORDER BY rn ASC, submission_deadline ASC NULLS LAST
   LIMIT $3`;

/** @param {boolean} fair interleave providers (a run covering all of them) */
export const candidatesSql = (fair) => (fair
  ? `SELECT * FROM (
       SELECT c.*, row_number() OVER (
                PARTITION BY c.provider_id ORDER BY c.submission_deadline ASC NULLS LAST) AS rn
         FROM (${CANDIDATES_SQL}) c
     ) z ${ORDER_FAIR}`
  : `${CANDIDATES_SQL} ORDER BY t.submission_deadline ASC NULLS LAST LIMIT $3`);

/**
 * @param db database from createDatabase()
 * @param opts { providerId, maxDocs, requestDelayMs, extractorVersion, fetchPdf, extractText, extractFields, extractTerms, assess, fetchOpts }
 */
export async function runEnrichment(db, opts = {}) {
  const cfg = config.enrichment;
  const {
    providerId = cfg.providerId || null,
    maxDocs = cfg.maxDocs,
    requestDelayMs = cfg.requestDelayMs,
    extractorVersion = EXTRACTOR_VERSION,
    fetchPdf = downloadPdf,
    extractText = extractPdfText,
    extractFields = extractTenderFields,
    extractTerms = extractTenderTerms,
    extractSections = extractDocumentSections,
    extractBoq = extractGemBoq,
    extractSchedule = extractScheduleBoq,
    parseBoqFile = parseBoqSpreadsheet,
    readStored = loadStored,
    assess = assessFields,
    fetchOpts = { maxBytes: cfg.maxBytes, timeoutMs: cfg.timeoutMs, userAgent: cfg.userAgent },
  } = opts;

  // Interleaving only matters when the run covers every provider; a run pinned
  // to one has nothing to share the budget with.
  const candidates = await db.withContext(SYSTEM, (q) =>
    q.many(candidatesSql(!providerId), [providerId, extractorVersion, maxDocs]));
  const totals = { considered: candidates.length, downloaded: 0, fromStore: 0, boqFilled: 0, corrigendaFromDocs: 0, filled: 0, review: 0, noFields: 0, noText: 0, noDoc: 0, failed: 0, skipped: 0 };

  for (const t of candidates) {
    try {
      const docs = await db.withContext(SYSTEM, (q) =>
        q.many(`SELECT d.id, d.name, d.doc_type, d.url,
                       (f.document_id IS NOT NULL) AS stored, f.content_type
                  FROM tender_documents d
                  LEFT JOIN tender_document_files f ON f.document_id = d.id
                 WHERE d.tender_id = $1
                   AND (d.url IS NOT NULL OR f.document_id IS NOT NULL)`, [t.id]));
      const doc = pickDocument(docs);
      if (!doc) { await record(db, t.id, { status: 'no_doc', extractorVersion }); totals.noDoc++; continue; }

      // A stored copy is read straight out of the table; only a url is fetched.
      const dl = doc.stored ? await readStored(db, doc) : await fetchPdf(doc.url, fetchOpts);
      if (!dl.ok) { await record(db, t.id, { status: 'failed', docUrl: doc.url, extractorVersion, error: dl.reason }); totals.failed++; continue; }
      if (!doc.stored) totals.downloaded++;
      else totals.fromStore++;

      // Unchanged document already processed at this version — nothing to do.
      if (t.e_checksum === dl.checksum && t.e_version === extractorVersion) { totals.skipped++; continue; }

      const { text, hasText } = await extractText(dl.buffer, { maxPages: cfg.maxPages });
      if (!hasText) {
        await record(db, t.id, { status: 'no_text', docUrl: doc.url, checksum: dl.checksum, extractorVersion });
        totals.noText++;
        continue;
      }

      const extracted = extractFields(text);
      // Labelled read first (GeM's fixed template), then the document's own
      // headings. An ordinary state NIT has no label/value pairs to walk, so
      // without the second pass its eligibility and payment clauses -- which
      // are right there in the file we just downloaded -- go unread.
      const labelled = extractTerms(text);
      // The three readers are merged PER COLUMN, not per document. Taking
      // whichever reader matched first and ignoring the rest left a column
      // empty whenever its field was simply absent from that template -- a GeM
      // bid with no "Payment Timelines" row showed nothing for payment while
      // its own text said "Payment shall be released only after...".
      //
      // Only a document about THIS tender is read as prose, though: a standing
      // attachment (an Act, a standard bid document, a procurement manual)
      // would stamp the same boilerplate on every tender that carries it.
      const readable = isTenderSpecificDocument(doc);
      const sections = readable ? extractSections(text) : { matched: 0 };
      const cued = readable ? extractCuedClauses(text) : { matched: 0 };
      const terms = { matched: labelled.matched + sections.matched + cued.matched };
      for (const field of ['eligibility', 'payment', 'delivery', 'penalty']) {
        terms[field] = labelled[field] ?? sections[field] ?? cued[field] ?? null;
      }

      // The bill of quantities, when this tender has none yet. Two sources,
      // tried in order of certainty: the bid document's own item and quantity
      // (every GeM bid states them), then a BOQ spreadsheet if the portal lets
      // us have the file. A tender that already has BOQ lines is left alone.
      let boq = { items: [], text: null };
      if (t.boq_text == null) {
        boq = extractBoq(text);
        // A schedule of quantities printed in the document itself, for the
        // tenders whose BOQ is not a separate file.
        if (!boq.items.length) boq = extractSchedule(text);
        if (!boq.items.length) {
          const sheet = docs.find((d) => isBoqDocument(d) && (d.url || d.stored));
          if (sheet) {
            const got = sheet.stored
              ? await readStored(db, sheet, { anyType: true })
              : await fetchPdf(sheet.url, { ...fetchOpts, requirePdf: false });
            if (got.ok) {
              const parsed = await parseBoqFile(got.buffer);
              if (parsed.items.length) boq = { items: parsed.items, text: boqTextFrom(parsed.items) };
              else log.info('boq spreadsheet yielded no lines', { tenderId: t.id, format: parsed.format, reason: parsed.reason });
            }
          }
        }
      }
      if (extracted.matched === 0 && terms.matched === 0) {
        await record(db, t.id, { status: 'no_fields', docUrl: doc.url, checksum: dl.checksum, extractorVersion, extracted: { ...extracted, terms } });
        totals.noFields++;
        continue;
      }

      // An amendment the portal published only as a file. Written here because
      // this is the pass that already holds the tender's document list, and it
      // is independent of whether the PDF yielded any fields.
      for (const d of docs) {
        const fromDoc = corrigendumFromDocument(d);
        if (!fromDoc) continue;
        const normalised = normalizeCorrigendum(fromDoc);
        if (!normalised) continue;
        await db.withContext(SYSTEM, (q) => upsertCorrigendum(q, t.id, normalised));
        totals.corrigendaFromDocs += 1;
      }

      const { decisions, issues } = assess(extracted, { knownEstimatedValue: t.estimated_value });
      // A document that states no EMD is required has told us the EMD position,
      // and saying "Not Disclosed by Department" about it is simply wrong. There
      // is no figure to sanity-check, so this needs no decision from `assess`:
      // it is recorded through the status column the schema already has for it.
      const emdExempt = extracted.emdNotRequired === true
        && t.emd_amount == null && t.emd_status !== 'exempted';
      // Only fill a column that is currently NULL and whose extracted value passed.
      // The money fields go through the sanity checks; the term fields are plain
      // label reads with no number to misjudge, so they only need the NULL guard.
      const fill = {
        estimatedValue: t.estimated_value == null && decisions.estimatedValue === 'fill' ? extracted.estimatedValue.rupees : null,
        emdAmount: t.emd_amount == null && decisions.emdAmount === 'fill' ? extracted.emdAmount.rupees : null,
        tenderFee: t.tender_fee == null && decisions.tenderFee === 'fill' ? extracted.tenderFee.rupees : null,
        eligibilitySummary: t.eligibility_summary == null ? terms.eligibility : null,
        paymentTerms: t.payment_terms == null ? terms.payment : null,
        deliveryTerms: t.delivery_terms == null ? terms.delivery : null,
        penaltyTerms: t.penalty_terms == null ? terms.penalty : null,
        boqText: t.boq_text == null && boq.items.length ? boq.text : null,
      };
      const fieldsFilled = Object.entries(fill).filter(([, v]) => v != null).map(([k]) => k);
      if (emdExempt) fieldsFilled.push('emdStatus');
      const status = issues.length ? 'review' : (fieldsFilled.length ? 'filled' : 'no_fields');

      await db.withContext(SYSTEM, async (q) => {
        if (fieldsFilled.length) {
          await q.query(
            `UPDATE tenders SET
               estimated_value = COALESCE(estimated_value, $2),
               emd_amount = COALESCE(emd_amount, $3),
               emd_status = CASE
                 WHEN emd_amount IS NULL AND $3 IS NOT NULL THEN 'present'
                 -- The document said no EMD is required. Only ever applied to a
                 -- row that still has no figure, so a real amount always wins.
                 WHEN emd_amount IS NULL AND $10 THEN 'exempted'
                 ELSE emd_status END,
               tender_fee = COALESCE(tender_fee, $4),
               eligibility_summary = COALESCE(eligibility_summary, $5),
               payment_terms = COALESCE(payment_terms, $6),
               delivery_terms = COALESCE(delivery_terms, $7),
               penalty_terms = COALESCE(penalty_terms, $8),
               boq_text = COALESCE(boq_text, $9),
               has_boq = (has_boq OR $9 IS NOT NULL)
             WHERE id = $1`,
            [t.id, fill.estimatedValue, fill.emdAmount, fill.tenderFee,
              fill.eligibilitySummary, fill.paymentTerms, fill.deliveryTerms, fill.penaltyTerms,
              fill.boqText, emdExempt]
          );
        }
        // The line items themselves. Replaced wholesale, because they come from
        // one file and a partial merge would interleave two readings of it.
        if (fill.boqText) {
          await q.query('DELETE FROM tender_boq_items WHERE tender_id = $1', [t.id]);
          for (const i of boq.items) {
            await q.query(
              `INSERT INTO tender_boq_items (tender_id, item_code, item_name, quantity, unit, estimated_rate, total_amount)
               VALUES ($1,$2,$3,$4,$5,$6,$7)`,
              [t.id, i.code ?? null, i.name, i.quantity ?? null, i.unit ?? null, i.rate ?? null, i.total ?? null]
            );
          }
          totals.boqFilled += 1;
        }
        await recordTx(q, t.id, { status, docUrl: doc.url, checksum: dl.checksum, extractorVersion, fieldsFilled, extracted: { ...extracted, terms, decisions, issues } });
      });
      if (status === 'review') totals.review++;
      else if (status === 'filled') totals.filled++;
      else totals.noFields++;
    } catch (err) {
      log.warn('tender enrichment error', { tenderId: t.id, error: err.message });
      await record(db, t.id, { status: 'failed', extractorVersion, error: err.message }).catch(() => {});
      totals.failed++;
    }
    if (requestDelayMs) await sleep(requestDelayMs);
  }

  log.info('tender enrichment run', totals);
  return totals;
}

/**
 * Read a document already stored by the relay. Returns the same shape as
 * downloadPdf so the caller cannot tell the two apart.
 *
 * Only a PDF is worth handing to the text extractor. A relayed GePNIC download
 * is sometimes a zip of the whole bid pack; that is a legitimate file for a
 * user to download but there is no text layer in it, so it is refused here
 * rather than charged to the ledger as 'no_text'.
 */
export async function loadStored(db, doc, { anyType = false } = {}) {
  const row = await db.withContext(SYSTEM, (q) =>
    q.maybeOne('SELECT bytes, checksum, content_type FROM tender_document_files WHERE document_id = $1', [doc.id]));
  if (!row) return { ok: false, reason: 'stored copy disappeared' };
  if (!anyType && !/pdf/i.test(row.content_type || '')) {
    return { ok: false, reason: `stored copy is ${row.content_type || 'untyped'}, not a pdf` };
  }
  const buffer = Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
  if (!buffer.length) return { ok: false, reason: 'stored copy is empty' };
  return { ok: true, buffer, checksum: row.checksum ?? createHash('sha256').update(buffer).digest('hex'), bytes: buffer.length };
}

function record(db, tenderId, fields) {
  return db.withContext(SYSTEM, (q) => recordTx(q, tenderId, fields));
}

function recordTx(q, tenderId, { status, docUrl = null, checksum = null, extractorVersion, fieldsFilled = [], extracted = null, error = null }) {
  return q.query(
    `INSERT INTO tender_enrichment (tender_id, status, doc_url, doc_checksum, extractor_version, fields_filled, extracted, attempts, error, processed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,1,$8, now())
     ON CONFLICT (tender_id) DO UPDATE SET
       status = EXCLUDED.status, doc_url = EXCLUDED.doc_url, doc_checksum = EXCLUDED.doc_checksum,
       extractor_version = EXCLUDED.extractor_version, fields_filled = EXCLUDED.fields_filled,
       extracted = EXCLUDED.extracted, attempts = tender_enrichment.attempts + 1,
       error = EXCLUDED.error, processed_at = now()`,
    [tenderId, status, docUrl, checksum, extractorVersion, fieldsFilled, extracted ? JSON.stringify(extracted) : null, error]
  );
}
