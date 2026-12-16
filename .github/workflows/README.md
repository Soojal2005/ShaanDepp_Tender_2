# CI workflows

## `import-aoc-archive.yml` — Bulk historical AOC import

One-off job that loads the public NIC AOC archive (`fireboy21/tenders_aoc`,
CC BY 4.0, ~4.9M records) into the production Supabase DB. Powers the
"Similar past awards" dossier panel and the "Renewal Leads" forecast tab.

### One-time setup (30 seconds, once per repo)

1. **GitHub → Settings → Secrets and variables → Actions → New repository secret**
2. Name: `DATABASE_URL`
3. Value: the Supabase **direct** connection string (port 5432, not the pooler).
   This is the same URL used by the backend's `DATABASE_URL` env — copy it
   verbatim.
4. Save.

### Running the import

1. **GitHub → Actions → Import AOC Archive → Run workflow**
2. Leave the defaults to import everything (~4.9M records, 1-3 hours).
3. Or set `year: 2026` to import just this year's awards (~500k, ~15 min)
   as a sanity check first.
4. Watch the run output. When it finishes, the "Similar past awards" and
   "Renewal Leads" features come alive immediately.

### Safety

- **Idempotent.** Records live under `provider='archive-nic'`, which never
  collides with live-crawled rows. Re-running updates existing records.
- **Runs on GitHub's infrastructure.** Nothing is downloaded to anyone's
  laptop; nothing runs on the PaaS web service. Only GitHub Actions ↔ Supabase.
- **Timeout 5 hours.** The workflow self-terminates if something stalls.
- **Deletes the SQLite file on completion** (cleanup step always runs).

### Not using GitHub Actions on this repo?

The same script works anywhere Node + outbound HTTPS to Supabase are
available (another CI, a Fly Machine, a laptop). Set `DATABASE_URL` and
`ARCHIVE_PATH` in the env and run:

```
npm install pg better-sqlite3
node backend/scripts/import-aoc-archive.mjs
```
