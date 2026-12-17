/**
 * Subscription lifecycle: ask → price → pay → active → expired.
 *
 * Three records, deliberately not one (see migration 026): the request is what
 * the customer asked for and what staff priced, the payment is one attempt to
 * settle it, and the subscription is the entitlement a settled payment produced.
 * A failed payment leaves a priced request the customer can retry; a refunded
 * payment does not silently revoke a term already granted.
 *
 * Every state change that must not race takes a row lock first, and the
 * database carries the last word in two partial unique indexes: one open
 * request per person per product, and one active subscription per person per
 * product. Those are what make a double-click, a retried webhook and two
 * browser tabs harmless rather than a second charge or a second entitlement.
 */
import { badRequest, conflict, notFound } from '../errors.js';
import { audit } from './audit.js';
import { isFeature } from '../auth/features.js';
import { paymentProvider } from './payments/provider.js';

const DAY_MS = 86_400_000;
export const DURATIONS = Object.freeze([183, 366]);

export const planView = (r) => ({
  id: r.id,
  code: r.code,
  name: r.name,
  nameHi: r.name_hi,
  description: r.description,
  descriptionHi: r.description_hi,
  features: r.features ?? [],
});

export const requestView = (r) => ({
  id: r.id,
  planCode: r.plan_code,
  planName: r.plan_name,
  durationDays: r.duration_days,
  status: r.status,
  amount: r.amount === null || r.amount === undefined ? null : Number(r.amount),
  currency: r.currency,
  adminNote: r.admin_note,
  rejectedReason: r.rejected_reason,
  pricedAt: r.priced_at,
  createdAt: r.created_at,
  // Present once a payment attempt exists, so the screen can show "Pay now"
  // versus "payment failed, try again" without a second request.
  payment: r.payment_status ? { status: r.payment_status, id: r.payment_id } : null,
});

/** Days left, floored at zero, with the colour band the admin screen shows. */
export function remaining(expiresAt, now = Date.now()) {
  const days = Math.ceil((new Date(expiresAt).getTime() - now) / DAY_MS);
  return {
    days: Math.max(0, days),
    // Green over 30 days, orange 9-30, red 8 or fewer. Derived from the dates
    // every time it is asked for: nobody can set it, and it cannot go stale.
    band: days <= 0 ? 'expired' : days <= 8 ? 'red' : days <= 30 ? 'orange' : 'green',
  };
}

export const subscriptionView = (r) => ({
  id: r.id,
  planCode: r.plan_code,
  planName: r.plan_name,
  status: r.status,
  durationDays: r.duration_days,
  startsAt: r.starts_at,
  expiresAt: r.expires_at,
  note: r.note,
  ...(r.status === 'active' ? { remaining: remaining(r.expires_at) } : {}),
});

export async function listPlans(q, { includeInactive = false } = {}) {
  const rows = await q.many(
    `SELECT id, code, name, name_hi, description, description_hi, features
       FROM subscription_plans ${includeInactive ? '' : 'WHERE is_active'}
      ORDER BY sort_order, id`
  );
  return rows.map(planView);
}

/**
 * The admin catalogue view of one product: everything `planView` carries, plus
 * the management columns and how many people are on it right now, so retiring or
 * re-mapping a product is never a decision made blind.
 */
export const adminPlanView = (r) => ({
  ...planView(r),
  sortOrder: r.sort_order,
  isActive: r.is_active,
  activeSubscriptions: Number(r.active_subscriptions ?? 0),
  openRequests: Number(r.open_requests ?? 0),
});

/** Every product, active or not, for the admin screen. */
export async function adminListPlans(q) {
  const rows = await q.many(
    `SELECT sp.*,
            (SELECT count(*) FROM subscriptions s
              WHERE s.plan_id = sp.id AND s.status = 'active' AND s.expires_at > now()) AS active_subscriptions,
            (SELECT count(*) FROM subscription_requests r
              WHERE r.plan_id = sp.id AND r.status IN ('pending_review', 'priced')) AS open_requests
       FROM subscription_plans sp
      ORDER BY sp.sort_order, sp.id`
  );
  return rows.map(adminPlanView);
}

/**
 * The customer-facing fields a product is built from. `features` is the one that
 * decides access, so it is validated hard: every entry must be a known feature
 * key (the contract in auth/features.js) and there must be at least one, or the
 * product would sell nothing. Hindi copy is optional — the portal falls back to
 * the English when it is blank.
 */
function cleanPlanFields(input) {
  const str = (v, max) => {
    const s = (v ?? '').toString().trim();
    return s.length ? s.slice(0, max) : null;
  };
  const name = str(input.name, 150);
  if (!name) throw badRequest('A product needs a name.');
  const features = Array.isArray(input.features) ? [...new Set(input.features.map((f) => String(f)))] : [];
  if (!features.length) throw badRequest('A product must grant at least one feature.');
  const unknown = features.filter((f) => !isFeature(f));
  if (unknown.length) throw badRequest(`Unknown feature${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}.`);
  const sortOrder = Number.isFinite(Number(input.sortOrder)) ? Math.trunc(Number(input.sortOrder)) : 0;
  return {
    name,
    nameHi: str(input.nameHi, 150),
    description: str(input.description, 2000),
    descriptionHi: str(input.descriptionHi, 2000),
    features,
    sortOrder,
  };
}

/** Add a sellable product. `code` is its stable key and cannot change later. */
export async function createPlan(q, actor, input) {
  const code = (input.code ?? '').toString().trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,39}$/.test(code)) {
    throw badRequest('Give the product a short code: a letter, then letters, digits or underscores.');
  }
  const fields = cleanPlanFields(input);
  const exists = await q.maybeOne('SELECT 1 FROM subscription_plans WHERE code = $1', [code]);
  if (exists) throw conflict(`A product with the code "${code}" already exists.`);
  const row = await q.one(
    `INSERT INTO subscription_plans (code, name, name_hi, description, description_hi, features, sort_order, is_active)
     VALUES ($1, $2, $3, $4, $5, $6::text[], $7, true) RETURNING *`,
    [code, fields.name, fields.nameHi, fields.description, fields.descriptionHi, fields.features, fields.sortOrder]
  );
  await audit(q, actor, 'subscription_plan.create', 'subscription_plan', row.id, { code, features: fields.features });
  return adminPlanView({ ...row, active_subscriptions: 0, open_requests: 0 });
}

/**
 * Edit a product. The `code` is deliberately not editable — it is what the
 * features gate, the backfill and every existing request refer to.
 *
 * Deactivating a product only stops it being sold: entitlement is computed from
 * `expires_at`, never from `is_active`, so no one who has already paid loses
 * access. Re-mapping `features` IS a live change to what every active holder can
 * reach — that is the documented mechanism (see auth/features.js), so it is
 * allowed, validated, and audited rather than hidden.
 */
export async function updatePlan(q, actor, planId, input) {
  const fields = cleanPlanFields(input);
  const isActive = input.isActive !== false;
  const row = await q.maybeOne(
    `UPDATE subscription_plans
        SET name = $2, name_hi = $3, description = $4, description_hi = $5,
            features = $6::text[], sort_order = $7, is_active = $8
      WHERE id = $1 RETURNING *`,
    [planId, fields.name, fields.nameHi, fields.description, fields.descriptionHi, fields.features, fields.sortOrder, isActive]
  );
  if (!row) throw notFound('Product not found');
  await audit(q, actor, 'subscription_plan.update', 'subscription_plan', planId, { code: row.code, features: fields.features, isActive });
  const counts = await q.one(
    `SELECT (SELECT count(*) FROM subscriptions s WHERE s.plan_id = $1 AND s.status = 'active' AND s.expires_at > now()) AS active_subscriptions,
            (SELECT count(*) FROM subscription_requests r WHERE r.plan_id = $1 AND r.status IN ('pending_review','priced')) AS open_requests`,
    [planId]
  );
  return adminPlanView({ ...row, ...counts });
}

/** Everything one person needs to see on their own subscriptions screen. */
export async function listMine(q, userId) {
  const requests = await q.many(
    `SELECT r.id, r.duration_days, r.status, r.amount, r.currency, r.admin_note, r.rejected_reason,
            r.priced_at, r.created_at, sp.code AS plan_code, sp.name AS plan_name,
            p.id AS payment_id, p.status AS payment_status
       FROM subscription_requests r
       JOIN subscription_plans sp ON sp.id = r.plan_id
       LEFT JOIN LATERAL (
         SELECT id, status FROM payments
          WHERE subscription_request_id = r.id ORDER BY id DESC LIMIT 1
       ) p ON true
      WHERE r.user_id = $1
      ORDER BY r.created_at DESC`,
    [userId]
  );
  const subscriptions = await q.many(
    `SELECT s.id, s.status, s.duration_days, s.starts_at, s.expires_at, s.note,
            sp.code AS plan_code, sp.name AS plan_name
       FROM subscriptions s
       JOIN subscription_plans sp ON sp.id = s.plan_id
      WHERE s.user_id = $1
      ORDER BY (s.status = 'active') DESC, s.expires_at DESC`,
    [userId]
  );
  return { requests: requests.map(requestView), subscriptions: subscriptions.map(subscriptionView) };
}

/**
 * Ask for a product. Refuses a second open request for the same product,
 * pointing at the one already in flight — the customer's usual reason for
 * asking twice is that they cannot see the first one.
 */
export async function createRequest(q, actor, { orgId, userId, planCode, durationDays }) {
  if (!DURATIONS.includes(Number(durationDays))) throw badRequest('Choose a 183-day or 366-day term');
  const plan = await q.maybeOne('SELECT id, code, name FROM subscription_plans WHERE code = $1 AND is_active', [planCode]);
  if (!plan) throw badRequest(`Unknown plan: ${planCode}`);

  const open = await q.maybeOne(
    `SELECT id, status FROM subscription_requests
      WHERE user_id = $1 AND plan_id = $2 AND status IN ('pending_review', 'priced')`,
    [userId, plan.id]
  );
  if (open) {
    throw conflict(
      open.status === 'priced'
        ? 'You already have a priced request for this plan, waiting for payment.'
        : 'You have already asked for this plan; it is with our team for pricing.',
      { requestId: open.id, status: open.status }
    );
  }
  // A live subscription is extended by paying again, but asking while one is
  // still running is nearly always a mistake, so say so rather than take money.
  const live = await q.maybeOne(
    `SELECT id, expires_at FROM subscriptions
      WHERE user_id = $1 AND plan_id = $2 AND status = 'active' AND expires_at > now() + interval '30 days'`,
    [userId, plan.id]
  );
  if (live) {
    throw conflict('This plan is already active for you, with more than 30 days left.', {
      subscriptionId: live.id, expiresAt: live.expires_at,
    });
  }

  const row = await q.one(
    `INSERT INTO subscription_requests (organization_id, user_id, plan_id, duration_days)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [orgId, userId, plan.id, Number(durationDays)]
  );
  await audit(q, actor, 'subscription_request.create', 'subscription_request', row.id, {
    plan: plan.code, durationDays: Number(durationDays),
  });
  return { id: row.id, planCode: plan.code, planName: plan.name, durationDays: Number(durationDays) };
}

/** The customer withdrawing their own request, while it is still open. */
export async function cancelRequest(q, actor, { userId, requestId }) {
  const row = await q.maybeOne(
    'SELECT id, user_id, status FROM subscription_requests WHERE id = $1 FOR UPDATE',
    [requestId]
  );
  if (!row || row.user_id !== userId) throw notFound('Request not found');
  if (!['pending_review', 'priced'].includes(row.status)) {
    throw conflict(`A ${row.status.replace('_', ' ')} request cannot be withdrawn`);
  }
  await q.query(`UPDATE subscription_requests SET status = 'cancelled', updated_at = now() WHERE id = $1`, [requestId]);
  await audit(q, actor, 'subscription_request.cancel', 'subscription_request', requestId);
}

/**
 * Staff setting the payable amount. Re-pricing a request that is already priced
 * is allowed (the admin screen offers it) but not once it has been paid, which
 * is what `fulfilled` means.
 */
export async function priceRequest(q, actor, requestId, { amount, adminNote }) {
  const row = await q.maybeOne('SELECT id, status FROM subscription_requests WHERE id = $1 FOR UPDATE', [requestId]);
  if (!row) throw notFound('Request not found');
  if (!['pending_review', 'priced'].includes(row.status)) {
    throw conflict(`A ${row.status.replace('_', ' ')} request cannot be priced`);
  }
  const paid = await q.maybeOne(
    `SELECT id FROM payments WHERE subscription_request_id = $1 AND status = 'paid'`, [requestId]);
  if (paid) throw conflict('This request has already been paid for');

  await q.query(
    `UPDATE subscription_requests
        SET amount = $2, status = 'priced', priced_by_user_id = $3, priced_at = now(),
            admin_note = coalesce($4, admin_note), updated_at = now()
      WHERE id = $1`,
    [requestId, amount, actor?.user?.id ?? null, adminNote ?? null]
  );
  await audit(q, actor, 'subscription_request.price', 'subscription_request', requestId, { amount });
}

export async function rejectRequest(q, actor, requestId, { reason }) {
  const row = await q.maybeOne('SELECT id, status FROM subscription_requests WHERE id = $1 FOR UPDATE', [requestId]);
  if (!row) throw notFound('Request not found');
  if (row.status === 'fulfilled') throw conflict('A paid request cannot be rejected');
  await q.query(
    `UPDATE subscription_requests SET status = 'rejected', rejected_reason = $2, updated_at = now() WHERE id = $1`,
    [requestId, reason ?? null]
  );
  await audit(q, actor, 'subscription_request.reject', 'subscription_request', requestId, { reason: reason ?? null });
}

/**
 * Start a payment for a priced request.
 *
 * The amount comes from the request row, never from the browser — the client
 * tells us *which* request to pay, not how much it costs. An attempt that is
 * still outstanding is reused rather than duplicated, so a reload of the
 * checkout page does not litter the gateway with orders.
 */
export async function startPayment(q, actor, { userId, requestId }) {
  const row = await q.maybeOne(
    `SELECT r.id, r.user_id, r.organization_id, r.status, r.amount, r.currency, r.duration_days,
            sp.code AS plan_code, sp.name AS plan_name
       FROM subscription_requests r JOIN subscription_plans sp ON sp.id = r.plan_id
      WHERE r.id = $1 FOR UPDATE OF r`,
    [requestId]
  );
  if (!row || row.user_id !== userId) throw notFound('Request not found');
  if (row.status !== 'priced') throw conflict('This request is not ready for payment yet');
  if (row.amount === null) throw conflict('This request has no price yet');

  const amountPaise = Math.round(Number(row.amount) * 100);
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw conflict('This request has an unusable price');

  const existing = await q.maybeOne(
    `SELECT id, provider_order_id, amount_paise, currency, status FROM payments
      WHERE subscription_request_id = $1 AND status IN ('created', 'processing')
        AND amount_paise = $2 ORDER BY id DESC LIMIT 1`,
    [requestId, amountPaise]
  );
  const provider = paymentProvider();
  if (existing) {
    return {
      paymentId: existing.id, orderId: existing.provider_order_id, amountPaise, currency: existing.currency,
      keyId: provider.publicKey, mode: provider.mode, planName: row.plan_name,
    };
  }

  const payment = await q.one(
    `INSERT INTO payments (organization_id, user_id, subscription_request_id, provider, amount_paise, currency)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [row.organization_id, userId, requestId, provider.name, amountPaise, row.currency]
  );
  const receipt = `sub-${requestId}-${payment.id}`;
  const order = await provider.createOrder({
    amountPaise, currency: row.currency, receipt,
    notes: { requestId: String(requestId), plan: row.plan_code, userId: String(userId) },
  });
  await q.query('UPDATE payments SET provider_order_id = $2, receipt = $3, updated_at = now() WHERE id = $1', [
    payment.id, order.orderId, receipt,
  ]);
  await audit(q, actor, 'payment.start', 'payment', payment.id, { requestId, amountPaise });
  return {
    paymentId: payment.id, orderId: order.orderId, amountPaise, currency: row.currency,
    keyId: provider.publicKey, mode: provider.mode, planName: row.plan_name,
  };
}

/**
 * Turn a verified payment into an entitlement. The single place a subscription
 * is ever created.
 *
 * Idempotent on purpose and by necessity: the checkout callback and the webhook
 * both arrive, often within a second of each other, and the gateway retries
 * deliveries. The payment row is locked, and a row already `paid` returns the
 * subscription it produced rather than making another.
 *
 * A term runs from THIS moment, not from the request date — the customer paid
 * today. Renewing early adds the term to what is left instead of discarding it.
 */
export async function activatePayment(q, actor, { paymentId, providerPaymentId = null }) {
  const payment = await q.maybeOne('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
  if (!payment) throw notFound('Payment not found');

  if (payment.status === 'paid') {
    const already = await q.maybeOne('SELECT * FROM subscriptions WHERE payment_id = $1', [paymentId]);
    return { alreadyDone: true, subscription: already ?? null };
  }
  if (payment.status === 'refunded') throw conflict('This payment was refunded');

  const request = await q.one(
    `SELECT r.*, sp.code AS plan_code FROM subscription_requests r
       JOIN subscription_plans sp ON sp.id = r.plan_id WHERE r.id = $1 FOR UPDATE OF r`,
    [payment.subscription_request_id]
  );

  await q.query(
    `UPDATE payments SET status = 'paid', provider_payment_id = coalesce($2, provider_payment_id),
            paid_at = now(), failure_reason = NULL, updated_at = now()
      WHERE id = $1`,
    [paymentId, providerPaymentId]
  );

  const live = await q.maybeOne(
    `SELECT id, expires_at FROM subscriptions
      WHERE user_id = $1 AND plan_id = $2 AND status = 'active' FOR UPDATE`,
    [request.user_id, request.plan_id]
  );

  let subscription;
  if (live) {
    // Already running: add the new term to whatever is left, so paying early is
    // never a reason to lose days.
    subscription = await q.one(
      `UPDATE subscriptions
          SET expires_at = greatest(expires_at, now()) + make_interval(days => $2::int),
              duration_days = duration_days + $2::int, payment_id = $3,
              source_request_id = $4, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [live.id, request.duration_days, paymentId, request.id]
    );
  } else {
    subscription = await q.one(
      `INSERT INTO subscriptions
         (organization_id, user_id, plan_id, source_request_id, payment_id, status, duration_days, starts_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'active', $6::int, now(), now() + make_interval(days => $6::int))
       RETURNING *`,
      [request.organization_id, request.user_id, request.plan_id, request.id, paymentId, request.duration_days]
    );
  }

  await q.query(`UPDATE subscription_requests SET status = 'fulfilled', updated_at = now() WHERE id = $1`, [request.id]);
  await audit(q, actor, 'subscription.activate', 'subscription', subscription.id, {
    plan: request.plan_code, paymentId, durationDays: request.duration_days, renewal: Boolean(live),
  });
  return { alreadyDone: false, subscription };
}

/**
 * Grant a subscription directly, with no payment — the one entitlement path that
 * is not request → price → pay. This is an administrator comping or restoring
 * access (support, a sponsorship, a client paying off-platform), and it is why a
 * subscription the admin creates actually shows up for the subscriber: it writes
 * the same `subscriptions` row that `loadEntitlements` and the portal read, which
 * the old org-level "Plan" dropdown never did.
 *
 * It mirrors `activatePayment` where it must: a live term is EXTENDED, never
 * discarded, and the one-active-per-person-per-product index is respected the
 * same way (lock the live row, add to it). The differences are deliberate —
 * `payment_id` / `source_request_id` stay NULL, a `note` records why, and the
 * term may be any sane length rather than only the two sold durations.
 */
export async function grantSubscription(q, actor, { userId, planCode, durationDays, note }) {
  const days = Math.trunc(Number(durationDays));
  if (!Number.isInteger(days) || days < 1 || days > 1830) {
    throw badRequest('Choose a term between 1 and 1830 days.');
  }
  // Any plan, active or retired: an admin may comp a product that is no longer
  // on sale. (createRequest requires is_active because a customer is buying.)
  const plan = await q.maybeOne('SELECT id, code, name FROM subscription_plans WHERE code = $1', [planCode]);
  if (!plan) throw badRequest(`Unknown plan: ${planCode}`);
  const user = await q.maybeOne('SELECT id, organization_id FROM users WHERE id = $1', [userId]);
  if (!user) throw notFound('User not found');

  const cleanNote = (note ?? '').toString().trim().slice(0, 2000) || null;

  const live = await q.maybeOne(
    `SELECT id FROM subscriptions
      WHERE user_id = $1 AND plan_id = $2 AND status = 'active' FOR UPDATE`,
    [userId, plan.id]
  );

  let row;
  if (live) {
    row = await q.one(
      `UPDATE subscriptions
          SET expires_at = greatest(expires_at, now()) + make_interval(days => $2::int),
              duration_days = duration_days + $2::int,
              note = coalesce($3, note), updated_at = now()
        WHERE id = $1 RETURNING *`,
      [live.id, days, cleanNote]
    );
  } else {
    row = await q.one(
      `INSERT INTO subscriptions
         (organization_id, user_id, plan_id, status, duration_days, starts_at, expires_at, note)
       VALUES ($1, $2, $3, 'active', $4::int, now(), now() + make_interval(days => $4::int), $5)
       RETURNING *`,
      [user.organization_id, userId, plan.id, days, cleanNote]
    );
  }
  await audit(q, actor, 'subscription.grant', 'subscription', row.id, {
    plan: plan.code, userId, durationDays: days, renewal: Boolean(live), note: cleanNote,
  });
  return {
    renewal: Boolean(live),
    subscription: subscriptionView({ ...row, plan_code: plan.code, plan_name: plan.name }),
  };
}

/** Record a failed attempt. The request stays priced so it can be tried again. */
export async function failPayment(q, actor, { paymentId, reason }) {
  const payment = await q.maybeOne('SELECT id, status FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
  if (!payment) throw notFound('Payment not found');
  if (payment.status === 'paid') return { ignored: true };   // a late failure event after capture
  await q.query(
    `UPDATE payments SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1`,
    [paymentId, String(reason ?? 'Payment failed').slice(0, 500)]
  );
  await audit(q, actor, 'payment.fail', 'payment', paymentId, { reason: reason ?? null });
  return { ignored: false };
}

/**
 * Edit a subscription's dates or note. Only staff should call this. The
 * expires_at must remain after starts_at (the DB CHECK enforces it), and
 * the subscription must still be active.
 */
export async function editSubscription(q, actor, subscriptionId, { expiresAt, note }) {
  const row = await q.maybeOne('SELECT * FROM subscriptions WHERE id = $1 FOR UPDATE', [subscriptionId]);
  if (!row) throw notFound('Subscription not found');
  if (row.status !== 'active') throw conflict('Only active subscriptions can be edited');

  const newExpiry = expiresAt ? new Date(expiresAt) : null;
  if (newExpiry && isNaN(newExpiry.getTime())) throw badRequest('Invalid expiry date');
  if (newExpiry && newExpiry <= new Date(row.starts_at)) throw badRequest('Expiry must be after the start date');

  const cleanNote = note !== undefined ? ((note ?? '').toString().trim().slice(0, 2000) || null) : undefined;

  const updated = await q.one(
    `UPDATE subscriptions
        SET expires_at = coalesce($2, expires_at),
            duration_days = CASE WHEN $2::timestamptz IS NOT NULL
              THEN greatest(1, extract(day FROM ($2::timestamptz - starts_at))::int)
              ELSE duration_days END,
            note = CASE WHEN $3::boolean THEN $4 ELSE note END,
            updated_at = now()
      WHERE id = $1 RETURNING *`,
    [subscriptionId, newExpiry, cleanNote !== undefined, cleanNote ?? null]
  );
  await audit(q, actor, 'subscription.edit', 'subscription', subscriptionId, {
    expiresAt: newExpiry?.toISOString() ?? null, note: cleanNote ?? null,
  });
  return updated;
}

/**
 * Cancel an active subscription. Sets status to 'cancelled' so the entitlement
 * check (expires_at comparison) no longer counts it, and the nightly job leaves
 * it alone. The row is kept for the audit trail.
 */
export async function cancelSubscription(q, actor, subscriptionId) {
  const row = await q.maybeOne('SELECT * FROM subscriptions WHERE id = $1 FOR UPDATE', [subscriptionId]);
  if (!row) throw notFound('Subscription not found');
  if (row.status !== 'active') throw conflict('Only active subscriptions can be cancelled');

  await q.query(
    `UPDATE subscriptions SET status = 'cancelled', updated_at = now() WHERE id = $1`,
    [subscriptionId]
  );
  await audit(q, actor, 'subscription.cancel', 'subscription', subscriptionId, {
    userId: row.user_id, planId: row.plan_id,
  });
}

/** Hard-delete a subscription row. The audit trail still records the action. */
export async function deleteSubscription(q, actor, subscriptionId) {
  const row = await q.maybeOne('SELECT * FROM subscriptions WHERE id = $1', [subscriptionId]);
  if (!row) throw notFound('Subscription not found');
  await q.query('DELETE FROM subscriptions WHERE id = $1', [subscriptionId]);
  await audit(q, actor, 'subscription.delete', 'subscription', subscriptionId, {
    userId: row.user_id, planId: row.plan_id, status: row.status,
  });
}

/** Hard-delete a subscription plan. Refuses if active subscriptions reference it. */
export async function deletePlan(q, actor, planId) {
  const plan = await q.maybeOne('SELECT * FROM subscription_plans WHERE id = $1', [planId]);
  if (!plan) throw notFound('Product not found');
  const live = await q.one(
    `SELECT count(*)::int AS n FROM subscriptions WHERE plan_id = $1 AND status = 'active'`,
    [planId]
  );
  if (live.n > 0) {
    throw conflict(`Cannot delete: ${live.n} active subscription${live.n > 1 ? 's' : ''} still use this product. Cancel them first.`);
  }
  await q.query('DELETE FROM subscription_requests WHERE plan_id = $1', [planId]);
  await q.query('DELETE FROM subscriptions WHERE plan_id = $1', [planId]);
  await q.query('DELETE FROM subscription_plans WHERE id = $1', [planId]);
  await audit(q, actor, 'subscription_plan.delete', 'subscription_plan', planId, { code: plan.code });
}

/**
 * Mark lapsed subscriptions expired. Access control does not depend on this —
 * it compares expires_at live — so the job exists to keep the lists and counts
 * honest, not to take access away.
 */
export async function expireSubscriptions(q) {
  const done = await q.query(
    `UPDATE subscriptions SET status = 'expired', updated_at = now()
      WHERE status = 'active' AND expires_at <= now()`
  );
  return done.rowCount ?? 0;
}
