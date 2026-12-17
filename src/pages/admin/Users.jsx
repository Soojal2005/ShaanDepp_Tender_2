import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Badge, Button, Card, Empty, ErrorNote, Field, Loading, PageHeader } from '../../components/ui.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatDateTime } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';

const ROLE_TONE = { subscriber: 'blue', platform_admin: 'purple' };
const ROLE_LABEL = { subscriber: 'Subscriber', platform_admin: 'Admin' };

export default function Users() {
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');

  const users = useAsync(
    async () => (await api.get('/admin/users', { query: { search: query || undefined } })).users,
    [query]
  );

  const doSearch = (e) => {
    e.preventDefault();
    setQuery(search.trim());
  };

  return (
    <>
      <PageHeader
        title="Users"
        subtitle="All users across all organizations."
        crumbs={[{ label: 'Administration' }, { label: 'Users' }]}
      />

      <Card flush actions={
        <form onSubmit={doSearch} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Field label="Search">
            {(p) => <input {...p} className="input" placeholder="Name or email…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 240 }} />}
          </Field>
          <Button size="sm" type="submit">Search</Button>
          {query && <Button size="sm" variant="outline" onClick={() => { setSearch(''); setQuery(''); }}>Clear</Button>}
        </form>
      }>
        {users.loading && !users.data && <Loading />}
        <ErrorNote error={users.error} onRetry={users.reload} />
        {users.data?.length === 0 && <Empty title="No users found" />}
        {users.data?.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Name</th><th>Organization</th><th>Role</th><th>Status</th><th>Last sign-in</th><th>Joined</th></tr>
              </thead>
              <tbody>
                {users.data.map((u) => (
                  <tr key={u.id} className="clickable" onClick={() => navigate(`/app/admin/users/${u.id}`)}>
                    <td>
                      <div className="cell-title">{u.name}</div>
                      <div className="cell-sub">{u.email}</div>
                    </td>
                    <td>{u.org_name ?? <span className="cell-sub">—</span>}</td>
                    <td><Badge tone={ROLE_TONE[u.role]}>{ROLE_LABEL[u.role] ?? u.role}</Badge></td>
                    <td><Badge tone={u.is_active ? 'green' : 'slate'}>{u.is_active ? 'Active' : 'Inactive'}</Badge></td>
                    <td>{u.last_login_at ? formatDateTime(u.last_login_at) : <span className="cell-sub">Never</span>}</td>
                    <td>{formatDate(u.created_at)}</td>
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
