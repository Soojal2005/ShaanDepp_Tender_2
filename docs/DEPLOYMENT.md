# Deploying to a server

This puts the website, the portal and the API on one server with automatic HTTPS, a PostgreSQL 15 database and daily backups. It assumes a Linux server (Ubuntu 22.04 or later) that you can log in to.

## What you need first

| Item | Notes |
|---|---|
| A server | 2 vCPU, 4 GB RAM, 40 GB disk is comfortable to start. In India (for example Azure Central India, AWS Mumbai) so data stays in the country. |
| Docker and the Compose plugin | `curl -fsSL https://get.docker.com \| sh` |
| The domain's DNS | See [DNS_SPF_DKIM_DMARC.md](DNS_SPF_DKIM_DMARC.md). The A records must already point at the server so HTTPS can be issued. |
| Open ports | 80 and 443 inbound. **Do not** open 5432: the database is not published. |

## 1. Get the code onto the server

```bash
git clone <repository-url> procure-brain && cd procure-brain
```

## 2. Configure

```bash
cp deploy/production.env.example .env
nano .env
```

Fill every value marked `CHANGE`. Generate the two database passwords with `openssl rand -base64 32`. Leave the integrations (`TENDERBOOK_SYNC`, `MAIL_MODE`) off for the first start; turn them on in steps 5 and 6 once their credentials are in.

`.env` holds secrets. It is never committed; restrict it with `chmod 600 .env`.

## 3. Start

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml logs -f api
```

On first start the application creates the database structure (migrations), the master lists (36 states and union territories, departments, categories) and the first administrator from `BOOTSTRAP_ADMIN_*`. It never creates sample accounts in production.

Open `https://<your domain>/`. You should see the company website. Sign in at `/login` with the bootstrap administrator and **change the password** (Profile → Change password).

## 4. Create the first client

Administration → **Organizations → New organization**: choose the plan, enter the client's details and invite their first user. The invitation email is sent through the mailbox once email is live; until then it is written to the outbox (see OPERATIONS.md for how to read it).

## 5. Turn on tender data

1. Get a **new** API key from Metalbook (do not reuse any key that has appeared in an old file or email).
2. In `.env`: `TENDERBOOK_API_KEY=...`, `TENDERBOOK_KEY_VALID_TILL=YYYY-MM-DD`, `TENDERBOOK_SYNC=on`.
3. `docker compose -f docker-compose.prod.yml up -d` (re-reads `.env`).
4. Administration → **Data Feeds → Run now**. Check that tenders arrive and the health panel is green. Use **Back-fill** to load the recent past.

## 6. Turn on email

Follow [AZURE_M365_SETUP.md](AZURE_M365_SETUP.md), then set `MAIL_MODE=live` and restart. Send yourself a test from Alert Profiles before inviting clients.

## Updating to a new version

```bash
git pull
docker compose -f docker-compose.prod.yml up -d --build
```

Migrations run automatically at start and are forward-only. A migration that was already applied is checksummed: the application refuses to start if one has been edited, rather than risk a mismatched database.

The Docker image's entrypoint (`backend/docker-entrypoint.sh`) applies any pending migration — using `MIGRATION_DATABASE_URL`/`DIRECT_URL`, the owner connection, same as `npm run migrate` — **before** the API starts, on every container boot, regardless of `DB_MIGRATE_ON_START`. This is what keeps a managed/Supabase deployment (which runs with `DB_MIGRATE_ON_START=off`, see [the managed database guide](PRISMA_DEPLOYMENT.md)) from ever booting the API against a schema the code doesn't match yet; a migration failure fails the container start instead of silently running stale. For a manual release task outside this image (ECS/Lambda/etc.), still run `node src/db/migrate.js` yourself as described there.

**Release note, subscriptions and payments (migrations 026 and 027).** Additive —
new tables plus three nullable columns on existing ones — and safe to apply while
the old API is running.

Two things need a decision before this goes live, and both default to the safe answer:

1. **Gating is off until you turn it on.** `SUBSCRIPTION_ENFORCEMENT` is unset by
   default, which means the server works out what every person is entitled to and
   logs what it *would* have refused, without refusing anything. Watch the logs,
   check the mapping, then set `SUBSCRIPTION_ENFORCEMENT=on`. Until you do, no
   existing customer can lose access.
   Migration 026 also grandfathers every active person on every active client
   account with all three products for 366 days, marked as such, so even with
   enforcement on from day one nobody is locked out. Shorten or remove those from
   Administration → Client Subscriptions.
2. **Payments start in test mode.** `PAYMENTS_MODE` defaults to `test`, which uses
   a built-in fake gateway: the full flow (order, checkout, verification,
   activation, webhook replay) can be exercised without credentials, and no real
   money can move. When the Razorpay keys arrive, set:

   ```
   PAYMENTS_MODE=live
   RAZORPAY_KEY_ID=...
   RAZORPAY_KEY_SECRET=...
   RAZORPAY_WEBHOOK_SECRET=...
   ```

   The API refuses to start in `live` mode with any of the three missing, rather
   than creating orders no webhook could be verified against.

In the Razorpay dashboard, add the webhook
`https://www.procure-brain.in/api/v1/public/payments/razorpay/webhook` for
`payment.captured`, `payment.failed` and `order.paid`. It is signature-verified
over the raw request body and is deliberately the authority on payment: a
customer whose browser never comes back still gets the subscription they paid for.
Replays are safe — every delivery is recorded under a unique event id first.

**Content Security Policy.** Razorpay Checkout is a hosted script that opens its
own frame, so `script-src`, `frame-src`, `connect-src` and `img-src` now allow
`*.razorpay.com`. That is the only change to an existing security control.

**Release note, keyword search speed (migration 025).** It is additive — one
function, no schema change — and safe to apply while the old API is running.

Keyword queries could not use the three full-text (GIN) indexes on `tenders`:
`@@` is not `LEAKPROOF`, and PostgreSQL will not use a non-leakproof operator as
an index condition on a table with a row-security policy. Measured on the live
database (114,821 tenders): **9.9 ms** with row security bypassed versus
**~17 s** under it, and `idx_scan = 0` on every tsvector index. The migration
tries two remedies and keeps whichever the database allows:

- it marks `ts_match_vq` `LEAKPROOF`, which fixes every keyword query in the
  application at once. This needs **SUPERUSER**; on Supabase the migration role
  has `BYPASSRLS` but not `SUPERUSER`, so expect this step to be skipped there
  (it logs a `NOTICE` and carries on — it can never fail the migration);
- it creates `tender_ids_matching(tsquery[])`, a `SECURITY DEFINER` function
  that resolves the keyword match as its owner, where the indexes are reachable.
  Projects & Pipeline uses it when it is present and falls back to the old
  predicate when it is not, so the order of deploy and migrate does not matter.

After applying, confirm the planner is reaching the indexes. Run the settings
and the `EXPLAIN` **inside one transaction**: `set_config(…, true)` is
transaction-local, so as separate statements they are already gone by the time
the `EXPLAIN` runs and the function raises
`tender_ids_matching requires an authenticated context`.

```sql
BEGIN;
SET LOCAL ROLE app_api_user;
SELECT set_config('app.actor_scope', 'tenant', true),
       set_config('app.current_user_id', '1', true),
       set_config('app.current_org_id', '1', true);
EXPLAIN ANALYZE SELECT count(*) FROM tenders
 WHERE id IN (SELECT tender_ids_matching(ARRAY['''cctv'':*']::tsquery[]));
ROLLBACK;
```

Expect **no `Seq Scan on tenders`** — the plan drives from the function's output
into an `Index Only Scan using tenders_pkey`. You will *not* see
`Bitmap Index Scan on idx_tenders_title_tsv`: those scans happen inside the
`SECURITY DEFINER` function, where `EXPLAIN` cannot see them. If a
`Seq Scan on tenders` does appear, the function's owner lacks `BYPASSRLS` —
check with
`SELECT rolbypassrls FROM pg_roles WHERE rolname = (SELECT proowner::regrole::text FROM pg_proc WHERE proname = 'tender_ids_matching')`.

**Measured on production (Supabase, 114,821 tenders).** The `LEAKPROOF` step was
skipped there, as anticipated — the migration role has `BYPASSRLS` but not
`SUPERUSER`, so `ts_match_vq.proleakproof` is still `false` — and the fallback
function carries the whole gain: **~1.6 s** for the query above, against the
~17 s it took before. The 9.9 ms figure requires `LEAKPROOF` and is only
reachable on a cluster where that step succeeds.

**Release note, document-file key types (migration 029).** Two columns on
`tender_document_files` were declared `bigint` while the keys they reference are
`int`; 029 narrows them to match. PostgreSQL never minded — it compares the two
integer types happily, so nothing had misbehaved — but `prisma db pull` refuses
such a schema, which is why `npm run db:schema` had been failing since migration
021 and `prisma/schema.prisma` had drifted eight migrations behind. These were
the only two mismatches in the schema. Safe to apply while the old API is
running: every value is an id that came from an `int` column so none can be out
of range, the table holds 8 rows in production, and nothing depends on it, so
the rewrite is instantaneous.

**Release note, identifier and keyword search everywhere (migration 028).**
Additive — one function, no schema change — and safe to apply while the old API
is running. It completes the work 025 started, in two parts:

1. **The same defect applies to `ILIKE`.** `~~*` is not `LEAKPROOF` either, so
   the two trigram indexes of migration 022 had also never been used
   (`idx_scan = 0` on both). Pasting a tender number into search, and the Tender
   ID filter, were sequential scans. Measured on production: **12.4 s inline
   against 1.0 s** through the new `tender_ids_like(text)`. The comment in
   `tenderSearch.js` promising "a few milliseconds" described what migration 022
   intended, not what production did.
2. **Search, the dashboard's "for you" blocks and alert matching now use the
   functions too**, where before only Projects & Pipeline did. Measured on
   production, under row security as the application role: keyword **18.3 s →
   0.66 s**, identifier **12.4 s → 0.98 s**, neither with a sequential scan.

Both were checked for equivalence, not just speed: on the live data the new and
old predicates return identical id sets (566 = 566 and 270 = 270, zero symmetric
difference).

The narrowing is applied **alongside** each existing predicate, never instead of
it, because the functions always search all three vectors and so return a
superset of a narrower scope. That also means it is safe to leave out, so the
code probes once per process for both functions and simply runs the old way
where a migration has not been applied — a deploy ahead of its migrations stays
correct, just slow.

Two places deliberately do **not** narrow, because their keyword match is ORed
with something a keyword cannot find: an alert profile that also names
categories (a tender can qualify on its category alone), and a keyword-box term
that doubles as an identifier when migration 028 is absent. Narrowing either
would silently drop real results.

**Release note, access requests (migration 010).** It adds `kind`, `organization_id` and `converted_at` to `enquiries` and a `Converted` status. The new API reads and writes those columns, so apply the migration **before** starting the new API (with `DB_MIGRATE_ON_START=off`, run `npm run migrate` with the owner URL first — or, on an image built after the entrypoint change above, this happens automatically). The migration is additive, so the previous API keeps working while it runs.

## Running without Docker

You can also run the API directly (`node backend/src/server.js`) behind your own reverse proxy: Node 20.19+/22.12+, PostgreSQL 15 or later with a **UTF-8** database, and the website built with `npm run build` (the API serves the `dist` folder). The environment variables are the same as in `deploy/production.env.example`; also set `NODE_ENV=production`, `DATABASE_URL` (the restricted `app_api_user` login) and `MIGRATION_DATABASE_URL` (the database owner). For RDS/Aurora or Supabase PostgreSQL, use the [managed database guide](PRISMA_DEPLOYMENT.md).

## Database notes

- The database must be created with `ENCODING 'UTF8'` (the Docker setup does this). The application checks and refuses to start on anything else, because Hindi text and firm names would be damaged.
- The application connects as `app_api_user`, a role that **cannot bypass row-level security**. Client data separation is enforced inside the database, not only in code. Migrations run as the owner.
- The embedded development database is refused in production.

## Security checklist before going live

- [ ] `.env` is `chmod 600` and not in git.
- [ ] Bootstrap administrator password changed; a second administrator created.
- [ ] Port 5432 is not reachable from outside.
- [ ] Server firewall allows only 22 (ideally restricted to your IP), 80 and 443.
- [ ] A backup has been restored once on a spare machine (OPERATIONS.md).
- [ ] The Microsoft 365 app is restricted to the one mailbox (AZURE_M365_SETUP.md step 4).
- [ ] SPF, DKIM and DMARC pass (DNS_SPF_DKIM_DMARC.md).
- [ ] Automatic OS security updates are on.
