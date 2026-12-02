import { useState } from 'react';
import { Badge, Button, Card, ErrorNote, Field, Loading, Modal, PageHeader } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { api } from '../../lib/api.js';
import { useAsync } from '../../lib/hooks.js';

/*
 * Two different things share this page, and the order says which the business
 * sells:
 *
 *   1. SUBSCRIPTION PRODUCTS (subscription_plans) — what a customer buys:
 *      email alerts, web access & results, analytical reports. Priced per
 *      request by an admin, not from a list, so there is no price here.
 *   2. ACCOUNT LIMITS (plans) — the per-organization quota tier that sets the
 *      daily alert ceiling, login count and alert-profile count. Not sold on
 *      its own; it is assigned when an organization is created.
 *
 * They are kept apart on purpose (see migration 026). The copy on each section
 * names which one it is so they are never confused.
 */

// Short, human labels for the feature keys the backend gates on.
const FEATURE_LABEL = {
  'alerts:email': 'Email alerts',
  'tenders:web': 'Tender search (web)',
  'results:web': 'Tender results',
  'analytics:reports': 'Analytical reports',
};
const featureLabel = (key) => FEATURE_LABEL[key] ?? key;

// ===========================================================================
// 1. Subscription products
// ===========================================================================

const emptyProduct = { code: '', name: '', nameHi: '', description: '', descriptionHi: '', features: [], sortOrder: 0, isActive: true };

function ProductModal({ product, featureKeys, onClose, onSaved }) {
  const toast = useToast();
  const creating = !product.id;
  const [form, setForm] = useState({
    code: product.code ?? '',
    name: product.name ?? '',
    nameHi: product.nameHi ?? '',
    description: product.description ?? '',
    descriptionHi: product.descriptionHi ?? '',
    features: product.features ?? [],
    sortOrder: product.sortOrder ?? 0,
    isActive: product.isActive ?? true,
  });
  const [pending, setPending] = useState(false);
  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const toggleFeature = (key) =>
    setForm((f) => ({ ...f, features: f.features.includes(key) ? f.features.filter((k) => k !== key) : [...f.features, key] }));

  const codeValid = !creating || /^[a-z][a-z0-9_]{1,39}$/.test(form.code.trim());
  const valid = form.name.trim() && form.features.length > 0 && codeValid;

  const save = async () => {
    setPending(true);
    const body = {
      name: form.name.trim(),
      nameHi: form.nameHi.trim() || null,
      description: form.description.trim() || null,
      descriptionHi: form.descriptionHi.trim() || null,
      features: form.features,
      sortOrder: Number(form.sortOrder) || 0,
    };
    try {
      if (creating) {
        await api.post('/admin/subscriptions/plans', { ...body, code: form.code.trim().toLowerCase() });
        toast.success('Product added');
      } else {
        await api.put(`/admin/subscriptions/plans/${product.id}`, { ...body, isActive: form.isActive });
        toast.success(`${body.name} saved`);
      }
      onSaved();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setPending(false);
    }
  };

  const live = product.activeSubscriptions ?? 0;

  return (
    <Modal
      wide
      title={creating ? 'New subscription product' : `Edit ${product.name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button pending={pending} disabled={!valid} onClick={save}>{creating ? 'Add product' : 'Save'}</Button>
        </>
      }
    >
      {creating ? (
        <Field label="Code" hint="A short, permanent key (letters, digits, underscores). It cannot change later.">
          {(p) => (
            <input {...p} className="input" style={{ width: 200 }} value={form.code}
              onChange={(e) => set('code', e.target.value)} placeholder="e.g. alerts" />
          )}
        </Field>
      ) : (
        <div className="note note-info">
          Code <b>{product.code}</b> — permanent.{' '}
          {live > 0
            ? `${live} active subscription${live === 1 ? '' : 's'} right now.`
            : 'No active subscriptions right now.'}
        </div>
      )}

      <div className="form-grid">
        <Field label="Name (English)">
          {(p) => <input {...p} className="input" maxLength={150} value={form.name} onChange={(e) => set('name', e.target.value)} />}
        </Field>
        <Field label="Name (Hindi)" optional="shown to Hindi users">
          {(p) => <input {...p} className="input" maxLength={150} value={form.nameHi} onChange={(e) => set('nameHi', e.target.value)} />}
        </Field>
      </div>

      <Field label="Description (English)" hint="What the customer sees on the subscription page.">
        {(p) => <textarea {...p} className="input" rows={2} maxLength={2000} value={form.description} onChange={(e) => set('description', e.target.value)} />}
      </Field>
      <Field label="Description (Hindi)" optional="shown to Hindi users">
        {(p) => <textarea {...p} className="input" rows={2} maxLength={2000} value={form.descriptionHi} onChange={(e) => set('descriptionHi', e.target.value)} />}
      </Field>

      <Field
        label="What it unlocks"
        hint="These decide access. Changing them takes effect immediately for everyone who already holds this product."
        error={form.features.length ? undefined : 'Pick at least one.'}
      >
        {() => (
          <div className="check-grid">
            {featureKeys.map((key) => (
              <label key={key} className="check-row" style={{ margin: 0 }}>
                <input type="checkbox" checked={form.features.includes(key)} onChange={() => toggleFeature(key)} />
                {featureLabel(key)} <span className="cell-sub">({key})</span>
              </label>
            ))}
          </div>
        )}
      </Field>

      <div className="form-grid">
        <Field label="Sort order" hint="Lower shows first.">
          {(p) => (
            <input {...p} className="input" type="number" min={0} max={1000} style={{ width: 90 }}
              value={form.sortOrder} onChange={(e) => set('sortOrder', e.target.value)} />
          )}
        </Field>
        {!creating && (
          <Field label="Availability" hint="Turning this off stops new sales. It does not revoke anyone who has already paid.">
            {() => (
              <label className="check-row" style={{ margin: 0 }}>
                <input type="checkbox" checked={form.isActive} onChange={(e) => set('isActive', e.target.checked)} />
                Offered for sale
              </label>
            )}
          </Field>
        )}
      </div>
    </Modal>
  );
}

function Products() {
  const products = useAsync(async () => (await api.get('/admin/subscriptions/plans')).plans, []);
  const featureList = useAsync(async () => (await api.get('/admin/subscriptions/features')).features.map((f) => f.key), []);
  const [editing, setEditing] = useState(null); // a product, {} for new, or null

  const featureKeys = featureList.data ?? Object.keys(FEATURE_LABEL);

  return (
    <>
      <Card
        flush
        title="Subscription products"
        actions={<Button size="sm" onClick={() => setEditing(emptyProduct)}>New product</Button>}
      >
        {products.loading && !products.data && <Loading />}
        <ErrorNote error={products.error} onRetry={products.reload} />
        {products.data && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Name</th><th>Code</th><th>Unlocks</th><th>Active subs</th><th>Availability</th><th /></tr>
              </thead>
              <tbody>
                {products.data.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <b>{p.name}</b>
                      {p.nameHi && <div className="cell-sub">{p.nameHi}</div>}
                    </td>
                    <td className="cell-sub">{p.code}</td>
                    <td>{(p.features ?? []).map(featureLabel).join(', ') || <span className="cell-sub">—</span>}</td>
                    <td>{p.activeSubscriptions}{p.openRequests > 0 && <span className="cell-sub"> · {p.openRequests} awaiting</span>}</td>
                    <td>{p.isActive ? <Badge tone="green">Offered</Badge> : <Badge tone="slate">Retired</Badge>}</td>
                    <td><Button size="sm" variant="outline" onClick={() => setEditing(p)}>Edit</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <p className="cell-sub" style={{ marginTop: 8 }}>
        Price is not set here — an admin quotes each request a price on the{' '}
        <b>Client Subscriptions</b> screen, so the same product can be sold at different prices.
      </p>
      {editing && (
        <ProductModal
          product={editing}
          featureKeys={featureKeys}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); products.reload(); }}
        />
      )}
    </>
  );
}

// ===========================================================================
// 2. Account limits (the old quota tiers)
// ===========================================================================

function TierRow({ plan, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({
    name: plan.name, dailyAlertCap: plan.daily_alert_cap, maxSeats: plan.max_seats,
    maxAlertProfiles: plan.max_alert_profiles, isActive: plan.is_active,
  });
  const [pending, setPending] = useState(false);
  const dirty =
    form.name !== plan.name || Number(form.dailyAlertCap) !== plan.daily_alert_cap ||
    Number(form.maxSeats) !== plan.max_seats || Number(form.maxAlertProfiles) !== plan.max_alert_profiles ||
    form.isActive !== plan.is_active;

  const save = async () => {
    setPending(true);
    try {
      await api.put(`/admin/plans/${plan.id}`, {
        name: form.name.trim(), dailyAlertCap: Number(form.dailyAlertCap), maxSeats: Number(form.maxSeats),
        maxAlertProfiles: Number(form.maxAlertProfiles), isActive: form.isActive,
      });
      toast.success(`${form.name} saved`);
      onSaved();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setPending(false);
    }
  };

  const num = (key, min, max) => (
    <input className="input" type="number" min={min} max={max} style={{ width: 90 }} value={form[key]}
      onChange={(e) => setForm({ ...form, [key]: e.target.value })} aria-label={key} />
  );

  return (
    <tr>
      <td><input className="input" style={{ width: 150 }} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Tier name" /></td>
      <td className="cell-sub">{plan.code}</td>
      <td>{num('dailyAlertCap', 1, 500)}</td>
      <td>{num('maxSeats', 1, 50)}</td>
      <td>{num('maxAlertProfiles', 1, 100)}</td>
      <td>
        <label className="check-row" style={{ margin: 0 }}>
          <input type="checkbox" checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.target.checked })} />
          Offered
        </label>
      </td>
      <td><Button size="sm" pending={pending} disabled={!dirty || !form.name.trim()} onClick={save}>Save</Button></td>
    </tr>
  );
}

function AccountTiers() {
  const plans = useAsync(async () => (await api.get('/admin/plans')).plans, []);
  return (
    <Card
      flush
      title="Account limits"
      className="section-gap"
    >
      <div className="note note-info">
        These are the per-organization quota tiers, assigned when an organization is created. They set the daily
        alert ceiling, how many people may sign in, and how many alert profiles the account may keep — not what the
        customer is sold above.
      </div>
      {plans.loading && !plans.data && <Loading />}
      <ErrorNote error={plans.error} onRetry={plans.reload} />
      {plans.data && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Code</th><th>Alerts / day</th><th>Logins</th><th>Alert profiles</th><th>Availability</th><th /></tr></thead>
            <tbody>{plans.data.map((p) => <TierRow key={`${p.id}-${p.name}-${p.daily_alert_cap}-${p.max_seats}-${p.max_alert_profiles}-${p.is_active}`} plan={p} onSaved={plans.reload} />)}</tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

// ===========================================================================

export default function Plans() {
  return (
    <>
      <PageHeader
        title="Plans & products"
        subtitle="What the business sells, and the account limits behind it."
        crumbs={[{ label: 'Administration' }, { label: 'Plans' }]}
      />
      <Products />
      <AccountTiers />
    </>
  );
}
