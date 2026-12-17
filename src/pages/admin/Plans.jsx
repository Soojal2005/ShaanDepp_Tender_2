import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Badge, Button, Card, ErrorNote, Field, Loading, Modal, PageHeader } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { api } from '../../lib/api.js';
import { useAction, useAsync } from '../../lib/hooks.js';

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

function DeleteProductModal({ product, onClose, onDeleted }) {
  const toast = useToast();
  const { pending, run } = useAction();
  const del = async () => {
    const result = await run(() => api.delete(`/admin/subscriptions/plans/${product.id}`));
    if (!result.ok) return toast.error(result.error.message);
    toast.success(`${product.name} deleted`);
    onDeleted();
  };
  return (
    <Modal title={`Delete ${product.name}?`} onClose={onClose} footer={
      <>
        <Button variant="outline" onClick={onClose}>Keep it</Button>
        <Button variant="danger" pending={pending} onClick={del}>Delete permanently</Button>
      </>
    }>
      <p>This permanently removes the product <b>{product.code}</b> and all its expired/cancelled subscription records. Active subscriptions using this product must be cancelled first.</p>
    </Modal>
  );
}

function Products() {
  const products = useAsync(async () => (await api.get('/admin/subscriptions/plans')).plans, []);
  const featureList = useAsync(async () => (await api.get('/admin/subscriptions/features')).features.map((f) => f.key), []);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);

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
                    <td>
                      <div className="row-actions">
                        <Button size="sm" variant="outline" onClick={() => setEditing(p)}>Edit</Button>
                        <Button size="sm" variant="danger" onClick={() => setDeleting(p)}><Trash2 size={13} /></Button>
                      </div>
                    </td>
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
      {deleting && (
        <DeleteProductModal
          product={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => { setDeleting(null); products.reload(); }}
        />
      )}
    </>
  );
}

// ===========================================================================

export default function Plans() {
  return (
    <>
      <PageHeader
        title="Subscription products"
        subtitle="Manage the products customers subscribe to."
        crumbs={[{ label: 'Administration' }, { label: 'Plans' }]}
      />
      <Products />
    </>
  );
}
