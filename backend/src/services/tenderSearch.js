/**
 * Tender search. One canonical filter object (validated by `filtersSchema`) is
 * used by the search screen, saved searches, alert profiles and Excel export,
 * so "what I searched" and "what I get alerted on / exported" can never drift.
 *
 * Text search works on three separate full-text vectors (title, description
 * and BOQ). Every term is matched as a prefix ("meter" finds "meters"), terms
 * are ANDed, a term may sit in any chosen scope, "-word" excludes, and
 * "quoted phrases" must appear together.
 */
import { z } from 'zod';
import { config } from '../config.js';
import { notFound } from '../errors.js';
import { isGepnicProvider, portalTenderId, sourceUrlIsDocument, tenderPortalUrl } from './ingestion/sources/cppp/portals.js';
import { tenderRef } from '../util.js';
import { idInFilter, indexHelpers, keywordIdSelect } from './userInterest.js';

const list = (inner, max = 100) =>
  z.preprocess((v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : String(v).split(',')), z.array(inner).max(max)).default([]);
const intId = z.coerce.number().int().positive();
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');
const money = z.coerce.number().min(0).max(1e13);

export const filtersSchema = z.object({
  q: z.string().trim().max(300).optional(),
  scope: list(z.enum(['title', 'description', 'boq']), 3),
  exclude: z.string().trim().max(200).optional(),
  // An identifier, on its own facet so it can be combined with every other
  // filter and carried by a saved search and the export. Three characters is
  // the floor, and it is enforced rather than quietly ignored: a fragment that
  // short cannot use the trigram indexes of migration 022, so it would scan the
  // whole catalogue (measured at 0.3-8 s) on a single keystroke, and one or two
  // characters is not a recognisable id in any case.
  tenderId: z.string().trim().min(3, 'enter at least 3 characters of the ID').max(120).optional(),
  departmentIds: list(intId),
  stateIds: list(intId),
  cityIds: list(intId),
  categoryIds: list(intId),
  tenderTypes: list(z.string().trim().min(1).max(50), 20),
  valueMin: money.optional(),
  valueMax: money.optional(),
  publishFrom: dateOnly.optional(),
  publishTo: dateOnly.optional(),
  deadlineFrom: dateOnly.optional(),
  deadlineTo: dateOnly.optional(),
  openingFrom: dateOnly.optional(),
  openingTo: dateOnly.optional(),
  status: z.enum(['open', 'closing_soon', 'closed', 'all']).default('open'),
  // Relation to this organization's email alerts.
  alerts: z.enum(['any', 'matched', 'in_digest', 'not_in_digest']).default('any'),
  sort: z.enum(['relevance', 'deadline', 'published', 'value']).optional(),
  watchlisted: z.preprocess((v) => v === true || v === 'true' || v === '1', z.boolean()).default(false),
});

export const pagingSchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/** Split a search box into required terms, "quoted phrases" and -excluded terms. */
export function parseQuery(text = '') {
  const include = [];
  const exclude = [];
  const pattern = /(-?)"([^"]+)"|(-?)(\S+)/g;
  let m;
  while ((m = pattern.exec(text))) {
    const negative = (m[1] || m[3]) === '-';
    const phrase = m[2] !== undefined;
    const raw = (m[2] ?? m[4]).replace(/[\\'\u0000]/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(raw)) continue;
    const entry = { text: raw.slice(0, 60), phrase };
    (negative ? exclude : include).push(entry);
  }
  return { include, exclude };
}

// Our own reference as the dossier prints it, "TND-003421". The zeroes are
// padding, so "TND-3421", "tnd 3421" and the bare padded form all mean tender
// 3421.
const OWN_REF = /^tnd[\s-]?0*(\d{1,9})$/i;
// A LIKE pattern is built from user text, so its three special characters have
// to be escaped or a pasted "100%_cotton" would match far too much.
const likeEscape = (text) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * A condition matching any of the three identifiers a user can be holding:
 *
 *  - our own reference printed on the dossier ("TND-003421"),
 *  - the department's reference / NIT number (`tender_no`, e.g.
 *    "NER/NT/W-CIVIL/DOM/H00/26/15962"),
 *  - the portal's own Tender / Bid ID (`source_id`, e.g. "2026_PWD_123456_1"
 *    on a GePNIC portal, "GEM/2026/B/8153983" on GeM) — the number a bidder
 *    searches the portal by, and the one our own drawer tells them to copy.
 *
 * Matching is case-insensitive and on a fragment, because people paste the tail
 * of a long NIT number, or type an id without its year prefix. Returns null for
 * text with nothing in it to match on.
 *
 * @param {string} raw user text
 * @param {(value:unknown)=>string} add registers a bind parameter, returns "$n"
 */
function idCondition(raw, add, { idIndex = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const parts = [];
  // `selects` reproduces exactly the rows `parts` matches, as id sources that can
  // be unioned for a primary-key narrowing. It is null when some branch cannot be
  // covered, which means the caller must not narrow at all rather than narrow to
  // a subset — see idInFilter.
  const selects = [];
  let coverable = true;
  const own = text.match(OWN_REF);
  if (own) {
    const ref = add(Number(own[1]));
    parts.push(`t.id = ${ref}::bigint`);
    selects.push(`SELECT ${ref}::bigint`);
  }
  if (text.length >= 3) {
    // A fragment match, served by the trigram indexes of migration 022 — but only
    // through tender_ids_like() (migration 028). Inlined here, `ILIKE` cannot use
    // those indexes at all: like `@@` before migration 025, `~~*` is not LEAKPROOF,
    // so it cannot be an index condition on a table with a row-security policy.
    // Measured on production: 12.4 s of sequential scan against 1.0 s.
    //
    // Below three characters a trigram index cannot be used at all, which is why
    // the filter has a floor and the keyword box only treats a term as an id when
    // it carries a digit.
    const like = add(`%${likeEscape(text)}%`);
    parts.push(`t.tender_no ILIKE ${like}`, `t.source_id ILIKE ${like}`);
    if (idIndex) selects.push(`SELECT tender_ids_like(${like})`);
    else coverable = false;
  }
  if (!parts.length) return null;
  return { sql: `(${parts.join(' OR ')})`, selects: coverable ? selects : null };
}

/** Builds WHERE conditions for a filter set. `omit` leaves out one facet so its own counts stay useful. */
function buildWhere(filters, { userId = null, orgId = null, omit = null, helpers = { keyword: false, id: false } } = {}) {
  const params = [];
  const where = [];
  const add = (value) => { params.push(value); return `$${params.length}`; };

  const scope = filters.scope.length ? filters.scope : ['title', 'description', 'boq'];
  const vectorOf = { title: 't.title_tsv', description: 't.desc_tsv', boq: 't.boq_tsv' };
  const termQuery = (term) => {
    const p = add(term.text);
    return term.phrase ? `phraseto_tsquery('simple', ${p})` : `to_tsquery('simple', quote_literal(${p}::text) || ':*')`;
  };
  const matches = (tsq, vectors) => `(${vectors.map((v) => `${v} @@ ${tsq}`).join(' OR ')})`;

  const parsed = parseQuery(filters.q ?? '');
  const extraExclusions = parseQuery((filters.exclude ?? '').split(/[\s,]+/).filter(Boolean).map((w) => `-${w}`).join(' ')).exclude;
  const rankParts = [];

  for (const term of parsed.include) {
    const tsq = termQuery(term);
    const clause = matches(tsq, scope.map((s) => vectorOf[s]));
    // Someone who pastes an identifier into the keyword box means it as an
    // identifier, so a single bare term is matched against the id columns too.
    // Only a term carrying a digit, which every one of these ids does: that
    // keeps an ordinary word search ("road") off the substring scan.
    const asId = parsed.include.length === 1 && !term.phrase && /\d/.test(term.text)
      ? idCondition(term.text, add, { idIndex: helpers.id })
      : null;
    where.push(asId ? `(${clause} OR ${asId.sql})` : clause);
    // Narrow by primary key so this term's match comes off the full-text indexes
    // rather than a sequential scan (see keywordIdFilter). Per term, because the
    // terms are ANDed: each one must match, so each narrowing is sound on its own
    // and together they intersect to the tightest candidate set.
    //
    // Skipped for `asId`, where the clause is ORed with a match on the id columns:
    // a tender found only by its number matches no tsquery, and narrowing would
    // drop it. The scope is also ignored on purpose — the function always looks in
    // all three vectors, which is a superset of any narrower scope, so the clause
    // above still does the precise work.
    if (helpers.keyword) {
      // The term's own branch, plus the id branch when this term also widens onto
      // the id columns. If that branch cannot be covered (migration 028 absent),
      // narrowing would drop a tender found only by its number, so skip it.
      const branches = asId ? asId.selects && [keywordIdSelect([tsq]), ...asId.selects] : [keywordIdSelect([tsq])];
      const narrowed = branches && idInFilter(branches);
      if (narrowed) where.push(narrowed);
    }
    rankParts.push(`ts_rank_cd(t.title_tsv, ${tsq}) * 2 + ts_rank_cd(t.desc_tsv, ${tsq})`);
  }
  // The identifier facet, which unlike the keyword box narrows rather than
  // widens: it ANDs with everything else.
  if (filters.tenderId) {
    const cond = idCondition(filters.tenderId, add, { idIndex: helpers.id });
    if (cond) {
      where.push(cond.sql);
      // This facet ANDs with everything else, so covering its own branches is
      // sufficient: every row returned must satisfy it.
      const narrowed = cond.selects && idInFilter(cond.selects);
      if (narrowed) where.push(narrowed);
    }
  }
  // Exclusions look everywhere, whatever scope the positive terms use.
  for (const term of [...parsed.exclude, ...extraExclusions]) {
    where.push(`NOT ${matches(termQuery(term), Object.values(vectorOf))}`);
  }

  const inList = (column, key, values) => {
    if (omit === key || !values.length) return;
    where.push(`${column} = ANY(${add(values)}::int[])`);
  };
  inList('t.department_id', 'departmentIds', filters.departmentIds);
  inList('t.state_id', 'stateIds', filters.stateIds);
  inList('t.city_id', 'cityIds', filters.cityIds);
  inList('t.category_id', 'categoryIds', filters.categoryIds);
  if (omit !== 'tenderTypes' && filters.tenderTypes.length) {
    where.push(`lower(t.tender_type) = ANY(${add(filters.tenderTypes.map((s) => s.toLowerCase()))}::text[])`);
  }

  // A value range only returns tenders whose value is actually published.
  if (filters.valueMin !== undefined) where.push(`t.estimated_value >= ${add(filters.valueMin)}`);
  if (filters.valueMax !== undefined) where.push(`t.estimated_value <= ${add(filters.valueMax)}`);

  const range = (column, from, to) => {
    if (from) where.push(`${column} >= ${add(from)}::date`);
    if (to) where.push(`${column} < ${add(to)}::date + 1`);
  };
  range('t.publish_date', filters.publishFrom, filters.publishTo);
  range('t.submission_deadline', filters.deadlineFrom, filters.deadlineTo);
  range('t.opening_date', filters.openingFrom, filters.openingTo);

  const open = `(t.status = 'Open' AND (t.submission_deadline IS NULL OR t.submission_deadline > now()))`;
  if (filters.status === 'open') where.push(open);
  else if (filters.status === 'closing_soon') {
    where.push(`t.status = 'Open' AND t.submission_deadline > now() AND t.submission_deadline <= now() + interval '72 hours'`);
  } else if (filters.status === 'closed') where.push(`NOT ${open}`);

  if (filters.alerts !== 'any' && orgId) {
    const seen = `SELECT 1 FROM alert_digest_items i JOIN alert_digests d ON d.id = i.digest_id
                   WHERE i.tender_id = t.id AND d.organization_id = ${add(orgId)} AND NOT d.is_test`;
    if (filters.alerts === 'matched') where.push(`EXISTS (${seen})`);
    else if (filters.alerts === 'in_digest') where.push(`EXISTS (${seen} AND i.in_digest)`);
    else where.push(`EXISTS (${seen}) AND NOT EXISTS (${seen} AND i.in_digest)`);
  }

  if (filters.watchlisted && userId) {
    where.push(`EXISTS (SELECT 1 FROM watchlist_items w WHERE w.tender_id = t.id AND w.user_id = ${add(userId)})`);
  }

  return { params, where: where.length ? where.join(' AND ') : 'TRUE', rank: rankParts.length ? rankParts.join(' + ') : null };
}

// Each of these is written so an index can actually serve it -- see migration
// 024, which carries one composite per sort.
//
// `deadline` used to lead with `(t.submission_deadline IS NULL)`. That orders
// identically to `ASC NULLS LAST` (false sorts before true, and ASC already puts
// nulls last), but it is an EXPRESSION, and no index exists on it -- so the
// planner had to sort the whole matching set on every search of a 65,000-row
// open catalogue. Spelling the same order the way the index is built lets it be
// read straight off the index instead.
const SORTS = {
  deadline: 't.submission_deadline ASC NULLS LAST, t.id DESC',
  published: 't.publish_date DESC NULLS LAST, t.id DESC',
  value: 't.estimated_value DESC NULLS LAST, t.id DESC',
};

const COLUMNS = `
  t.id, t.provider_id, t.source_id, t.source_url, t.tender_no, t.title, t.description, t.department, t.department_id,
  t.category, t.category_id, t.state, t.state_id, t.city, t.city_id, t.org_type, t.tender_type,
  t.estimated_value, t.emd_amount, t.emd_status, t.tender_fee, t.publish_date, t.prebid_date,
  t.submission_deadline, t.opening_date, t.status, t.has_boq, t.has_documents`;

export const listView = (r) => ({
  id: r.id,
  ref: tenderRef(r.id),
  tenderNo: r.tender_no,
  // The portal's own Tender / Bid ID (what bidders search the portal by), when it
  // differs from the reference number above. See portalTenderId.
  tenderId: portalTenderId(r.provider_id, r.source_id, r.tender_no),
  title: r.title,
  snippet: r.description && r.description !== r.title ? r.description.slice(0, 260) : null,
  department: r.department,
  departmentId: r.department_id,
  category: r.category,
  state: r.state,
  city: r.city,
  orgType: r.org_type,
  tenderType: r.tender_type,
  estimatedValue: r.estimated_value,
  emdAmount: r.emd_amount,
  emdStatus: r.emd_status,
  tenderFee: r.tender_fee,
  publishDate: r.publish_date,
  prebidDate: r.prebid_date,
  deadline: r.submission_deadline,
  openingDate: r.opening_date,
  status: r.status,
  hasBoq: r.has_boq,
  hasDocuments: r.has_documents,
  sourceUrl: r.source_url,
  // The link back to the source portal shown on every tender: a stored
  // per-tender page when there is one, else the portal's public page derived
  // from the provider id — never a document download (see tenderPortalUrl).
  portalUrl: tenderPortalUrl(r.provider_id, r.source_url),
  watchlisted: Boolean(r.watchlisted),
  inDigest: r.in_digest ?? null,
});

const WATCH = (p) => `EXISTS (SELECT 1 FROM watchlist_items w WHERE w.tender_id = t.id AND w.user_id = ${p}) AS watchlisted`;

// The dot is escaped: unescaped, `.pdf` is "any character then pdf", so a
// document named "Specpdf" counted as a PDF and could become the drawer's
// "Download PDF" button ahead of the real notice.
/**
 * What the dossier can offer for one stored document.
 *
 * `downloadable` means "we can serve these bytes now": we hold a copy, or we
 * have a URL the proxy can fetch. Nothing else.
 *
 * It used to also be true for any GePNIC document once the session worker was
 * on, which made the drawer render a plain download link for a file that cannot
 * be fetched that way — the portal gates it behind a verification code (verified
 * live 27 Nov 2026: an anonymous request returns the portal shell, not the
 * file). Worse, `fetchable` was true for exactly the same documents, and the
 * drawer tests `downloadable` first, so the "Get document" dialog that DOES
 * work — it shows the portal's own code and forwards the answer the user types —
 * was unreachable. Every GePNIC tender therefore offered a button that could
 * only ever error. The relay also copes with an ungated file (startChallenge
 * hands it back straight away), so sending these down the `fetchable` path
 * loses nothing.
 *
 * @param {{stored?: boolean, url?: string|null}} doc
 * @param {{providerId: string|null, gepnicEnabled?: boolean}} ctx
 * @returns {{downloadable: boolean, fetchable: boolean}}
 */
export function documentActions(doc, { providerId, gepnicEnabled = false } = {}) {
  const stored = Boolean(doc.stored);
  const hasUrl = Boolean(doc.url);
  return {
    downloadable: stored || hasUrl,
    fetchable: !stored && !hasUrl && Boolean(gepnicEnabled) && isGepnicProvider(providerId),
  };
}

const PDF_RE = /\.pdf(?:$|[?#])/i;
/** Whether a stored tender document is a PDF (by its name or URL, or a PDF-only portal). */
export function isPdfDocument(doc, providerId) {
  return PDF_RE.test(String(doc.name ?? '').trim()) || PDF_RE.test(String(doc.url ?? '').trim())
    || (Boolean(doc.url) && sourceUrlIsDocument(providerId));
}

export async function searchTenders(q, filters, paging, { userId = null, orgId = null } = {}) {
  const helpers = await indexHelpers(q);
  const { params, where, rank } = buildWhere(filters, { userId, orgId, helpers });
  const { page, pageSize } = paging;

  const sort = filters.sort ?? (rank ? 'relevance' : 'deadline');
  const orderBy = sort === 'relevance' && rank ? `(${rank}) DESC, t.id DESC` : SORTS[sort === 'relevance' ? 'deadline' : sort];

  const total = (await q.one(`SELECT count(*)::int AS n FROM tenders t WHERE ${where}`, params)).n;

  // Extra per-row columns, each with its own placeholder after the filter parameters.
  const rowParams = [...params];
  const add = (v) => { rowParams.push(v); return `$${rowParams.length}`; };
  const limit = add(pageSize);
  const offset = add((page - 1) * pageSize);
  const watch = userId ? WATCH(add(userId)) : 'false AS watchlisted';
  // NULL: no alert of this organization matched it; false: matched but held back; true: emailed.
  const inDigest = orgId
    ? `(SELECT bool_or(i.in_digest) FROM alert_digest_items i JOIN alert_digests d ON d.id = i.digest_id
         WHERE i.tender_id = t.id AND d.organization_id = ${add(orgId)} AND NOT d.is_test) AS in_digest`
    : 'NULL::boolean AS in_digest';

  const rows = await q.many(
    `SELECT ${COLUMNS}, ${watch}, ${inDigest} FROM tenders t WHERE ${where} ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${offset}`,
    rowParams
  );
  return { total, page, pageSize, pages: Math.ceil(total / pageSize), items: rows.map(listView), sort };
}

/** Counts per department / state / category / type for the filter panel. */
export async function tenderFacets(q, filters, { orgId = null } = {}) {
  const helpers = await indexHelpers(q);
  const facet = async (omit, column, labelColumn, key) => {
    const { params, where } = buildWhere(filters, { omit, orgId, helpers });
    const rows = await q.many(
      `SELECT ${column} AS id, ${labelColumn} AS label, count(*)::int AS count
         FROM tenders t WHERE ${where} AND ${column} IS NOT NULL
        GROUP BY ${column}, ${labelColumn} ORDER BY count DESC, label LIMIT 15`,
      params
    );
    return [key, rows];
  };
  const types = async () => {
    const { params, where } = buildWhere(filters, { omit: 'tenderTypes', orgId, helpers });
    return ['tenderTypes', await q.many(
      `SELECT t.tender_type AS label, count(*)::int AS count FROM tenders t
        WHERE ${where} AND t.tender_type IS NOT NULL GROUP BY t.tender_type ORDER BY count DESC LIMIT 10`, params)];
  };
  return Object.fromEntries(await Promise.all([
    facet('departmentIds', 't.department_id', 't.department', 'departments'),
    facet('stateIds', 't.state_id', 't.state', 'states'),
    facet('cityIds', 't.city_id', 't.city', 'cities'),
    facet('categoryIds', 't.category_id', 't.category', 'categories'),
    types(),
  ]));
}

/** Rows for Excel export (same filters, capped). */
export async function exportTenders(q, filters, { userId = null, orgId = null, limit = 10_000 } = {}) {
  const helpers = await indexHelpers(q);
  const { params, where, rank } = buildWhere(filters, { userId, orgId, helpers });
  const sort = filters.sort ?? (rank ? 'relevance' : 'deadline');
  const orderBy = sort === 'relevance' && rank ? `(${rank}) DESC, t.id DESC` : SORTS[sort === 'relevance' ? 'deadline' : sort];
  return q.many(`SELECT ${COLUMNS} FROM tenders t WHERE ${where} ORDER BY ${orderBy} LIMIT ${Number(limit)}`, params);
}

export async function getTender(q, id, { userId = null, orgId = null } = {}) {
  const row = await q.maybeOne(
    `SELECT ${COLUMNS}, t.eligibility_summary, t.payment_terms, t.delivery_terms, t.penalty_terms, t.last_source_update,
            ${userId ? WATCH('$2') : 'false AS watchlisted'},
            (SELECT bool_or(i.in_digest) FROM alert_digest_items i JOIN alert_digests d ON d.id = i.digest_id
              WHERE i.tender_id = t.id AND d.organization_id = $3 AND NOT d.is_test) AS in_digest,
            (SELECT notes FROM watchlist_items w WHERE w.tender_id = t.id AND w.user_id = $2) AS watch_notes
       FROM tenders t WHERE t.id = $1`,
    [id, userId, orgId]
  );
  if (!row) throw notFound('Tender not found');
  const [documents, boq, corrigendaRows] = await Promise.all([
    q.many(
      `SELECT d.id, d.name, d.doc_type, d.size_label, d.url, d.external_id,
              (f.document_id IS NOT NULL) AS stored
         FROM tender_documents d
         LEFT JOIN tender_document_files f ON f.document_id = d.id
        WHERE d.tender_id = $1 ORDER BY d.id`,
      [id]),
    q.many('SELECT item_code, item_name, quantity, unit, estimated_rate, total_amount FROM tender_boq_items WHERE tender_id = $1 ORDER BY id LIMIT 500', [id]),
    // Each corrigendum may carry zero or more downloadable attachments (served through our proxy).
    q.many(
      `SELECT c.id, c.corrigendum_number, c.subject, c.issue_date,
              c.revised_closing_date, c.revised_opening_date, c.first_seen_at,
              cd.id AS doc_id, cd.name AS doc_name, (cd.url IS NOT NULL) AS downloadable
         FROM tender_corrigenda c
         LEFT JOIN corrigendum_documents cd ON cd.corrigendum_id = c.id
        WHERE c.tender_id = $1
        -- Newest first. Not every portal publishes an issue date (a GePNIC
        -- portal's corrigendum table has none), so fall back to when we first
        -- saw it rather than dropping those to the bottom of the list.
        ORDER BY COALESCE(c.issue_date, c.first_seen_at::date) DESC, cd.id`,
      [id]
    ),
  ]);
  const corrigendaById = new Map();
  for (const row of corrigendaRows) {
    if (!corrigendaById.has(row.id)) {
      corrigendaById.set(row.id, {
        number: row.corrigendum_number,
        subject: row.subject,
        issueDate: row.issue_date,
        // What the amendment changed, where the portal says so. This is the
        // part a bidder needs: a corrigendum is usually the deadline moving.
        revisedClosingDate: row.revised_closing_date,
        revisedOpeningDate: row.revised_opening_date,
        documents: [],
      });
    }
    if (row.doc_id) corrigendaById.get(row.id).documents.push({ id: row.doc_id, name: row.doc_name, downloadable: Boolean(row.downloadable) });
  }
  return {
    ...listView(row),
    snippet: null,
    description: row.description,
    eligibility: row.eligibility_summary,
    paymentTerms: row.payment_terms,
    deliveryTerms: row.delivery_terms,
    penaltyTerms: row.penalty_terms,
    lastUpdated: row.last_source_update,
    watchNotes: row.watch_notes,
    // A copy we already hold always wins: the portal is asked for a given
    // document once, not once per subscriber. See documentActions for why a
    // GePNIC document is offered through the relay rather than as a download.
    documents: documents.map((d) => ({
      id: d.id, name: d.name, type: d.doc_type, sizeLabel: d.size_label,
      ...documentActions(d, { providerId: row.provider_id, gepnicEnabled: config.gepnic?.enabled }),
      // Drives the drawer's "Download PDF" button. GeM bid documents are PDFs
      // served from extension-less paths (/showbidDocument/{id}).
      pdf: isPdfDocument(d, row.provider_id),
    })),
    boqItems: boq.map((b) => ({ code: b.item_code, name: b.item_name, quantity: b.quantity, unit: b.unit, rate: b.estimated_rate, total: b.total_amount })),
    corrigenda: [...corrigendaById.values()],
  };
}
