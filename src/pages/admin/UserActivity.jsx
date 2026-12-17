import { useParams } from 'react-router-dom';
import { Badge, Card, Empty, ErrorNote, Loading, PageHeader } from '../../components/ui.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatDateTime } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';
import { band } from './Subscriptions.jsx';

const STAGE_TONE = { new: 'blue', in_progress: 'amber', review: 'purple', submitted: 'green', won: 'green', lost: 'red', closed: 'slate' };

export default function UserActivity() {
  const { userId } = useParams();
  const data = useAsync(() => api.get(`/admin/users/${userId}/activity`), [userId]);

  if (data.loading && !data.data) return <Loading />;
  if (data.error) return <ErrorNote error={data.error} onRetry={data.reload} />;

  const { user, views, watchlist, cases, subscriptions } = data.data;

  return (
    <>
      <PageHeader
        title={user.name}
        subtitle={`${user.email} · ${user.org_name ?? 'No organization'}`}
        crumbs={[{ label: 'Administration' }, { label: 'Users', to: '/app/admin/users' }, { label: user.name }]}
      />

      <Card title="Subscriptions" flush>
        {subscriptions.length === 0 ? <Empty title="No subscriptions" /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Product</th><th>Status</th><th>Started</th><th>Expires</th><th>Remaining</th></tr></thead>
              <tbody>
                {subscriptions.map((s) => {
                  const left = s.status === 'active' ? band(s.expires_at) : null;
                  return (
                    <tr key={s.id}>
                      <td><b>{s.plan_name}</b><div className="cell-sub">{s.plan_code}</div></td>
                      <td><Badge tone={s.status === 'active' ? 'green' : 'slate'}>{s.status}</Badge></td>
                      <td>{formatDate(s.starts_at)}</td>
                      <td>{formatDate(s.expires_at)}</td>
                      <td>{left ? <Badge tone={left.tone}>{left.label}</Badge> : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title={`Tender submissions / desk cases (${cases.length})`} flush className="section-gap">
        {cases.length === 0 ? <Empty title="No desk cases" /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Tender</th><th>Stage</th><th>Closing date</th><th>Last updated</th></tr></thead>
              <tbody>
                {cases.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <div className="cell-title">{c.title}</div>
                      <div className="cell-sub">{c.provider_id}</div>
                    </td>
                    <td><Badge tone={STAGE_TONE[c.stage] ?? 'slate'}>{c.stage?.replace(/_/g, ' ')}</Badge></td>
                    <td>{c.submission_deadline ? formatDate(c.submission_deadline) : '—'}</td>
                    <td>{formatDateTime(c.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title={`Watchlisted tenders (${watchlist.length})`} flush className="section-gap">
        {watchlist.length === 0 ? <Empty title="No watchlisted tenders" /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Tender</th><th>Status</th><th>Closing date</th><th>Added</th></tr></thead>
              <tbody>
                {watchlist.map((w) => (
                  <tr key={w.tender_id}>
                    <td>
                      <div className="cell-title">{w.title}</div>
                      <div className="cell-sub">{w.provider_id}{w.notes ? ` · ${w.notes}` : ''}</div>
                    </td>
                    <td><Badge tone={w.status === 'Open' ? 'green' : 'slate'}>{w.status}</Badge></td>
                    <td>{w.submission_deadline ? formatDate(w.submission_deadline) : '—'}</td>
                    <td>{formatDateTime(w.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title={`Recently viewed tenders (${views.length})`} flush className="section-gap">
        {views.length === 0 ? <Empty title="No tender views yet" /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Tender</th><th>Status</th><th>Closing date</th><th>Viewed</th></tr></thead>
              <tbody>
                {views.map((v) => (
                  <tr key={v.tender_id}>
                    <td>
                      <div className="cell-title">{v.title}</div>
                      <div className="cell-sub">{v.provider_id}</div>
                    </td>
                    <td><Badge tone={v.status === 'Open' ? 'green' : 'slate'}>{v.status}</Badge></td>
                    <td>{v.submission_deadline ? formatDate(v.submission_deadline) : '—'}</td>
                    <td>{formatDateTime(v.viewed_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
