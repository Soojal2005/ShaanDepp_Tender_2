#!/usr/bin/env node
/**
 * Bulk-import AOC records from the open NIC e-Procurement SQLite archive.
 *
 * Source: https://huggingface.co/datasets/fireboy21/tenders_aoc
 *         (CC BY 4.0, ~4.9 M AOC records, free, no login)
 *
 * This script is self-contained: `pg` + `better-sqlite3` only (no project
 * imports), so it runs in a CI runner with just `npm install pg better-sqlite3`.
 * Intended to be driven by .github/workflows/import-aoc-archive.yml, not
 * executed locally or on the PaaS.
 *
 * Reads DATABASE_URL from the environment (Supabase connection string, from
 * GitHub Secrets in CI). Downloads the SQLite dump itself (wget happens in
 * the workflow; this script only needs the path).
 *
 * Env:
 *   DATABASE_URL     required — Supabase/Postgres connection string
 *   ARCHIVE_PATH     required — path to aoc_tenders.db on disk
 *   ARCHIVE_YEAR     optional — only import records with aoc_tenders.year = N
 *   ARCHIVE_PORTAL   optional — 'central' or 'state'
 *   ARCHIVE_LIMIT    optional — stop after N records (sanity check)
 *   ARCHIVE_BATCH    optional — upsert batch size (default 500)
 *   ARCHIVE_DRY_RUN  optional — 'true' to parse only, no DB writes
 */

import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const DATABASE_URL = process.env.DATABASE_URL;
const ARCHIVE_PATH = process.env.ARCHIVE_PATH;
const YEAR = process.env.ARCHIVE_YEAR ? Number(process.env.ARCHIVE_YEAR) : null;
const PORTAL = process.env.ARCHIVE_PORTAL || null;
const LIMIT = process.env.ARCHIVE_LIMIT ? Number(process.env.ARCHIVE_LIMIT) : null;
const BATCH_SIZE = Number(process.env.ARCHIVE_BATCH || '500');
const DRY_RUN = process.env.ARCHIVE_DRY_RUN === 'true';

if (!DATABASE_URL) { console.error('FATAL: DATABASE_URL not set'); process.exit(1); }
if (!ARCHIVE_PATH) { console.error('FATAL: ARCHIVE_PATH not set'); process.exit(1); }

const PROVIDER = 'archive-nic';
const IST_MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function parseNicDate(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{1,2})-(\w{3})-(\d{4})/);
  if (!m) return null;
  const month = IST_MONTHS[m[2]];
  if (month === undefined) return null;
  const d = new Date(Date.UTC(Number(m[3]), month, Number(m[1])));
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function parseMoney(s) {
  if (!s || typeof s !== 'string') return null;
  const cleaned = s.replace(/[₹,\s]/g, '').replace(/^Rs\.?/i, '');
  const n = Number(cleaned);
  // awarded_value is numeric(18,2) CHECK (> 0). Anything that rounds to 0.00 at
  // scale 2 (i.e. < 0.005) would pass "n > 0" here but fail the CHECK. Also
  // cap at 10^16 to stay inside numeric(18,2)'s precision (18 digits, 2 fractional).
  if (isNaN(n) || n < 0.005 || n >= 1e16) return null;
  return Math.round(n * 100) / 100;
}

function parseCompletionDays(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/(\d+)\s*days?/i);
  if (m) return Number(m[1]) > 0 ? Number(m[1]) : null;
  const n = Number(s.replace(/\D/g, ''));
  return n > 0 && n < 36500 ? n : null;
}

function parseDetails(jsonStr) {
  if (!jsonStr) return {};
  try { return typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr; }
  catch { return {}; }
}

function mapArchiveRecord(aoc) {
  const d = parseDetails(aoc.details_json);
  const title = aoc.title || d['Tender Description'] || d['Tender Title'] || '';
  if (!title) return null;

  const winnerName = d['Name of the selected bidder(s)'] || null;
  const contractValue = parseMoney(d['Contract Value']);
  const awardDate = parseNicDate(d['Contract Date'] || aoc.aoc_date);
  const completionDays = parseCompletionDays(d['Date of Completion/Completion Period in Days']);
  const bidderCount = d['Number of bids received'] ? (Number(d['Number of bids received']) || null) : null;
  const orgName = d['Organisation Name'] || aoc.org_name || null;
  const refNo = d['Tender Ref. No.'] || aoc.ref_no || null;
  const tenderType = d['Tender Type'] || null;

  return {
    sourceId: aoc.internal_id,
    tenderRef: refNo,
    sourceTenderRef: aoc.tender_id || null,
    title: title.slice(0, 1000),
    department: orgName,
    category: tenderType,
    awardedValue: contractValue,
    winnerName: winnerName?.slice(0, 500) || null,
    l1Amount: contractValue,
    rateStatus: winnerName ? 'present' : 'not_published',
    bidderCount,
    awardDate,
    sourcePortal: `nic-${aoc.portal_type || 'unknown'}`,
    completionPeriodDays: completionDays,
  };
}

async function run() {
  let Database, pg;
  try {
    Database = require('better-sqlite3');
    pg = require('pg');
  } catch (e) {
    console.error(`FATAL: missing deps (${e.message}). Install: npm install pg better-sqlite3`);
    process.exit(1);
  }

  console.log(`Opening archive: ${ARCHIVE_PATH}`);
  const archive = new Database(ARCHIVE_PATH, { readonly: true });

  let where = '1=1';
  if (YEAR) where += ` AND a.year = ${YEAR}`;
  if (PORTAL) where += ` AND a.portal_type = '${String(PORTAL).replace(/'/g, "''")}'`;
  const limitClause = LIMIT ? ` LIMIT ${LIMIT}` : '';

  const countRow = archive.prepare(`SELECT count(*) AS n FROM aoc_tenders a WHERE ${where}`).get();
  const total = LIMIT ? Math.min(countRow.n, LIMIT) : countRow.n;
  console.log(`Archive has ${countRow.n.toLocaleString()} AOC records${YEAR ? ` for year ${YEAR}` : ''}${PORTAL ? ` (${PORTAL})` : ''}${LIMIT ? `, importing first ${LIMIT.toLocaleString()}` : ''}.`);

  if (DRY_RUN) {
    const sample = archive.prepare(
      `SELECT a.*, d.details_json FROM aoc_tenders a LEFT JOIN aoc_details d ON a.internal_id = d.internal_id WHERE ${where} LIMIT 5`
    ).all();
    console.log('--- DRY RUN SAMPLE ---');
    for (const row of sample) console.log(JSON.stringify(mapArchiveRecord(row), null, 2));
    archive.close();
    return;
  }

  const pool = new pg.Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 4,
  });

  // The SQL below talks directly to historical_awards. provider='archive-nic'
  // keeps it in its own namespace, so re-imports update and never collide with
  // live-crawled rows (provider='cppp', 'etenders', 'powergrid', …).
  // Bulk upsert in one round-trip per batch. UNNEST turns N parallel arrays
  // into a row-set the INSERT can SELECT from, so the driver sends one query
  // with 16 arrays instead of N queries with 16 scalars each. Over Supabase's
  // pooler this is 50-100x faster than per-row execute.
  const bulkUpsertSql = `
    INSERT INTO historical_awards AS h
      (provider, source_id, tender_ref, source_tender_ref, tender_title,
       department, category,
       awarded_value, winner_name, l1_amount, rate_status,
       bidder_count, award_date, source_portal,
       completion_period_days, source_data_origin)
    SELECT * FROM UNNEST(
      $1::text[],        $2::text[],       $3::text[],      $4::text[],  $5::text[],
      $6::text[],        $7::text[],
      $8::numeric[],     $9::text[],      $10::numeric[],  $11::text[],
     $12::int[],        $13::date[],      $14::text[],
     $15::int[],        $16::text[]
    )
    ON CONFLICT (provider, source_id) DO UPDATE SET
      tender_ref            = EXCLUDED.tender_ref,
      tender_title          = EXCLUDED.tender_title,
      department            = COALESCE(EXCLUDED.department, h.department),
      category              = COALESCE(EXCLUDED.category, h.category),
      awarded_value         = COALESCE(EXCLUDED.awarded_value, h.awarded_value),
      winner_name           = COALESCE(EXCLUDED.winner_name, h.winner_name),
      l1_amount             = COALESCE(EXCLUDED.l1_amount, h.l1_amount),
      rate_status           = EXCLUDED.rate_status,
      bidder_count          = COALESCE(EXCLUDED.bidder_count, h.bidder_count),
      award_date            = COALESCE(EXCLUDED.award_date, h.award_date),
      source_portal         = EXCLUDED.source_portal,
      completion_period_days= COALESCE(EXCLUDED.completion_period_days, h.completion_period_days),
      source_data_origin    = 'archive'`;

  const SOURCE_DATA_ORIGIN = 'archive';
  function toColumnArrays(rows) {
    const providers = [], sourceIds = [], tenderRefs = [], sourceTenderRefs = [], titles = [];
    const departments = [], categories = [];
    const awardedValues = [], winnerNames = [], l1Amounts = [], rateStatuses = [];
    const bidderCounts = [], awardDates = [], sourcePortals = [];
    const completionDays = [], origins = [];
    for (const rec of rows) {
      providers.push(PROVIDER);
      sourceIds.push(rec.sourceId);
      tenderRefs.push(rec.tenderRef);
      sourceTenderRefs.push(rec.sourceTenderRef);
      titles.push(rec.title);
      departments.push(rec.department);
      categories.push(rec.category);
      awardedValues.push(rec.awardedValue);
      winnerNames.push(rec.winnerName);
      l1Amounts.push(rec.l1Amount);
      rateStatuses.push(rec.rateStatus);
      bidderCounts.push(rec.bidderCount);
      awardDates.push(rec.awardDate);
      sourcePortals.push(rec.sourcePortal);
      completionDays.push(rec.completionPeriodDays);
      origins.push(SOURCE_DATA_ORIGIN);
    }
    return [providers, sourceIds, tenderRefs, sourceTenderRefs, titles,
      departments, categories,
      awardedValues, winnerNames, l1Amounts, rateStatuses,
      bidderCounts, awardDates, sourcePortals,
      completionDays, origins];
  }

  // Single-row fallback used when a bulk batch fails. Kept separate so the
  // error path cannot corrupt the bulk SQL's parameter layout.
  const singleUpsertSql = `
    INSERT INTO historical_awards
      (provider, source_id, tender_ref, source_tender_ref, tender_title,
       department, category,
       awarded_value, winner_name, l1_amount, rate_status,
       bidder_count, award_date, source_portal,
       completion_period_days, source_data_origin)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'archive')
    ON CONFLICT (provider, source_id) DO UPDATE SET
      tender_ref = EXCLUDED.tender_ref,
      tender_title = EXCLUDED.tender_title,
      department = COALESCE(EXCLUDED.department, historical_awards.department),
      category = COALESCE(EXCLUDED.category, historical_awards.category),
      awarded_value = COALESCE(EXCLUDED.awarded_value, historical_awards.awarded_value),
      winner_name = COALESCE(EXCLUDED.winner_name, historical_awards.winner_name),
      l1_amount = COALESCE(EXCLUDED.l1_amount, historical_awards.l1_amount),
      rate_status = EXCLUDED.rate_status,
      bidder_count = COALESCE(EXCLUDED.bidder_count, historical_awards.bidder_count),
      award_date = COALESCE(EXCLUDED.award_date, historical_awards.award_date),
      source_portal = EXCLUDED.source_portal,
      completion_period_days = COALESCE(EXCLUDED.completion_period_days, historical_awards.completion_period_days),
      source_data_origin = 'archive'`;

  const stmt = archive.prepare(
    `SELECT a.*, d.details_json
       FROM aoc_tenders a
       LEFT JOIN aoc_details d ON a.internal_id = d.internal_id
      WHERE ${where}
      ORDER BY a.year DESC, a.internal_id
      ${limitClause}`
  );

  let imported = 0;
  let skipped = 0;
  let errors = 0;
  let batch = [];
  const startTime = Date.now();
  const client = await pool.connect();

  // Per-row fallback: if the bulk statement fails (usually one bad row like a
  // CHECK violation), we still want to save the other 499. Each row goes in
  // its own small transaction so one bad row only costs one row, not 500.
  // SET LOCAL has to be re-issued per transaction because Supabase's pooler
  // can land each BEGIN on a different backend.
  const retryRowByRow = async (rows) => {
    for (const rec of rows) {
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL app.actor_scope = 'system'`);
        await client.query(singleUpsertSql, [
          PROVIDER, rec.sourceId, rec.tenderRef, rec.sourceTenderRef, rec.title,
          rec.department, rec.category,
          rec.awardedValue, rec.winnerName, rec.l1Amount, rec.rateStatus,
          rec.bidderCount, rec.awardDate, rec.sourcePortal,
          rec.completionPeriodDays,
        ]);
        await client.query('COMMIT');
        imported++;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        errors++;
        if (errors <= 20 || errors % 1000 === 0) {
          console.error(`  row failed (source_id=${rec.sourceId}): ${err.message}`);
        }
      }
    }
  };

  const flushBatch = async () => {
    if (!batch.length) return;
    const current = batch;
    batch = [];
    try {
      await client.query('BEGIN');
      // SET LOCAL binds to this transaction. We do it inside BEGIN because
      // Supabase's connection string can be a transaction-mode pooler, where
      // SET SESSION does NOT persist across BEGIN boundaries (each transaction
      // can land on a different backend). Inside one transaction the backend
      // is pinned, so SET LOCAL reliably satisfies the RLS WITH CHECK clause.
      await client.query(`SET LOCAL app.actor_scope = 'system'`);
      await client.query(bulkUpsertSql, toColumnArrays(current));
      await client.query('COMMIT');
      imported += current.length;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`bulk batch failed (${current.length} rows): ${err.message} — falling back to per-row`);
      await retryRowByRow(current);
    }
  };

  let rowCount = 0;
  for (const row of stmt.iterate()) {
    rowCount++;
    const rec = mapArchiveRecord(row);
    if (!rec) { skipped++; continue; }
    batch.push(rec);
    if (batch.length >= BATCH_SIZE) {
      await flushBatch();
      if (imported % 10_000 < BATCH_SIZE) {
        const elapsed = Math.max(1, Math.round((Date.now() - startTime) / 1000));
        const rate = Math.round(imported / elapsed);
        const pct = total ? ((imported / total) * 100).toFixed(1) : '?';
        console.log(`  ${imported.toLocaleString()} / ${total.toLocaleString()} (${pct}%) | ${rate}/s | ${elapsed}s elapsed | ${errors} errors`);
      }
    }
  }
  await flushBatch();
  client.release();
  await pool.end();

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nImport complete in ${elapsed}s:`);
  console.log(`  Scanned:  ${rowCount.toLocaleString()}`);
  console.log(`  Imported: ${imported.toLocaleString()}`);
  console.log(`  Skipped:  ${skipped.toLocaleString()} (empty title)`);
  console.log(`  Errors:   ${errors.toLocaleString()}`);

  archive.close();
  if (errors > imported * 0.05) {
    console.error('ERROR RATE above 5% — investigate before re-running');
    process.exit(2);
  }
}

run().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
