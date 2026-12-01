/**
 * Staff: price subscription requests, and watch what is running.
 *
 * The expiry colour is computed from the dates, never stored and never set by
 * hand — green over 30 days left, orange 9 to 30, red 8 or fewer. The server
 * sends the same band it computed; this screen recomputes it from `expiresAt`
 * so a page left open overnight still tells the truth.
 */
import { useState } from 'react';
import { IndianRupee } from 'lucide-react';
import { Badge, Button, Card, Empty, ErrorNote, Field, Loading, Modal, PageHeader } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatInr } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';

const REQUEST_TONE = {
  pending_review: 'blue', priced: 'amber', fulfilled: 'green', rejected: 'slate', cancelled: 'slate',
};
const REQUEST_LABEL = {
  pending_review: 'Awaiting price', priced: 'Priced, awaiting payment', fulfilled: 'Paid and active',
  rejected: 'Rejected', cancelled: 'Withdrawn',
};
const PAYMENT_TONE = { created: 'slate', processing: 'amber', paid: 'green', failed: 'red', refunded: 'purple' };
const BAND_TONE = { green: 'green', orange: 'amber', red: 'red', expired: 'slate' };

/** Days left and its colour band, from the date alone. */
export function band(expiresAt) {
  const days = Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 86_400_000);
  if (days <= 0) return { days: 0, tone: 'slate', label: 'Expired' };
  if (days <= 8) return { days, tone: 'red', label: `${days} days left` };
  if (days <= 30) return { days, tone: 'amber', label: `${days} days left` };
  return { days, tone: 'green', label: `${days} days left` };
}

function PriceModal({ request, onClose, onSaved }) {
  const toast = useToast();
  const [amount, setAmount] = useState(request.amount ?? '');
  const [note, setNote] = useState(request.adminNote ?? '');
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);

  const act = async (body, message) => {
    setPending(true);
    try {
      await api.patch(`/admin/subscriptions/requests/${request.id}`, body);
      toast.success(message);
      onSaved();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setPending(false);
    }
  };

  const value = Number(amount);
  const valid = Number.isFinite(value) && value > 0;

  return (
    <Modal
      title={`Price request #${request.id}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button variant="danger" pending={pending}
            onClick={() => act({ reject: true, reason: reason.trim() || undefined }, 'Request rejected')}>
            Reject
          </Button>
          <Button pending={pending} disabled={!valid}
            onClick={() => act({ amount: value, adminNote: note.trim() || undefined }, 'Price sent to the customer')}>
            Save price
          </Button>
        </>
      }
    >
      <div className="note note-info">
        {request.user.name} ({request.user.email}) at {request.organization.name} asked for{' '}
        <b>{request.planName}</b> for {request.durationDays} days on {formatDate(request.createdAt)}.
      </div>
      <div className="form-grid">
        <Field label="Amount payable (INR)" hint="The customer sees this and pays it. Include any tax.">
          {(p) => (
            <input {...p} className="input" type="number" min="1" step="0.01" value={amount}
              onChange={(e) => setAmount(e.target.value)} />
          )}
        </Field>
        <Field label="Note to the customer" optional="optional">
          {(p) => <input {...p} className="input" maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />}
        </Field>
      </div>
      <Field label="Reason, if rejecting" optional="optional">
        {(p) => <input {...p} className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />}
      </Field>
      {request.amount !== null && (
        <p className="cell-sub">Currently priced at {formatInr(request.amount)}. Saving replaces it.</p>
      )}
    </Modal>
  );
}

export default function AdminSubscriptions() {
  const [tab, setTab] = useState('requests');
  const [status, setStatus] = useState('');
  const [pricing, setPricing] = useState(null);

  const requests = useAsync(
    async () => (await api.get('/admin/subscriptions/requests', { query: { status: status || undefined } })).requests,
    [status]
  );
  const active = useAsync(async () => (await api.get('/admin/subscriptions/active')).subscriptions, []);

  return (
    <>
      <PageHeader
        title="Subscriptions"
        subtitle="Price what customers have asked for, and see what is running. Nothing activates until a payment is verified."
        crumbs={[{ label: 'Administration' }, { label: 'Subscriptions' }]}
      />

      <div className="tabs" role="tablist">
        {[['requests', 'Requests'], ['active', 'Active & expired']].map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key}
            className={`tab ${tab === key ? 'active' : ''}`} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>

      {tab === 'requests' && (
        <Card flush actions={
          <Field label="Show">
            {(p) => (
              <select {...p} className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                {Object.entries(REQUEST_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            )}
          </Field>
        }>
          {requests.loading && !requests.data && <Loading />}
          <ErrorNote error={requests.error} onRetry={requests.reload} />
          {requests.data?.length === 0 && <Empty title="No subscription requests" />}
          {requests.data?.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Customer</th><th>Plan</th><th>Term</th><th>Asked</th>
                    <th className="num">Amount</th><th>Status</th><th>Payment</th><th />
                  </tr>
                </thead>
                <tbody>
                  {requests.data.map((r) => (
                    <tr key={`${r.id}-${r.status}-${r.amount}`}>
                      <td>
                        <div className="cell-title">{r.user.name}</div>
                        <div className="cell-sub">{r.user.email} · {r.organization.name}</div>
                      </td>
                      <td>{r.planName}</td>
                      <td className="tabular-nums">{r.durationDays} days</td>
                      <td>{formatDate(r.createdAt)}</td>
                      <td className="num">{r.amount === null ? '-' : formatInr(r.amount)}</td>
                      <td>
                        <Badge tone={REQUEST_TONE[r.status]}>{REQUEST_LABEL[r.status]}</Badge>
                        {r.rejectedReason && <div className="cell-sub">{r.rejectedReason}</div>}
                      </td>
                      <td>
                        {r.payment ? (
                          <>
                            <Badge tone={PAYMENT_TONE[r.payment.status]}>{r.payment.status}</Badge>
                            <div className="cell-sub">{r.payment.paymentId ?? r.payment.orderId}</div>
                          </>
                        ) : <span className="cell-sub">-</span>}
                      </td>
                      <td>
                        <div className="row-actions">
                          {['pending_review', 'priced'].includes(r.status) && (
                            <Button size="sm" variant="outline" onClick={() => setPricing(r)}>
                              <IndianRupee size={13} />{r.amount === null ? 'Set price' : 'Change price'}
                            </Button>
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
      )}

      {tab === 'active' && (
        <Card flush>
          {active.loading && !active.data && <Loading />}
          <ErrorNote error={active.error} onRetry={active.reload} />
          {active.data?.length === 0 && <Empty title="No subscriptions yet" />}
          {active.data?.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th>Customer</th><th>Plan</th><th>Started</th><th>Expires</th><th>Remaining</th><th>Status</th></tr>
                </thead>
                <tbody>
                  {active.data.map((s) => {
                    const left = band(s.expiresAt);
                    return (
                      <tr key={s.id}>
                        <td>
                          <div className="cell-title">{s.user.name}</div>
                          <div className="cell-sub">{s.user.email} · {s.organization.name}</div>
                        </td>
                        <td>{s.planName}<div className="cell-sub">{s.durationDays} days</div></td>
                        <td>{formatDate(s.startsAt)}</td>
                        <td>{formatDate(s.expiresAt)}</td>
                        <td>
                          {s.status === 'active'
                            ? <Badge tone={left.tone}>{left.label}</Badge>
                            : <span className="cell-sub">-</span>}
                        </td>
                        <td>
                          <Badge tone={s.status === 'active' ? BAND_TONE[s.remaining.band] : 'slate'}>{s.status}</Badge>
                          {s.note && <div className="cell-sub">{s.note}</div>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {pricing && (
        <PriceModal
          request={pricing}
          onClose={() => setPricing(null)}
          onSaved={() => { setPricing(null); requests.reload(); active.reload(); }}
        />
      )}
    </>
  );
}
