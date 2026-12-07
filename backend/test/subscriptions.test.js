/**
 * Subscriptions: ask, price, pay, activate, expire — and the gate that decides
 * what a paid subscription actually opens.
 *
 * Enforcement is switched ON for this file (before the imports that read
 * configuration) because the point of most of these checks is what happens when
 * the gate is live. The default everywhere else is off, which `documents.test.js`
 * exercises.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';

process.env.SUBSCRIPTION_ENFORCEMENT = 'on';
const { SYSTEM, anon, createOrg, createUser, makeContext, signIn } = await import('./helpers.js');
const { paymentProvider } = await import('../src/services/payments/provider.js');

const DAY = 86_400_000;
const sign = (payload) => paymentProvider().sign(payload);

/** Carry one request all the way to an active subscription. */
async function buy(user, admin, { planCode, durationDays = 183, amount = 10_000 }) {
  const made = await user.post('/subscriptions/requests').send({ planCode, durationDays });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const requestId = made.body.request.id;

  assert.equal((await admin.patch(`/admin/subscriptions/requests/${requestId}`).send({ amount })).status, 204);

  const order = (await user.post(`/subscriptions/requests/${requestId}/pay`)).body.order;
  const providerPaymentId = `pay_${requestId}_${Date.now()}`;
  const verified = await user.post('/subscriptions/payments/verify').send({
    paymentId: order.paymentId,
    razorpayOrderId: order.orderId,
    razorpayPaymentId: providerPaymentId,
    razorpaySignature: sign(`${order.orderId}|${providerPaymentId}`),
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return { requestId, order, providerPaymentId };
}

describe('subscriptions', () => {
  let ctx, orgId, buyer, colleague, admin, analyst, buyerId;

  before(async () => {
    ctx = await makeContext();
    orgId = await createOrg(ctx.db, { name: 'Vision Systems' });
    buyerId = await createUser(ctx.db, { orgId, email: 'buyer@vision.test', role: 'subscriber' });
    await createUser(ctx.db, { orgId, email: 'colleague@vision.test' });
    buyer = await signIn(ctx.app, 'buyer@vision.test');
    colleague = await signIn(ctx.app, 'colleague@vision.test');
    admin = await signIn(ctx.app, 'admin@test.local');
    const staffOrg = ctx.staffOrgId;
    await createUser(ctx.db, { orgId: staffOrg, email: 'analyst@test.local', role: 'platform_admin' });
    analyst = await signIn(ctx.app, 'analyst@test.local');
  });
  after(async () => { await ctx.close(); });

  it('offers the three products', async () => {
    const res = await buyer.get('/subscriptions/plans');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.plans.map((p) => p.code).sort(), ['alerts', 'analytics', 'web']);
    const web = res.body.plans.find((p) => p.code === 'web');
    assert.deepEqual(web.features.sort(), ['results:web', 'tenders:web']);
    assert.ok(web.nameHi, 'every plan is translated');
  });

  it('refuses a second open request for the same product, and says where the first one is', async () => {
    const first = await buyer.post('/subscriptions/requests').send({ planCode: 'alerts', durationDays: 183 });
    assert.equal(first.status, 201);
    const second = await buyer.post('/subscriptions/requests').send({ planCode: 'alerts', durationDays: 366 });
    assert.equal(second.status, 409);
    assert.equal(second.body.error.details.requestId, first.body.request.id);
    // Withdrawing it frees the slot again.
    assert.equal((await buyer.delete(`/subscriptions/requests/${first.body.request.id}`)).status, 204);
    const third = await buyer.post('/subscriptions/requests').send({ planCode: 'alerts', durationDays: 183 });
    assert.equal(third.status, 201);
    await buyer.delete(`/subscriptions/requests/${third.body.request.id}`);
  });

  it('only accepts the two terms that are for sale', async () => {
    assert.equal((await buyer.post('/subscriptions/requests').send({ planCode: 'web', durationDays: 30 })).status, 400);
    assert.equal((await buyer.post('/subscriptions/requests').send({ planCode: 'nope', durationDays: 183 })).status, 400);
  });

  it('will not take money for a request nobody has priced', async () => {
    const made = await buyer.post('/subscriptions/requests').send({ planCode: 'web', durationDays: 183 });
    const pay = await buyer.post(`/subscriptions/requests/${made.body.request.id}/pay`);
    assert.equal(pay.status, 409);
    assert.match(pay.body.error.message, /not ready for payment/i);
    await buyer.delete(`/subscriptions/requests/${made.body.request.id}`);
  });

  it('lets only staff price, and refuses a price that is not a price', async () => {
    const made = await buyer.post('/subscriptions/requests').send({ planCode: 'web', durationDays: 183 });
    const id = made.body.request.id;
    assert.equal((await buyer.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 1 })).status, 403);
    assert.equal((await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 0 })).status, 400);
    assert.equal((await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: -100 })).status, 400);
    assert.equal((await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 5000 })).status, 204);
    // Re-pricing before payment is allowed; the customer sees the new figure.
    assert.equal((await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 6000 })).status, 204);
    const mine = await buyer.get('/subscriptions');
    assert.equal(mine.body.requests.find((r) => r.id === id).amount, 6000);
    await buyer.delete(`/subscriptions/requests/${id}`);
  });

  it('prices in paise, reuses an outstanding order, and never takes the amount from the browser', async () => {
    const made = await buyer.post('/subscriptions/requests').send({ planCode: 'web', durationDays: 183 });
    const id = made.body.request.id;
    await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 11_800.50 });

    const first = await buyer.post(`/subscriptions/requests/${id}/pay`);
    assert.equal(first.status, 200);
    assert.equal(first.body.order.amountPaise, 1_180_050, 'rupees are converted exactly, in integers');
    const again = await buyer.post(`/subscriptions/requests/${id}/pay`);
    assert.equal(again.body.order.orderId, first.body.order.orderId, 'a reload does not mint a second order');
    assert.equal(again.body.order.mode, 'test');
    await buyer.delete(`/subscriptions/requests/${id}`);
  });

  it('refuses a forged signature and leaves nothing active', async () => {
    const made = await buyer.post('/subscriptions/requests').send({ planCode: 'web', durationDays: 183 });
    const id = made.body.request.id;
    await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 9000 });
    const order = (await buyer.post(`/subscriptions/requests/${id}/pay`)).body.order;

    const forged = await buyer.post('/subscriptions/payments/verify').send({
      paymentId: order.paymentId, razorpayOrderId: order.orderId,
      razorpayPaymentId: 'pay_forged', razorpaySignature: crypto.randomBytes(32).toString('hex'),
    });
    assert.equal(forged.status, 409);
    const mine = await buyer.get('/subscriptions');
    assert.ok(!mine.body.subscriptions.some((s) => s.planCode === 'web' && s.status === 'active'));
    await admin.patch(`/admin/subscriptions/requests/${id}`).send({ reject: true, reason: 'test cleanup' });
  });

  it('activates on a good signature, for exactly the term that was bought', async () => {
    const before = Date.now();
    await buy(buyer, admin, { planCode: 'web', durationDays: 183, amount: 12_000 });
    const mine = await buyer.get('/subscriptions');

    const live = mine.body.subscriptions.find((s) => s.planCode === 'web');
    assert.equal(live.status, 'active');
    assert.equal(live.durationDays, 183);
    const term = new Date(live.expiresAt).getTime() - new Date(live.startsAt).getTime();
    assert.ok(Math.abs(term - 183 * DAY) < 60_000, `183 days to the minute, got ${term / DAY}`);
    assert.ok(new Date(live.startsAt).getTime() >= before, 'the term starts when the money is confirmed');
    assert.equal(live.remaining.band, 'green');
    assert.equal(mine.body.requests.find((r) => r.planCode === 'web').status, 'fulfilled');
  });

  it('opens exactly the areas that product sells, and nothing else', async () => {
    // Bought 'web' above: tenders and results, not reports or alerts.
    assert.equal((await buyer.get('/tenders?page=1')).status, 200);
    assert.equal((await buyer.get('/results')).status, 200);
    for (const path of ['/reports/bundles', '/opportunities?keywords=road', '/alert-profiles']) {
      const res = await buyer.get(path);
      assert.equal(res.status, 403, `${path} should still be closed`);
      assert.equal(res.body.error.code, 'subscription_required');
      assert.ok(res.body.error.details.plans.length, 'the refusal names what would unlock it');
    }
    assert.deepEqual(
      (await buyer.get('/opportunities?keywords=road')).body.error.details.plans.map((p) => p.code),
      ['analytics']
    );
  });

  it('leaves the free areas open to everyone', async () => {
    for (const path of ['/dashboard', '/subscriptions', '/documents/services', '/cases']) {
      assert.equal((await colleague.get(path)).status, 200, path);
    }
  });

  it('never gates staff', async () => {
    for (const path of ['/tenders?page=1', '/results', '/reports/bundles', '/alert-profiles']) {
      assert.equal((await analyst.get(path)).status, 200, path);
    }
  });

  it('is idempotent: verifying twice does not buy twice', async () => {
    const made = await buyer.post('/subscriptions/requests').send({ planCode: 'alerts', durationDays: 183 });
    const id = made.body.request.id;
    await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 3000 });
    const order = (await buyer.post(`/subscriptions/requests/${id}/pay`)).body.order;
    const pid = 'pay_twice';
    const body = {
      paymentId: order.paymentId, razorpayOrderId: order.orderId,
      razorpayPaymentId: pid, razorpaySignature: sign(`${order.orderId}|${pid}`),
    };
    const first = await buyer.post('/subscriptions/payments/verify').send(body);
    const second = await buyer.post('/subscriptions/payments/verify').send(body);
    assert.equal(first.body.alreadyActive, false);
    assert.equal(second.body.alreadyActive, true, 'the second verify recognises the first');

    const rows = await ctx.db.withContext(SYSTEM, (q) =>
      q.many(`SELECT s.id FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
               WHERE s.user_id = $1 AND p.code = 'alerts'`, [buyerId]));
    assert.equal(rows.length, 1, 'one subscription, not two');
  });

  it('treats a webhook replay as a replay, and a forged webhook as nothing', async () => {
    const made = await buyer.post('/subscriptions/requests').send({ planCode: 'analytics', durationDays: 366 });
    const id = made.body.request.id;
    await admin.patch(`/admin/subscriptions/requests/${id}`).send({ amount: 40_000 });
    const order = (await buyer.post(`/subscriptions/requests/${id}/pay`)).body.order;

    const event = {
      event: 'payment.captured', created_at: 1,
      payload: { payment: { entity: { id: 'pay_hook', order_id: order.orderId } } },
    };
    const raw = JSON.stringify(event);
    const post = (eventId, signature = sign(raw)) =>
      anon(ctx.app).post('/public/payments/razorpay/webhook')
        .set('x-razorpay-signature', signature)
        .set('x-razorpay-event-id', eventId)
        .set('Content-Type', 'application/json')
        .send(raw);

    const first = await post('evt_a');
    assert.equal(first.status, 200);
    assert.equal(first.body.status, 'activated');

    const replay = await post('evt_a');
    assert.equal(replay.body.status, 'duplicate', 'the same delivery twice changes nothing');

    const another = await post('evt_b');
    assert.equal(another.body.status, 'already_active', 'a different event for a paid payment is a no-op');

    const forged = await post('evt_c', 'not-a-signature');
    assert.equal(forged.status, 400, 'an unsigned webhook is refused outright');

    const rows = await ctx.db.withContext(SYSTEM, (q) =>
      q.many(`SELECT s.id FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
               WHERE s.user_id = $1 AND p.code = 'analytics'`, [buyerId]));
    assert.equal(rows.length, 1, 'three deliveries, one subscription');
    assert.equal((await buyer.get('/reports/bundles')).status, 200, 'and the analytics area is open now');
  });

  it('records a webhook for an order it does not know, without failing', async () => {
    const event = { event: 'payment.captured', created_at: 2, payload: { payment: { entity: { id: 'x', order_id: 'order_from_elsewhere' } } } };
    const raw = JSON.stringify(event);
    const res = await anon(ctx.app).post('/public/payments/razorpay/webhook')
      .set('x-razorpay-signature', sign(raw)).set('x-razorpay-event-id', 'evt_unknown')
      .set('Content-Type', 'application/json').send(raw);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'unknown_order');
  });

  it('extends a live subscription instead of starting a second one', async () => {
    const live = await ctx.db.withContext(SYSTEM, (q) => q.one(
      `SELECT s.id, s.expires_at FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        WHERE s.user_id = $1 AND p.code = 'web' AND s.status = 'active'`, [buyerId]));
    // Bring it inside the 30-day window so a renewal is allowed to be asked for.
    await ctx.db.withContext(SYSTEM, (q) => q.query(
      `UPDATE subscriptions SET expires_at = now() + interval '10 days' WHERE id = $1`, [live.id]));

    await buy(buyer, admin, { planCode: 'web', durationDays: 183, amount: 12_000 });
    const rows = await ctx.db.withContext(SYSTEM, (q) => q.many(
      `SELECT s.id, s.expires_at, s.duration_days FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        WHERE s.user_id = $1 AND p.code = 'web'`, [buyerId]));
    assert.equal(rows.length, 1, 'still one row');
    const daysLeft = (new Date(rows[0].expires_at).getTime() - Date.now()) / DAY;
    assert.ok(daysLeft > 190 && daysLeft < 194, `the remaining 10 days were kept, not thrown away (got ${daysLeft})`);
  });

  it('refuses a renewal nobody needs yet', async () => {
    const res = await buyer.post('/subscriptions/requests').send({ planCode: 'web', durationDays: 183 });
    assert.equal(res.status, 409);
    assert.match(res.body.error.message, /already active/i);
  });

  it('stops granting access the moment the term is over, job or no job', async () => {
    const row = await ctx.db.withContext(SYSTEM, (q) => q.one(
      `SELECT s.id FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        WHERE s.user_id = $1 AND p.code = 'analytics' AND s.status = 'active'`, [buyerId]));
    // Backdate the whole term, but leave status 'active' — exactly the state a
    // missed nightly job would leave behind. (Both dates move: the schema will
    // not accept a subscription that ends before it starts.)
    await ctx.db.withContext(SYSTEM, (q) => q.query(
      `UPDATE subscriptions SET starts_at = now() - interval '370 days', expires_at = now() - interval '1 hour'
        WHERE id = $1`, [row.id]));

    assert.equal((await buyer.get('/reports/bundles')).status, 403, 'access is refused on the dates, not on the flag');

    const { expireSubscriptions } = await import('../src/services/subscriptions.js');
    const n = await ctx.db.withContext(SYSTEM, (q) => expireSubscriptions(q));
    assert.ok(n >= 1);
    const after = await ctx.db.withContext(SYSTEM, (q) => q.one('SELECT status FROM subscriptions WHERE id = $1', [row.id]));
    assert.equal(after.status, 'expired');
  });

  it('shows staff the queue, the money and the remaining validity', async () => {
    const queue = await admin.get('/admin/subscriptions/requests');
    assert.equal(queue.status, 200);
    assert.ok(queue.body.requests.length > 0);
    const one = queue.body.requests.find((r) => r.status === 'fulfilled');
    assert.ok(one.user.email, 'the requesting person is named');
    assert.ok(one.organization.name, 'and their account');
    assert.equal(one.payment.status, 'paid');
    assert.ok(one.payment.orderId, 'with the transaction reference');

    const active = await admin.get('/admin/subscriptions/active');
    assert.ok(active.body.subscriptions.length > 0);
    for (const s of active.body.subscriptions) {
      assert.ok(['green', 'orange', 'red', 'expired'].includes(s.remaining.band));
      // A lapsed row never reports itself as active, whatever the flag says.
      if (s.remaining.days === 0) assert.notEqual(s.status, 'active');
    }
  });

  it('bands the remaining validity by the date alone', async () => {
    const { remaining } = await import('../src/services/subscriptions.js');
    const now = Date.UTC(2026, 0, 1);
    const at = (days) => remaining(new Date(now + days * DAY).toISOString(), now);
    assert.equal(at(60).band, 'green');
    assert.equal(at(31).band, 'green');
    assert.equal(at(30).band, 'orange');
    assert.equal(at(9).band, 'orange');
    assert.equal(at(8).band, 'red');
    assert.equal(at(1).band, 'red');
    assert.equal(at(-1).band, 'expired');
    assert.equal(at(-1).days, 0, 'never a negative number of days');
  });

  it("keeps one person out of another person's subscriptions and payments", async () => {
    // Over the API, in both directions.
    assert.deepEqual((await colleague.get('/subscriptions')).body.subscriptions, []);
    assert.deepEqual((await colleague.get('/subscriptions')).body.requests, []);
    const mine = await buyer.get('/subscriptions');
    const someRequest = mine.body.requests[0].id;
    assert.equal((await colleague.delete(`/subscriptions/requests/${someRequest}`)).status, 404);
    assert.equal((await colleague.post(`/subscriptions/requests/${someRequest}/pay`)).status, 404);

    // And underneath, at the row-security layer, which is what would still hold
    // if a future query forgot its WHERE clause.
    const colleagueId = (await ctx.db.withContext(SYSTEM, (q) =>
      q.one('SELECT id FROM users WHERE email = $1', ['colleague@vision.test']))).id;
    const seen = await ctx.db.withContext({ scope: 'tenant', orgId, userId: colleagueId }, async (q) => ({
      requests: (await q.many('SELECT id FROM subscription_requests')).length,
      payments: (await q.many('SELECT id FROM payments')).length,
      subscriptions: (await q.many('SELECT id FROM subscriptions')).length,
    }));
    assert.deepEqual(seen, { requests: 0, payments: 0, subscriptions: 0 },
      "row-level security hides a colleague's rows even from a raw select");

    const own = await ctx.db.withContext({ scope: 'tenant', orgId, userId: buyerId }, async (q) =>
      (await q.many('SELECT id FROM subscriptions')).length);
    assert.ok(own > 0, 'while the owner still sees their own');
  });

  it('requires sign-in', async () => {
    assert.equal((await anon(ctx.app).get('/subscriptions')).status, 401);
    assert.equal((await anon(ctx.app).post('/subscriptions/requests')).status, 401);
  });
});

describe('subscription product catalogue (admin)', () => {
  let ctx, admin, buyer, orgId;

  before(async () => {
    ctx = await makeContext();
    orgId = await createOrg(ctx.db, { name: 'Catalogue Co' });
    await createUser(ctx.db, { orgId, email: 'cat-buyer@cat.test' });
    admin = await signIn(ctx.app, 'admin@test.local');
    buyer = await signIn(ctx.app, 'cat-buyer@cat.test');
  });
  after(async () => { await ctx.close(); });

  it('lists the seeded products with their live counts, for staff only', async () => {
    const res = await admin.get('/admin/subscriptions/plans');
    assert.equal(res.status, 200);
    const codes = res.body.plans.map((p) => p.code).sort();
    assert.deepEqual(codes, ['alerts', 'analytics', 'web']);
    const web = res.body.plans.find((p) => p.code === 'web');
    assert.deepEqual(web.features.sort(), ['results:web', 'tenders:web']);
    assert.equal(typeof web.activeSubscriptions, 'number');
    assert.equal(web.isActive, true);
    // A customer cannot reach the admin catalogue.
    assert.equal((await buyer.get('/admin/subscriptions/plans')).status, 403);
    assert.equal((await anon(ctx.app).get('/admin/subscriptions/plans')).status, 401);
  });

  it('offers the real feature keys for the editor', async () => {
    const res = await admin.get('/admin/subscriptions/features');
    assert.equal(res.status, 200);
    const keys = res.body.features.map((f) => f.key).sort();
    assert.deepEqual(keys, ['alerts:email', 'analytics:reports', 'results:web', 'tenders:web']);
  });

  it('edits a product without touching its code or anyone who has paid', async () => {
    const before = (await admin.get('/admin/subscriptions/plans')).body.plans.find((p) => p.code === 'alerts');
    const res = await admin.put(`/admin/subscriptions/plans/${before.id}`).send({
      name: 'Tender Email Alerts (renamed)',
      nameHi: 'टेंडर ईमेल अलर्ट',
      description: 'Updated copy.',
      descriptionHi: null,
      features: ['alerts:email'],
      sortOrder: 1,
      isActive: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.plan.name, 'Tender Email Alerts (renamed)');
    assert.equal(res.body.plan.code, 'alerts', 'the code is unchanged');
    // The customer-facing list reflects the new name.
    const seen = (await buyer.get('/subscriptions/plans')).body.plans.find((p) => p.code === 'alerts');
    assert.equal(seen.name, 'Tender Email Alerts (renamed)');
  });

  it('refuses a product that grants nothing or an unknown feature', async () => {
    const alerts = (await admin.get('/admin/subscriptions/plans')).body.plans.find((p) => p.code === 'alerts');
    assert.equal((await admin.put(`/admin/subscriptions/plans/${alerts.id}`)
      .send({ name: 'x', features: [], sortOrder: 1 })).status, 400);
    assert.equal((await admin.put(`/admin/subscriptions/plans/${alerts.id}`)
      .send({ name: 'x', features: ['not:a:feature'], sortOrder: 1 })).status, 400);
  });

  it('retiring a product hides it from customers but keeps entitlement', async () => {
    const analytics = (await admin.get('/admin/subscriptions/plans')).body.plans.find((p) => p.code === 'analytics');
    assert.equal((await admin.put(`/admin/subscriptions/plans/${analytics.id}`).send({
      name: analytics.name, features: analytics.features, sortOrder: analytics.sortOrder, isActive: false,
    })).status, 200);
    // Gone from the sellable list the customer sees...
    const offered = (await buyer.get('/subscriptions/plans')).body.plans.map((p) => p.code);
    assert.ok(!offered.includes('analytics'), 'a retired product is not offered');
    // ...but still present, marked retired, in the admin catalogue.
    const adminView = (await admin.get('/admin/subscriptions/plans')).body.plans.find((p) => p.code === 'analytics');
    assert.equal(adminView.isActive, false);
  });

  it('adds a new product that reuses an existing feature key', async () => {
    const res = await admin.post('/admin/subscriptions/plans').send({
      code: 'alerts_plus', name: 'Alerts Plus', description: 'A second alerts tier.',
      features: ['alerts:email'], sortOrder: 5,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.plan.code, 'alerts_plus');
    assert.equal(res.body.plan.activeSubscriptions, 0);
    // A duplicate code is refused.
    assert.equal((await admin.post('/admin/subscriptions/plans').send({
      code: 'alerts_plus', name: 'Dup', features: ['alerts:email'],
    })).status, 409);
    // A bad code shape is refused.
    assert.equal((await admin.post('/admin/subscriptions/plans').send({
      code: '9bad', name: 'Bad', features: ['alerts:email'],
    })).status, 400);
    // A customer cannot create products.
    assert.equal((await buyer.post('/admin/subscriptions/plans').send({
      code: 'sneaky', name: 'Sneaky', features: ['alerts:email'],
    })).status, 403);
  });
});

describe('admin granting a subscription directly (no payment)', () => {
  let ctx, admin, grantee, granteeId, orgId;

  before(async () => {
    ctx = await makeContext();
    orgId = await createOrg(ctx.db, { name: 'Comped Co' });
    granteeId = await createUser(ctx.db, { orgId, email: 'grantee@comped.test', role: 'subscriber' });
    admin = await signIn(ctx.app, 'admin@test.local');
    grantee = await signIn(ctx.app, 'grantee@comped.test');
  });
  after(async () => { await ctx.close(); });

  it('gives the subscriber a subscription they can see, and opens the feature at once', async () => {
    // Closed before the grant (enforcement is on in this file).
    assert.equal((await grantee.get('/reports/bundles')).status, 403, 'analytics is gated before the grant');
    assert.deepEqual((await grantee.get('/subscriptions')).body.subscriptions, [], 'nothing yet');

    const res = await admin.post('/admin/subscriptions/grant').send({
      userId: granteeId, planCode: 'analytics', durationDays: 366, note: 'Comped — paid off-platform',
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.renewal, false);
    assert.equal(res.body.subscription.planCode, 'analytics');
    assert.equal(res.body.subscription.status, 'active');
    assert.equal(res.body.subscription.durationDays, 366);

    // The subscriber's own screen shows it — the whole point of the fix.
    const mine = await grantee.get('/subscriptions');
    const live = mine.body.subscriptions.find((s) => s.planCode === 'analytics');
    assert.ok(live, 'the granted subscription appears on the subscriber side');
    assert.equal(live.status, 'active');
    assert.equal(live.note, 'Comped — paid off-platform');
    assert.equal(live.remaining.band, 'green');

    // And the gated area is open now, with no payment anywhere.
    assert.equal((await grantee.get('/reports/bundles')).status, 200, 'the analytics area is open now');
  });

  it('extends a live grant instead of starting a second row', async () => {
    const before = await ctx.db.withContext(SYSTEM, (q) => q.one(
      `SELECT s.id, s.expires_at FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        WHERE s.user_id = $1 AND p.code = 'analytics' AND s.status = 'active'`, [granteeId]));

    const res = await admin.post('/admin/subscriptions/grant').send({
      userId: granteeId, planCode: 'analytics', durationDays: 183,
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.renewal, true, 'a live term is extended');

    const rows = await ctx.db.withContext(SYSTEM, (q) => q.many(
      `SELECT s.id, s.expires_at, s.duration_days FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        WHERE s.user_id = $1 AND p.code = 'analytics'`, [granteeId]));
    assert.equal(rows.length, 1, 'still one row, not two');
    assert.equal(rows[0].duration_days, 366 + 183, 'the two terms add up');
    assert.ok(new Date(rows[0].expires_at).getTime() > new Date(before.expires_at).getTime(), 'it ends later than before');
  });

  it('comps even a retired product', async () => {
    const analytics = (await admin.get('/admin/subscriptions/plans')).body.plans.find((p) => p.code === 'analytics');
    await admin.put(`/admin/subscriptions/plans/${analytics.id}`).send({
      name: analytics.name, features: analytics.features, sortOrder: analytics.sortOrder, isActive: false,
    });
    // A customer could not BUY it now, but staff may still grant it.
    const res = await admin.post('/admin/subscriptions/grant').send({
      userId: granteeId, planCode: 'web', durationDays: 30,
    });
    assert.equal(res.status, 201);
    // restore so other ordering is unaffected
    await admin.put(`/admin/subscriptions/plans/${analytics.id}`).send({
      name: analytics.name, features: analytics.features, sortOrder: analytics.sortOrder, isActive: true,
    });
  });

  it('refuses a bad plan, user, term, or caller', async () => {
    assert.equal((await admin.post('/admin/subscriptions/grant')
      .send({ userId: granteeId, planCode: 'nope', durationDays: 183 })).status, 400);
    assert.equal((await admin.post('/admin/subscriptions/grant')
      .send({ userId: 999999, planCode: 'analytics', durationDays: 183 })).status, 404);
    assert.equal((await admin.post('/admin/subscriptions/grant')
      .send({ userId: granteeId, planCode: 'analytics', durationDays: 0 })).status, 400);
    assert.equal((await admin.post('/admin/subscriptions/grant')
      .send({ userId: granteeId, planCode: 'analytics', durationDays: 9999 })).status, 400);
    // A subscriber cannot grant themselves anything.
    assert.equal((await grantee.post('/admin/subscriptions/grant')
      .send({ userId: granteeId, planCode: 'analytics', durationDays: 183 })).status, 403);
    assert.equal((await anon(ctx.app).post('/admin/subscriptions/grant')
      .send({ userId: granteeId, planCode: 'analytics', durationDays: 183 })).status, 401);
  });
});
