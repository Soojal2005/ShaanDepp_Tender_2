/**
 * The human-in-the-loop document relay.
 *
 * GePNIC gives its bid documents to anyone — no account, no digital signature —
 * but only after a visitor types a verification code. These tests pin the two
 * properties that matter: the code is never answered by us (the relay only
 * carries the answer it is given), and a session is never left pinned open.
 *
 * The gate-page fixture is the real structure, read from eprocure.gov.in on
 * 27 November 2026, including the Tapestry hidden fields that must be echoed
 * back and the inline data: URI the challenge image arrives as.
 */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  CaptchaRejectedError, _clearChallenges, cancelChallenge,
  parseGatePage, readPortalReply, startChallenge, submitChallenge,
} from '../src/services/gepnic/relay.js';

const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMsAAAAu';

const GATE_HTML = `<html><body>
  <form action="/eprocure/app" method="post">
    <input type="hidden" name="formids" value="tokenSecret,If_17,captchaText">
    <input type="hidden" name="seedids" value="ZH4sIAAAAAAAAAE2PTU7DMBC">
    <input type="hidden" name="component" value="frmCaptcha">
    <input type="hidden" name="page" value="DocDownCaptcha">
    <input type="hidden" name="service" value="direct">
    <input type="hidden" name="session" value="T">
    <input type="hidden" name="submitmode" value="">
    <input type="hidden" name="submitname" value="">
    <input type="hidden" name="tokenSecret" value="SP9K388Z527112026165646">
    <input type="hidden" name="If_17" value="F">
    Enter Captcha <img id="captchaImage" src="${IMAGE}">
    <input type="text" name="captchaText">
    <input type="submit" name="Submit" value="Submit">
  </form>
</body></html>`;

const PDF = Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.from(' tender notice bytes')]);
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(' bundle')]);

/**
 * A stand-in for the session manager. `replies` is consulted for each POST, so a
 * test can hand back a wrong-code page first and the file second.
 */
function fakeManager({ first = GATE_HTML, replies = [PDF] } = {}) {
  const calls = { gets: [], posts: [], released: 0 };
  return {
    calls,
    async executeWithPage(portal, fn) {
      const st = {
        context: {
          request: {
            async get(url) {
              calls.gets.push(url);
              const body = Buffer.from(first);
              return { status: () => 200, ok: () => true, body: async () => body };
            },
            async post(url, opts) {
              calls.posts.push({ url, form: opts.form });
              const next = replies.shift() ?? PDF;
              const body = Buffer.isBuffer(next) ? next : Buffer.from(next);
              return { status: () => 200, ok: () => true, body: async () => body };
            },
          },
        },
      };
      try {
        return await fn({}, st);
      } finally {
        calls.released += 1; // the manager frees its slot when the callback ends
      }
    },
  };
}

const locate = async () => 'https://eprocure.gov.in/eprocure/app?component=%24DirectLink_8';

describe('GePNIC document relay (the user answers, we only carry it)', () => {
  afterEach(() => { _clearChallenges(); });

  it('reads the challenge image and every field the portal wants echoed back', () => {
    const gate = parseGatePage(GATE_HTML, { baseUrl: 'https://eprocure.gov.in' });
    assert.equal(gate.image, IMAGE);
    assert.equal(gate.form.url, 'https://eprocure.gov.in/eprocure/app');
    assert.equal(gate.form.method, 'post');
    assert.equal(gate.form.answerField, 'captchaText');
    // The Tapestry state fields are what make the POST acceptable.
    assert.equal(gate.form.fields.tokenSecret, 'SP9K388Z527112026165646');
    assert.equal(gate.form.fields.formids, 'tokenSecret,If_17,captchaText');
    assert.equal(gate.form.fields.seedids, 'ZH4sIAAAAAAAAAE2PTU7DMBC');
    assert.equal(gate.form.fields.If_17, 'F');
  });

  it('tells a returned file apart from another gate page', () => {
    assert.equal(readPortalReply(PDF).kind, 'file');
    assert.equal(readPortalReply(PDF).contentType, 'application/pdf');
    assert.equal(readPortalReply(ZIP).kind, 'file');
    assert.equal(readPortalReply(ZIP).contentType, 'application/zip');
    assert.equal(readPortalReply(Buffer.from(GATE_HTML)).kind, 'captcha');
  });

  it('hands the challenge to the caller without answering it', async () => {
    const manager = fakeManager();
    const started = await startChallenge(manager, { providerId: 'cppp', tenderSourceId: 'T1', docName: 'NIT.pdf', locate });
    assert.equal(started.image, IMAGE);
    assert.ok(started.challengeId);
    assert.ok(started.expiresAt > Date.now());
    // Nothing has been submitted: we are waiting on a human.
    assert.equal(manager.calls.posts.length, 0);
    cancelChallenge(started.challengeId);
  });

  it('submits exactly the answer it was given, on the same session', async () => {
    const manager = fakeManager({ replies: [PDF] });
    const started = await startChallenge(manager, { providerId: 'cppp', tenderSourceId: 'T1', docName: 'NIT.pdf', locate });
    const file = await submitChallenge(started.challengeId, 'A7K2P');
    assert.equal(file.contentType, 'application/pdf');
    assert.ok(file.buffer.subarray(0, 4).equals(Buffer.from('%PDF')));
    assert.equal(manager.calls.posts.length, 1);
    const sent = manager.calls.posts[0].form;
    assert.equal(sent.captchaText, 'A7K2P', 'the user-typed code, unmodified');
    assert.equal(sent.tokenSecret, 'SP9K388Z527112026165646', 'the page state is echoed back');
  });

  it('returns a fresh image when the portal refuses the code, keeping the session', async () => {
    const manager = fakeManager({ replies: [GATE_HTML, PDF] });
    const started = await startChallenge(manager, { providerId: 'cppp', tenderSourceId: 'T1', docName: 'NIT.pdf', locate });
    await assert.rejects(
      () => submitChallenge(started.challengeId, 'WRONG'),
      (err) => err instanceof CaptchaRejectedError && typeof err.image === 'string',
    );
  });

  it('refuses an empty answer without troubling the portal', async () => {
    const manager = fakeManager();
    const started = await startChallenge(manager, { providerId: 'cppp', tenderSourceId: 'T1', docName: 'NIT.pdf', locate });
    await assert.rejects(() => submitChallenge(started.challengeId, '   '), CaptchaRejectedError);
    assert.equal(manager.calls.posts.length, 0);
    cancelChallenge(started.challengeId);
  });

  it('frees the session when the user abandons the challenge', async () => {
    const manager = fakeManager();
    const started = await startChallenge(manager, { providerId: 'cppp', tenderSourceId: 'T1', docName: 'NIT.pdf', locate });
    assert.equal(manager.calls.released, 0, 'the session is held while a challenge is pending');
    cancelChallenge(started.challengeId);
    await new Promise((r) => setImmediate(r));
    assert.equal(manager.calls.released, 1, 'cancelling must release it');
  });

  it('rejects a submit for a challenge it does not know', async () => {
    await assert.rejects(
      () => submitChallenge('11111111-2222-3333-4444-555555555555', 'ABCDE'),
      /expired|start again/i,
    );
  });

  it('serves the file directly when the portal does not challenge at all', async () => {
    const manager = fakeManager({ first: PDF });
    const started = await startChallenge(manager, { providerId: 'cppp', tenderSourceId: 'T1', docName: 'NIT.pdf', locate });
    assert.ok(started.file, 'an ungated document needs no round trip through the user');
    assert.equal(started.file.contentType, 'application/pdf');
  });
});
