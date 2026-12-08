# Crawler Coverage — Implementation Plan

**Created:** 21 November 2026
**Companion to:** [`PORTAL_COVERAGE_RESEARCH.md`](PORTAL_COVERAGE_RESEARCH.md) (the full directory-vs-crawler analysis)
**Goal:** Cover **every publicly accessible portal** in the SHAN-DEEP NCB directory, and **capture every field the frontend displays** that is available without a login/DSC — while never crawling anything blocked by robots.txt, Terms of Use, login, DSC or captcha.

This is a living plan. Phase A is **implemented in this session**; Phases B–C are scoped for execution.

---

## ⚠️ Status update — 8 Dec 2026: NIC GePNIC migrated to a captcha-gated SPA

Live verification (Playwright, against central `eprocure.gov.in`/`etenders.gov.in` + the Kerala/UP/Tamil Nadu/West Bengal state portals) found the NIC **GePNIC** family has moved from the legacy "Tapestry" servlet to **NextGen GePNIC** — an Angular SPA served under `/nggepnic` with a JSON backend (`nggepnic_home_service`). The old `?page=…&service=page` deep links now return a ~2.5 KB "eTender System" exception shell, and **both the public "Tenders by Closing Date" listing and the "Results of Tenders" (AOC) view are now captcha-gated searches** — clicking *Search* is blocked client-side until a verification code is entered. There is no captcha-free listing left.

Consequences:
- The **GePNIC browser sweep (`crawl-gepnic`) and the AOC/results crawler (`crawl-gepnic-results`) can no longer read these portals** — reading them now requires solving a captcha, which the guardrails forbid. The crawler was updated to **detect NextGen and report it honestly** (`health.aoc.nextgen` / `captcha`, and a clear `tenders()` error) instead of failing silently.
- The **bespoke adapters** (ISRO, HPCL, BPCL, nProcure, Bihar, Vupadhi, POWERGRID, CPWD) and **GeM** run their own non-GePNIC flows and are **unaffected** — they keep working.
- The NIC **MIS-reports portal** (`gepnicreports.gov.in`) was evaluated as an alternative source and **ruled out**: it is unreachable (TCP 443/80 time out) from the production box and two other networks — restricted to gov/NICNET.

**Decision (8 Dec 2026):** treat the full GePNIC scrape as **retired**; rely on the unaffected adapters + GeM and on the **Tenderbook vendor feed** for results — its API key expired 2026-10-25 and must be renewed to re-enable `TENDERBOOK_SYNC`. Restoring comprehensive GePNIC results/awards would require a human-in-the-loop captcha relay (`GEPNIC_SESSION_ENABLED`, `services/gepnic/relay.js`).

Phases A–C below predate this migration; read them with this banner in mind.

---

## Guardrails (apply to all phases)
- **Public data only.** No login/DSC/captcha circumvention, no robots.txt violation, no scraping of competitor aggregators. (GeM: crawled since 26 Nov 2026 by a business decision — see [GeM](#gem--crawled-by-business-decision-26-nov-2026) below.)
- **Data honesty.** A figure the source did not publish stays `NULL` and shows as "Not Disclosed by Department" — never zero, never estimated. (See the placeholder note in §4.)
- **Shared production DB.** The backend points at the production Supabase project, and crawling writes to it. Enabling `CRAWLER_ENABLED` is an operational decision — first runs should target one portal via `run({ only: '<id>' })` to sanity-check before full enablement.

---

## Phase A — Accessible GePNIC portals + full field capture  ✅ DONE (this session)

| Change | File | Status |
|---|---|---|
| Add **PMGSY** (rural roads) `pmgsytenders.gov.in` | [portals.js](../backend/src/services/ingestion/sources/cppp/portals.js) | ✅ enabled (GePNIC, verified) |
| Add **BEML** `eprocurebeml.nic.in` → completes 12/12 PSU set | portals.js | ✅ enabled (GePNIC, verified) |
| Add **DNH** `dnhtenders.gov.in` (2nd endpoint of the merged UT) | portals.js | ✅ enabled (GePNIC, verified) |
| Register **ISRO, CPWD, BPCL, POWERGRID** as tracked targets | portals.js | ✅ disabled stubs + notes (adapters pending — Phase B) |
| **Detail-capture ON by default** (`CRAWLER_FETCH_DETAILS`) so every new GePNIC tender's public detail page is read for estimated value / EMD / fee / category / tender type / source link | [config.js](../backend/src/config.js) | ✅ default flipped `off → on` |

**Result:** enabled portals **47 → 50**; the crawler now fills all *public* money/category/type fields, not just the listing columns. Registry is self-validating (shape + uniqueness test in `crawler.cppp.test.js`).

> Detail-capture only flows to GePNIC portals — the custom adapters (nProcure/Bihar/Vupadhi) ignore the extra options, so the default flip is safe for them.

---

## Phase B — Bespoke adapters for the accessible NON-GePNIC portals

Each target was **investigated against the live site on 21 Nov 2026** (raw-HTML probe) to see whether it serves a public, server-rendered listing (buildable + testable here with cheerio) or hides its data behind JS/SAP/encrypted-login walls (which need a live headless-browser dev loop with devtools on the site's own XHR endpoints — not finishable in this environment without risking a broken adapter against production).

| # | Target | URL used | What the live probe found | Outcome |
|---|---|---|---|---|
| **B2** | **ISRO / Dept. of Space** | `eproc.isro.gov.in` | Public server-rendered table, ~96 tenders, one page, no login on the list (captcha is on vendor-login only) | ✅ **BUILT** — `sources/isro/isro.js`, enabled, `test/crawler.isro.test.js` (4 pass) |
| **B5** | **POWERGRID** | `apps.powergrid.in/pgciltenders` | The SAP portal (`etender.powergrid.in`) is login-walled, **but** the public "Published Tenders" index is a plain server-rendered ASP.NET page (`?dt=onemonth` ≈ 188 rows, `data-order` dates, per-tender GUIDs, no login) | ✅ **BUILT** — `sources/powergrid/powergrid.js`, enabled, `test/crawler.powergrid.test.js` (4 pass). Parser verified against the real 188-row page |
| **B6** | **HPCL** | `etender.hpcl.co.in` | The eProc login page also carries a public, server-rendered **"Public Tenders"** table (ref / title / due date, full NIT description in the row's `onclick`), no login | ✅ **BUILT** — `sources/hpcl/hpcl.js`, enabled, `test/crawler.hpcl.test.js` (3 pass). Parser verified against the real 41-row page |
| **B4** | **BPCL** | `bpcltenders.eproc.in` | The bidding SPA (bpcleproc.in) hides its list behind an encrypted search, but abcProcure's **public dashboard** (`/Product/publicDash`) is server-rendered and login-free | ✅ **BUILT** — `sources/bpcl/bpcl.js`, enabled, `test/crawler.bpcl.test.js` (3 pass). Shows the current live tenders (a subset; full archive = future enhancement) |
| **B3** | **CPWD** | `etender.cpwd.gov.in` | The login-looking entry hides a PUBLIC **"All Tenders" DataTable** (newest-first, server-side ~160k rows). A browser-driven adapter opens it and walks the first pages. **CPWD publishes value + EMD** | ✅ **BUILT** — `sources/cpwd/cpwd.js` (Playwright-driven, like nProcure), enabled, `test/crawler.cpwd.test.js` (3 pass). **Verified live end-to-end**: 30 tenders / 3 pages / 13s, value on 28/30 |
| B1 | **CPPP ePublishing** | `eprocure.gov.in/epublish/app` | Server-rendered (GePNIC-family) but its unique value is **award/result** notices → the Results pipeline, not open-tender discovery (which CPPP already covers) | ⏳ Deferred — separate Results-ingestion feature |
| B7 | **Vupadhi full listing** (TG + AP) | existing adapter | Full list behind jCryption (homepage subset works today) | ⏳ Deferred — needs live jCryption iteration |

**Net Phase-B result: ALL 5 buyer/department portals are BUILT, wired and unit-tested (ISRO, POWERGRID, HPCL, BPCL, CPWD).** Three (ISRO, POWERGRID, HPCL) are plain `fetch`+cheerio once the right public endpoint was found; **BPCL** reads abcProcure's public dashboard (also `fetch`+cheerio); **CPWD** needed a Playwright-driven adapter (its public list is a JS-rendered NIC-TMS DataTable) and was verified live end-to-end. Playwright (already a crawler dependency, used by nProcure/Bihar/Vupadhi) did the reverse-engineering headlessly — no personal browser needed. **Only ePublish (award/Results data) and the Vupadhi full-list remain**, and both are separate feature tracks, not blocked portals.

**Adapter contract (for the deferred ones, same seam ISRO used):** implement `createXClient({baseUrl,state}) → { tenders({page}) }` returning `{content,totalElements,totalPages,page}` of dtos; register it in `makeCrawlerClient` (definitions.js) by `portal.adapter`; flip the portal's registry entry to `enabled:true` with its `adapter` id; reuse `normalizeCpppTender`; add `crawler.<name>.test.js` with a real-HTML fixture.

---

## Phase C — Field completeness & its public ceiling

**Frontend shows:** estimated value, EMD (+status), tender fee, publish/pre-bid/deadline/opening dates, department, category, tender type, status, documents, eligibility / payment / delivery / penalty terms, BOQ.

| Field group | Source | Status |
|---|---|---|
| Dates, department, title, type | Listing row | ✅ captured |
| Estimated value, EMD, fee, category, source link | **Public detail page** | ✅ now captured (Phase A detail-capture on) |
| Money fields still NULL after detail | NIT PDF text | 🟡 `ENRICH_*` pipeline exists (off). **Works only where the PDF is public** — GePNIC NIT PDFs are login/DSC-gated, so enrichment helps mainly non-GePNIC adapters. Pilot per-provider. |
| **Documents (NIT/BOQ files)** | Portal download | ⚠️ GePNIC: **public but CAPTCHA-gated** (re-tested 27 Nov 2026 — no login, no DSC). We list name/kind/size and point the user at the portal; we do not solve the CAPTCHA. |
| **Eligibility / payment / delivery / penalty / BOQ** | Inside the NIT PDF only | ⛔ GePNIC: unreachable publicly (PDF gated). Shows "Not Disclosed by Department". |

**This is the honest ceiling:** for the GePNIC network we deliver complete *discovery + qualification metadata*, but the bid-document files sit behind a CAPTCHA. They are free — any visitor can take them without an account — so the boundary is ours by policy (we do not solve CAPTCHAs), not the department's by restriction. We therefore list every document and send the user to the portal to collect it.

**Placeholder accuracy (follow-up decision):** the label "Not Disclosed **by Department**" asserts the department withheld it. After Phase A, most blanks that were really *capture gaps* are filled, so the remaining blanks are far more likely to be genuine non-disclosure — making the label truthful. Optional: for the still-unfetchable (gated) cases, a neutral "Rate not published" avoids over-attributing to the department. **No user-facing copy changed without sign-off.**

---

## Never crawl (blocked — documented, not attempted)

| Target | Reason | Class |
|---|---|---|
| **IREPS** (Railways) | `robots.txt: Disallow: /` | Legal (robots) |
| **Maharashtra** `mahatenders.gov.in` | `robots.txt: Disallow: /` | Legal (robots) |
| **Karnataka KPPP** | Keycloak login on listing | Technical (auth) |
| **Chhattisgarh** `eproc.cgstate.gov.in` | Text captcha on listing | Technical (captcha) |
| GePNIC document files / terms / BOQ | Login + DSC gated | Technical (auth) |

**Compliant path for the blocked buyers:** their notices often also appear on CPPP/eTenders (crawled) or on GeM. For Railways/Maharashtra/Karnataka common-goods tenders an **official data partnership** remains the strategic answer — a business decision, not an engineering one.

### GeM — crawled by business decision (26 Nov 2026)

This table used to list GeM as "Never crawl — ToS prohibits automated extraction; anti-bot/JS-rendered". Re-checked on 26 Nov 2026 before building the adapter:

- **robots.txt allows it.** `bidplus.gem.gov.in/robots.txt` disallows only `/resources/` and three bank-guarantee endpoints; the crawler fetches none of them.
- **No anti-bot barrier on the listing.** `/all-bids` is a server-rendered page that gives every visitor a session cookie + CSRF token; it loads bids with a plain JSON POST to `/all-bids-data`. The crawler sends exactly that request under its honest User-Agent (`ShanDeepTenderCrawler/1.0 (+https://procure-brain.in; respectful crawler)`) — no login, captcha, stealth or fingerprint tricks. Bid PDFs (`/showbidDocument/{id}`) are public.
- **Terms of Use: not settled.** The public pages that could be read contain no clause on automated access; GeM's General T&C pages redirect and could not be read. GeM's T&C bind registered buyers/sellers; whether they cover reading the public listing is a legal question.
- **Decision:** the product owner chose to crawl GeM, accepting the terms risk (and ~165 MB for the first full sweep, ~9 MB/day after while `PRUNE_EXPIRED_ENABLED` is off). `GEM_ENABLED=off` stops it without a code change.

Adapter: `sources/gem/` · job `crawl-gem` (own schedule, every 30 min) · ~44k live bids, Reverse Auctions skipped · polite pacing (1 request/s, ≤300 requests/run) · details in the module header of `sources/gem/gem.js`.

---

## Master status checklist (every directory portal)

Legend: ✅ live · 🟢 added this session · ⏳ Phase B · 🟡 via gateway · ⛔ blocked

- **National:** CPPP ✅ · eTenders ✅ · Defence ✅ · ePublish ⏳(B1) · GeM 🟢(adapter, own job; EMD + value from bid PDFs) · IREPS ⛔
- **Specialised:** PMGSY 🟢 · ISRO 🟢(adapter) · CPWD 🟢(adapter, value+EMD) · DAE/DRDO/NHAI/AAI 🟡(via CPPP/eTenders)
- **States (28):** 25 ✅ · Maharashtra ⛔ · Karnataka ⛔ · Chhattisgarh ⛔ · (Gujarat/Bihar/Telangana/AP via custom adapters ✅, Telangana+AP full-list ⏳ B7)
- **UTs (8):** 8 ✅ · DNH 2nd endpoint 🟢
- **PSUs (12):** 11 ✅ · BEML 🟢  → **12/12**
- **Energy:** ONGC/NHPC/GAIL 🟡(via gateways) · POWERGRID 🟢(adapter) · HPCL 🟢(adapter) · BPCL 🟢(adapter)
- **Institutional (AIIMS/ICMR/ESIC/ICAR/CSIR/NICSI):** 🟡 via CPPP/eTenders
- **Banks (12 PSBs + RBI):** deferred (own CMS, low volume — build only on client demand)

---

## Operational runbook (when ready to go live)
1. Apply any pending migrations to Supabase (migrations are **not** auto-applied).
2. Set `CRAWLER_ENABLED=on`. Detail-capture is already on (Phase A).
3. First run: `crawl-gepnic` with `{ only: 'pmgsy' }` (then `beml`, `dnh`) to confirm new portals parse before a full sweep.
4. Monitor ingestion health logs; `CRAWLER_MAX_DETAILS` (default 60) caps detail fetches per portal per run.
5. Optionally pilot `ENRICH_ENABLED` against a non-GePNIC provider that exposes public PDFs.

---

## Money-field coverage — measured, 27 November 2026

Everything below is measured against the production database or verified against
the live portal, not inferred. Counts are **open** tenders.

### Where the money actually stands

| Source | Open | Value | EMD | Verdict |
|---|---|---|---|---|
| **GeM** | 43,332 | 447 (1%) | 1,187 (3%) | Bid PDF is public and carries EMD reliably. The enrichment sweep is the fix; it fills over a few days once deployed. Estimated value is genuinely absent on many bids — GeM's own PDF calls the figure "for guidance only". |
| GePNIC (all portals) | 46,221 | 32,657 | high | 88% have had their detail page read. Of those, 80% carry a value; the other 20% were read and published none — genuine non-disclosure. |
| GePNIC not yet detailed | 5,344 | — | — | No money at all because the detail page was never opened. Throughput-bound on `CRAWLER_MAX_DETAILS`, **not** on the listing walk (which already runs to `CRAWLER_MAX_PAGES`=100). 77% sit on two portals: Uttar Pradesh 2,621, Kerala 1,501. Cap raised 60 → 120. |
| **CPWD** | 648 | 627 (97%) | 601 | Working; the listing itself publishes both. |
| **POWERGRID** | 160 | 0 → fixed | 0 → fixed | Its per-tender detail page (`view-published-tender-details.aspx?tid=`) **is public** and publishes Tender Value, Tender EMD, Tender Fee, Pre Qualification Criteria, product category, tender type, form of contract and the pre-bid/opening dates. We were building that URL and never opening it. Detail capture now implemented and verified live: EMD on 3 of 4 sampled tenders, fee on 4 of 4. Note the portal prints `Tender Value 0` when undisclosed, which correctly stays NULL. |
| Gujarat (nProcure) | 3,749 live | 91% | **0** | **The adapter was broken in production** — last successful run 24 Nov, 64 failed runs in three days, so the data was going stale unnoticed. Cause: the portal now reloads its own homepage every ~11 seconds (its own CSP even blocks its own stylesheets) and serves an incomplete TLS chain, which destroyed the page context the adapter read rows from. Fixed by capturing the table's own response through request interception and asking its DataTable for the whole list in a single draw — verified live: 3,749 tenders in 33s, 91% with value, 0 parse problems. One request instead of ~75 paged ones. **EMD is now captured too** (see the later update): `POST /view-nit-home` needs nothing but a tender id — the `_csrf` field the listing renders is the literal word `token` and is not required. |
| Telangana + Andhra (Vupadhi) | 4,363 | 80% | **0** | Same shape of problem, behind jCryption. `viewtender(<procId>)` ids are captured but no GET URL is known. Deferred for the same reason. |
| **ISRO** | 113 | 0 | 0 | Verified live: the detail page (`homeTenderView?tenderId=`) is a 4.7 KB stub with two label/value pairs and no money. ISRO genuinely publishes none. Nothing to gain. |
| HPCL / BPCL | 102 | 0 | 0 | No public per-tender page (HPCL's detail is a login-gated modal; BPCL's archive is behind an encrypted search). |
| **Bihar** | 1,146 | 0 | 0 | Verified live: `getTenderList` returns `currentpacamt: null` on all 907 rows and has no EMD or fee field at all. Genuine non-disclosure, not a capture gap. |

### What this means for the "Not Disclosed" label

The honest split, as of today: on the GePNIC network a money blank is *usually*
real (we have read 88% of detail pages and 20% of those publish no value). On
GeM it was *mostly ours* and the sweep fixes it. On Gujarat/Telangana/Andhra the
EMD blank is **entirely ours** and still open. On ISRO, HPCL, BPCL and Bihar it
is entirely the source's.

### Next steps, in value order

1. **Gujarat (nProcure) EMD — 3,749 tenders.** The listing is fixed and fresh
   again, but EMD lives only on the detail page (`POST /view-nit-home` with a
   tender id and a CSRF token). Two things make it awkward: the listing HTML
   renders the `_csrf` field as the literal string `token`, so the real token
   comes from somewhere else, and the page reloads every ~11s, which leaves a
   short window to act in. Worth one focused session now that the listing
   capture is reliable.
   Note what is NOT acceptable here: the request body to the table endpoint is
   encrypted client-side (`{"jsonData":"..."}`). We let the portal's own
   JavaScript build and sign that request and we read the plaintext reply. We do
   not reimplement or bypass that encryption, which is why the fix drives their
   DataTable rather than calling the endpoint directly.
2. **Vupadhi full listing + EMD — 4,363 tenders.** Needs the jCryption work that
   Phase B deferred.
3. **Watch one real crawl run** after the `CRAWLER_MAX_DETAILS` raise and confirm
   the run still finishes inside its interval before raising it again.
4. **BPCL full archive** behind the encrypted search (56 tenders — low value).

---

## Deep extraction pass — GeM and GePNIC, 27 November 2026

Both portals were walked field by field against live pages to find everything
public that we were not reading. What follows is what the pages actually carry,
verified, not what the templates suggest.

### GePNIC: the detail page we already download

Already captured before this pass: tender id, reference, organisation chain,
type, form of contract, category, work description, estimated value, EMD, fee,
publish / closing / opening / pre-bid dates, location, pincode, state.

**Added in this pass**, all from the same page fetch, no extra requests:

| Field group | What it gives a bidder |
|---|---|
| Pre-qualification, tenderer class | whether they can bid at all |
| **Document list** (NIT / work-item / pre-bid files) | real file names, kinds and sizes, e.g. `Tendernotice_1.pdf · Tender Notice · 1629.95 KB` |
| **Covers information** | exactly which documents go in which envelope — the "what do I have to prepare" answer |
| **Payment instruments** | how the EMD and fee may be paid (Direct Credit, Demand Draft, FDR, Bank Guarantee, NEFT…) |
| Fee / EMD payable-to and payable-at, exemptions, EMD type and percentage | where and how to pay |
| Period of work, bid validity, bid opening place, contract type | timeline and logistics |
| Document download / sale window, clarification window, bid submission opens | the dates that decide whether a bidder can still act |
| Number of covers, withdrawal allowed, sub-category | process detail |

**On the files themselves — a correction worth reading.** The long-standing note
in this repo said GePNIC documents need "a registered-bidder login + DSC". That
is **wrong**, and it was wrong in the code comments, the user-facing document
note and the privacy policy until 27 November 2026.

Tested properly by fetching each document link with the browsing session's own
cookies and inspecting the reply:

| Link | Reply |
|---|---|
| "Download as zip file" | HTML carrying a **captcha image and captcha input**, and **no password field and no DSC requirement** |
| the 400x250 popups | a "Document Digital Signature" information panel (who signed the file, when) — not a download and not a login. This is almost certainly what led to the original "DSC required" conclusion. |

So the bid documents are **free to any visitor, with no account** — the portal
simply asks for a verification code first. The limit is therefore **ours by
policy**: this project does not solve CAPTCHAs (see Guardrails), so we do not
fetch the file on the user's behalf. Documents are stored **without a url**, the
dossier lists what exists and sends the user to the portal, and the wording now
says the files are free there rather than implying the user must be a registered
bidder. That is both true and more useful: it tells a bidder the document costs
them nothing but a few seconds.

`services/gepnic/download.js` (on-demand server-side fetching, behind
`GEPNIC_SESSION_ENABLED`, off) cannot work for the same reason and should stay
off until someone decides how to handle the CAPTCHA honestly.

A url IS still attached when the anchor is a genuine file link, which the CPPP
ePublishing app does serve (`?download=NIT.pdf&type=Download`). Session-scoped
links are refused by pattern, so a download button never appears unless it can
actually work.

### GeM: the public bid PDF

Already captured: estimated bid value, EMD, turnover, past experience,
MSE/startup relaxation, documents required from seller, bid validity,
geographical presence, ePBG percentage / duration / advisory bank.

**Added in this pass:** MSE purchase preference, Make-in-India (MII) preference,
past-performance requirement (only when a real percentage follows — the same
phrase appears in boilerplate that means nothing), bid type (single vs two
packet), evaluation method, time allowed for technical clarifications,
arbitration clause, mediation clause.

Live result: **13 to 18 term fields per bid**, up from zero before today.

### Deliberate exclusions, and why

- **GeM "Delivery Days"** — it is the last column header of the consignee table,
  and the number following it in the text layer is the first row's serial. A live
  goods bid read `Delivery Days 1 <consignee> ... 150 60`, where the real
  delivery period was 60. Telling a bidder the wrong deadline is worse than
  telling them nothing.
- **GeM estimated value from "Total Value"** — not used; it is a line-item total,
  not the bid estimate.
- **GePNIC `Tender Value` when it reads `NA`** — verified live on three tenders:
  the department types `NA` into the field. The EMD and fee parse correctly off
  the same page, so this is non-disclosure, not a parsing gap. Open tenders carry
  a value 83% of the time, Limited 29%, Single 9% — it tracks the procurement
  method.

---

## Tender documents: where the PDF comes from, per portal (27 November 2026)

The rule applied everywhere: **take the file directly if the portal serves it;
where the portal gates it behind a verification code, let the user answer that
code and carry the answer; where the portal publishes no file at all, say so.**
Whatever route a file arrives by, it is stored once in
`tender_document_files` (Supabase Postgres) and every later request is served
from there — so a given document is fetched from the portal once, not once per
subscriber.

| Portal | Open tenders | Document route | Verified |
|---|---|---|---|
| **GeM** | 43,332 | **Direct.** `showbidDocument/{id}` is a public PDF. | 3 PDFs downloaded live |
| **GePNIC** (CPPP + ~47 state/central) | ~46,000 | **Relay.** Free to anyone, no account and no DSC, but the portal asks for a verification code. The user answers it; we forward it. | gate page fetched with the session's own cookies: captcha image + input, no password field, no DSC |
| **ISRO** | 113 | **Direct.** `viewDocumentPT?tenderId=…` is a public PDF linked from each listing row. | 92/92 rows carried a link; 3 fetched (200, application/pdf, ~160 KB) |
| **POWERGRID** | 160 | **Direct.** `/pgciltenders/Files/<guid>/…` serves the notice PDF or the Volume/Bidding zip bundles. | PDFs and zips fetched live |
| **CPWD** | 648 | **None found.** Its public page is a JS shell; documents would need the browser flow. Not yet investigated. | listing root returns 1.3 KB of app shell |
| **Gujarat (nProcure)** | 3,749 | **Listed, not served.** The View NIT page links public `/common/download?uid=…` files, but the host serves an incomplete certificate chain, so our strict-TLS proxy cannot fetch them. See the certificate note in the later update. | documents read live; download refused with UNABLE_TO_VERIFY_LEAF_SIGNATURE |
| **Telangana + Andhra (Vupadhi)** | 4,363 | **Blocked**, same shape, behind jCryption. | deferred since Phase B |
| **HPCL / BPCL** | 102 | **None.** No public per-tender page exists. | adapter headers, re-read |
| **Bihar** | 1,146 | **None.** The feed carries no document field. | `getTenderList` inspected live |

So documents are obtainable for roughly **89,600 of ~99,700 open tenders**:
directly for 43,605 and through the user-answered relay for ~46,000. The ~10,000
that remain are blocked by client-side encryption (Gujarat, Telangana, Andhra)
or genuinely publish nothing (HPCL, BPCL, Bihar), with CPWD unexamined.

### What we will not do

Solve a CAPTCHA automatically. That is why the GePNIC route puts the challenge
in front of the person who wants the file: the portal's check is answered by a
human, which is what it exists for, and we only carry the answer. Nothing in
`services/gepnic/relay.js` reads, guesses or outsources a code.

### Switching the relay on

It needs `GEPNIC_SESSION_ENABLED=on` (off by default, and unset on the server, so
the "Get document" action does not appear until it is enabled) and a Chromium in
the container, which the image already has. A pending challenge holds one browser
session for up to `GEPNIC_RELAY_TTL_MS` (3 minutes), bounded by
`GEPNIC_MAX_CONCURRENT_DOWNLOADS`. `GEPNIC_RELAY_MAX_BYTES` (25 MB) caps what is
stored, because the bytes live in Postgres rather than object storage — this
deployment has no storage credential, only the browser's publishable key.

---

## Update, later on 27 November 2026: Gujarat solved

**Gujarat (nProcure) is no longer blocked, and my earlier conclusion was wrong.**
The *table listing* really is built from an encrypted request (we let the
portal's own JavaScript make it and read the plaintext reply). But the detail
page is not: `POST /view-nit-home` with **nothing but a tender id** returns the
View NIT page carrying `Estimated Cost Value`, `Bid Security/EMD/Proposal
Security`, `Bidding Processing Fee`, where each is payable, and the document
list. The `_csrf` field the listing renders is the literal word `token` and is
not needed. Verified live: value 113635645.17, **EMD 1136400**, fee 18000, 12
documents.

One trap worth recording: the portal writes money as `1,136,400 INR. ()`. The
shared `toMoney` strips currency words but not that trailing bracket, so the
whole value read as NaN and was silently dropped. The adapter now hands over the
bare figure.

### Where the money stands after this

| Portal | Open | Value | EMD |
|---|---|---|---|
| GeM | 43,332 | from the public bid PDF | from the public bid PDF |
| GePNIC | ~46,000 | 83% of open tenders | 94% where the detail page was read |
| **Gujarat** | **3,749** | **91%** | **now captured** |
| CPWD | 648 | 97% | 93% |
| POWERGRID | 160 | published as 0 | captured |
| **Telangana + Andhra** | **4,363** | **80%** | **still missing** |
| ISRO / HPCL / BPCL / Bihar | 1,417 | portals publish none (verified) | none |

**Telangana + Andhra is now the only real money gap left.** The portal publishes
both figures — Telangana's own platform fee is computed from the estimated
contract value — but its full listing and detail flow sit behind jCryption. It
deserves exactly the treatment Gujarat just had: look for the plain route that
the encrypted one shadows.

### Gujarat documents: listed, not served, and the decision that would change it

`tender.nprocure.com` serves an **incomplete certificate chain** — a strict HTTPS
client fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, which is why the crawler
reads it inside a browser context that tolerates it (the Bihar adapter carries
the same note). Our document proxy uses a strict client, so it cannot fetch
`/common/download?uid=…` even though those files are public and need no login.

So those documents are stored **without a url** and listed as "On the source
portal" — the same rule as everywhere: never show a download button that cannot
work. Three ways to change that, in order of preference:

1. **Ship the missing intermediate certificate** to the proxy. The correct fix
   for a broken chain: verification then succeeds properly instead of being
   skipped.
2. **Fetch through a browser context on demand**, as the GePNIC relay already
   does (no CAPTCHA here, so no user interaction) — consistent with how this
   codebase already treats the portal, and the relaxation stays scoped to one
   browser context.
3. Relax TLS verification in the proxy for named hosts. **Not recommended**: it
   weakens a security control for every request to save two hosts.


---

## Update, 27 November 2026 (final pass): Telangana, Andhra and CPWD settled

### Telangana + Andhra (Vupadhi) — EMD now captured

The earlier verdict, "behind jCryption, not reachable", was wrong about the
detail page. What was actually wrong was the function I looked for.

- The **homepage preview blocks** open a tender with `viewtender(procId)`.
- The **full listing** (reached via `#viewCurrentall`, on
  `TenderDetailsHome.html`) uses a different pair of handles per row:
  `viewBtn(indentId, tenderCategory, procurementId)` for the tender and
  `fnviewTenderDocuments(procurementId, indentId)` for its documents.

I had only ever searched for `viewtender`, so 1,537 of 1,542 rows looked
handle-less. Reading `viewBtn`'s source settled the rest: it fills the page's own
`tenderDetailsHome` form, POSTs it to `ViewTender.html`, and — the detail that
cost the most time — opens a **blank** popup first and submits into it. So
`waitForLoadState('domcontentloaded')` resolves instantly on `about:blank`; the
code now waits for the popup to navigate to `ViewTender` instead.

On that page the EMD is **not** a label/value pair. It is a "Bid Security
Details" table with its headers on one row and the figures on the next, so a
pair walk returns `"Bid Security (INR)" => "Bid Security In Favour Of"` — a
plausible non-answer. It is read positionally instead.

Verified live, four Telangana tenders and three Andhra:

| Tender | Estimated value | EMD |
|---|---|---|
| 748905 | 118,170,000,000 | 5,000,000 |
| 750243 | 8,118,471,237 | 81,184,712 (1%) |
| 749560 | 3,365,581,575 | 33,655,816 (1%) |
| AP 1010094 | 2,950,788,956 | 59,015,779 (2%) |

Two further fixes fell out of this:

1. **The full-listing step was flaky and silently cost ~99% of the crawl.**
   Telangana lays a modal over `#viewCurrentall` and Andhra renders it
   zero-sized; when the click missed, the crawl fell back to the ~10 homepage
   preview blocks and still logged success. It now retries up to three times and
   checks that it actually reached `TenderDetailsHome`.
2. **Never parse the listing as a detail page.** When no popup opened, the old
   code parsed the page in front of it, whose column header reads "Estimated
   Contract Value" — producing a record that looked detailed and carried no EMD.
   A missing popup is now skipped and logged.

Vupadhi documents are reachable the same way, via `fnviewTenderDocuments` →
`downloadFun(docId, name, 'TenderDocuments')`. Not implemented: it needs a second
popup per tender, so it is a deliberate next step rather than an unknown.

### CPWD — no public documents, confirmed

Its money was never the issue (97% value, 93% EMD, both on the listing). The open
question was documents, and the answer is no:

- The listing row's only control is `.a_viewBtn` → `ViewTender.html`.
- That detail page carries `Estimated Cost(INR)`, `EMD (INR)` and
  **`EMD In Favour Of`** (the one new field), plus a "Tender Documents" control.
- Clicking that control produces **no download, no popup and no file links** for
  an anonymous visitor. It is inert without a login.

So CPWD moves from "not investigated" to "verified: no public document".

### Where the money gaps stand after this pass

Every portal that publishes an EMD now has it captured, or a verified reason it
does not:

| Portal | Open | EMD |
|---|---|---|
| GePNIC (45 portals) | ~48,000 | 94% where the detail page was read |
| GeM | 43,557 | from the public bid PDF |
| Telangana + Andhra | 4,412 | **now captured** |
| Gujarat | 3,926 | **now captured** |
| CPWD | 648 | 93%, from the listing |
| POWERGRID | 160 | captured from the detail page |
| ISRO / HPCL / BPCL / Bihar | 1,417 | verified: the portal publishes none |

---

## Field + performance audit against production, 28 November 2026

Prompted by three reports from the live site: some download buttons do nothing,
pages load very slowly, and documents that state an EMD still show no EMD. Every
finding below was measured against the production database and, where it
concerns a document, against the live file — nothing here is inferred from the
code alone.

**Catalogue at the time of the audit:** 111,089 tenders, 65,261 open. GeM is
41,613 of the open rows (64%) and 41,613 of the 47,750 document URLs (87%).

### 1. "Documents contain an EMD but the tender shows none"

The dominant cause is a GeM document form we were not reading. A GeM bid states
its EMD position one of two ways:

```
EMD Detail ... EMD Amount 20000          <- read correctly
EMD Detail ... /Required No              <- read as nothing at all
```

Of nine live bid documents sampled, **six carried the second form**. The column
stayed NULL and the dossier said "Not Disclosed by Department" — about a document
that answers the question in as many words. Fixed in
`enrichment/fields.js` (`gemEmdNotRequired`) + `runner.js`: the declaration is
recorded through `emd_status = 'exempted'`, which the dossier and the Excel
export already render. Extractor version 6 → 7, so every tender already
processed is revisited. The EMD block is cut at the ePBG heading, because the
ePBG block that follows carries a `/Required No` row of its own.

The label for that state now reads **"Not required"** rather than "Exempted":
`exempted` had never been set on a single row, and on GeM "EMD exemption" is a
separate, bidder-specific clause, so reusing that word would have been
ambiguous. This is the one user-facing copy change in this pass.

**Second cause — the review queue was invisible.** A figure failing its sanity
check is recorded as `review` and deliberately not written. Nothing could see
that queue; only a count on the coverage card. Two defects also made it catch
good figures:

- a rejected estimated value was still used as the yardstick for the EMD beside
  it, so one bad read cost both numbers;
- the 0.1% ratio floor refused EMDs that departments legitimately **cap** in
  absolute terms on large tenders. The floor is now the lesser of 0.1% of the
  estimate and ₹20,000, which still catches a tender fee misread as an EMD.

Admin → Data feeds now has **Figures awaiting review** (`GET`/`POST
/admin/ingestion/enrichment/review`), showing each held-back figure with the text
it came from, and accepting or dismissing it. Accepting never overwrites a column
the source has published since.

**Third cause — one provider was taking the whole enrichment budget.** All
10,745 enrichment records were GeM. Not one POWERGRID or ISRO document had ever
been read, although both publish fetchable PDFs, because candidates were ordered
by deadline alone and GeM's 41,600 bids filled every slot of every run.
Candidate selection now interleaves providers by per-provider rank: a 40-document
budget went from 40 GeM to gem 13 / isro 12 / powergrid 12 / tamilnadu 3. A run
pinned to one provider (the GeM job) is unaffected.

**Fourth cause — detail capture was off in production.** `.env.production` had
`CRAWLER_FETCH_DETAILS=off` and `CRAWLER_MAX_DETAILS=60`, against a code default
of on/120 and against Phase A above, which states it is on. The GePNIC detail
page is the only public source of EMD / estimated value / fee / category for
those ~50 portals, and `.env.example` warns in as many words that turning it off
makes the dossier show "Not Disclosed by Department" for every new tender. Set
back to `on` / `120`. **`.env.production` is gitignored — the server's own copy
must be changed too, this commit cannot do it.**

### 2. "Some download buttons are not working"

No broken download was found. Every document URL in the database was fetched
through the proxy's own allowlist and signature checks and served correctly:

| Provider | Docs with a URL | Live check |
|---|---|---|
| GeM | 41,613 | 200, `application/pdf`, ~120 KB |
| POWERGRID | 176 | 200, real zip (`PK\x03\x04`) |
| ISRO | 96 | 200, `application/pdf` |
| Tamil Nadu | 3 | 200, `application/pdf` |

What users are seeing is the **absence** of a button, not a broken one: every
GePNIC portal stores its documents with no URL by design (the file is
CAPTCHA-gated), and `GEPNIC_SESSION_ENABLED=off` in production also hides the
"Get document" relay button — the one path built to let a person answer the
portal's own verification code. The relay (`services/gepnic/relay.js`,
`DocumentChallenge.jsx`, three endpoints) is therefore dead code in production.
**Left off by the owner's decision in this pass**; turning it on is what would
give those ~23,600 non-GeM open tenders a working document action.

### 3. "Data load is very slow"

Measured per search request on the live database, before any change:

| Query | Time |
|---|---|
| `count(*)` for the result total | **17.8 s** (sequential scan) |
| One page of rows, old sort | 7.8 s |
| One page of rows, rewritten sort | 4.6 s (no new index yet) |
| One facet count — and there are five | 5.7 s each |

≈ 54 s of database work for one search. Three causes, all fixed:

- **No index could serve any sort.** The default `deadline` sort led with the
  expression `(submission_deadline IS NULL)`, which nothing indexes; `published`
  asked for `DESC NULLS LAST` against a `DESC` (nulls-first) index; `value`
  asked for descending against an ascending index. Every search sorted its whole
  matching set. The orders are now spelled the way an index can read them.
- **Nothing indexed `tenders.status`,** which every search but "all statuses"
  filters on — hence the 17.8 s count. Migration **024** adds one composite per
  sort and per facet column, each leading with `status`.
- **The five facet counts ran on every request,** including every page click and
  every debounced keystroke, though they depend only on the filters. They now
  have their own endpoint (`GET /tenders/facets`) and their own cache key, so
  paging costs nothing extra and the result list no longer waits behind them.
  `facets=1` on the search route still works for any caller that wants both.
- The frontend also never cancelled a superseded search: `useAsync` aborted, but
  the loader ignored the signal, so every keystroke left another expensive query
  running to completion for nobody. The signal is now forwarded.

Migration 024 is **not applied** by this commit — `DB_MIGRATE_ON_START=off` in
production, so it has to be run by hand. Migrations run inside a transaction
here, so its `CREATE INDEX` takes a brief exclusive lock on `tenders`; creating
the same indexes with `CREATE INDEX CONCURRENTLY` first makes the migration a
no-op.

### What is *not* a bug (verified, so it is not re-investigated)

- **Bihar** publishes no money on its listing: `getTenderList` returns
  `currentpacamt: null` on all 907 rows and carries no EMD or fee field.
- **HPCL / BPCL** public tables carry no value, EMD or fee, and no documents.
- **nProcure (Gujarat)** documents are stored without a URL on purpose: the
  portal serves an incomplete certificate chain, so the proxy could not fetch
  them. Asserted in `crawler.nprocure.test.js`.
- Migrations 001–023 are all applied in production; the trigram indexes from 022
  do exist.

### Corrections after reading the server's real environment, 28 November 2026

The audit above was written against the repository's local `.env.production`.
The server's actual environment differs from it, which changes two conclusions
and exposes one more bug. Recorded here because the local file is gitignored and
so cannot be trusted as a record of what production runs.

**The GePNIC download button was broken, and this is the reported fault.**
Production runs `GEPNIC_SESSION_ENABLED=on` (the local file said `off`). With the
relay on, `getTender` marked every GePNIC document BOTH `downloadable` and
`fetchable`, and the drawer tests `downloadable` first — so each one rendered a
plain download link, and the "Get document" dialog that actually works was
unreachable. The plain link routes to the on-demand browser worker, which cannot
retrieve a file the portal gates behind a verification code (verified live
27 Nov 2026: an anonymous request returns the portal shell). So every GePNIC
tender offered a download that could only error. `downloadable` now means
strictly "we hold a copy, or we have a URL the proxy can fetch", and the gated
documents go to the relay, which also copes with an ungated file. The decision
is now one tested function, `documentActions`.

**Enrichment reaching only GeM was not only a budget problem.** Production runs
`ENRICH_ENABLED=false`, so the all-provider `enrich-tenders` job never runs at
all. The only enrichment happening is the GeM-pinned call inside `crawl-gem`,
which is gated on `GEM_ENRICH_MAX_DOCS` and ignores `ENRICH_ENABLED` entirely —
that, not candidate ordering, is why all 10,745 records were GeM. The
provider-interleaving fix above is still correct, but it changes nothing until
`ENRICH_ENABLED=true`.

**Two items from the audit were already correct on the server** and need no
action: `CRAWLER_FETCH_DETAILS=on` with `CRAWLER_MAX_DETAILS=120`, and
`DB_MIGRATE_ON_START=on` (so migrations do apply on boot — the audit's claim
that they must be run by hand was true of the local file only).

**Migration 024 is applied.** Built on 2026-11-28 with `CREATE INDEX
CONCURRENTLY` (no lock on a live table; 7 indexes, 8–37 s each, all valid) and
recorded in `schema_migrations` with the checksum `migrate.js` computes, so the
next boot skips it rather than tripping the checksum guard. Measured immediately
afterwards, with `ANALYZE tenders` run:

| Query | Before | After |
|---|---|---|
| Result count | 17,778 ms | **121 ms** (index-only scan) |
| One page of rows | 7,829 ms | **45 ms** (index scan, no sort) |
| Page 5 (offset 80) | — | 42 ms |
| Sort by newest / by value | full sort | **~0 ms** |
| Facet: departments | 5,741 ms | **199 ms** |
| Facet: states | ~5,700 ms | **164 ms** |

About 54 s of database work per search became under 1 s, and a page change costs
roughly 170 ms because the facet counts no longer re-run.

**Still outstanding on the server (environment, not code):**

- `ENRICH_ENABLED=false` → set `true`. `ENRICH_MAX_DOCS=1000` and
  `ENRICH_INTERVAL_MINUTES=60` are already set, so the intent was clearly for it
  to run.
- `DIRECT_URL` is stored unmasked and contains the database password in
  plaintext, unlike `DATABASE_URL` and `MIGRATION_DATABASE_URL` which are marked
  secret. Mark it secret and rotate the password.
- `DB_POOL_MAX=5` is tight: the HTTP API and the background crawl/enrichment jobs
  share that pool. It mattered enormously while queries took seconds; now that
  they take tens of milliseconds it is far less pressing, but 10–15 would leave
  headroom (check the Supabase plan's connection limit first).
- `CORS_ORIGINS` lists only `https://www.procure-brain.in`. The app is served
  same-origin so nothing is broken, but the apex `https://procure-brain.in` is
  absent where the local template had it.
- Inert placeholders, harmless but misleading: `AZURE_TENANT_ID` /
  `AZURE_CLIENT_ID` are all-zeros and `GRAPH_*` / `GRAPH_SENDER_MAILBOX` are
  unused while `MAIL_TRANSPORT=smtp`; `META_PHONE_NUMBER_ID` is a placeholder;
  `PGLITE_DIR` is unused under `DB_DRIVER=pg`.
- `PRUNE_EXPIRED_ENABLED` is unset (so off), which is why ~45,800 of the 111,089
  stored tenders are already closed. A deliberate decision so far; worth
  revisiting as the catalogue grows.
- `VITE_*` variables are read when `vite build` runs, not at runtime — they must
  be present in the build environment, not only on the host.

---

## Phase D — Tender Results (Award of Contract) from the portals  🟡 SHIPPED, OFF (needs one live-verification pass)

**Goal:** populate the existing **Results** page (who won each tender, contract value, L1/L2 bidders) directly from the portals' *public* Award-of-Contract (AOC) pages — a source independent of the Tenderbook vendor feed and the Excel upload, both of which already feed the same `historical_awards` table.

Nothing on the **read/display** side changed: the Results page, `/results` API, Excel export, rate analysis and bidder profiles already query `historical_awards` with **no provider filter**, so a crawled award shows up there automatically. Storage (`historical_awards` + `award_bidders`, `ingestion_runs.kind='results'`) and every portal's provider row already existed — **no DB migration was needed.**

| Change | File | Status |
|---|---|---|
| Pure AOC parsers (`parseAocListPage`, `parseAocDetail`) + `looksLikeCaptcha` | [sources/cppp/aoc.js](../backend/src/services/ingestion/sources/cppp/aoc.js) | ✅ new, unit-tested against fixtures |
| `normalizeCpppAward` (scraped AOC row → award record; L1 = awarded bidder) | [sources/cppp/normalize.js](../backend/src/services/ingestion/sources/cppp/normalize.js) | ✅ |
| `results()` + `report()` on the browser client (navigates the AOC listing, **detects and refuses captcha**, optional per-row detail capture) | [sources/cppp/browser.js](../backend/src/services/ingestion/sources/cppp/browser.js) | ✅ |
| New job **`crawl-gepnic-results`** (sweeps plain GePNIC portals, `kind:'results'`) | [jobs/definitions.js](../backend/src/jobs/definitions.js) | ✅ OFF by default |
| New env block (`CRAWLER_RESULTS_*`, `CRAWLER_CPPP_AOC_*`) | [config.js](../backend/src/config.js), [.env.example](../.env.example) | ✅ |
| Tests (parsers, captcha, normalizer, runner end-to-end, job wiring) | [crawler.cppp.results.test.js](../backend/test/crawler.cppp.results.test.js) | ✅ 13/13 pass |

**Guardrails honoured:** public data only; **a captcha-gated AOC view is detected and skipped (never solved)** and the run records why in `ingestion_runs.health.source.aoc`; an unpublished figure stays `NULL` (`rate_status='not_published'`), never zero/estimated.

**Why it ships OFF.** The exact AOC page path, table id and column wording differ across the ~45 GePNIC deployments and **could not be verified against a live portal** at author time (eprocure.gov.in / etenders.gov.in were in emergency maintenance — every URL returned a 447-char maintenance notice). The parser is header-text driven and tolerant of ordering/wording, and the page path/link text/table id are **configurable** (`CRAWLER_CPPP_AOC_PATH`, `CRAWLER_CPPP_AOC_LINK`, `CRAWLER_CPPP_AOC_TABLE_SELECTOR`), so the verification pass tunes values — no code change expected.

### Live-verification pass — OUTCOME (8 Dec 2026)

Verified with Playwright against `eprocure.gov.in`, `etenders.gov.in` and four state portals. **GePNIC has migrated to NextGen** — the AOC view is now a captcha-gated Angular SPA search. The crawler detects this and reports it honestly (`health.aoc.nextgen` / `captcha`). **This source is not usable** under the no-captcha guardrail; `crawl-gepnic-results` stays OFF.

**Decision:** rely on the **Tenderbook vendor feed** (Option 1) + **Excel upload** for true AOC results. See the Tenderbook section below.

---

## Tenderbook results path — production-ready (8 Dec 2026)

The Tenderbook vendor feed already ingests both tenders and results in the same scheduled `ingest` job (`kind:'results'` → `getTenderResults` → `normalizeTenderbookResult` → `upsertAward`). The normalizer extracts winner name, awarded value, L1/L2 bidders, technical qualification status — everything the Results page and rate analysis need.

**To enable on the server** (`.env.production`):

| Variable | Value | Notes |
|---|---|---|
| `TENDERBOOK_SYNC` | `on` | Required to start the feed |
| `TENDERBOOK_API_KEY` | `<renewed key>` | The previous key expired 2026-10-25; must be renewed with the vendor |
| `TENDERBOOK_API_URL` | production URL | Defaults to `https://dev-api.tenderbook.in` — **set the production endpoint** |
| `TENDERBOOK_KEY_VALID_TILL` | `YYYY-MM-DD` | Optional; triggers an email alert when expiry nears |

No code change needed. Results land in `historical_awards` automatically and appear on the Results page.

---

## GeM award-activity market signal — SHIPPED, OFF by default (8 Dec 2026)

**Goal:** surface GeM's publicly visible awarded-bid counts as a market signal on the Reports & Analytics dashboard, since the actual winner/value data is login-gated (verified live 8 Dec 2026: result view endpoints 302-bounce to `gem.gov.in` login or serve an F5 image CAPTCHA).

**What it does:** queries GeM's `/all-bids-data` with the `bid_awarded` filter to count awarded bids — all-time, recent (configurable window, default 90 days), and per market category (using the `MARKET_CATEGORIES` seed terms). No winner names, no contract values — counts only. Cached in-process (no DB migration needed).

| Change | File | Status |
|---|---|---|
| Count logic + GeM session reuse | [sources/gem/awardActivity.js](../backend/src/services/ingestion/sources/gem/awardActivity.js) | ✅ |
| In-process cache + refresh service | [services/gemAwardActivity.js](../backend/src/services/gemAwardActivity.js) | ✅ |
| Config env vars (`GEM_AWARD_ACTIVITY`, `_INTERVAL_MINUTES`, `_RECENT_DAYS`, `_MAX_CATEGORIES`) | [config.js](../backend/src/config.js) | ✅ |
| Job `gem-award-activity` (daily, off by default) | [jobs/definitions.js](../backend/src/jobs/definitions.js) | ✅ |
| Analytics payload (`gemAwardActivity` on `marketOverview()`) | [services/analytics.js](../backend/src/services/analytics.js) | ✅ |
| Reports dashboard card (top-12 categories, recent + all-time) | [Reports.jsx](../src/pages/portal/Reports.jsx) | ✅ |
| i18n keys (en + hi) | [en.js](../src/i18n/en.js), [hi.js](../src/i18n/hi.js) | ✅ |
| Tests (8/8: payload, fetch, cache) | [gem.awardActivity.test.js](../backend/test/gem.awardActivity.test.js) | ✅ |

**To enable on the server:**

```env
GEM_AWARD_ACTIVITY=on          # requires GEM_ENABLED=on too
# Optional tuning:
# GEM_AWARD_ACTIVITY_INTERVAL_MINUTES=1440   (default: daily)
# GEM_AWARD_ACTIVITY_RECENT_DAYS=90          (default: 90-day window)
# GEM_AWARD_ACTIVITY_MAX_CATEGORIES=46       (default: all market categories)
```

**Design:** no DB migration (shared prod risk); in-process cache (lost on restart, rebuilt on next job tick); off by default; the card only renders when data exists.
