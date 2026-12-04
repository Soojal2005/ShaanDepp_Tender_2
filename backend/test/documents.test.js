/**
 * Document building: the catalogue, asking from the portal, asking while
 * registering, and the single staff queue both doors feed.
 *
 * Enforcement is left at its default (off) here, which is also the state every
 * other suite and a fresh deployment run in.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  SYSTEM, anon, createOrg, createUser, makeContext, registerOtp, signIn,
} from './helpers.js';

describe('document building', () => {
  let ctx, orgId, client, colleague, admin, analyst, clientId;

  before(async () => {
    ctx = await makeContext();
    orgId = await createOrg(ctx.db, { name: 'Deepak Traders' });
    clientId = await createUser(ctx.db, { orgId, email: 'client@deepak.test', role: 'subscriber' });
    await createUser(ctx.db, { orgId, email: 'colleague@deepak.test' });
    await createUser(ctx.db, { orgId: ctx.staffOrgId, email: 'analyst@test.local', role: 'platform_admin' });
    client = await signIn(ctx.app, 'client@deepak.test');
    colleague = await signIn(ctx.app, 'colleague@deepak.test');
    admin = await signIn(ctx.app, 'admin@test.local');
    analyst = await signIn(ctx.app, 'analyst@test.local');
  });
  after(async () => { await ctx.close(); });

  it('publishes one catalogue, to the portal and to the registration form alike', async () => {
    const inside = await client.get('/documents/services');
    assert.equal(inside.status, 200);
    const outside = await anon(ctx.app).get('/public/document-services');
    assert.equal(outside.status, 200, 'the registration form can read it without an account');
    assert.deepEqual(
      inside.body.services.map((s) => s.slug),
      outside.body.services.map((s) => s.slug),
      'both doors see exactly the same list'
    );
    assert.ok(inside.body.services.some((s) => s.slug === 'msme-udyam'));
    assert.ok(inside.body.services.every((s) => s.name && s.nameHi), 'every service is translated');
  });

  it('takes several documents in one submission', async () => {
    const res = await client.post('/documents/requests')
      .send({ slugs: ['msme-udyam', 'iso-certification'], note: 'Needed for an upcoming bid' });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.created.map((c) => c.slug).sort(), ['iso-certification', 'msme-udyam']);

    const mine = await client.get('/documents/requests');
    assert.equal(mine.body.requests.length, 2);
    assert.ok(mine.body.requests.every((r) => r.status === 'requested' && r.source === 'dashboard'));
    assert.equal(mine.body.requests[0].userNote, 'Needed for an upcoming bid');
  });

  it('refuses a second request for something already in hand, and points at it', async () => {
    const res = await client.post('/documents/requests').send({ slugs: ['msme-udyam'] });
    assert.equal(res.status, 409);
    assert.ok(res.body.error.details.requestId, 'the existing request is named so the screen can link to it');
    assert.deepEqual(res.body.error.details.alreadyOpen, ['msme-udyam']);
  });

  it('still creates the new ones when only some are already open', async () => {
    const res = await client.post('/documents/requests').send({ slugs: ['msme-udyam', 'gem-seller'] });
    assert.equal(res.status, 201, 'a half-new submission is not rejected wholesale');
    assert.deepEqual(res.body.created.map((c) => c.slug), ['gem-seller']);
    assert.deepEqual(res.body.alreadyOpen.map((c) => c.slug), ['msme-udyam']);
  });

  it('lets someone ask again once the work is finished', async () => {
    const queue = await admin.get('/admin/documents/requests?status=requested');
    const msme = queue.body.requests.find((r) => r.serviceSlug === 'msme-udyam');
    assert.equal((await admin.patch(`/admin/documents/requests/${msme.id}`).send({ status: 'completed' })).status, 204);

    const again = await client.post('/documents/requests').send({ slugs: ['msme-udyam'] });
    assert.equal(again.status, 201, 'a finished request no longer blocks the next one');
    // Put it back so later assertions count a stable queue.
    await admin.patch(`/admin/documents/requests/${again.body.created[0].id}`).send({ status: 'rejected' });
  });

  it('rejects an empty or unknown selection rather than creating nothing quietly', async () => {
    assert.equal((await client.post('/documents/requests').send({})).status, 400);
    assert.equal((await client.post('/documents/requests').send({ slugs: [] })).status, 400);
    assert.equal((await client.post('/documents/requests').send({ slugs: ['no-such-service'] })).status, 400);
  });

  it('shows staff who asked for what, and lets them filter', async () => {
    const all = await admin.get('/admin/documents/requests');
    assert.equal(all.status, 200);
    assert.ok(all.body.requests.length >= 3);
    const one = all.body.requests[0];
    assert.equal(one.user.email, 'client@deepak.test');
    assert.equal(one.organization.name, 'Deepak Traders');
    assert.ok('hasCertificate' in one.msme, 'the MSME answers travel with the request');

    const byStatus = await admin.get('/admin/documents/requests?status=requested');
    assert.ok(byStatus.body.requests.every((r) => r.status === 'requested'));
    const bySource = await admin.get('/admin/documents/requests?source=dashboard');
    assert.ok(bySource.body.requests.every((r) => r.source === 'dashboard'));
    assert.equal((await admin.get('/admin/documents/requests?source=registration')).body.requests.length, 0);
    const bySearch = await admin.get('/admin/documents/requests?search=Deepak');
    assert.ok(bySearch.body.requests.length > 0, 'searching by account name finds them');
    assert.equal((await admin.get('/admin/documents/requests?search=nobody-by-this-name')).body.requests.length, 0);

    const services = await admin.get('/admin/documents/services');
    const iso = services.body.services.find((s) => s.slug === 'iso-certification');
    assert.ok((await admin.get(`/admin/documents/requests?serviceId=${iso.id}`)).body.requests.every((r) => r.serviceSlug === 'iso-certification'));
  });

  it('moves a request through the workflow and timestamps the finish', async () => {
    const queue = await admin.get('/admin/documents/requests?status=requested');
    const target = queue.body.requests[0];
    for (const status of ['under_review', 'awaiting_information', 'in_progress']) {
      assert.equal((await admin.patch(`/admin/documents/requests/${target.id}`).send({ status })).status, 204);
    }
    assert.equal((await admin.patch(`/admin/documents/requests/${target.id}`)
      .send({ status: 'completed', adminNote: 'Certificate issued and emailed.' })).status, 204);

    const mine = await client.get('/documents/requests');
    const done = mine.body.requests.find((r) => r.id === target.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.adminNote, 'Certificate issued and emailed.');
    assert.ok(done.completedAt, 'finishing is dated');

    assert.equal((await admin.patch(`/admin/documents/requests/${target.id}`).send({ status: 'nonsense' })).status, 400);
    assert.equal((await admin.patch(`/admin/documents/requests/${target.id}`).send({})).status, 400);
    assert.equal((await admin.patch('/admin/documents/requests/999999').send({ status: 'completed' })).status, 404);
  });

  it('lets analysts and case managers work the queue, but not customers', async () => {
    assert.equal((await analyst.get('/admin/documents/requests')).status, 200);
    assert.equal((await client.get('/admin/documents/requests')).status, 403);
    assert.equal((await client.patch('/admin/documents/requests/1').send({ status: 'completed' })).status, 403);
  });

  it("keeps one person out of another person's requests", async () => {
    assert.deepEqual((await colleague.get('/documents/requests')).body.requests, []);
    const colleagueId = (await ctx.db.withContext(SYSTEM, (q) =>
      q.one('SELECT id FROM users WHERE email = $1', ['colleague@deepak.test']))).id;
    const seen = await ctx.db.withContext({ scope: 'tenant', orgId, userId: colleagueId }, async (q) =>
      (await q.many('SELECT id FROM document_requests')).length);
    assert.equal(seen, 0, 'row-level security hides them even from a raw select');
    const own = await ctx.db.withContext({ scope: 'tenant', orgId, userId: clientId }, async (q) =>
      (await q.many('SELECT id FROM document_requests')).length);
    assert.ok(own > 0);
  });

  it('requires sign-in', async () => {
    assert.equal((await anon(ctx.app).get('/documents/requests')).status, 401);
    assert.equal((await anon(ctx.app).post('/documents/requests')).status, 401);
  });

  // --------------------------------------------------------------------------
  // The registration door. No account exists when the answers are given, so the
  // requests can only be made at the moment staff approve the registration.
  // --------------------------------------------------------------------------
  describe('asked for while registering', () => {
    const email = 'founder@newco.test';
    let enquiryId;

    it('stores the MSME answers and the chosen documents on the registration', async () => {
      const otp = await registerOtp(ctx.app, ctx.db, email);
      const sent = await anon(ctx.app).post('/public/enquiries').send({
        name: 'Nikhil Founder', company: 'NewCo Engineering', email, phone: '9876500000',
        kind: 'access_request', city: 'Indore', state: 'Madhya Pradesh', industry: 'Civil Construction & Works',
        keywords: 'road, culvert', consent: true, otp, language: 'EN',
        hasMsmeCertificate: false,
        msmeHelpRequested: true,
        documentServices: ['digital-signature', 'gem-seller'],
      });
      assert.equal(sent.status, 201, JSON.stringify(sent.body));

      const row = await ctx.db.withContext(SYSTEM, (q) => q.one(
        `SELECT id, has_msme_certificate, msme_help_requested, document_service_slugs
           FROM enquiries WHERE email = $1`, [email]));
      enquiryId = row.id;
      assert.equal(row.has_msme_certificate, false);
      assert.equal(row.msme_help_requested, true);
      assert.deepEqual(row.document_service_slugs.sort(), ['digital-signature', 'gem-seller']);
    });

    it('registration still works for someone who answers nothing', async () => {
      const other = 'plain@newco.test';
      const otp = await registerOtp(ctx.app, ctx.db, other);
      const sent = await anon(ctx.app).post('/public/enquiries').send({
        name: 'Plain Person', company: 'Plain Co', email: other, phone: '9876500001',
        kind: 'access_request', city: 'Bhopal', state: 'Madhya Pradesh', industry: 'Other',
        consent: true, otp, language: 'EN',
      });
      assert.equal(sent.status, 201, 'the document questions are optional');
      const row = await ctx.db.withContext(SYSTEM, (q) => q.one(
        `SELECT has_msme_certificate, msme_help_requested, document_service_slugs FROM enquiries WHERE email = $1`, [other]));
      assert.equal(row.has_msme_certificate, null, 'not asked is not the same as "no"');
      assert.equal(row.msme_help_requested, false);
      assert.deepEqual(row.document_service_slugs, []);
    });

    it('turns them into real requests when the account is approved', async () => {
      const approved = await admin.post(`/admin/enquiries/${enquiryId}/approve`).send({
        role: 'subscriber', target: 'new_org', planCode: 'standard',
      });
      assert.equal(approved.status, 201, JSON.stringify(approved.body));
      // MSME help plus the two chosen documents — three requests, not two.
      assert.deepEqual(
        approved.body.documentRequests.map((d) => d.slug).sort(),
        ['digital-signature', 'gem-seller', 'msme-udyam']
      );

      const queue = await admin.get('/admin/documents/requests?source=registration');
      assert.equal(queue.body.requests.length, 3);
      assert.ok(queue.body.requests.every((r) => r.user.email === email));
      assert.equal(queue.body.requests[0].msme.hasCertificate, false, 'the answers are on the account too');
      assert.equal(queue.body.requests[0].msme.helpRequested, true);
    });

    it('does not duplicate the MSME request when the same person asks again from the portal', async () => {
      const founder = await signIn(ctx.app, email).catch(() => null);
      // The invited user has no password yet, so ask on their behalf the way the
      // portal would and check the database rule rather than the screen.
      const userId = (await ctx.db.withContext(SYSTEM, (q) =>
        q.one('SELECT id FROM users WHERE email = $1', [email]))).id;
      const orgRow = (await ctx.db.withContext(SYSTEM, (q) =>
        q.one('SELECT organization_id FROM users WHERE id = $1', [userId])));
      const { createRequests } = await import('../src/services/documents.js');

      await assert.rejects(
        () => ctx.db.withContext(SYSTEM, (q) => createRequests(q, { user: null, ip: null }, {
          orgId: orgRow.organization_id, userId, slugs: ['msme-udyam'], source: 'dashboard',
        })),
        (err) => err.status === 409,
        'the registration request already holds the slot'
      );
      assert.equal(founder, null, 'an invited user cannot sign in until they set a password');

      const count = await ctx.db.withContext(SYSTEM, async (q) =>
        (await q.many(`SELECT r.id FROM document_requests r JOIN document_services s ON s.id = r.service_id
                        WHERE r.user_id = $1 AND s.slug = 'msme-udyam'`, [userId])).length);
      assert.equal(count, 1, 'still exactly one MSME request for this person');
    });
  });
});
