/**
 * Corrigenda: the amendments a department issues after publishing a tender.
 *
 * They matter more than their name suggests. A corrigendum is usually what
 * EXTENDS the closing date, and a bidder who misses one works to a deadline
 * that no longer exists. The table for them has existed since the first
 * migration and never held a row, because nothing ever wrote to it.
 *
 * Two shapes reach this module, because the portals publish corrigenda in two
 * different ways:
 *
 *  - Attached to a tender row. POWERGRID puts the corrigendum number and its
 *    issue date in the listing's own column; nProcure and Vupadhi mark the
 *    tender and give the revised dates. Those ride along on the dto and are
 *    written by upsertTender, like documents.
 *  - As a portal-wide list. Every GePNIC portal publishes a "Latest
 *    Corrigendum" table on its home page -- free of the CAPTCHA that guards the
 *    portal's corrigendum search -- identifying the tender only by its
 *    reference number. Those are matched to stored tenders by that reference,
 *    which also reaches tenders outside the current crawl window.
 *
 * Both paths end at the same writer, so the dedupe rule exists once.
 *
 * Only the writers live here. A corrigendum is normalised by
 * sources/cppp/normalize.js, beside the portal date parser it needs -- putting
 * it here instead made this module and that one import each other.
 */
import { cleanText } from './normalize.js';

/**
 * Write one corrigendum for a tender we already hold.
 *
 * Idempotent on (tender_id, number, subject): a corrigendum re-read on the next
 * crawl updates its dates instead of being stored twice. Unlike documents,
 * corrigenda are never deleted and re-inserted, because they can arrive from a
 * different pass than the tender's own crawl -- a listing-only crawl that
 * cleared them would erase what the portal-wide pass had captured.
 *
 * @returns {Promise<'inserted'|'updated'>}
 */
export async function upsertCorrigendum(q, tenderId, corrigendum) {
  const c = corrigendum;
  const row = await q.one(
    `INSERT INTO tender_corrigenda
       (tender_id, corrigendum_number, subject, issue_date, revised_closing_date, revised_opening_date, source_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tender_id, dedupe_key) DO UPDATE SET
       -- Only ever add detail: a later pass that saw less must not blank what an
       -- earlier one captured (the GePNIC list has no issue date, POWERGRID's
       -- has no revised dates, and the same corrigendum can be seen by both).
       issue_date = COALESCE(EXCLUDED.issue_date, tender_corrigenda.issue_date),
       revised_closing_date = COALESCE(EXCLUDED.revised_closing_date, tender_corrigenda.revised_closing_date),
       revised_opening_date = COALESCE(EXCLUDED.revised_opening_date, tender_corrigenda.revised_opening_date),
       source_url = COALESCE(EXCLUDED.source_url, tender_corrigenda.source_url)
     RETURNING id, (xmax = 0) AS inserted`,
    [tenderId, c.number, c.subject, c.issueDate, c.revisedClosingDate, c.revisedOpeningDate, c.sourceUrl]
  );

  // The attachment list comes wholly from one source each time, so it is
  // replaced rather than merged -- but only when this pass actually carries
  // files, so a pass that sees none (the GePNIC home-page table has no files)
  // leaves what another pass captured alone.
  if (c.documents?.length) {
    await q.query('DELETE FROM corrigendum_documents WHERE corrigendum_id = $1', [row.id]);
    for (const d of c.documents) {
      await q.query(
        'INSERT INTO corrigendum_documents (corrigendum_id, name, url) VALUES ($1,$2,$3)',
        [row.id, d.name, d.url]
      );
    }
  }
  return row.inserted ? 'inserted' : 'updated';
}

/**
 * Store a portal-wide corrigendum list, matching each entry to a stored tender
 * by the reference number the portal shows.
 *
 * The reference is matched case-insensitively and with surrounding whitespace
 * ignored, because the same number is printed differently on the listing and in
 * the corrigendum table. An entry whose tender we do not hold is counted as
 * unmatched and skipped -- that is normal, since a portal's corrigendum list
 * covers tenders outside the window we crawl.
 *
 * @param q database handle inside a system context
 * @param {string} providerId the portal these corrigenda came from
 * @param {Array} entries normalised corrigenda, each with a `refNo`
 * @returns {Promise<{inserted:number, updated:number, unmatched:number}>}
 */
export async function storeCorrigendaByRef(q, providerId, entries) {
  const totals = { inserted: 0, updated: 0, unmatched: 0 };
  for (const entry of entries) {
    const ref = cleanText(entry.refNo);
    if (!ref || !entry.corrigendum) { totals.unmatched += 1; continue; }
    const tender = await q.maybeOne(
      `SELECT id FROM tenders
        WHERE provider_id = $1 AND lower(tender_no) = lower($2)
        ORDER BY id DESC LIMIT 1`,
      [providerId, ref]
    );
    if (!tender) { totals.unmatched += 1; continue; }
    const outcome = await upsertCorrigendum(q, tender.id, entry.corrigendum);
    totals[outcome === 'inserted' ? 'inserted' : 'updated'] += 1;
  }
  return totals;
}

/**
 * A corrigendum the tender's own document list reveals.
 *
 * Some portals never publish a corrigendum record but do attach the amendment
 * as a file: "corrigendum3766.pdf", "BidderSBDamendment.pdf",
 * "Technicalbid_Kalwarroad_Revised.pdf". The file's existence is the
 * department's own statement that the tender was amended, so it is captured as
 * one — with the file attached when we can serve it, and no issue date or
 * number, because the name carries neither.
 *
 * Deliberately narrow. "Revised" and "amendment" appear in plenty of ordinary
 * tender-document names, so a match must look like an amendment NOTICE rather
 * than merely contain the word: a standard bid document called
 * "SBDworksAmended.pdf" is the amended document itself, not a corrigendum
 * notice, and is left alone.
 *
 * @param {{name?:string, doc_type?:string, type?:string, url?:string|null}} doc
 * @returns {{subject:string, documents:Array}|null}
 */
export function corrigendumFromDocument(doc) {
  const name = cleanText(doc?.name) ?? '';
  const type = cleanText(doc?.doc_type ?? doc?.type) ?? '';
  if (!name) return null;

  // "corrigendum3766.pdf" -> "Corrigendum 3766"; the extension and the
  // separators are noise, not part of what the department called it. This runs
  // BEFORE the test, because a file name's own punctuation otherwise hides the
  // word: in "Aggrement_Corrigendum.pdf" the underscore is a word character, so
  // there is no word boundary in front of "Corrigendum" to match against.
  const readable = name
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[_+]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();

  // An amendment notice names itself one. Anchored only at the START of the
  // word, since portals run the number straight on to it ("corrigendum3766").
  const isNotice = /\bcorrigend(?:um|a)|\baddend(?:um|a)|extension\s+of\s+(?:bid|due|last)\s+date|date\s+extension/i
    .test(`${readable} ${type}`);
  if (!isNotice) return null;

  // When it is the portal's document TYPE that says "Corrigendum" and the file
  // is called something ordinary, the type has to lead -- otherwise the tender
  // would list an amendment whose subject reads "Notice".
  const selfNaming = /\bcorrigend(?:um|a)|\baddend(?:um|a)/i.test(readable);
  const subject = selfNaming || !type ? readable : `${type}: ${readable}`;

  return {
    subject: (subject.charAt(0).toUpperCase() + subject.slice(1)).slice(0, 500),
    documents: doc.url ? [{ name, url: doc.url }] : [],
  };
}
