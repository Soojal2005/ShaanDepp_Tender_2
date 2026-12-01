/**
 * Build Document: the catalogue of things Shan-Deep will prepare for a client,
 * and the client's own requests.
 *
 * The same catalogue and the same endpoint serve the registration form, so a
 * document added by staff appears in both places with no release.
 */
import { useState } from 'react';
import { FileCheck2, FilePlus2 } from 'lucide-react';
import { Badge, Button, Card, Empty, ErrorNote, Field, Loading, PageHeader } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { useI18n } from '../../i18n/index.jsx';
import { api } from '../../lib/api.js';
import { formatDate } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';

const STATUS_TONE = {
  requested: 'blue', under_review: 'blue', awaiting_information: 'amber',
  in_progress: 'amber', completed: 'green', rejected: 'slate',
};
/** A request in one of these states still holds the slot for that service. */
const OPEN = ['requested', 'under_review', 'awaiting_information', 'in_progress'];

export default function BuildDocument() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const services = useAsync(async () => (await api.get('/documents/services')).services, []);
  const requests = useAsync(async () => (await api.get('/documents/requests')).requests, []);
  const [chosen, setChosen] = useState([]);
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);

  const crumbs = [{ label: t('nav.home'), to: '/app' }, { label: t('nav.documents') }];
  const loading = (services.loading && !services.data) || (requests.loading && !requests.data);
  const openSlugs = new Set((requests.data ?? []).filter((r) => OPEN.includes(r.status)).map((r) => r.serviceSlug));

  const toggle = (slug) =>
    setChosen((current) => (current.includes(slug) ? current.filter((s) => s !== slug) : [...current, slug]));

  const submit = async () => {
    if (!chosen.length) return toast.error(t('docs.chooseOne'));
    setPending(true);
    try {
      const out = await api.post('/documents/requests', { slugs: chosen, note: note.trim() || undefined });
      toast.success(
        out.alreadyOpen?.length
          ? t('docs.someAlreadyOpen', { n: out.alreadyOpen.length })
          : t('docs.submitted')
      );
      setChosen([]);
      setNote('');
      requests.reload();
    } catch (err) {
      toast.error(err.status === 409 ? t('docs.allAlreadyOpen') : err.message);
      requests.reload();
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <PageHeader title={t('docs.title')} subtitle={t('docs.subtitle')} crumbs={crumbs} />
      {loading && <Loading label={t('docs.loading')} />}
      <ErrorNote error={services.error ?? requests.error}
        onRetry={() => { services.reload(); requests.reload(); }} retryLabel={t('common.retry')} />

      {services.data && (
        <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <FilePlus2 size={15} />{t('docs.catalogueTitle')}</span>}>
          <p className="cell-sub" style={{ marginTop: -6, marginBottom: 14 }}>{t('docs.catalogueBody')}</p>

          <div className="doc-pick-grid">
            {services.data.map((s) => {
              const already = openSlugs.has(s.slug);
              const on = chosen.includes(s.slug);
              return (
                <label key={s.slug} className={`doc-pick ${on ? 'on' : ''} ${already ? 'taken' : ''}`}>
                  <input type="checkbox" checked={on} disabled={already} onChange={() => toggle(s.slug)} />
                  <span>
                    <b>{lang === 'HI' && s.nameHi ? s.nameHi : s.name}</b>
                    {already && <Badge tone="amber">{t('docs.status.requested')}</Badge>}
                    <span className="cell-sub">{lang === 'HI' && s.descriptionHi ? s.descriptionHi : s.description}</span>
                  </span>
                </label>
              );
            })}
          </div>

          <div style={{ marginTop: 14, maxWidth: 560 }}>
            <Field label={t('docs.noteLabel')}>
              {({ id }) => (
                <textarea id={id} className="textarea" rows={3} maxLength={2000}
                  placeholder={t('docs.notePlaceholder')} value={note} onChange={(e) => setNote(e.target.value)} />
              )}
            </Field>
          </div>

          <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 12 }}>
            <Button onClick={submit} pending={pending} disabled={!chosen.length}>{t('docs.submit')}</Button>
            {chosen.length > 0 && <span className="cell-sub">{t('docs.selected', { n: chosen.length })}</span>}
          </div>
        </Card>
      )}

      {requests.data && (
        <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <FileCheck2 size={15} />{t('docs.mineTitle')}</span>} flush>
          {requests.data.length === 0 ? (
            <div style={{ padding: 18 }}><Empty title={t('docs.noneYet')} /></div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th>{t('docs.title')}</th><th>{t('common.status')}</th><th>{t('docs.requestedOn', { date: '' })}</th></tr>
                </thead>
                <tbody>
                  {requests.data.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <div className="cell-title">{r.serviceName}</div>
                        <div className="cell-sub">{t(`docs.source.${r.source}`)}</div>
                        {r.adminNote && <div className="cell-sub">{t('docs.ourNote')}: {r.adminNote}</div>}
                      </td>
                      <td><Badge tone={STATUS_TONE[r.status]}>{t(`docs.status.${r.status}`)}</Badge></td>
                      <td>{formatDate(r.createdAt, lang)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </>
  );
}
