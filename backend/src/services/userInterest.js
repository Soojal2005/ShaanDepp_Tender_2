/**
 * A subscriber's "interest" — what their dashboard is personalized around.
 *
 * Keywords and locations are the union of their ACTIVE alert profiles (which were
 * seeded from their industry, their registration state/city, and their frequent
 * searches). The value range is NOT asked for — it is observed from the value
 * filters they have actually used in recent searches (see observedValueRange).
 * These drive the "for you" dashboard sections: best matches, latest, closing
 * soon, and the weekly new count.
 */

/** Load the signed-in user's interest. `preferredState` is the first of their states, by name. */
export async function loadUserInterest(q, userId) {
  const row = await q.one(
    `SELECT
       coalesce((SELECT array_agg(DISTINCT k) FROM alert_profiles p, unnest(p.keywords) k
                  WHERE p.user_id = $1 AND p.status = 'active'), '{}') AS keywords,
       coalesce((SELECT array_agg(DISTINCT s) FROM alert_profiles p, unnest(p.state_ids) s
                  WHERE p.user_id = $1 AND p.status = 'active'), '{}') AS state_ids,
       coalesce((SELECT array_agg(DISTINCT c) FROM alert_profiles p, unnest(p.city_ids) c
                  WHERE p.user_id = $1 AND p.status = 'active'), '{}') AS city_ids`,
    [userId]);
  const stateIds = row.state_ids ?? [];
  const preferredState = stateIds.length
    ? (await q.maybeOne('SELECT name FROM states WHERE id = $1', [stateIds[0]]))?.name ?? null
    : null;
  const keywords = row.keywords ?? [];
  const { valueMin, valueMax } = await observedValueRange(q, userId);
  return {
    keywords,
    stateIds,
    cityIds: row.city_ids ?? [],
    valueMin,
    valueMax,
    preferredState,
    hasInterest: keywords.length > 0 || stateIds.length > 0,
  };
}

/**
 * The value band the subscriber actually filters by — observed from the value
 * filters they used in recent searches (`search_query_logs.filters_applied`),
 * never asked for. Takes the median of each side over recent searches so a one-off
 * search does not skew it; null on a side they have never filtered by.
 */
async function observedValueRange(q, userId, { days = 90, sample = 50 } = {}) {
  const rows = await q.many(
    `SELECT (filters_applied->>'valueMin')::numeric AS vmin, (filters_applied->>'valueMax')::numeric AS vmax
       FROM search_query_logs
      WHERE user_id = $1 AND filters_applied IS NOT NULL
        AND ((filters_applied ->> 'valueMin') IS NOT NULL OR (filters_applied ->> 'valueMax') IS NOT NULL)
        AND created_at >= now() - ($2 || ' days')::interval
      ORDER BY created_at DESC LIMIT $3`,
    [userId, String(days), sample]);
  const median = (vals) => {
    const a = vals.map(Number).filter(Number.isFinite).sort((x, y) => x - y);
    return a.length ? a[Math.floor((a.length - 1) / 2)] : null;
  };
  let valueMin = median(rows.map((r) => r.vmin).filter((v) => v != null));
  const valueMax = median(rows.map((r) => r.vmax).filter((v) => v != null));
  // If the observed sides conflict, drop the lower bound rather than hide everything.
  if (valueMin != null && valueMax != null && valueMin > valueMax) valueMin = null;
  return { valueMin, valueMax };
}

const OPEN = `(t.status = 'Open' AND (t.submission_deadline IS NULL OR t.submission_deadline > now()))`;

/**
 * The words of one keyword, as the full-text search sees them. Only alphanumeric
 * tokens survive, so arbitrary user text — "A/C", "R.C.C.", "c++ & steel", "(x" —
 * can never reach the tsquery parser as punctuation and throw a syntax error
 * that would 500 the query. This is the single definition of that rule; both
 * forms below are built from it.
 */
export function keywordTokens(keyword) {
  return (String(keyword).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .slice(0, 6)
    .map((w) => w.slice(0, 60));
}

/**
 * One keyword → a tsquery whose words are prefix-matched and ANDed ("meter" finds
 * "meters"), built in SQL from bound parameters. Exported so the opportunity
 * analytics scope their keyword matching by exactly these rules.
 */
export function keywordQuery(add, keyword) {
  const parts = keywordTokens(keyword);
  if (!parts.length) return null;
  return parts.map((w) => `to_tsquery('simple', quote_literal(${add(w)}::text) || ':*')`).join(' && ');
}

/**
 * The same tsquery as literal text, for passing a tsquery[] to
 * tender_ids_matching() (migration 025). Safe to build here precisely because
 * keywordTokens() has already reduced the keyword to alphanumeric words: there
 * is no quote or backslash left that could change the meaning of the literal.
 */
export function keywordTsQueryText(keyword) {
  const parts = keywordTokens(keyword);
  if (!parts.length) return null;
  return parts.map((w) => `'${w}':*`).join(' & ');
}

/**
 * Narrow a scan to the tenders a keyword match can possibly reach, by primary key.
 *
 * Row-level security stops PostgreSQL using the three tsvector GIN indexes as an
 * index condition, so an inlined `@@` costs a sequential scan of the whole tender
 * table — ~17 s on production. tender_ids_matching() (migration 025) is SECURITY
 * DEFINER, so inside it the indexes are reachable; the caller then filters on `id`,
 * and `=` on bigint IS leakproof. See migration 025 and docs/DEPLOYMENT.md.
 *
 * Takes the tsquery SQL *expressions* the caller already built for its own
 * predicate, rather than re-deriving them, so the id set can never drift from the
 * predicate it narrows. The function ORs each query across all three vectors, so
 * its output is a SUPERSET of any per-field or ANDed predicate built from the same
 * queries — which is why callers add this alongside their existing predicate and
 * never in place of it. Being a superset is also what makes it safe to leave out,
 * so a deploy that runs ahead of its migrations stays correct, just slow.
 *
 * It is only sound where every row the query can return matches at least one of
 * these queries. A predicate that ORs the keyword match with something else
 * (a category, an id column) must NOT be narrowed by it.
 */
export function keywordIdSelect(tsqExpressions) {
  const queries = tsqExpressions.filter(Boolean);
  // The function refuses more than 50 queries. Narrowing is always optional, so
  // decline rather than raise: the caller's own predicate still returns the right
  // rows, just slowly.
  if (!queries.length || queries.length > 50) return null;
  return `SELECT tender_ids_matching(ARRAY[${queries.join(', ')}]::tsquery[])`;
}

/**
 * Narrow by primary key to the union of several id sources. A union because a
 * predicate that ORs two things — a keyword match OR a tender number — is only
 * covered by a filter that admits the rows of both; narrowing by one branch alone
 * would drop the other's rows. Every branch must be represented, which is why the
 * callers that build one treat an uncoverable branch as "do not narrow at all".
 */
export function idInFilter(selects, { column = 't.id' } = {}) {
  const parts = selects.filter(Boolean);
  if (!parts.length) return null;
  return `${column} IN (${parts.join(' UNION ALL ')})`;
}

/** The common case: narrow by a keyword match alone. */
export function keywordIdFilter(tsqExpressions, opts) {
  return idInFilter([keywordIdSelect(tsqExpressions)], opts);
}

/**
 * Which of the index-access helpers the database has (migrations 025 and 028),
 * memoized per process: one round trip on first use, then free. Probed lazily
 * rather than at boot because the Docker entrypoint migrates before the API
 * serves, so the first query is already past it.
 */
let indexHelperProbe = null;
export function indexHelpers(q) {
  indexHelperProbe ??= Promise.resolve()
    .then(() => q.one(
      `SELECT to_regprocedure('public.tender_ids_matching(tsquery[])') IS NOT NULL AS keyword,
              to_regprocedure('public.tender_ids_like(text)')         IS NOT NULL AS id`))
    .then((r) => ({ keyword: r.keyword === true, id: r.id === true }))
    .catch(() => ({ keyword: false, id: false }));
  return indexHelperProbe;
}

export const hasKeywordIndex = (q) => indexHelpers(q).then((h) => h.keyword);

/** Forget the probe. For tests, which build a fresh database per context. */
export function resetKeywordIndexProbe() {
  indexHelperProbe = null;
}

/**
 * Build the WHERE fragments that select "tenders in this user's interest":
 * keyword match (OR across their keywords, across title/description/BOQ), their
 * states, and their preferred value band (undisclosed-value tenders are kept).
 * Also returns `titleHit` — a boolean SQL expression, true when a keyword hits the
 * title — used to rank best-fit first. All placeholders use the passed `add`, so
 * call this once per query with that query's own params array.
 *
 * `keywordIndex` (from hasKeywordIndex) adds the primary-key narrowing described on
 * keywordIdFilter. Sound here because the keyword match is ANDed with everything
 * else, so every row returned matches one of these keywords in one of the three
 * vectors — exactly what the function returns.
 */
export function interestWhere(add, interest, { openOnly = true, keywordIndex = false } = {}) {
  const where = [];
  if (openOnly) where.push(OPEN);
  const kqs = interest.keywords.map((k) => keywordQuery(add, k)).filter(Boolean);
  const titleHit = kqs.length ? `(${kqs.map((e) => `t.title_tsv @@ (${e})`).join(' OR ')})` : 'FALSE';
  if (kqs.length) {
    const any = kqs.flatMap((e) => [`t.title_tsv @@ (${e})`, `t.desc_tsv @@ (${e})`, `t.boq_tsv @@ (${e})`]).join(' OR ');
    if (keywordIndex) {
      const narrowed = keywordIdFilter(kqs.map((e) => `(${e})`));
      if (narrowed) where.push(narrowed);
    }
    where.push(`(${any})`);
  }
  if (interest.stateIds.length) where.push(`t.state_id = ANY(${add(interest.stateIds)}::int[])`);
  if (interest.valueMin != null) where.push(`(t.estimated_value >= ${add(interest.valueMin)} OR t.estimated_value IS NULL)`);
  if (interest.valueMax != null) where.push(`(t.estimated_value <= ${add(interest.valueMax)} OR t.estimated_value IS NULL)`);
  return { where, titleHit };
}
