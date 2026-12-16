import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import ExcelJS from 'exceljs';
import { Router } from 'express';
import { requireAuth, withSystemDb, withUserDb } from '../auth/middleware.js';
import { config } from '../config.js';
import { log } from '../log.js';
import { asyncHandler, badRequest, conflict, HttpError, notFound } from '../errors.js';
import { documentFileName, fetchDocumentBuffer, MAX_PROXY_BYTES, proxyDocument, pdfFileName } from '../services/documentProxy.js';
import { getGepnicManager } from '../services/gepnic/index.js';
import { DocumentUnavailableError, fetchTenderDocumentWithRetry } from '../services/gepnic/download.js';
import { cancelChallenge, CaptchaRejectedError, startChallenge, submitChallenge } from '../services/gepnic/relay.js';
import { isGepnicProvider, portalTenderId } from '../services/ingestion/sources/cppp/portals.js';
import { similarAwards } from '../services/similarAwards.js';
import { exportTenders, filtersSchema, getTender, pagingSchema, searchTenders, tenderFacets } from '../services/tenderSearch.js';
import { tenderRef } from '../util.js';
import { id as idSchema, parse, z } from '../validate.js';

const MAX_SAVED_SEARCHES = 50;


/**
 * Keep a document a user fetched through the verification relay.
 *
 * Writing it means the portal is asked for a given file once rather than once
 * per interested subscriber — better for them and instant for everyone after.
 * Stored in Postgres because this deployment has no object-storage credential;
 * the relay enforces a size ceiling before anything reaches here.
 */
async function saveRelayedDocument(req, { docId, tenderId, buffer, contentType }) {
  await withSystemDb(req, (q) => q.query(
    `INSERT INTO tender_document_files (document_id, tender_id, content_type, size_bytes, bytes, fetched_by)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (document_id) DO UPDATE SET
       content_type = EXCLUDED.content_type, size_bytes = EXCLUDED.size_bytes,
       bytes = EXCLUDED.bytes, fetched_by = EXCLUDED.fetched_by, fetched_at = now()`,
    [docId, tenderId, contentType, buffer.length, buffer, req.auth?.user?.id ?? null],
  ));
}

const parseFilters = (query) => parse(filtersSchema, query);
const passthrough = (req, res, next) => next();

/**
 * Fetch a GePNIC document on demand through the browser worker and stream it to
 * the client, then delete the temp file. Nothing is persisted. A tender that has
 * aged out of the live listing yields a clear 502 rather than a silent failure.
 */
async function streamGepnicDocument(res, doc) {
  const manager = getGepnicManager();
  if (!manager) throw new HttpError(503, 'On-demand document download is not available right now.', { code: 'gepnic_off' });
  let file;
  try {
    file = await fetchTenderDocumentWithRetry(manager, {
      providerId: doc.provider_id, tenderSourceId: doc.source_id, docName: doc.name,
    });
  } catch (err) {
    if (err instanceof DocumentUnavailableError) {
      throw new HttpError(502, 'This document is only available on the government portal (the tender may have closed).', { code: 'doc_unavailable' });
    }
    throw new HttpError(502, 'The government portal could not be reached to fetch this document. Please try again shortly.', { code: 'bad_gateway' });
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    await pipeline(createReadStream(file.tempPath), res);
  } finally {
    await unlink(file.tempPath).catch(() => {});
  }
}

export function tendersRoutes({ limiters } = {}) {
  const r = Router();
  r.use(requireAuth);

  // ---- Search ----------------------------------------------------------------
  r.get(
    '/',
    asyncHandler(async (req, res) => {
      const filters = parseFilters(req.query);
      const paging = parse(pagingSchema, req.query);
      const wantFacets = req.query.facets === '1';
      const started = Date.now();
      const result = await withUserDb(req, async (q) => {
        const found = await searchTenders(q, filters, paging, { userId: req.auth.user.id, orgId: req.auth.user.orgId });
        const facets = wantFacets ? await tenderFacets(q, filters, { orgId: req.auth.user.orgId }) : undefined;
        // Keep a light record of what people search for (used to tune filters and masters).
        if (paging.page === 1 && (filters.q || filters.departmentIds.length || filters.stateIds.length)) {
          await q.query(
            `INSERT INTO search_query_logs (organization_id, user_id, query_text, filters_applied, results_count, latency_ms)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
            [req.auth.user.orgId, req.auth.user.id, filters.q ?? null, JSON.stringify(filters), found.total, Date.now() - started]
          );
        }
        return { ...found, facets };
      });
      res.json(result);
    })
  );

  r.get(
    '/export.xlsx',
    asyncHandler(async (req, res) => {
      const filters = parseFilters(req.query);
      const rows = await withUserDb(req, (q) => exportTenders(q, filters, { userId: req.auth.user.id, orgId: req.auth.user.orgId }));

      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="tenders-${stamp}.xlsx"`);

      const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
      const ws = wb.addWorksheet('Tenders', { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = [
        { header: 'Ref', key: 'ref', width: 12 }, { header: 'Tender number', key: 'tenderNo', width: 22 },
        { header: 'Tender / bid ID', key: 'tenderId', width: 24 },
        { header: 'Title', key: 'title', width: 60 }, { header: 'Department', key: 'department', width: 34 },
        { header: 'State', key: 'state', width: 18 }, { header: 'City', key: 'city', width: 18 },
        { header: 'Category', key: 'category', width: 26 }, { header: 'Type', key: 'type', width: 12 },
        { header: 'Estimated value (INR)', key: 'value', width: 20, style: { numFmt: '#,##0' } },
        { header: 'EMD (INR)', key: 'emd', width: 14, style: { numFmt: '#,##0' } },
        { header: 'Tender fee (INR)', key: 'fee', width: 14, style: { numFmt: '#,##0' } },
        { header: 'Published', key: 'published', width: 13, style: { numFmt: 'dd-mmm-yyyy' } },
        { header: 'Submission deadline', key: 'deadline', width: 20, style: { numFmt: 'dd-mmm-yyyy hh:mm' } },
        { header: 'Opening', key: 'opening', width: 13, style: { numFmt: 'dd-mmm-yyyy' } },
        { header: 'Status', key: 'status', width: 14 }, { header: 'Source link', key: 'link', width: 40 },
      ];
      ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2545' } };
      ws.getRow(1).commit();

      // A figure the source did not publish is written as text, never as 0.
      const figure = (v, note = 'Not disclosed') => (v === null || v === undefined ? note : Number(v));
      for (const t of rows) {
        ws.addRow({
          ref: tenderRef(t.id), tenderNo: t.tender_no ?? '', tenderId: portalTenderId(t.provider_id, t.source_id, t.tender_no) ?? '',
          title: t.title, department: t.department ?? '',
          state: t.state ?? '', city: t.city ?? '', category: t.category ?? '', type: t.tender_type ?? '',
          value: figure(t.estimated_value),
          emd: t.emd_status === 'exempted' ? 'Not required' : figure(t.emd_amount),
          fee: figure(t.tender_fee), published: t.publish_date ?? '', deadline: t.submission_deadline ?? '',
          opening: t.opening_date ?? '', status: t.status, link: t.source_url ?? '',
        }).commit();
      }
      ws.commit();
      await wb.commit();
    })
  );

  // The filter panel's counts, on their own request.
  //
  // These are five GROUP BY aggregates over the whole matching set. They depend
  // only on the filters, never on which page is being read, yet `facets=1` was
  // sent with every search -- so paging, and every debounced keystroke, paid for
  // them again. Separating them means the result list renders as soon as it is
  // ready instead of waiting behind the counts, and a page change costs nothing
  // extra. `facets=1` on the search route still works, for any caller that
  // wants both in one round trip.
  r.get(
    '/facets',
    asyncHandler(async (req, res) => {
      const filters = parseFilters(req.query);
      const facets = await withUserDb(req, (q) => tenderFacets(q, filters, { orgId: req.auth.user.orgId }));
      res.json({ facets });
    })
  );

  r.get(
    '/:tenderId',
    asyncHandler(async (req, res) => {
      const { tenderId } = parse(z.object({ tenderId: idSchema }), req.params);
      const tender = await withUserDb(req, async (q) => {
        const found = await getTender(q, tenderId, { userId: req.auth.user.id, orgId: req.auth.user.orgId });
        // Record the view for the dashboard's "recently viewed" list. Best-effort:
        // a logging failure (e.g. a staff user with no org) must never break the read.
        // Guarded by a table-exists check so the read still works if migration 020
        // has not been applied yet (migrations are manual here, DB_MIGRATE_ON_START=off).
        if (req.auth.user.orgId && (await q.one(`SELECT to_regclass('public.tender_views') AS t`)).t) {
          await q.query(
            `INSERT INTO tender_views (organization_id, user_id, tender_id) VALUES ($1, $2, $3)
             ON CONFLICT (user_id, tender_id) DO UPDATE SET viewed_at = now()`,
            [req.auth.user.orgId, req.auth.user.id, tenderId]
          ).catch(() => {});
        }
        return found;
      });
      res.json({ tender });
    })
  );

  // "Similar past awards" benchmark for one tender — powers the dossier's
  // "What this usually goes for" panel. Reads historical_awards, never writes.
  r.get(
    '/:tenderId/similar-awards',
    asyncHandler(async (req, res) => {
      const { tenderId } = parse(z.object({ tenderId: idSchema }), req.params);
      const payload = await withUserDb(req, (q) => similarAwards(q, tenderId));
      res.json(payload ?? { sampleSize: 0, matchLevel: null });
    })
  );

  // ---- Document download -----------------------------------------------------
  // Streams the tender's document from the source portal through our server, so
  // the portal URL is never shown to the user and nothing is stored on our side.
  r.get(
    '/:tenderId/documents/:docId/file',
    limiters?.documentDownload ?? passthrough,
    asyncHandler(async (req, res) => {
      const { tenderId, docId } = parse(z.object({ tenderId: idSchema, docId: idSchema }), req.params);
      const doc = await withUserDb(req, (q) =>
        q.maybeOne(
          `SELECT d.name, d.url, t.provider_id, t.source_id
             FROM tender_documents d JOIN tenders t ON t.id = d.tender_id
            WHERE d.id = $1 AND d.tender_id = $2`,
          [docId, tenderId]
        ));
      if (!doc) throw notFound('Document not found');

      // A copy someone already fetched through the verification relay. Serving
      // it from here means the portal is asked for a given document once, not
      // once per interested subscriber.
      const stored = await withSystemDb(req, (q) =>
        q.maybeOne('SELECT content_type, size_bytes, bytes FROM tender_document_files WHERE document_id = $1', [docId]));
      if (stored) {
        res.setHeader('Content-Type', stored.content_type);
        res.setHeader('Content-Length', String(stored.size_bytes));
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(documentFileName(doc.name, stored.content_type))}`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(stored.bytes);
        return;
      }

      // GePNIC documents have no durable URL — serve them on demand through the
      // browser worker, which re-opens the tender's detail page in a live session.
      if (config.gepnic.enabled && isGepnicProvider(doc.provider_id)) {
        await streamGepnicDocument(res, doc);
        return;
      }

      if (!doc.url) throw notFound('Document not found');

      // Keep a copy on the way through, so the portal is asked for this file
      // once rather than once per subscriber who opens the tender. Anything too
      // large to hold is streamed straight through as before.
      const kept = await fetchDocumentBuffer(doc.url, { maxBytes: config.gepnic?.relayMaxBytes ?? MAX_PROXY_BYTES })
        .catch((err) => { log.warn('document buffer fetch failed, streaming instead', { docId, error: err.message }); return null; });
      if (kept) {
        await saveRelayedDocument(req, { docId, tenderId, buffer: kept.buffer, contentType: kept.contentType });
        res.setHeader('Content-Type', kept.contentType);
        res.setHeader('Content-Length', String(kept.buffer.length));
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(documentFileName(doc.name, kept.contentType))}`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(kept.buffer);
        return;
      }
      await proxyDocument(doc.url, res, { fileName: pdfFileName(doc.name) });
    })
  );

  // ---- Verification relay for portal-gated documents -------------------------
  // The GePNIC portals give their documents to anyone, with no account and no
  // digital signature, but only after a visitor types a verification code. We do
  // not answer that code for them: these two endpoints show the portal's own
  // challenge to the person who asked for the file, and forward the answer they
  // type. Step one opens a live session and returns the challenge image; step two
  // submits the answer on that same session, stores the file and serves it.
  r.post(
    '/:tenderId/documents/:docId/challenge',
    limiters?.documentDownload ?? passthrough,
    asyncHandler(async (req, res) => {
      const { tenderId, docId } = parse(z.object({ tenderId: idSchema, docId: idSchema }), req.params);
      const doc = await withUserDb(req, (q) =>
        q.maybeOne(
          `SELECT d.name, t.provider_id, t.source_id
             FROM tender_documents d JOIN tenders t ON t.id = d.tender_id
            WHERE d.id = $1 AND d.tender_id = $2`,
          [docId, tenderId]
        ));
      if (!doc) throw notFound('Document not found');
      if (!config.gepnic.enabled) throw badRequest('On-demand document fetching is switched off on this server.');

      const started = await startChallenge(getGepnicManager(), {
        providerId: doc.provider_id,
        tenderSourceId: doc.source_id,
        docName: doc.name,
        userId: req.user?.id ?? null,
      });
      // Some documents are not gated at all; if the file arrived, keep it.
      if (started.file) {
        await saveRelayedDocument(req, { docId, tenderId, ...started.file });
        res.json({ ready: true });
        return;
      }
      res.json({ challengeId: started.challengeId, image: started.image, expiresAt: started.expiresAt });
    })
  );

  r.post(
    '/:tenderId/documents/:docId/challenge/:challengeId',
    limiters?.documentDownload ?? passthrough,
    asyncHandler(async (req, res) => {
      const { tenderId, docId, challengeId } = parse(z.object({
        tenderId: idSchema, docId: idSchema, challengeId: z.string().uuid(),
      }), req.params);
      const { answer } = parse(z.object({ answer: z.string().min(1).max(24) }), req.body ?? {});

      try {
        const file = await submitChallenge(challengeId, answer);
        await saveRelayedDocument(req, { docId, tenderId, ...file });
        res.json({ ready: true });
      } catch (err) {
        // A wrong code is an ordinary outcome, not a failure: the portal issues a
        // fresh image and the user tries again on the same session. Carried in
        // the standard error envelope so the client's ApiError exposes it.
        if (err instanceof CaptchaRejectedError) {
          throw new HttpError(400, err.message, { code: 'captcha_retry', details: { image: err.image } });
        }
        throw err;
      }
    })
  );

  r.delete(
    '/:tenderId/documents/:docId/challenge/:challengeId',
    asyncHandler(async (req, res) => {
      const { challengeId } = parse(z.object({
        tenderId: idSchema, docId: idSchema, challengeId: z.string().uuid(),
      }), req.params);
      cancelChallenge(challengeId);
      res.status(204).end();
    })
  );

  // Same, for a corrigendum's attachment.
  r.get(
    '/:tenderId/corrigenda/documents/:docId/file',
    limiters?.documentDownload ?? passthrough,
    asyncHandler(async (req, res) => {
      const { tenderId, docId } = parse(z.object({ tenderId: idSchema, docId: idSchema }), req.params);
      const doc = await withUserDb(req, (q) =>
        q.maybeOne(
          `SELECT cd.name, cd.url FROM corrigendum_documents cd
             JOIN tender_corrigenda c ON c.id = cd.corrigendum_id
            WHERE cd.id = $1 AND c.tender_id = $2`,
          [docId, tenderId]
        ));
      if (!doc?.url) throw notFound('Document not found');
      await proxyDocument(doc.url, res, { fileName: pdfFileName(doc.name) });
    })
  );

  // ---- Watchlist -------------------------------------------------------------
  r.put(
    '/:tenderId/watch',
    asyncHandler(async (req, res) => {
      const { tenderId } = parse(z.object({ tenderId: idSchema }), req.params);
      const { notes } = parse(z.object({ notes: z.string().trim().max(1000).nullish() }), req.body);
      await withUserDb(req, async (q) => {
        const exists = await q.maybeOne('SELECT 1 AS x FROM tenders WHERE id = $1', [tenderId]);
        if (!exists) throw notFound('Tender not found');
        await q.query(
          `INSERT INTO watchlist_items (organization_id, user_id, tender_id, notes) VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, tender_id) DO UPDATE SET notes = coalesce(EXCLUDED.notes, watchlist_items.notes)`,
          [req.auth.user.orgId, req.auth.user.id, tenderId, notes ?? null]
        );
      });
      res.status(204).end();
    })
  );

  r.delete(
    '/:tenderId/watch',
    asyncHandler(async (req, res) => {
      const { tenderId } = parse(z.object({ tenderId: idSchema }), req.params);
      await withUserDb(req, (q) => q.query('DELETE FROM watchlist_items WHERE user_id = $1 AND tender_id = $2', [req.auth.user.id, tenderId]));
      res.status(204).end();
    })
  );

  return r;
}

export function savedSearchRoutes() {
  const r = Router();
  r.use(requireAuth);

  // ---- Saved searches ----------------------------------------------------------
  r.get(
    '/',
    asyncHandler(async (req, res) => {
      const rows = await withUserDb(req, (q) =>
        q.many('SELECT id, name, query_params, created_at FROM saved_searches WHERE user_id = $1 ORDER BY created_at DESC', [req.auth.user.id])
      );
      res.json({ searches: rows.map((s) => ({ id: s.id, name: s.name, filters: s.query_params, createdAt: s.created_at })) });
    })
  );

  r.post(
    '/',
    asyncHandler(async (req, res) => {
      const { name, filters: rawFilters } = parse(
        z.object({ name: z.string().trim().min(1).max(150), filters: z.record(z.string(), z.unknown()) }),
        req.body
      );
      const filters = parseFilters(rawFilters);
      const saved = await withUserDb(req, async (q) => {
        const { n } = await q.one('SELECT count(*)::int AS n FROM saved_searches WHERE user_id = $1', [req.auth.user.id]);
        if (n >= MAX_SAVED_SEARCHES) throw conflict(`You can keep up to ${MAX_SAVED_SEARCHES} saved searches. Delete one first.`);
        return q.one(
          `INSERT INTO saved_searches (organization_id, user_id, name, query_params) VALUES ($1, $2, $3, $4::jsonb)
           RETURNING id, name, query_params, created_at`,
          [req.auth.user.orgId, req.auth.user.id, name, JSON.stringify(filters)]
        );
      });
      res.status(201).json({ search: { id: saved.id, name: saved.name, filters: saved.query_params, createdAt: saved.created_at } });
    })
  );

  r.delete(
    '/:searchId',
    asyncHandler(async (req, res) => {
      const { searchId } = parse(z.object({ searchId: idSchema }), req.params);
      const done = await withUserDb(req, (q) => q.query('DELETE FROM saved_searches WHERE id = $1 AND user_id = $2', [searchId, req.auth.user.id]));
      if (!done.rowCount) throw notFound('Saved search not found');
      res.status(204).end();
    })
  );

  return r;
}

