/**
 * The customer's own subscriptions: what is running, what they have asked for,
 * and paying for what has been priced.
 *
 * Nothing here is priced by the page. A customer asks for a plan and a term, an
 * administrator sets the amount, and only then does a Pay button appear — so
 * the three states (waiting for a price, waiting for payment, running) are kept
 * visually distinct, because confusing them is what generates support calls.
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { BadgeCheck, CalendarClock, CreditCard, FileText, History, ShieldCheck } from 'lucide-react';
import { Badge, Button, Card, Empty, ErrorNote, Loading, Modal, PageHeader } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { useI18n } from '../../i18n/index.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatInr } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';

const CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
const BAND_TONE = { green: 'green', orange: 'amber', red: 'red', expired: 'slate' };
const REQUEST_TONE = {
  pending_review: 'blue', priced: 'amber', fulfilled: 'green', rejected: 'slate', cancelled: 'slate',
};

/** Load Razorpay's hosted Checkout once, on demand. */
function loadCheckout() {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${CHECKOUT_SRC}"]`);
    const script = existing ?? Object.assign(document.createElement('script'), { src: CHECKOUT_SRC, async: true });
    script.addEventListener('load', () => resolve(window.Razorpay));
    script.addEventListener('error', () => reject(new Error('checkout-unavailable')));
    if (!existing) document.body.appendChild(script);
  });
}

function PlanCard({ plan, chosen, duration, onDuration, onRequest, pending, alreadyOpen, live }) {
  const { t, lang } = useI18n();
  const name = lang === 'HI' && plan.nameHi ? plan.nameHi : plan.name;
  const description = lang === 'HI' && plan.descriptionHi ? plan.descriptionHi : plan.description;
  // A plan that is running with plenty of time left is not for sale again — the
  // server refuses it, so the button should not invite the click. Inside the
  // last 30 days it becomes a renewal, which is allowed and adds to the term.
  const renewable = live && live.remaining.days <= 30;
  const blocked = Boolean(alreadyOpen) || Boolean(live && !renewable);
  return (
    <div className="sub-plan-card">
      <div className="sub-plan-head">
        <h4>{name}</h4>
        {alreadyOpen
          ? <Badge tone="amber">{t('subs.requested')}</Badge>
          : live && <Badge tone={live.remaining.band === 'green' ? 'green' : 'amber'}>
              {t('subs.daysLeft', { n: live.remaining.days })}
            </Badge>}
      </div>
      <p className="cell-sub">{description}</p>

      <div className="sub-plan-term">
        <span className="cell-sub">{t('subs.duration')}</span>
        <div className="chip-row">
          {[[183, t('subs.halfYearly'), t('subs.halfYearlyDays')], [366, t('subs.annual'), t('subs.annualDays')]].map(
            ([days, label, note]) => (
              <button key={days} type="button" aria-pressed={chosen && duration === days}
                className={`opp-chip ${chosen && duration === days ? 'on' : ''}`}
                onClick={() => onDuration(plan.code, days)}>
                {label} <span style={{ opacity: 0.8 }}>· {note}</span>
              </button>
            )
          )}
        </div>
      </div>

      <Button onClick={() => onRequest(plan.code)} pending={pending} disabled={blocked || !chosen}>
        {renewable ? t('subs.renew') : t('subs.request')}
      </Button>
    </div>
  );
}

export default function Subscriptions() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const data = useAsync(() => api.get('/subscriptions'), []);
  const [choice, setChoice] = useState({ planCode: null, durationDays: 183 });
  const [busy, setBusy] = useState(null);
  const [withdrawing, setWithdrawing] = useState(null);
  const [testPay, setTestPay] = useState(null);

  const d = data.data;
  const activeByPlan = useMemo(
    () => new Map((d?.subscriptions ?? []).filter((s) => s.status === 'active').map((s) => [s.planCode, s])),
    [d]
  );
  const openByPlan = useMemo(() => {
    const map = new Map();
    for (const r of d?.requests ?? []) {
      if (['pending_review', 'priced'].includes(r.status)) map.set(r.planCode, r);
    }
    return map;
  }, [d]);

  const crumbs = [{ label: t('nav.home'), to: '/app' }, { label: t('nav.subscriptions') }];

  if (data.loading && !d) {
    return (
      <>
        <PageHeader title={t('subs.title')} subtitle={t('subs.subtitle')} crumbs={crumbs} />
        <Loading label={t('subs.loading')} />
      </>
    );
  }
  if (data.error && !d) {
    return (
      <>
        <PageHeader title={t('subs.title')} subtitle={t('subs.subtitle')} crumbs={crumbs} />
        <ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} />
      </>
    );
  }

  const active = d.subscriptions.filter((s) => s.status === 'active');
  const past = d.subscriptions.filter((s) => s.status !== 'active');

  const request = async (planCode) => {
    setBusy(`request:${planCode}`);
    try {
      await api.post('/subscriptions/requests', { planCode, durationDays: choice.durationDays });
      toast.success(t('subs.requestSent'));
      setChoice({ planCode: null, durationDays: 183 });
      data.reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(null);
    }
  };

  const withdraw = async (requestId) => {
    setBusy(`withdraw:${requestId}`);
    try {
      await api.delete(`/subscriptions/requests/${requestId}`);
      toast.success(t('subs.withdrawn'));
      setWithdrawing(null);
      data.reload();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(null);
    }
  };

  /** Ask the server for an order, then hand it to the gateway. */
  const pay = async (request_) => {
    setBusy(`pay:${request_.id}`);
    try {
      const { order } = await api.post(`/subscriptions/requests/${request_.id}/pay`, {});
      // Test mode has no gateway to open; the dialog stands in for it so the
      // whole path can be walked before credentials exist.
      if (order.mode === 'test') {
        setTestPay({ order, request: request_ });
        return;
      }
      const Razorpay = await loadCheckout();
      const checkout = new Razorpay({
        key: order.keyId,
        order_id: order.orderId,
        amount: order.amountPaise,
        currency: order.currency,
        name: t('brand.name'),
        description: order.planName,
        handler: async (response) => {
          try {
            await api.post('/subscriptions/payments/verify', {
              paymentId: order.paymentId,
              razorpayOrderId: response.razorpay_order_id,
              razorpayPaymentId: response.razorpay_payment_id,
              razorpaySignature: response.razorpay_signature,
            });
            toast.success(t('subs.paid'));
          } catch (err) {
            toast.error(err.message || t('subs.paymentFailed'));
          } finally {
            data.reload();
          }
        },
        modal: {
          ondismiss: () => {
            api.post(`/subscriptions/payments/${order.paymentId}/failed`, { reason: 'Closed at checkout' })
              .catch(() => {});
            toast.error(t('subs.paymentCancelled'));
            data.reload();
          },
        },
        theme: { color: '#08726B' },
      });
      checkout.on('payment.failed', (event) => {
        api.post(`/subscriptions/payments/${order.paymentId}/failed`, {
          reason: event?.error?.description ?? 'Payment failed',
        }).catch(() => {});
        toast.error(t('subs.paymentFailed'));
        data.reload();
      });
      checkout.open();
    } catch (err) {
      toast.error(err.message === 'checkout-unavailable' ? t('subs.gatewayUnavailable') : err.message);
    } finally {
      setBusy(null);
    }
  };

  const simulate = async (outcome) => {
    const { order } = testPay;
    setBusy(`pay:${testPay.request.id}`);
    try {
      const out = await api.post(`/subscriptions/payments/${order.paymentId}/simulate`, { outcome });
      toast[out.paid ? 'success' : 'error'](out.paid ? t('subs.paid') : t('subs.paymentFailed'));
    } catch (err) {
      toast.error(err.message);
    } finally {
      setTestPay(null);
      setBusy(null);
      data.reload();
    }
  };

  return (
    <>
      <PageHeader title={t('subs.title')} subtitle={t('subs.subtitle')} crumbs={crumbs}
        actions={<Link className="btn btn-outline" to="/app/documents"><FileText size={14} />{t('nav.documents')}</Link>} />

      {/* ---------------- What is running now ---------------- */}
      <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
        <ShieldCheck size={15} />{t('subs.activeTitle')}</span>}>
        {active.length === 0 ? (
          <Empty title={t('subs.noneTitle')}>{t('subs.noneBody')}</Empty>
        ) : (
          <div className="sub-active-grid">
            {active.map((s) => (
              <div key={s.id} className="sub-active-card">
                <div className="sub-active-head">
                  <b>{s.planName}</b>
                  <Badge tone={BAND_TONE[s.remaining.band]}>
                    {s.remaining.days === 0 ? t('subs.endsToday') : t('subs.daysLeft', { n: s.remaining.days })}
                  </Badge>
                </div>
                <div className="cell-sub">{t('subs.startsOn', { date: formatDate(s.startsAt, lang) })}</div>
                <div className="cell-sub">{t('subs.endsOn', { date: formatDate(s.expiresAt, lang) })}</div>
                <div className="meter" aria-hidden="true">
                  <span style={{ width: `${Math.max(2, Math.min(100, (s.remaining.days / s.durationDays) * 100))}%` }} />
                </div>
                {s.remaining.band !== 'green' && <div className="cell-sub">{t('subs.renewSoon')}</div>}
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* ---------------- Requests ---------------- */}
      <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
        <CalendarClock size={15} />{t('subs.requestsTitle')}</span>} flush>
        {d.requests.length === 0 ? (
          <div style={{ padding: 18 }}><Empty title={t('subs.noRequests')} /></div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{t('subs.title')}</th>
                  <th>{t('subs.duration')}</th>
                  <th>{t('common.status')}</th>
                  <th style={{ textAlign: 'right' }}>{t('subs.amount')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.requests.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <div className="cell-title">{r.planName}</div>
                      <div className="cell-sub">{formatDate(r.createdAt, lang)}</div>
                    </td>
                    <td>{r.durationDays === 183 ? t('subs.halfYearly') : t('subs.annual')}</td>
                    <td>
                      <Badge tone={REQUEST_TONE[r.status]}>{t(`subs.status.${r.status}`)}</Badge>
                      <div className="cell-sub">{t(`subs.statusHelp.${r.status}`)}</div>
                      {r.rejectedReason && <div className="cell-sub">{r.rejectedReason}</div>}
                      {r.adminNote && <div className="cell-sub">{r.adminNote}</div>}
                    </td>
                    <td style={{ textAlign: 'right' }} className="tabular-nums">
                      {r.amount === null ? <span className="cell-sub">{t('subs.awaitingPrice')}</span> : formatInr(r.amount)}
                    </td>
                    <td>
                      <div className="row-actions">
                        {r.status === 'priced' && (
                          <Button size="sm" pending={busy === `pay:${r.id}`} onClick={() => pay(r)}>
                            <CreditCard size={13} />{t('subs.payNow')}
                          </Button>
                        )}
                        {['pending_review', 'priced'].includes(r.status) && (
                          <Button size="sm" variant="ghost" onClick={() => setWithdrawing(r)}>{t('subs.withdraw')}</Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* ---------------- Buy more ---------------- */}
      <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
        <BadgeCheck size={15} />{t('subs.chooseTitle')}</span>}>
        <p className="cell-sub" style={{ marginTop: -6, marginBottom: 14 }}>{t('subs.chooseBody')}</p>
        <div className="sub-plan-grid">
          {d.plans.map((plan) => {
            const open = openByPlan.get(plan.code);
            return (
              <PlanCard
                key={plan.code}
                plan={plan}
                chosen={choice.planCode === plan.code}
                duration={choice.durationDays}
                alreadyOpen={Boolean(open)}
                live={activeByPlan.get(plan.code)}
                pending={busy === `request:${plan.code}`}
                onDuration={(planCode, durationDays) => setChoice({ planCode, durationDays })}
                onRequest={request}
              />
            );
          })}
        </div>
      </Card>

      {/* ---------------- Finished terms ---------------- */}
      {past.length > 0 && (
        <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <History size={15} />{t('subs.expiredTitle')}</span>} flush>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>{t('subs.title')}</th><th>{t('common.status')}</th><th>{t('subs.endedOn', { date: '' })}</th></tr></thead>
              <tbody>
                {past.map((s) => (
                  <tr key={s.id}>
                    <td>{s.planName}</td>
                    <td><Badge tone="slate">{s.status}</Badge></td>
                    <td>{formatDate(s.expiresAt, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {withdrawing && (
        <Modal title={t('subs.withdrawTitle')} onClose={() => setWithdrawing(null)}
          footer={
            <>
              <Button variant="outline" onClick={() => setWithdrawing(null)}>{t('common.cancel')}</Button>
              <Button variant="danger" pending={busy === `withdraw:${withdrawing.id}`}
                onClick={() => withdraw(withdrawing.id)}>{t('subs.withdraw')}</Button>
            </>
          }>
          <p>{t('subs.withdrawBody')}</p>
          <p className="cell-sub">{withdrawing.planName}</p>
        </Modal>
      )}

      {testPay && (
        <Modal title={t('subs.testModeTitle')} onClose={() => setTestPay(null)}
          footer={
            <>
              <Button variant="outline" onClick={() => simulate('failed')}>{t('subs.testFail')}</Button>
              <Button onClick={() => simulate('paid')}>{t('subs.testSucceed')}</Button>
            </>
          }>
          <div className="note note-warn">{t('subs.testModeBody')}</div>
          <dl className="kv">
            <dt>{t('subs.amount')}</dt><dd>{formatInr(testPay.order.amountPaise / 100)}</dd>
            <dt>{t('subs.title')}</dt><dd>{testPay.order.planName}</dd>
          </dl>
        </Modal>
      )}
    </>
  );
}
