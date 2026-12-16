# AOC Archive Import — operator guide

This script bulk-loads 4.9 M historical Award-of-Contract (AOC) records from the
public `fireboy21/tenders_aoc` dataset into `historical_awards`.

## What this unlocks

Once run, the database carries 2011-2026 NIC e-procurement awards (winner name,
contract value, completion period, bidder count) across central and state
portals. This powers:

- "Similar past awards" on every open tender's dossier (price benchmark, top
  winners, typical bidder count, discount vs. estimate).
- "Upcoming Renewal Leads" tab on the Forecast page — contracts whose
  `award_date + completion_period_days` fall in the next 90 days.
- Historical competitor analysis on the Results page.

Without it, these features show "not enough data".

## Prerequisites

Migration 036 must be applied in production. The script reads it indirectly:
`historical_awards.completion_period_days` and `source_data_origin` must exist.

The import opens many connections and writes in batches, so run it on the
production server (not a laptop) where it can hit the DB directly and finish
overnight. Expect ~1-2 hours end to end.

## One-time setup

```bash
# 1. Install better-sqlite3 if not already there
cd backend
npm install better-sqlite3

# 2. Download the archive (6.6 GB). Choose a mirror:
#    HuggingFace:
wget https://huggingface.co/datasets/fireboy21/tenders_aoc/resolve/main/aoc_tenders.db

#    Or mirror via sarthaksidhant.com (same file):
wget -O aoc_tenders.db "https://mirror.s3.surf/aoc_tenders.db"
```

## Dry-run (recommended first)

Parse and preview 5 records without writing to the DB:

```bash
node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db --dry-run
```

Verify winner names, contract values, award dates and org names look clean.

## Import

```bash
# Full import (~1-2 hours, 4.9 M records)
node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db

# Recent years only (faster, ~1.5M records for 2024-2026)
node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db --year 2026
node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db --year 2025
node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db --year 2024

# Central portals only
node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db --portal central

# Quick sanity check with 1000 records
node scripts/import-aoc-archive.mjs /path/to/aoc_tenders.db --limit 1000
```

## Idempotency

Records are keyed by `(provider='archive-nic', source_id=internal_id)`, so
re-running the full import does not create duplicates — existing records are
updated with any new fields. Safe to interrupt and resume.

If a crawled record for the same tender already exists (from the live
`crawl-gepnic-results` job, `provider='cppp'` or `'etenders'`), it is NOT
overwritten. Archive records live under their own provider id and never
collide with live records.

## Verification

After import, check the counts:

```sql
SELECT source_data_origin, COUNT(*) FROM historical_awards GROUP BY 1;
-- expect: archive ~4,900,000, crawler ~0-few
```

Then open the Forecast page and switch to "Renewal Leads" — leads should
appear within seconds.
