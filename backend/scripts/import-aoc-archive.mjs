#!/usr/bin/env node
/**
 * Bulk-import AOC records from the open NIC e-Procurement SQLite archive.
 *
 * Source: https://huggingface.co/datasets/fireboy21/tenders_aoc
 *         (CC BY 4.0, ~4.9 M AOC records, free, no login)
 *
 * Usage:
 *   # 1. Download aoc_tenders.db (~6.6 GB) from the HuggingFace repo:
 *   #    wget https://huggingface.co/datasets/fireboy21/tenders_aoc/resolve/main/aoc_tenders.db
 *   #    (or via the Google Drive / Mega / R2 mirrors on tender.sarthaksidhant.com/db/procurement)
 *   #
 *   # 2. Run the import:
 *   node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db
 *   #
 *   # Options:
 *   #   --limit N        Import at most N records (for testing)
 *   #   --batch N        Batch size for inserts (default 500)
 *   #   --year N         Only import records from year N
 *   #   --portal TYPE    Only 'central' or 'state' records
 *   #   --dry-run        Parse and validate but don't write to the database
 *
 * The script joins aoc_tenders + aoc_details on internal_id to get the full
 * record (winner name, contract value, completion period) and upserts into
 * historical_awards via the ingestion pipeline's upsertAward.
 *
 * Records are keyed by (provider='archive-nic', source_id=internal_id), so
 * re-running is idempotent and updates existing records.
 */

import { createRequire } from 'module';
import { createDatabase } from '../src/db/index.js';
import { log } from '../src/log.js';

const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const dbPath = args.find((a) => !a.startsWith('--'));
if (!dbPath) {
  console.error('Usage: node scripts/import-aoc-archive.mjs <path-to-aoc_tenders.db> [options]');
  console.error('  Download from: https://huggingface.co/datasets/fireboy21/tenders_aoc');
  process.exit(1);
}

const flag = (name) => args.includes(`--${name}`);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};

const BATCH_SIZE = Number(opt('batch', '500'));
const LIMIT = opt('limit', null) ? Number(opt('limit')) : null;
const YEAR = opt('year', null) ? Number(opt('year')) : null;
const PORTAL = opt('portal', null);
const DRY_RUN = flag('dry-run');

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
  return isNaN(n) || n <= 0 ? null : n;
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
  try {
    return typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
  } catch {
    return {};
  }
}

function mapArchiveRecord(aoc, details) {
  const d = parseDetails(details?.details_json);

  const title = aoc.title || d['Tender Description'] || d['Tender Title'] || '';
  if (!title) return null;

  const winnerName = d['Name of the selected bidder(s)'] || null;
  const contractValue = parseMoney(d['Contract Value']);
  const awardDate = parseNicDate(d['Contract Date'] || aoc.aoc_date);
  const closingDate = parseNicDate(aoc.closing_date);
  const completionDays = parseCompletionDays(d['Date of Completion/Completion Period in Days']);
  const bidderCount = d['Number of bids received'] ? Number(d['Number of bids received']) || null : null;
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
    state: null,
    city: null,
    estimatedValue: null,
    awardedValue: contractValue,
    winnerName: winnerName?.slice(0, 500) || null,
    l1Amount: contractValue,
    l2BidderName: null,
    l2Amount: null,
    rateStatus: winnerName ? 'present' : 'not_published',
    itemName: null,
    unit: null,
    unitRate: null,
    bidderCount,
    qualifiedCount: null,
    awardDate,
    workOrderRef: null,
    sourcePortal: `nic-${aoc.portal_type || 'unknown'}`,
    completionPeriodDays: completionDays,
    sourceDataOrigin: 'archive',
    checksum: null,
    bidders: [],
  };
}

async function run() {
  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    console.error('better-sqlite3 is required. Install it: npm install better-sqlite3');
    process.exit(1);
  }

  console.log(`Opening archive: ${dbPath}`);
  const archive = new Database(dbPath, { readonly: true });

  let where = '1=1';
  if (YEAR) where += ` AND a.year = ${YEAR}`;
  if (PORTAL) where += ` AND a.portal_type = '${PORTAL}'`;
  const limitClause = LIMIT ? ` LIMIT ${LIMIT}` : '';

  const countRow = archive.prepare(`SELECT count(*) AS n FROM aoc_tenders a WHERE ${where}`).get();
  const total = LIMIT ? Math.min(countRow.n, LIMIT) : countRow.n;
  console.log(`Found ${countRow.n} AOC records${YEAR ? ` for year ${YEAR}` : ''}${PORTAL ? ` (${PORTAL})` : ''}${LIMIT ? `, importing first ${LIMIT}` : ''}`);

  if (DRY_RUN) {
    const sample = archive.prepare(
      `SELECT a.*, d.details_json FROM aoc_tenders a LEFT JOIN aoc_details d ON a.internal_id = d.internal_id WHERE ${where} LIMIT 5`
    ).all();
    for (const row of sample) {
      const rec = mapArchiveRecord(row, row);
      console.log(JSON.stringify(rec, null, 2));
    }
    console.log('Dry run complete.');
    archive.close();
    return;
  }

  const db = createDatabase();
  const q = db.system();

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

  const flushBatch = async () => {
    if (!batch.length) return;
    try {
      await q.query('BEGIN');
      for (const rec of batch) {
        const refs = [rec.tenderRef, rec.sourceTenderRef].filter(Boolean);
        const tender = refs.length
          ? await q.maybeOne(
              `SELECT id, estimated_value FROM tenders WHERE tender_no = ANY($1::text[]) OR source_id = ANY($1::text[]) LIMIT 1`,
              [refs]
            )
          : null;

        await q.query(
          `INSERT INTO historical_awards
             (provider, source_id, tender_id, tender_ref, source_tender_ref, tender_title,
              department, department_id, category, category_id, state, state_id, city,
              estimated_value, awarded_value, winner_name, l1_amount, l2_bidder_name, l2_amount, rate_status,
              item_name, unit, unit_rate, bidder_count, qualified_count, award_date, work_order_ref, source_portal,
              completion_period_days, source_data_origin)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
           ON CONFLICT (provider, source_id) DO UPDATE SET
             tender_id = COALESCE(EXCLUDED.tender_id, historical_awards.tender_id),
             tender_ref = EXCLUDED.tender_ref, source_tender_ref = EXCLUDED.source_tender_ref,
             tender_title = EXCLUDED.tender_title, department = EXCLUDED.department,
             category = EXCLUDED.category, state = EXCLUDED.state,
             awarded_value = COALESCE(EXCLUDED.awarded_value, historical_awards.awarded_value),
             winner_name = COALESCE(EXCLUDED.winner_name, historical_awards.winner_name),
             l1_amount = COALESCE(EXCLUDED.l1_amount, historical_awards.l1_amount),
             rate_status = EXCLUDED.rate_status,
             bidder_count = COALESCE(EXCLUDED.bidder_count, historical_awards.bidder_count),
             award_date = COALESCE(EXCLUDED.award_date, historical_awards.award_date),
             source_portal = EXCLUDED.source_portal,
             completion_period_days = COALESCE(EXCLUDED.completion_period_days, historical_awards.completion_period_days),
             source_data_origin = 'archive'`,
          [
            PROVIDER, rec.sourceId, tender?.id ?? null, rec.tenderRef, rec.sourceTenderRef, rec.title,
            rec.department, null, rec.category, null, rec.state, null, rec.city,
            rec.estimatedValue, rec.awardedValue, rec.winnerName, rec.l1Amount,
            rec.l2BidderName, rec.l2Amount, rec.rateStatus, rec.itemName, rec.unit, rec.unitRate,
            rec.bidderCount, rec.qualifiedCount, rec.awardDate, rec.workOrderRef, rec.sourcePortal,
            rec.completionPeriodDays, rec.sourceDataOrigin,
          ]
        );
        imported++;
      }
      await q.query('COMMIT');
    } catch (err) {
      await q.query('ROLLBACK').catch(() => {});
      errors += batch.length;
      log.error('batch import failed', { error: err.message, batchSize: batch.length });
    }
    batch = [];
  };

  for (const row of stmt.iterate()) {
    const rec = mapArchiveRecord(row, row);
    if (!rec) { skipped++; continue; }
    batch.push(rec);
    if (batch.length >= BATCH_SIZE) {
      await flushBatch();
      if ((imported + errors) % 10000 < BATCH_SIZE) {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
        const rate = Math.round(imported / (elapsed || 1));
        const pct = total ? ((imported / total) * 100).toFixed(1) : '?';
        console.log(`  ${imported.toLocaleString()} / ${total.toLocaleString()} (${pct}%) | ${rate}/s | ${elapsed}s elapsed | ${errors} errors`);
      }
    }
  }
  await flushBatch();

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nImport complete in ${elapsed}s:`);
  console.log(`  Imported: ${imported.toLocaleString()}`);
  console.log(`  Skipped (empty title): ${skipped.toLocaleString()}`);
  console.log(`  Errors: ${errors.toLocaleString()}`);

  archive.close();
  await db.end();
}

run().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
