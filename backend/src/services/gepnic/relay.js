/**
 * Human-in-the-loop document relay for the GePNIC portals.
 *
 * Those portals publish their bid documents free to anyone — no account, no
 * digital signature — but serve the file only after a visitor types a
 * verification code. We do not solve that code. Instead the portal's own
 * challenge image is shown to the person who asked for the document, they type
 * it, and we forward that single answer on the same session. A human sees and
 * answers the challenge, which is what it is there for; we are only carrying it
 * between the user and the portal.
 *
 * The flow spans two HTTP requests, so the browser session has to stay alive in
 * between. Rather than manage a second session lifecycle, the work parks inside
 * the session manager's own `executeWithPage`: the callback fetches the gate
 * page, hands the challenge back to the first request, then waits for the
 * answer before finishing. The manager's slot stays held for that time, which is
 * the honest accounting — a pending challenge really is occupying a session.
 *
 * Shape of the gate page, verified live on 27 November 2026:
 *   POST /eprocure/app
 *     page=DocDownCaptcha  component=frmCaptcha  service=direct  session=T
 *     formids=tokenSecret,If_17,captchaText   seedids=<base64 state>
 *     tokenSecret=<per-page>   If_17=F   captchaText=<the answer>   Submit
 * The image arrives inline as a data: URI (id="captchaImage"), so there is no
 * second request to make and nothing to proxy.
 */
import { randomUUID } from 'node:crypto';
import * as cheerio from 'cheerio';
import { config } from '../../config.js';
import { log } from '../../log.js';
import { documentLocator, DocumentUnavailableError, openListing, openTenderDetail, workerPortal } from './download.js';

/** The user's answer was refused by the portal. Carries a fresh challenge. */
export class CaptchaRejectedError extends Error {
  constructor(image) {
    super('That code did not match. The portal issued a new one.');
    this.name = 'CaptchaRejectedError';
    this.image = image;
  }
}

/** File kinds we accept back from the portal, by their own leading bytes. */
const SIGNATURES = [
  { magic: Buffer.from('%PDF'), contentType: 'application/pdf', ext: 'pdf' },
  { magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]), contentType: 'application/zip', ext: 'zip' },
  { magic: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), contentType: 'application/vnd.ms-excel', ext: 'xls' },
];

const pending = new Map();

/**
 * Walk the live listing to the tender's detail page and resolve the document's
 * link. Separated from the relay so a test can stand in for the whole browser
 * journey, and because it is exactly the part download.js already solved.
 */
export async function locateDocumentUrl(page, portal, tenderSourceId, docName, { timeoutMs, maxPages }) {
  await openListing(page, portal, timeoutMs);
  await openTenderDetail(page, portal, tenderSourceId, { timeoutMs, maxPages });

  const { byName, any } = documentLocator(page, docName);
  const anchor = byName && (await byName.count().catch(() => 0)) ? byName.first() : any.first();
  if (!(await anchor.count().catch(() => 0))) {
    throw new DocumentUnavailableError('No document link was found on the tender page.');
  }
  const href = await anchor.getAttribute('href').catch(() => null);
  if (!href) throw new DocumentUnavailableError('The document link could not be read.');
  return new URL(href, portal.baseUrl).toString();
}


/** Pull the captcha image and every form field the portal wants back. */
export function parseGatePage(html, { baseUrl } = {}) {
  const $ = cheerio.load(html || '');
  const image = $('#captchaImage').attr('src')
    ?? $('img[src^="data:image"]').first().attr('src')
    ?? null;

  // The form we want is the one carrying the answer field.
  let form = null;
  $('form').each((_, f) => {
    if (form) return;
    if ($(f).find('input[name="captchaText"], input[name="captcha"]').length) form = f;
  });
  if (!form) return { image, form: null };

  const fields = {};
  $(form).find('input,select,textarea').each((_, el) => {
    const name = $(el).attr('name');
    if (!name) return;
    const type = String($(el).attr('type') || '').toLowerCase();
    if (type === 'submit') { fields[name] = $(el).attr('value') ?? 'Submit'; return; }
    fields[name] = $(el).attr('value') ?? '';
  });
  const action = $(form).attr('action') || '';
  return {
    image,
    form: {
      url: baseUrl ? new URL(action || '/', baseUrl).toString() : action,
      method: String($(form).attr('method') || 'post').toLowerCase(),
      fields,
      answerField: 'captchaText' in fields ? 'captchaText' : 'captcha',
    },
  };
}

/** Identify what came back: a file, or another gate page. */
export function readPortalReply(buffer, html) {
  const signature = SIGNATURES.find((s) => buffer.subarray(0, s.magic.length).equals(s.magic));
  if (signature) return { kind: 'file', contentType: signature.contentType, ext: signature.ext };
  const text = html ?? buffer.toString('utf8');
  if (/captcha/i.test(text)) return { kind: 'captcha' };
  return { kind: 'unknown' };
}

function reap() {
  const now = Date.now();
  for (const [id, entry] of pending) {
    if (entry.expiresAt <= now) {
      pending.delete(id);
      entry.reject(new DocumentUnavailableError('The download request timed out. Please try again.'));
    }
  }
}

/**
 * Open a session, reach the document, and return the portal's challenge.
 *
 * @returns {Promise<{challengeId: string, image: string, expiresAt: number}>}
 */
export function startChallenge(manager, { providerId, tenderSourceId, docName, userId = null, locate = locateDocumentUrl }) {
  reap();
  const portal = workerPortal(providerId);
  if (!portal) throw new DocumentUnavailableError('Not a supported GePNIC portal.');
  const ttlMs = config.gepnic?.relayTtlMs ?? 180_000;
  const maxBytes = config.gepnic?.relayMaxBytes ?? 25 * 1024 * 1024;
  const timeoutMs = config.gepnic?.timeoutMs ?? 30_000;
  const maxPages = config.gepnic?.locateMaxPages ?? 40;
  const challengeId = randomUUID();

  return new Promise((handBack, failStart) => {
    let started = false;
    const run = manager.executeWithPage(portal, async (page, st) => {
      const docUrl = await locate(page, portal, tenderSourceId, docName, { timeoutMs, maxPages });

      // Ask for the file. On these portals that returns the gate page.
      const first = await st.context.request.get(docUrl, { timeout: timeoutMs, maxRedirects: 5 });
      const firstBody = Buffer.from(await first.body());
      const firstReply = readPortalReply(firstBody);
      if (firstReply.kind === 'file') {
        // No challenge at all — hand the file straight back.
        handBack({ challengeId, image: null, expiresAt: Date.now() + ttlMs, file: { buffer: firstBody, ...firstReply } });
        started = true;
        return { buffer: firstBody, ...firstReply };
      }

      const gate = parseGatePage(firstBody.toString('utf8'), { baseUrl: portal.baseUrl });
      if (!gate.image || !gate.form) {
        throw new DocumentUnavailableError('The portal did not return a challenge we can show you.');
      }

      // Park here until the user answers, then submit on this same session.
      const answer = await new Promise((resolveAnswer, rejectAnswer) => {
        pending.set(challengeId, {
          expiresAt: Date.now() + ttlMs,
          resolve: resolveAnswer,
          reject: rejectAnswer,
          gate,
          userId,
          providerId,
          tenderSourceId,
        });
        handBack({ challengeId, image: gate.image, expiresAt: Date.now() + ttlMs });
        started = true;
      });

      const entry = pending.get(challengeId);
      const form = entry?.gate?.form ?? gate.form;
      const res = await st.context.request.post(form.url, {
        form: { ...form.fields, [form.answerField]: answer },
        timeout: timeoutMs,
        maxRedirects: 5,
      });
      const body = Buffer.from(await res.body());
      if (body.length > maxBytes) throw new DocumentUnavailableError('That document is larger than we can store.');
      const reply = readPortalReply(body);
      if (reply.kind === 'file') {
        log.info('gepnic relay download complete', { portal: portal.id, tender: tenderSourceId, bytes: body.length });
        pending.delete(challengeId);
        return { buffer: body, ...reply };
      }
      if (reply.kind === 'captcha') {
        // Keep the session alive and let the user try the new image.
        const next = parseGatePage(body.toString('utf8'), { baseUrl: portal.baseUrl });
        if (next.image && next.form) {
          const live = pending.get(challengeId);
          if (live) live.gate = next;
          throw new CaptchaRejectedError(next.image);
        }
      }
      throw new DocumentUnavailableError('The portal did not return the document.');
    });

    // A failure before the challenge was handed back is the caller's error to
            // see. After that point the submit request is awaiting `run` and will
            // surface it there, so swallowing it here only prevents an unhandled
            // rejection.
    run.catch((err) => {
      if (!started) { pending.delete(challengeId); pending.delete(`${challengeId}:run`); failStart(err); }
    });
    // The submit request awaits this to get the file (or the error).
    pending.set(`${challengeId}:run`, { run, expiresAt: Date.now() + ttlMs + 60_000 });
  });
}

/**
 * Forward the user's answer and wait for the portal's reply.
 * @returns {Promise<{buffer: Buffer, contentType: string, ext: string}>}
 */
export async function submitChallenge(challengeId, answer) {
  reap();
  const entry = pending.get(challengeId);
  const holder = pending.get(`${challengeId}:run`);
  if (!entry || !holder) throw new DocumentUnavailableError('That download request has expired. Please start again.');
  const text = String(answer ?? '').trim();
  if (!text) throw new CaptchaRejectedError(entry.gate?.image ?? null);

  entry.resolve(text);
  try {
    return await holder.run;
  } finally {
    pending.delete(challengeId);
    pending.delete(`${challengeId}:run`);
  }
}

/** Let go of a challenge the user abandoned, so the session slot is freed. */
export function cancelChallenge(challengeId) {
  const entry = pending.get(challengeId);
  if (entry?.reject) entry.reject(new DocumentUnavailableError('Cancelled.'));
  pending.delete(challengeId);
  pending.delete(`${challengeId}:run`);
}

/** Tests and shutdown: drop everything without waiting for the reaper. */
export function _clearChallenges() {
  for (const [id] of pending) pending.delete(id);
}
