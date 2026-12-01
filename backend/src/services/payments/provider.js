/**
 * The payment gateway, behind one small interface.
 *
 * Two implementations, chosen by PAYMENTS_MODE exactly the way MAIL_MODE picks a
 * mail transport: `razorpay` talks to the real gateway, `test` is a local fake.
 * The fake exists because the credentials arrive later than the code, and a
 * payment flow nobody can run is a payment flow nobody has checked — with it,
 * order creation, the checkout callback, webhook delivery, replay and failure
 * are all exercisable today, by the test suite and by hand.
 *
 * No SDK. Razorpay's API here is two POSTs with basic auth and two HMACs, and
 * `fetch` and `node:crypto` are already in the runtime. A dependency would add
 * supply-chain surface and an offline-install problem for nothing.
 */
import crypto from 'node:crypto';
import { config } from '../../config.js';

const API = 'https://api.razorpay.com/v1';

/** Constant-time compare of two hex digests, tolerant of a wrong-length input. */
export function signatureMatches(expectedHex, givenHex) {
  const expected = Buffer.from(String(expectedHex), 'utf8');
  const given = Buffer.from(String(givenHex ?? ''), 'utf8');
  if (expected.length !== given.length) return false;
  return crypto.timingSafeEqual(expected, given);
}

const hmac = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');

/**
 * The real gateway.
 *
 * `receipt` is our own id for the attempt, which is what lets a support query
 * start from either end. Amounts are integers in paise throughout; nothing here
 * ever sees a float.
 */
function razorpayProvider({ keyId, keySecret, webhookSecret }) {
  const auth = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  const call = async (path, body) => {
    const response = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
    if (!response.ok) {
      const reason = data?.error?.description || response.statusText || 'request failed';
      throw new Error(`Razorpay ${path} failed (${response.status}): ${reason}`);
    }
    return data;
  };

  return {
    name: 'razorpay',
    mode: 'live',
    publicKey: keyId,
    async createOrder({ amountPaise, currency, receipt, notes }) {
      const order = await call('/orders', {
        amount: amountPaise, currency, receipt, notes, payment_capture: 1,
      });
      return { orderId: order.id, amountPaise: order.amount, currency: order.currency };
    },
    /** The signature Checkout hands back to the browser, over "order|payment". */
    verifyCheckout({ orderId, paymentId, signature }) {
      return signatureMatches(hmac(keySecret, `${orderId}|${paymentId}`), signature);
    },
    /** The webhook signature, over the exact bytes received. */
    verifyWebhook({ rawBody, signature }) {
      if (!webhookSecret) return false;
      return signatureMatches(hmac(webhookSecret, rawBody), signature);
    },
  };
}

/**
 * The local fake.
 *
 * It signs with the same algorithm and the same key material shape as the real
 * one, so the verification paths under test are the production paths — only the
 * network call is replaced. Order ids carry a `test_` marker so a test order can
 * never be mistaken for a real one in the database or in a support conversation.
 */
function testProvider() {
  const secret = 'test-payments-secret';
  let counter = 0;
  return {
    name: 'razorpay',
    mode: 'test',
    publicKey: 'rzp_test_local',
    async createOrder({ amountPaise, currency, receipt }) {
      counter += 1;
      const orderId = `order_test_${Date.now().toString(36)}${counter}`;
      return { orderId, amountPaise, currency, receipt };
    },
    verifyCheckout({ orderId, paymentId, signature }) {
      return signatureMatches(hmac(secret, `${orderId}|${paymentId}`), signature);
    },
    verifyWebhook({ rawBody, signature }) {
      return signatureMatches(hmac(secret, rawBody), signature);
    },
    /**
     * Test-mode only: produce what the gateway would have produced, so a test or
     * a developer can complete a payment without a gateway. Absent in live mode,
     * which is what stops it ever being a way to mint a free subscription.
     */
    sign(payload) {
      return hmac(secret, payload);
    },
  };
}

let singleton;

/** The configured provider. One per process; config cannot change under it. */
export function paymentProvider() {
  if (!singleton) {
    const p = config.payments;
    singleton = p.live
      ? razorpayProvider({ keyId: p.keyId, keySecret: p.keySecret, webhookSecret: p.webhookSecret })
      : testProvider();
  }
  return singleton;
}

/** Tests build fresh app instances; let them start from a clean provider. */
export const resetPaymentProvider = () => { singleton = undefined; };
