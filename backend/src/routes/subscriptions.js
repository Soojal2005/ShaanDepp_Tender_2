/**
 * The customer's own subscriptions: what is for sale, what they have asked
 * for, what it was priced at, paying for it, and what is currently live.
 *
 * Reads go through `withUserDb`, so row-level security answers "is this mine?"
 * underneath the query as well as above it. Writes go through `withSystemDb`
 * only after this layer has established ownership — the house rule, because
 * those tables are staff-write by policy.
 */
import { Router } from 'express';
import { requireAuth, withSystemDb, withUserDb } from '../auth/middleware.js';
import { asyncHandler, conflict, notFound } from '../errors.js';
import { actorOf } from '../services/audit.js';
import { paymentProvider } from '../services/payments/provider.js';
import {
  DURATIONS, activatePayment, cancelRequest, createRequest, failPayment, listMine, listPlans, startPayment,
} from '../services/subscriptions.js';
import { loadEntitlements } from '../auth/features.js';
import { id, parse, z } from '../validate.js';

export function subscriptionRoutes() {
  const r = Router();
  r.use(requireAuth);

  r.get('/plans', asyncHandler(async (req, res) => {
    res.json({ plans: await withUserDb(req, (q) => listPlans(q)) });
  }));

  /** Everything the subscriptions screen needs, in one round trip. */
  r.get('/', asyncHandler(async (req, res) => {
    const userId = req.auth.user.id;
    const data = await withUserDb(req, async (q) => ({
      plans: await listPlans(q),
      ...(await listMine(q, userId)),
      entitlements: [...(await loadEntitlements(q, userId)).features],
    }));
    res.json(data);
  }));

  r.post('/requests', asyncHandler(async (req, res) => {
    const input = parse(
      z.object({
        planCode: z.string().trim().min(1).max(40),
        durationDays: z.coerce.number().int().refine((v) => DURATIONS.includes(v), 'must be 183 or 366'),
      }),
      req.body
    );
    const created = await withSystemDb(req, (q) =>
      createRequest(q, actorOf(req), {
        orgId: req.auth.user.orgId,
        userId: req.auth.user.id,
        planCode: input.planCode,
        durationDays: input.durationDays,
      }));
    res.status(201).json({ request: created });
  }));

  r.delete('/requests/:requestId', asyncHandler(async (req, res) => {
    const { requestId } = parse(z.object({ requestId: id }), req.params);
    await withSystemDb(req, (q) => cancelRequest(q, actorOf(req), { userId: req.auth.user.id, requestId }));
    res.status(204).end();
  }));

  // ---- Paying ---------------------------------------------------------------

  /**
   * Create (or re-use) the gateway order for a priced request, and hand the
   * browser only what Checkout needs. The amount is read from the request row
   * on the server; nothing about the price is accepted from the client.
   */
  r.post('/requests/:requestId/pay', asyncHandler(async (req, res) => {
    const { requestId } = parse(z.object({ requestId: id }), req.params);
    const order = await withSystemDb(req, (q) =>
      startPayment(q, actorOf(req), { userId: req.auth.user.id, requestId }));
    res.json({ order });
  }));

  /**
   * The browser reporting back from Checkout.
   *
   * This is a convenience path, not the source of truth: the signature is
   * verified here, but the webhook would activate the same payment anyway, and
   * both go through the same idempotent activation. A client that lies gets
   * nothing, because the signature is computed from the gateway's secret.
   */
  r.post('/payments/verify', asyncHandler(async (req, res) => {
    const input = parse(
      z.object({
        paymentId: id,
        razorpayOrderId: z.string().trim().min(1).max(120),
        razorpayPaymentId: z.string().trim().min(1).max(120),
        razorpaySignature: z.string().trim().min(1).max(256),
      }),
      req.body
    );
    const provider = paymentProvider();
    const outcome = await withSystemDb(req, async (q) => {
      const payment = await q.maybeOne(
        'SELECT id, user_id, provider_order_id, status FROM payments WHERE id = $1', [input.paymentId]);
      if (!payment || payment.user_id !== req.auth.user.id) throw notFound('Payment not found');
      if (payment.provider_order_id !== input.razorpayOrderId) throw conflict('That order does not belong to this payment');

      const ok = provider.verifyCheckout({
        orderId: input.razorpayOrderId,
        paymentId: input.razorpayPaymentId,
        signature: input.razorpaySignature,
      });
      if (!ok) {
        await failPayment(q, actorOf(req), { paymentId: payment.id, reason: 'Signature verification failed' });
        return { verified: false };
      }
      const result = await activatePayment(q, actorOf(req), {
        paymentId: payment.id, providerPaymentId: input.razorpayPaymentId,
      });
      return { verified: true, alreadyDone: result.alreadyDone };
    });

    if (!outcome.verified) {
      throw conflict('We could not verify that payment. Nothing has been charged to your subscription; please try again.');
    }
    res.json({ activated: true, alreadyActive: outcome.alreadyDone });
  }));

  /**
   * Complete a payment without a gateway. **Test mode only.**
   *
   * The credentials arrive after the code, and a flow nobody can click through
   * is a flow nobody has checked — this is what lets the real screen, the real
   * verification and the real activation be exercised today. In live mode it
   * does not exist: the guard is the first thing it does, and `sign` is absent
   * from the live provider anyway, so there is no path by which it could mint a
   * subscription against real credentials.
   */
  r.post('/payments/:paymentId/simulate', asyncHandler(async (req, res) => {
    const provider = paymentProvider();
    if (provider.mode !== 'test' || typeof provider.sign !== 'function') throw notFound('Not found');

    const { paymentId } = parse(z.object({ paymentId: id }), req.params);
    const input = parse(z.object({ outcome: z.enum(['paid', 'failed']).default('paid') }), req.body ?? {});

    const out = await withSystemDb(req, async (q) => {
      const payment = await q.maybeOne(
        'SELECT id, user_id, provider_order_id FROM payments WHERE id = $1', [paymentId]);
      if (!payment || payment.user_id !== req.auth.user.id) throw notFound('Payment not found');
      if (input.outcome === 'failed') {
        await failPayment(q, actorOf(req), { paymentId, reason: 'Simulated failure (test mode)' });
        return { paid: false };
      }
      const providerPaymentId = `pay_test_${payment.id}`;
      await activatePayment(q, actorOf(req), { paymentId, providerPaymentId });
      return { paid: true };
    });
    res.json(out);
  }));

  /** The browser reporting that the customer closed or failed Checkout. */
  r.post('/payments/:paymentId/failed', asyncHandler(async (req, res) => {
    const { paymentId } = parse(z.object({ paymentId: id }), req.params);
    const input = parse(z.object({ reason: z.string().trim().max(500).optional() }), req.body ?? {});
    await withSystemDb(req, async (q) => {
      const payment = await q.maybeOne('SELECT id, user_id FROM payments WHERE id = $1', [paymentId]);
      if (!payment || payment.user_id !== req.auth.user.id) throw notFound('Payment not found');
      await failPayment(q, actorOf(req), { paymentId, reason: input.reason ?? 'Cancelled at checkout' });
    });
    res.status(204).end();
  }));

  return r;
}
