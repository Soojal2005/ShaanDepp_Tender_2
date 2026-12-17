/**
 * Staff side of subscriptions and document building.
 *
 * Two routers, mounted separately because they carry different permissions:
 * pricing is platform-admin work, while document requests are client-request
 * work that analysts and case managers already do.
 */
import { Router } from 'express';
import { requirePermission, withSystemDb } from '../auth/middleware.js';
import { asyncHandler } from '../errors.js';
import { FEATURES } from '../auth/features.js';
import { actorOf } from '../services/audit.js';
import { SOURCES, STATUSES, listAll, listServices, updateRequest } from '../services/documents.js';
import { adminListPlans, cancelSubscription, createPlan, deletePlan, deleteSubscription, editSubscription, grantSubscription, priceRequest, rejectRequest, remaining, updatePlan } from '../services/subscriptions.js';
import { id, parse, z } from '../validate.js';

// Same shape as the money validation the submission desk already uses.
const money = z.coerce.number().positive().max(1e9);

const REQUEST_STATUSES = ['pending_review', 'priced', 'fulfilled', 'rejected', 'cancelled'];

// The product's editable fields. `code` is validated in the service (immutable
// on update), and `features` is checked there too against the real contract.
const planBody = z.object({
  name: z.string().trim().min(1).max(150),
  nameHi: z.string().trim().max(150).nullish(),
  description: z.string().trim().max(2000).nullish(),
  descriptionHi: z.string().trim().max(2000).nullish(),
  features: z.array(z.string()).min(1),
  sortOrder: z.coerce.number().int().min(0).max(1000).default(0),
});

export function adminSubscriptionRoutes() {
  const r = Router();
  r.use(requirePermission('subscriptions:manage'));

  // ---- The product catalogue ----------------------------------------------
  // The three sellable plans (alerts / web / analytics) and any added later.
  // Price is NOT here: it is set per request, because the client sells at a
  // quoted price rather than a published one.

  /** The features a product may grant, so the editor offers the real set. */
  r.get('/features', (_req, res) => {
    res.json({
      features: Object.values(FEATURES).map((key) => ({ key })),
    });
  });

  r.get('/plans', asyncHandler(async (req, res) => {
    const plans = await withSystemDb(req, (q) => adminListPlans(q));
    res.json({ plans });
  }));

  r.post('/plans', asyncHandler(async (req, res) => {
    const body = parse(planBody.extend({ code: z.string().trim().min(2).max(40) }), req.body);
    const plan = await withSystemDb(req, (q) => createPlan(q, actorOf(req), body));
    res.status(201).json({ plan });
  }));

  r.put('/plans/:planId', asyncHandler(async (req, res) => {
    const planId = parse(z.object({ planId: id }), req.params).planId;
    const body = parse(planBody.extend({ isActive: z.boolean().default(true) }), req.body);
    const plan = await withSystemDb(req, (q) => updatePlan(q, actorOf(req), planId, body));
    res.json({ plan });
  }));

  r.delete('/plans/:planId', asyncHandler(async (req, res) => {
    const planId = parse(z.object({ planId: id }), req.params).planId;
    await withSystemDb(req, (q) => deletePlan(q, actorOf(req), planId));
    res.status(204).end();
  }));

  /** The pricing queue: who asked for what, and where it has got to. */
  r.get('/requests', asyncHandler(async (req, res) => {
    const { status, limit } = parse(
      z.object({
        status: z.enum(REQUEST_STATUSES).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      }),
      req.query
    );
    const rows = await withSystemDb(req, (q) => q.many(
      `SELECT r.id, r.duration_days, r.status, r.amount, r.currency, r.admin_note, r.rejected_reason,
              r.priced_at, r.created_at,
              sp.code AS plan_code, sp.name AS plan_name,
              u.id AS user_id, u.name AS user_name, u.email AS user_email,
              o.id AS organization_id, o.name AS organization_name,
              p.id AS payment_id, p.status AS payment_status, p.provider_order_id, p.provider_payment_id, p.paid_at
         FROM subscription_requests r
         JOIN subscription_plans sp ON sp.id = r.plan_id
         JOIN users u ON u.id = r.user_id
         JOIN organizations o ON o.id = r.organization_id
         LEFT JOIN LATERAL (
           SELECT id, status, provider_order_id, provider_payment_id, paid_at
             FROM payments WHERE subscription_request_id = r.id ORDER BY id DESC LIMIT 1
         ) p ON true
        WHERE ($1::text IS NULL OR r.status = $1)
        ORDER BY (r.status = 'pending_review') DESC, r.created_at DESC
        LIMIT $2`,
      [status ?? null, limit]
    ));
    res.json({
      requests: rows.map((x) => ({
        id: x.id,
        planCode: x.plan_code,
        planName: x.plan_name,
        durationDays: x.duration_days,
        status: x.status,
        amount: x.amount === null ? null : Number(x.amount),
        currency: x.currency,
        adminNote: x.admin_note,
        rejectedReason: x.rejected_reason,
        pricedAt: x.priced_at,
        createdAt: x.created_at,
        user: { id: x.user_id, name: x.user_name, email: x.user_email },
        organization: { id: x.organization_id, name: x.organization_name },
        payment: x.payment_id
          ? {
              id: x.payment_id, status: x.payment_status, orderId: x.provider_order_id,
              paymentId: x.provider_payment_id, paidAt: x.paid_at,
            }
          : null,
      })),
    });
  }));

  /**
   * Live and lapsed subscriptions, with the remaining validity each one has.
   * The colour band is computed from the dates here and on the screen — never
   * stored, so it cannot be set by hand and cannot go stale.
   */
  r.get('/active', asyncHandler(async (req, res) => {
    const { status, limit } = parse(
      z.object({
        status: z.enum(['active', 'expired', 'cancelled']).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(200),
      }),
      req.query
    );
    const rows = await withSystemDb(req, (q) => q.many(
      `SELECT s.id, s.status, s.duration_days, s.starts_at, s.expires_at, s.note,
              sp.code AS plan_code, sp.name AS plan_name,
              u.id AS user_id, u.name AS user_name, u.email AS user_email,
              o.id AS organization_id, o.name AS organization_name
         FROM subscriptions s
         JOIN subscription_plans sp ON sp.id = s.plan_id
         JOIN users u ON u.id = s.user_id
         JOIN organizations o ON o.id = s.organization_id
        WHERE ($1::text IS NULL OR s.status = $1)
        ORDER BY (s.status = 'active') DESC, s.expires_at ASC
        LIMIT $2`,
      [status ?? null, limit]
    ));
    res.json({
      subscriptions: rows.map((x) => {
        // An active row past its date is shown as expired even if the nightly
        // job has not run yet, so the list never claims access that is gone.
        const left = remaining(x.expires_at);
        const effective = x.status === 'active' && left.days === 0 ? 'expired' : x.status;
        return {
          id: x.id,
          planCode: x.plan_code,
          planName: x.plan_name,
          status: effective,
          durationDays: x.duration_days,
          startsAt: x.starts_at,
          expiresAt: x.expires_at,
          note: x.note,
          remaining: left,
          user: { id: x.user_id, name: x.user_name, email: x.user_email },
          organization: { id: x.organization_id, name: x.organization_name },
        };
      }),
    });
  }));

  /**
   * Grant a subscription to one subscriber directly, with no payment — comping
   * or restoring access. This is what makes an admin-assigned subscription
   * actually appear on the subscriber's own screen: it writes the per-user
   * `subscriptions` row the portal reads, unlike the org-level "Plan" dropdown.
   */
  r.post('/grant', asyncHandler(async (req, res) => {
    const input = parse(
      z.object({
        userId: id,
        planCode: z.string().trim().min(2).max(40),
        durationDays: z.coerce.number().int().min(1).max(1830),
        note: z.string().trim().max(2000).optional(),
      }),
      req.body
    );
    const result = await withSystemDb(req, (q) => grantSubscription(q, actorOf(req), input));
    res.status(201).json(result);
  }));

  r.patch('/requests/:requestId', asyncHandler(async (req, res) => {
    const { requestId } = parse(z.object({ requestId: id }), req.params);
    const input = parse(
      z.object({
        amount: money.optional(),
        adminNote: z.string().trim().max(2000).optional(),
        reject: z.boolean().optional(),
        reason: z.string().trim().max(500).optional(),
      }),
      req.body
    );
    await withSystemDb(req, (q) =>
      input.reject
        ? rejectRequest(q, actorOf(req), requestId, { reason: input.reason })
        : priceRequest(q, actorOf(req), requestId, { amount: input.amount, adminNote: input.adminNote }));
    res.status(204).end();
  }));

  /** Edit a live subscription — change expiry date or note. */
  r.patch('/item/:subscriptionId', asyncHandler(async (req, res) => {
    const { subscriptionId } = parse(z.object({ subscriptionId: id }), req.params);
    const input = parse(
      z.object({
        expiresAt: z.string().datetime().optional(),
        note: z.string().trim().max(2000).nullish(),
      }),
      req.body
    );
    const updated = await withSystemDb(req, (q) => editSubscription(q, actorOf(req), subscriptionId, input));
    res.json({ subscription: updated });
  }));

  /** Cancel/revoke an active subscription immediately. */
  r.post('/item/:subscriptionId/cancel', asyncHandler(async (req, res) => {
    const { subscriptionId } = parse(z.object({ subscriptionId: id }), req.params);
    await withSystemDb(req, (q) => cancelSubscription(q, actorOf(req), subscriptionId));
    res.status(204).end();
  }));

  /** Hard-delete a subscription record. */
  r.delete('/item/:subscriptionId', asyncHandler(async (req, res) => {
    const { subscriptionId } = parse(z.object({ subscriptionId: id }), req.params);
    await withSystemDb(req, (q) => deleteSubscription(q, actorOf(req), subscriptionId));
    res.status(204).end();
  }));

  return r;
}

export function adminDocumentRoutes() {
  const r = Router();
  r.use(requirePermission('documents:manage'));

  r.get('/services', asyncHandler(async (req, res) => {
    res.json({ services: await withSystemDb(req, (q) => listServices(q, { includeInactive: true })) });
  }));

  r.get('/requests', asyncHandler(async (req, res) => {
    const filters = parse(
      z.object({
        status: z.enum(STATUSES).optional(),
        source: z.enum(SOURCES).optional(),
        serviceId: id.optional(),
        search: z.string().trim().min(1).max(120).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      }),
      req.query
    );
    res.json({ requests: await withSystemDb(req, (q) => listAll(q, filters)) });
  }));

  r.patch('/requests/:requestId', asyncHandler(async (req, res) => {
    const { requestId } = parse(z.object({ requestId: id }), req.params);
    const input = parse(
      z.object({
        status: z.enum(STATUSES).optional(),
        adminNote: z.string().trim().max(2000).optional(),
      }),
      req.body
    );
    await withSystemDb(req, (q) => updateRequest(q, actorOf(req), requestId, input));
    res.status(204).end();
  }));

  return r;
}
