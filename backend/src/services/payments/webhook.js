/**
 * Handling a payment-gateway webhook.
 *
 * The gateway is the authority on whether money moved; the browser callback is
 * only a convenience. So this path has to be safe against everything a gateway
 * does: deliver late, deliver twice, deliver out of order, and retry anything
 * it did not get a 200 for.
 *
 * Three things make that safe:
 *   - every delivery is written to `payment_events` first, and the UNIQUE
 *     (provider, event_id) means a replay is recognised before anything else
 *     happens;
 *   - activation itself is idempotent and locks the payment row, so even two
 *     deliveries that slip through at once produce one subscription;
 *   - a delivery we cannot match to a payment is still recorded and still
 *     answered 200, because making the gateway retry forever would not help.
 */
import { log } from '../../log.js';
import { activatePayment, failPayment } from '../subscriptions.js';

const SYSTEM_ACTOR = { user: null, ip: null };

/** The gateway's own event id, or a stable one derived from the payload. */
function eventKey(event, headerId) {
  if (headerId) return String(headerId).slice(0, 200);
  const entity = event?.payload?.payment?.entity ?? event?.payload?.order?.entity ?? {};
  return `${event?.event ?? 'unknown'}:${entity.id ?? ''}:${event?.created_at ?? ''}`.slice(0, 200);
}

/**
 * @returns {Promise<{status: string, paymentId?: number}>} a short description
 *   of what was done, which the route echoes back and the ledger stores.
 */
export async function handleWebhookEvent(q, event, { eventId: headerEventId = null, provider = 'razorpay' } = {}) {
  const eventId = eventKey(event, headerEventId);
  const type = String(event?.event ?? 'unknown');

  // Claim the delivery. A duplicate loses the race here and does nothing else.
  const claim = await q.maybeOne(
    `INSERT INTO payment_events (provider, event_id, event_type, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (provider, event_id) DO NOTHING
     RETURNING id`,
    [provider, eventId, type, JSON.stringify(event ?? {})]
  );
  if (!claim) {
    log.info('payment webhook replay ignored', { eventId, type });
    return { status: 'duplicate' };
  }

  const finish = async (status, paymentId = null) => {
    await q.query(
      'UPDATE payment_events SET result = $2, payment_id = $3, processed_at = now() WHERE id = $1',
      [claim.id, status, paymentId]
    );
    return paymentId ? { status, paymentId } : { status };
  };

  const entity = event?.payload?.payment?.entity ?? null;
  const orderEntity = event?.payload?.order?.entity ?? null;
  const orderId = entity?.order_id ?? orderEntity?.id ?? null;
  if (!orderId) return finish('no_order_reference');

  const payment = await q.maybeOne(
    'SELECT id, status FROM payments WHERE provider_order_id = $1', [orderId]);
  if (!payment) {
    // Not ours — a test event from the dashboard, or an order from another
    // environment sharing the account. Recorded, acknowledged, ignored.
    log.warn('payment webhook for an unknown order', { eventId, type, orderId });
    return finish('unknown_order');
  }

  switch (type) {
    case 'payment.captured':
    case 'order.paid': {
      const result = await activatePayment(q, SYSTEM_ACTOR, {
        paymentId: payment.id, providerPaymentId: entity?.id ?? null,
      });
      return finish(result.alreadyDone ? 'already_active' : 'activated', payment.id);
    }
    case 'payment.authorized': {
      // Authorised but not yet captured. Say so on the payment and wait for the
      // capture event; nothing is granted on an authorisation alone.
      if (payment.status === 'created') {
        await q.query(
          `UPDATE payments SET status = 'processing', provider_payment_id = coalesce($2, provider_payment_id),
                  updated_at = now() WHERE id = $1`,
          [payment.id, entity?.id ?? null]
        );
      }
      return finish('authorized', payment.id);
    }
    case 'payment.failed': {
      const out = await failPayment(q, SYSTEM_ACTOR, {
        paymentId: payment.id,
        reason: entity?.error_description || entity?.error_reason || 'Payment failed at the gateway',
      });
      return finish(out.ignored ? 'failed_after_capture_ignored' : 'failed', payment.id);
    }
    case 'refund.processed':
    case 'refund.created': {
      await q.query(
        `UPDATE payments SET status = 'refunded', updated_at = now() WHERE id = $1 AND status = 'paid'`,
        [payment.id]
      );
      // The entitlement is deliberately left alone: a refund is a commercial
      // decision, and cancelling someone's access is a staff action with its
      // own audit trail, not a side effect of a webhook.
      return finish('refunded', payment.id);
    }
    default:
      return finish('ignored', payment.id);
  }
}
