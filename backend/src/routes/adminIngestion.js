/** Admin controls for the tender-data feeds: status, manual sync, back-fill, Excel upload, master mapping. */
import { Router } from 'express';
import multer from 'multer';
import { requirePermission, withSystemDb } from '../auth/middleware.js';
import { config } from '../config.js';
import { asyncHandler, badRequest, conflict, notFound } from '../errors.js';
import { log } from '../log.js';
import { actorOf, audit } from '../services/audit.js';
import { buildTemplate, excelKinds, importWorkbook } from '../services/ingestion/excelImport.js';
import { runIngestion } from '../services/ingestion/runner.js';
import { backfillMapping } from '../services/ingestion/store.js';
import { createTenderbookClient } from '../services/ingestion/tenderbook.js';
import { slugify } from '../util.js';
import { id, parse, z } from '../validate.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    /\.xlsx$/i.test(file.originalname) ? cb(null, true) : cb(badRequest('Only .xlsx files can be uploaded')),
});

const MASTER_TABLE = { department: 'departments', category: 'tender_categories', state: 'states' };
const dateInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD').transform((s) => new Date(`${s}T00:00:00+05:30`));

const dayDiff = (iso) => (iso ? Math.ceil((new Date(`${iso}T23:59:59+05:30`).getTime() - Date.now()) / 86_400_000) : null);

/** Start a long run without holding the HTTP request open; progress shows in the runs list. */
function startInBackground(db, options) {
  runIngestion(db, options).catch((err) => log.error('background ingestion failed', { error: err.message }));
}

export function adminIngestionRoutes({ makeClient = createTenderbookClient } = {}) {
  const r = Router();
  r.use(requirePermission('ingestion:manage'));

  // ===================== TEMP DIAGNOSTIC — REMOVE AFTER MIS CHECK =====================
  // GET /api/v1/admin/ingestion/diag/mis-probe[?render=1]
  // One-off: tests whether THIS deployed box can reach the NIC GePNIC MIS-reports
  // host and whether its landing is captcha-free (the eprocure/state portals have
  // migrated to a captcha-gated SPA, so MIS-reports is the candidate captcha-free
  // source). Admin-only via the router guard above; GET, so no CSRF token needed —
  // just open it in a browser tab where you are logged in as platform_admin. The
  // target host is hardcoded (no user input), so this is not an SSRF proxy.
  // Read-only. Delete this whole block once the output has been captured.
  r.get(
    '/diag/mis-probe',
    asyncHandler(async (req, res) => {
      const net = await import('node:net');
      const dnsp = (await import('node:dns')).promises;
      const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
      const HOST = 'gepnicreports.gov.in';
      const URLS = ['https://gepnicreports.gov.in/eprocreports/eproc/', 'https://gepnicreports.gov.in/'];
      const scan = (html) => {
        const h = String(html || '');
        const kw = ['Award of Contract', 'AOC', 'Awarded', 'Results of Tenders', 'Tender Status', 'List of Tenders', 'Organisation', 'Department', 'Corrigendum']
          .filter((k) => new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(h));
        const links = [];
        const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = re.exec(h)) && links.length < 50) {
          const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (text) links.push({ text, href: m[1] });
        }
        return {
          title: (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]?.replace(/\s+/g, ' ').trim() || null,
          captcha: {
            img: /<img[^>]+(?:src|id|alt)=["'][^"']*captcha/i.test(h),
            input: /<input[^>]+(?:name|id)=["'][^"']*captcha/i.test(h),
            prompt: /enter\s+(?:the\s+)?(?:characters|verification|captcha)|verification code|image you see/i.test(h),
          },
          tables: (h.match(/<table\b/gi) || []).length,
          trs: (h.match(/<tr\b/gi) || []).length,
          selects: [...h.matchAll(/<select\b[^>]*(?:name|id)=["']?([^"'>\s]+)/gi)].map((x) => x[1]).slice(0, 15),
          forms: [...h.matchAll(/<form\b[^>]*action=["']([^"']+)["']/gi)].map((x) => x[1]).slice(0, 15),
          keywords: kw,
          links,
        };
      };
      const tcp = (host, port, ms = 5000) => new Promise((resolve) => {
        const s = net.connect(port, host);
        s.setTimeout(ms);
        s.on('connect', () => { resolve('OPEN'); s.destroy(); });
        s.on('timeout', () => { resolve('TIMEOUT'); s.destroy(); });
        s.on('error', (e) => resolve('ERR:' + e.code));
      });
      const httpGet = async (url, ms = 10000) => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), ms);
        try {
          const resp = await fetch(url, { redirect: 'follow', signal: ac.signal, headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' } });
          const body = await resp.text();
          return { ok: true, status: resp.status, finalUrl: resp.url, ct: resp.headers.get('content-type') || '', len: body.length, body };
        } catch (e) { return { ok: false, error: e.message }; } finally { clearTimeout(t); }
      };

      const out = { node: process.version, at: new Date().toISOString(), dns: null, tcp: [], http: [], render: null };
      try {
        const addrs = await dnsp.lookup(HOST, { all: true });
        out.dns = addrs;
        for (const a of addrs.filter((x) => x.family === 4)) {
          out.tcp.push({ addr: a.address, p443: await tcp(a.address, 443), p80: await tcp(a.address, 80) });
        }
      } catch (e) { out.dns = 'FAIL:' + (e.code || e.message); }

      for (const url of URLS) {
        const g = await httpGet(url);
        out.http.push(g.ok ? { url, status: g.status, finalUrl: g.finalUrl, ct: g.ct, bytes: g.len, ...scan(g.body) } : { url, failed: g.error });
      }

      if (req.query.render === '1') {
        try {
          const { chromium } = await import('playwright');
          const browser = await chromium.launch({ headless: true, executablePath: config.crawler?.chromiumPath || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
          try {
            const pg = await (await browser.newContext({ locale: 'en-IN' })).newPage();
            await pg.goto(URLS[0], { waitUntil: 'commit', timeout: 35000 }).catch(() => {});
            await pg.waitForLoadState('domcontentloaded', { timeout: 35000 }).catch(() => {});
            await new Promise((rz) => setTimeout(rz, 4000));
            out.render = { url: URLS[0], finalUrl: pg.url(), title: await pg.title().catch(() => ''), ...scan(await pg.content()) };
          } finally { await browser.close().catch(() => {}); }
        } catch (e) { out.render = 'unavailable:' + e.message; }
      }

      res.json(out);
    })
  );
  // =================== END TEMP DIAGNOSTIC — REMOVE AFTER MIS CHECK ===================

  r.get(
    '/status',
    asyncHandler(async (req, res) => {
      const data = await withSystemDb(req, async (q) => ({
        providers: await q.many('SELECT * FROM providers ORDER BY id'),
        runs: await q.many(
          `SELECT id, provider_id, kind, trigger, status, fetched, inserted, updated, skipped, errors, error_message,
                  warnings, started_at, finished_at
             FROM ingestion_runs ORDER BY id DESC LIMIT 20`),
        counts: await q.one(`SELECT (SELECT count(*) FROM tenders)::int AS tenders,
                                    (SELECT count(*) FROM historical_awards)::int AS awards,
                                    (SELECT count(*) FROM tenders WHERE department_id IS NULL)::int AS unmapped_departments,
                                    (SELECT count(*) FROM master_suggestions WHERE status = 'open')::int AS open_suggestions`),
        bySource: await q.many(`SELECT provider_id, count(*)::int AS tenders, max(last_source_update) AS latest FROM tenders GROUP BY provider_id`),
      }));
      const latest = (providerId, kind) => data.runs.find((run) => run.provider_id === providerId && run.kind === kind) ?? null;
      const daysLeft = dayDiff(config.tenderbook.validTill);
      res.json({
        tenderbook: {
          configured: Boolean(config.tenderbook.apiKey),
          scheduledSyncEnabled: config.tenderbook.enabled,
          intervalMinutes: config.tenderbook.intervalMinutes,
          keyValidTill: config.tenderbook.validTill ?? null,
          keyDaysLeft: daysLeft,
          keyExpiringSoon: daysLeft !== null && daysLeft <= 14,
          lastTenders: latest('tenderbook', 'tenders'),
          lastResults: latest('tenderbook', 'results'),
        },
        providers: data.providers,
        runs: data.runs,
        counts: data.counts,
        bySource: data.bySource,
      });
    })
  );

  /**
   * Field coverage per source, for open tenders.
   *
   * This exists to keep us honest. A blank field on a dossier is either a figure
   * the portal never published or a field we failed to capture, and from the
   * outside those look identical. This endpoint shows, per provider, how many
   * open tenders carry each field — so "the department did not disclose it" can
   * be checked rather than assumed, and a capture regression shows up as a
   * column that suddenly drops instead of being silently relabelled.
   */
  r.get(
    '/coverage',
    asyncHandler(async (req, res) => {
      const data = await withSystemDb(req, async (q) => ({
        byProvider: await q.many(
          `SELECT provider_id,
                  count(*)::int AS open_tenders,
                  count(estimated_value)::int AS estimated_value,
                  count(emd_amount)::int AS emd_amount,
                  count(tender_fee)::int AS tender_fee,
                  count(category)::int AS category,
                  count(nullif(source_url, ''))::int AS source_url,
                  count(eligibility_summary)::int AS eligibility,
                  count(payment_terms)::int AS payment_terms,
                  count(delivery_terms)::int AS delivery_terms,
                  count(penalty_terms)::int AS penalty_terms,
                  count(*) FILTER (WHERE has_documents)::int AS documents
             FROM tenders
            WHERE status = 'Open'
            GROUP BY provider_id
            ORDER BY count(*) DESC`),
        enrichment: await q.many(
          `SELECT status, count(*)::int AS tenders, max(processed_at) AS latest
             FROM tender_enrichment GROUP BY status ORDER BY count(*) DESC`),
      }));
      const total = data.byProvider.reduce((sum, row) => sum + row.open_tenders, 0);
      res.json({
        // What a blank in each column actually means, so the page can say it.
        notes: {
          eligibility: 'Captured from a public detail page (GePNIC) or a public bid document (GeM). Blank means the detail is only inside a document we may not read.',
          penalty_terms: 'GePNIC publishes no penalty row outside the tender document; on GeM this carries the ePBG performance guarantee.',
          tender_fee: 'A zero fee is a real answer and is shown as such, not as "not disclosed".',
        },
        openTenders: total,
        byProvider: data.byProvider,
        enrichment: data.enrichment,
        enrichmentEnabled: config.enrichment.enabled,
      });
    })
  );

  // ---- Enrichment review queue ----------------------------------------------
  // When a figure read out of a tender PDF fails its sanity check, the pipeline
  // records it as 'review' and leaves the column NULL rather than writing a
  // number it does not trust. Until now nothing could see that queue -- only a
  // count on the coverage card -- so a figure that landed here was read out of
  // the document and then never shown to anybody. These two endpoints are the
  // missing half: look at what was extracted, then accept or dismiss it.
  r.get(
    '/enrichment/review',
    asyncHandler(async (req, res) => {
      const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
      const rows = await withSystemDb(req, (q) => q.many(
        `SELECT e.tender_id, e.doc_url, e.extracted, e.processed_at, e.fields_filled,
                t.title, t.provider_id, t.tender_no, t.status,
                t.estimated_value, t.emd_amount, t.emd_status, t.tender_fee
           FROM tender_enrichment e JOIN tenders t ON t.id = e.tender_id
          WHERE e.status = 'review'
          ORDER BY e.processed_at DESC NULLS LAST
          LIMIT $1`, [limit]));
      res.json({
        items: rows.map((rec) => {
          const ex = rec.extracted ?? {};
          // Only a field that is BOTH still empty and still held back is
          // actionable; the rest is shown for context.
          const pending = ['estimatedValue', 'emdAmount', 'tenderFee'].filter((f) => {
            const column = { estimatedValue: 'estimated_value', emdAmount: 'emd_amount', tenderFee: 'tender_fee' }[f];
            return ex[f]?.rupees != null && rec[column] == null && ex.decisions?.[f] === 'review';
          });
          return {
            tenderId: rec.tender_id,
            title: rec.title,
            providerId: rec.provider_id,
            tenderNo: rec.tender_no,
            status: rec.status,
            docUrl: rec.doc_url,
            processedAt: rec.processed_at,
            issues: ex.issues ?? [],
            current: { estimatedValue: rec.estimated_value, emdAmount: rec.emd_amount, tenderFee: rec.tender_fee },
            extracted: Object.fromEntries(['estimatedValue', 'emdAmount', 'tenderFee']
              .map((f) => [f, ex[f] ? { rupees: ex[f].rupees, snippet: ex[f].snippet ?? null } : null])),
            pending,
          };
        }),
      });
    })
  );

  const reviewBody = z.object({
    decision: z.enum(['accept', 'dismiss']),
    // Which extracted figures to write. Omitted means every field still pending.
    fields: z.array(z.enum(['estimatedValue', 'emdAmount', 'tenderFee'])).max(3).optional(),
  });

  r.post(
    '/enrichment/review/:tenderId',
    asyncHandler(async (req, res) => {
      const { tenderId } = parse(z.object({ tenderId: id }), req.params);
      const { decision, fields } = parse(reviewBody, req.body ?? {});

      const result = await withSystemDb(req, async (q) => {
        const row = await q.maybeOne(
          `SELECT e.extracted, t.estimated_value, t.emd_amount, t.tender_fee
             FROM tender_enrichment e JOIN tenders t ON t.id = e.tender_id
            WHERE e.tender_id = $1 AND e.status = 'review'`, [tenderId]);
        if (!row) throw notFound('No tender is awaiting review under this id');

        if (decision === 'dismiss') {
          // The reading was wrong. Keep the record (so the same document is not
          // re-read into the same queue) but stop presenting it as pending.
          await q.query(`UPDATE tender_enrichment SET status = 'no_fields' WHERE tender_id = $1`, [tenderId]);
          await audit(q, actorOf(req), 'enrichment.review.dismiss', 'tender', tenderId);
          return { written: [] };
        }

        const ex = row.extracted ?? {};
        const COLUMN = { estimatedValue: 'estimated_value', emdAmount: 'emd_amount', tenderFee: 'tender_fee' };
        const candidates = fields ?? Object.keys(COLUMN);
        // Never overwrite a figure the source itself published later.
        const writable = candidates.filter((f) => ex[f]?.rupees != null && row[COLUMN[f]] == null);
        if (!writable.length) throw badRequest('None of those figures are still open on this tender');

        const sets = writable.map((f, i) => `${COLUMN[f]} = $${i + 2}`);
        if (writable.includes('emdAmount')) sets.push(`emd_status = 'present'`);
        await q.query(
          `UPDATE tenders SET ${sets.join(', ')} WHERE id = $1`,
          [tenderId, ...writable.map((f) => ex[f].rupees)]
        );
        await q.query(
          // fields_filled is NOT NULL, and array_agg over an empty set is NULL,
          // so the aggregate is floored -- $2 is never empty here, but the
          // column should not depend on that staying true.
          `UPDATE tender_enrichment
              SET status = 'filled',
                  fields_filled = coalesce(
                    (SELECT array_agg(DISTINCT x) FROM unnest(fields_filled || $2::text[]) AS x),
                    fields_filled)
            WHERE tender_id = $1`,
          [tenderId, writable]
        );
        await audit(q, actorOf(req), 'enrichment.review.accept', 'tender', tenderId, {
          fields: writable,
          values: Object.fromEntries(writable.map((f) => [f, ex[f].rupees])),
        });
        return { written: writable };
      });

      res.json({ ok: true, ...result });
    })
  );

  const runBody = z.object({
    kind: z.enum(['tenders', 'results']),
    // Passed to the vendor as-is. Use the filter fields in the vendor's API documentation.
    filter: z.record(z.string(), z.unknown()).default({}),
  });

  r.post(
    '/run',
    asyncHandler(async (req, res) => {
      const input = parse(runBody, req.body);
      if (!config.tenderbook.apiKey) throw conflict('The Tenderbook API key is not configured on the server.');
      const result = await runIngestion(req.app.locals.db, {
        providerId: 'tenderbook', kind: input.kind, trigger: 'manual', filter: input.filter, maxPages: 10, client: makeClient(),
      });
      await withSystemDb(req, (q) => audit(q, actorOf(req), 'ingestion.run', 'ingestion_run', result.runId, { kind: input.kind, status: result.status }));
      res.json({ result });
    })
  );

  r.post(
    '/backfill',
    asyncHandler(async (req, res) => {
      const input = parse(
        runBody.extend({ from: dateInput, to: dateInput }).refine((v) => v.to >= v.from, { message: '"to" must not be before "from"', path: ['to'] }),
        req.body
      );
      if (!config.tenderbook.apiKey) throw conflict('The Tenderbook API key is not configured on the server.');
      const busy = await withSystemDb(req, (q) =>
        q.maybeOne(`SELECT id FROM ingestion_runs WHERE provider_id = 'tenderbook' AND kind = $1 AND status = 'running'`, [input.kind]));
      if (busy) throw conflict('A sync for this feed is already running');
      startInBackground(req.app.locals.db, {
        providerId: 'tenderbook', kind: input.kind, trigger: 'backfill', filter: input.filter,
        from: input.from, to: new Date(input.to.getTime() + 86_400_000 - 1), maxPages: 200, client: makeClient(),
      });
      await withSystemDb(req, (q) => audit(q, actorOf(req), 'ingestion.backfill', 'ingestion_run', null, { kind: input.kind, from: input.from, to: input.to }));
      res.status(202).json({ message: 'Back-fill started. Follow its progress in the run list.' });
    })
  );

  r.get(
    '/templates/:kind.xlsx',
    asyncHandler(async (req, res) => {
      const { kind } = parse(z.object({ kind: z.enum(excelKinds) }), req.params);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${kind}-upload-template.xlsx"`);
      res.send(await buildTemplate(kind));
    })
  );

  r.post(
    '/excel',
    upload.single('file'),
    asyncHandler(async (req, res) => {
      if (!req.file) throw badRequest('Choose an .xlsx file to upload');
      const { kind, dryRun } = parse(
        z.object({ kind: z.enum(excelKinds), dryRun: z.preprocess((v) => v === 'true' || v === '1' || v === true, z.boolean()).default(false) }),
        req.body
      );
      const result = await importWorkbook(req.app.locals.db, { buffer: req.file.buffer, kind, dryRun });
      if (!dryRun) {
        await withSystemDb(req, (q) => audit(q, actorOf(req), 'ingestion.excel', 'upload', null, {
          kind, file: req.file.originalname.slice(0, 120), inserted: result.inserted, updated: result.updated, errors: result.errors.length,
        }));
      }
      res.json({ result });
    })
  );

  // ---- Names that matched no master entry ------------------------------------------
  r.get(
    '/suggestions',
    asyncHandler(async (req, res) => {
      const { status } = parse(z.object({ status: z.enum(['open', 'mapped', 'ignored']).default('open') }), req.query);
      const rows = await withSystemDb(req, (q) =>
        q.many(`SELECT id, kind, raw_value, seen_count, status, mapped_to_id, first_seen_at, last_seen_at
                  FROM master_suggestions WHERE status = $1 ORDER BY seen_count DESC, last_seen_at DESC LIMIT 200`, [status]));
      res.json({ suggestions: rows });
    })
  );

  r.post(
    '/suggestions/:suggestionId/map',
    asyncHandler(async (req, res) => {
      const { suggestionId } = parse(z.object({ suggestionId: id }), req.params);
      const { masterId, create } = parse(
        z.object({ masterId: id.optional(), create: z.object({ name: z.string().trim().min(2).max(200) }).optional() })
          .refine((v) => v.masterId || v.create, { message: 'Choose an existing entry or create a new one' }),
        req.body
      );
      const outcome = await withSystemDb(req, async (q) => {
        const s = await q.maybeOne(`SELECT * FROM master_suggestions WHERE id = $1 AND status = 'open'`, [suggestionId]);
        if (!s) throw notFound('Suggestion not found or already handled');
        const table = MASTER_TABLE[s.kind];
        if (!table) throw badRequest('Cities are added automatically; there is nothing to map');

        let master;
        if (create) {
          if (s.kind === 'state') throw badRequest('States cannot be created from a suggestion; map it to an existing state');
          master = s.kind === 'department'
            ? await q.one(`INSERT INTO departments (slug, name, aliases) VALUES ($1, $2, $3) RETURNING id, name`, [slugify(create.name), create.name, [s.raw_value]])
            : await q.one(`INSERT INTO tender_categories (slug, name, aliases) VALUES ($1, $2, $3) RETURNING id, name`, [slugify(create.name), create.name, [s.raw_value]]);
        } else {
          master = await q.maybeOne(`SELECT id, name FROM ${table} WHERE id = $1`, [masterId]);
          if (!master) throw notFound('That master entry does not exist');
          await q.query(
            `UPDATE ${table} SET aliases = array_append(aliases, $1) WHERE id = $2 AND NOT ($1 = ANY(aliases))`,
            [s.raw_value, master.id]
          );
        }
        const updated = await backfillMapping(q, s.kind, s.raw_value, master);
        await q.query(`UPDATE master_suggestions SET status = 'mapped', mapped_to_id = $2 WHERE id = $1`, [s.id, master.id]);
        await audit(q, actorOf(req), 'master.suggestion.map', s.kind, s.id, { raw: s.raw_value, to: master.name, tendersUpdated: updated });
        return { master, tendersUpdated: updated };
      });
      res.json(outcome);
    })
  );

  r.post(
    '/suggestions/:suggestionId/ignore',
    asyncHandler(async (req, res) => {
      const { suggestionId } = parse(z.object({ suggestionId: id }), req.params);
      const done = await withSystemDb(req, async (q) => {
        const row = await q.query(`UPDATE master_suggestions SET status = 'ignored' WHERE id = $1 AND status = 'open'`, [suggestionId]);
        if (row.rowCount) await audit(q, actorOf(req), 'master.suggestion.ignore', 'suggestion', suggestionId);
        return row.rowCount;
      });
      if (!done) throw notFound('Suggestion not found or already handled');
      res.status(204).end();
    })
  );

  return r;
}
