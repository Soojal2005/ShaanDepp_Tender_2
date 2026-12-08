# Bug Report: procure-brain.in

Live end-to-end testing, started 2026-12-07. Severity:
- **High**: a client sees it, or a core feature doesn't work.
- **Medium**: a feature works, but badly or with a gap.
- **Low**: cosmetic, or internal only.

Status values: `Open`, `Confirmed`, `Fixed`, `Won't fix`.

| # | Title | Area | Severity | Status |
|---|---|---|---|---|
| 1 | "Works" tender-type filter matches zero tenders | Alerts / Search / Crawler | High | Confirmed |
| 2 | Dashboard data does not load (very slow / times out) | Dashboard | High | Confirmed |
| 3 | Auto-created alert carries a hidden city filter | Alerts | Medium | Open (needs check) |
| 4 | "road" alert returns street-light goods as top matches | Alerts relevance | Medium | Confirmed |
| 5 | Search and Opportunities pages are slow | Search / Opportunities | Medium | Confirmed |
| 6 | Value band chip shows "₹ ₹" | Alerts UI | Low | Confirmed |
| 7 | Tender Results has almost no data | Results | Medium | Confirmed |
| 8 | Tender counts disagree (34k vs 118k) | Search / Admin | Medium | Open (needs check) |
| 9 | `tender_views` table lacks FORCE row-level security | Database | Low | Confirmed |
| 10 | 5 crawler tests fail because fixture dates are now in the past | Tests | Low | Confirmed |
| 11 | Desk search does not find a case by its own title | Submission Desk | Low | Open (needs check) |
| 12 | Docs are out of date | Docs | Low | Confirmed |
| 13 | Two separate "plan" systems; approved client has no feature subscription | Subscriptions | Medium | By design (decided) |

---

## 1. "Works" tender-type filter matches zero tenders. High, Confirmed.

**Steps to reproduce**
1. Go to Alert Profiles and click New alert profile.
2. Add keyword `road`, state Gujarat, and tender type **Works**. Save.
3. Click Preview.

**Expected:** road works tenders in Gujarat.
**Actual:** "Nothing new matches right now."

**Evidence:**
- Same profile without "Works": **1429** matches.
- "Works" alone, with no other filter: **0** matches.

**Cause:**
- GePNIC detail pages have two fields:
  - "Tender Type" holds Open / Limited / Global.
  - "Tender Category" holds Works / Goods / Services.
- The crawler stores "Tender Type" in `tenders.tender_type`, in `backend/src/services/ingestion/sources/cppp/cppp.js:132`.
- "Tender Category" goes to `category`, at line 134.
- GeM only ever sets Goods or Services.
- So no tender in the database has the type "Works".

**Impact:** every client who picks "Works" gets empty alerts. That is the main audience of contractors for roads, buildings and civil work.

**Fix:**
- Map GePNIC "Tender Category" (Works/Goods/Services) to `tender_type`.
- Keep Open/Limited as a separate field, if it is needed at all.
- Backfill existing rows with a migration.

## 2. Dashboard data does not load. High, Confirmed.

**Steps:** Log in with any account. The dashboard stays empty or spinning.

**Evidence:**
- API `GET /api/v1/dashboard` took **40–60 s**.
- It timed out at 60 s once, for admin.
- New client account (org "test"), 2026-12-07: **`504 Gateway Timeout` after 60 s**. The proxy gives up before the query finishes, so the page never gets data.
- Other pages answer in 0.1–0.6 s.

**Likely cause:** heavy counting queries over the full tenders table on every load. Row-level security blocks the indexes (see the comments in `services/userInterest.js`). Needs profiling.

**Fix direction:** profile the queries in `backend/src/routes/dashboard.js`. Then use the index helper functions, pre-computed counts, or a short cache.

## 3. Auto-created alert carries a hidden city filter. Medium, needs check.

**What happens:**
- At registration, `seedSubscriberProfile` (`backend/src/services/alerts/profiles.js:208`) creates a starter alert with the subscriber's state **and city**.
- The alert form and card have no city field (`src/pages/portal/Alerts.jsx`).
- So the client cannot see the city filter, and cannot remove it.

**Evidence:**
- The new client's "Information Technology & Hardware tenders" alert (IT keywords + Madhya Pradesh) previewed **0**.
- The same keywords + MP, without a city, gave **31** matches.

**To confirm:** delete the auto alert, re-create it with the same keywords and state, and preview it.

**Fix:** do not add the city when seeding, or show and edit the city in the alert form.

## 4. "road" alert returns street-light goods as top matches. Medium, Confirmed.

**Evidence:** keyword `road` + Gujarat. Top matches are "LED Luminaire For Road And Street Lights…" (supply items).

**Cause:** mostly bug #1. With a working "Works" filter, these Goods tenders would be excluded. Ranking also gives full title points for any word match.

**Fix:** fix #1 first, then re-check relevance.

## 5. Search and Opportunities pages are slow. Medium, Confirmed.

**Evidence (API times):**

| Endpoint | Time |
|---|---|
| `/tenders` | 9–35 s |
| `/tenders/facets` | 7–15 s |
| `/opportunities` | 19–29 s |
| Admin ingestion status and coverage | 6–15 s |

Same root area as #2.

## 6. Value band chip shows "₹ ₹". Low, Confirmed.

**Where:** the Alert Profiles card. A band of 10 lakh to 5 crore shows "₹ ₹ 10.00 Lakh – ₹ 5.00 Cr".
**Fix:** remove the duplicated symbol in the chip label (`src/pages/portal/Alerts.jsx`, around line 169).

## 7. Tender Results has almost no data. Medium, Confirmed.

**Evidence:** `GET /results` returns only ~5 records.
**Cause:** the GePNIC Award-of-Contract crawler is not running or not enabled in production.
**Fix:** enable and schedule the `crawl-gepnic-results` job, then check that results arrive.

## 8. Tender counts disagree. Medium, needs check.

**Evidence:**
- Search total: **34,443**.
- Admin coverage "open tenders": **118,679**.

**To check:** whether they use different definitions (deadline passed, status, or the 2,000 search cap), or whether there is a real gap.

## 9. `tender_views` lacks FORCE row-level security. Low, Confirmed.

**Where:** `backend/migrations/020_tender_views.sql:15` uses `ENABLE ROW LEVEL SECURITY` without `FORCE`. Every other table forces RLS.
**Impact:** low, because the app role is not the table owner. `schema.test.js` fails on it.
**Fix:** a new migration with `ALTER TABLE tender_views FORCE ROW LEVEL SECURITY;`.

## 10. Crawler tests fail on old fixture dates. Low, Confirmed.

**Evidence:**
- Test run: 816 total, 807 pass, 6 fail, 3 skip.
- 5 failures are in the bihar, cppp, cpwd and nprocure tests.
- Their fixture deadlines are 15–26 Nov 2026, which has now passed, so the status comes out as "Closed" instead of "Open".

**Fix:** freeze "now" in those tests, or build the dates relative to today.

## 11. Desk search does not find a case by its own title. Low, needs check.

**Where:** `listCases` in `backend/src/services/cases.js`. Text search covers only tender title, client name and tender ref.
**Impact:** an admin searching for the title a client typed may not find the case.
**To check:** whether the case's own title is shown and searched in the Desk UI.

## 12. Docs are out of date. Low, Confirmed.

- README still describes 5 roles. Migration 030 collapsed them to two: `subscriber` and `platform_admin`.
- `docs/HANDOFF.md` lists migrations 001–010. There are now 001–030.
- `docs/SRS.md` says scraping is out of scope, but the crawlers are now the main data source.

## 13. Two separate "plan" systems; an approved client has no feature subscription. Medium, design decision.

**Evidence:** new client approved via Request Access (org "test").
- The admin chose plan **Standard (500/day, 3 logins)** at approval.
- The org plan is set and working: alert preview shows "ceiling of 500", and the sidebar shows "1 of 3 in use".
- `GET /subscriptions` returns `subscriptions[0]`, `entitlements[0]`.
- The client still uses Search, Alerts, Results, Opportunities and Reports.

**How the code works:** there are two independent "plan" systems.
1. **Org plan** (`plans` table, set by the admin at approval or on the Organization page). It controls only the alert ceiling, the login limit and the alert-profile count.
2. **Feature subscription** (`subscription_plans` + `subscriptions`, per user, with an expiry, normally bought via Razorpay or granted by an admin). It controls which screens the client may open: `tenders:web`, `alerts:email`, `results:web`, `analytics:reports` (`backend/src/auth/features.js`).

This split is **intentional**. The header of `backend/migrations/026_subscriptions.sql` says `plans` stays a quota tier with no price or expiry, and `subscription_plans` is a separate product a person buys for a fixed term.

Feature gates only take effect when `SUBSCRIPTION_ENFORCEMENT=on`. Production has it **off**, so every client passes, and refusals are only logged.

**Risk:**
- The day enforcement is switched on, this client and every client approved the same way loses Search, Alerts, Results and Reports.
- That happens even though the admin "gave" them the Standard plan, because approval never creates a feature subscription.

**Decision (2026-12-07): keep as is.** The org plan and the paid subscription are separate products. After approval, the client must buy a subscription to get access. Enforcement is off only for testing.

**Before go-live:**
- Set `SUBSCRIPTION_ENFORCEMENT=on`.
- Tell approved clients they must subscribe.
- Optionally, add a note on the admin approval screen: "Plan sets limits only; the client must subscribe for access."

---

## Verified working (2026-12-07)

**Public site and onboarding**
- Contact enquiry reaches Admin → Enquiries.
- Request access → admin approve → email with password link → client login.

**Client**
- Login works for all 5 demo accounts, with the correct roles.
- Search, tender detail, watchlist add/remove, saved search create/delete.
- Alert profile create/edit/delete and Preview (except #1 and #3).
- "Send me a test" email reaches Gmail.

**Client ↔ Admin**
- Submission Desk: client raises a case → admin sees it, assigns, moves the stage and adds a note → client sees the new stage.
- Documents: client requests a service → admin sets "under review" → client sees the new status.
- Client view hides internal-only case data (financial strategy, margin notes).
- Audit log records admin actions.

**Security**
- Subscriber is blocked (403) from 20 admin endpoints and from staff-only actions on cases, document requests and enquiries.
- A write without a CSRF token is refused.
- Anonymous users get 401.

---

## Proposal check (Synquic Scope of Work, 31 Jul 2026)

**Overall:** about **90% built as proposed.** Three proposal items do not work yet:

| Proposal item | Gap | Bug # | Type |
|---|---|---|---|
| A01 / B03 tender-type filter | "Works" returns zero tenders | #1 | Code bug |
| "Keyword indexing so free-text search stays fast" | Dashboard 504, search 9–24 s | #2, #5 | Performance |
| D Tender Results (rate & tender analysis) | Analysis code exists, but only ~5 result records | #7 | Results crawler not running |

**Deviations accepted by the team (not gaps):**
- Mail via Hostinger SMTP instead of Microsoft 365 Graph.
- Tender data mainly scraped from government portals.
- Online payment via Razorpay.
- Standard plan alert cap of 500/day (proposal said 100).

**Still to test before calling it 100%:**
- Next-morning automatic alert on a real inbox.
- Adding a team member (3-login limit).
- Forgot password.
- Excel export.
- Watchlist reminder email.
- Desk document sharing (shared vs internal).
- Subscription payment (small amount).
- Monday report release.
- Hindi and mobile views.
