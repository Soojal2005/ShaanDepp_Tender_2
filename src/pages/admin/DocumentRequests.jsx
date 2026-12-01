/**
 * Staff: the one queue for every document-building request, wherever it came
 * from — the registration form or a client's dashboard. The source is a column,
 * not a separate list, which is the whole point of the design.
 */
import { useState } from 'react';
import { Badge, Button, Card, Empty, ErrorNote, Field, Loading, Modal, PageHeader } from '../../components/ui.jsx';
import { useToast } from '../../components/Toast.jsx';
import { api } from '../../lib/api.js';
import { formatDate } from '../../lib/format.js';
import { useAsync, useDebounced } from '../../lib/hooks.js';

const STATUS_LABEL = {
  requested: 'Received', under_review: 'Under review', awaiting_information: 'Awaiting information',
  in_progress: 'In progress', completed: 'Completed', rejected: 'Rejected',
};
const STATUS_TONE = {
  requested: 'blue', under_review: 'blue', awaiting_information: 'amber',
  in_progress: 'amber', completed: 'green', rejected: 'slate',
};
const SOURCE_LABEL = { registration: 'Registration', dashboard: 'Dashboard' };

function WorkModal({ request, onClose, onSaved }) {
  const toast = useToast();
  const [status, setStatus] = useState(request.status);
  const [note, setNote] = useState(request.adminNote ?? '');
  const [pending, setPending] = useState(false);

  const save = async () => {
    setPending(true);
    try {
      await api.patch(`/admin/documents/requests/${request.id}`, {
        status, adminNote: note.trim() || undefined,
      });
      toast.success('Request updated');
      onSaved();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setPending(false);
    }
  };

  return (
    <Modal
      title={request.serviceName}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button pending={pending} onClick={save}>Save</Button>
        </>
      }
    >
      <div className="note note-info">
        {request.user.name} ({request.user.email}) at {request.organization.name}, asked{' '}
        {formatDate(request.createdAt)} from the {SOURCE_LABEL[request.source].toLowerCase()}.
      </div>
      {request.userNote && <p className="cell-sub">They told us: &ldquo;{request.userNote}&rdquo;</p>}
      <dl className="kv">
        <dt>Has an MSME certificate</dt>
        <dd>{request.msme.hasCertificate === null ? 'Not asked' : request.msme.hasCertificate ? 'Yes' : 'No'}</dd>
        <dt>Asked for MSME help</dt>
        <dd>{request.msme.helpRequested ? 'Yes' : 'No'}</dd>
      </dl>
      <div className="form-grid">
        <Field label="Status">
          {(p) => (
            <select {...p} className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
              {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          )}
        </Field>
      </div>
      <Field label="Note to the customer" hint="They see this on their Build Document page.">
        {(p) => <textarea {...p} className="textarea" rows={3} maxLength={2000} value={note}
          onChange={(e) => setNote(e.target.value)} />}
      </Field>
    </Modal>
  );
}

export default function DocumentRequests() {
  const [status, setStatus] = useState('');
  const [source, setSource] = useState('');
  const [serviceId, setServiceId] = useState('');
  const [search, setSearch] = useState('');
  const [working, setWorking] = useState(null);
  const debounced = useDebounced(search, 300);

  const services = useAsync(async () => (await api.get('/admin/documents/services')).services, []);
  const requests = useAsync(
    async () => (await api.get('/admin/documents/requests', {
      query: { status: status || undefined, source: source || undefined, serviceId: serviceId || undefined, search: debounced || undefined },
    })).requests,
    [status, source, serviceId, debounced]
  );

  return (
    <>
      <PageHeader
        title="Document requests"
        subtitle="Everything clients have asked us to build, whether they asked while registering or from their dashboard."
        crumbs={[{ label: 'Administration' }, { label: 'Document requests' }]}
      />

      <Card className="results-filters">
        <div className="form-grid">
          <Field label="Status">
            {(p) => (
              <select {...p} className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All</option>
                {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            )}
          </Field>
          <Field label="Came from">
            {(p) => (
              <select {...p} className="select" value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="">All</option>
                {Object.entries(SOURCE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            )}
          </Field>
          <Field label="Document">
            {(p) => (
              <select {...p} className="select" value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
                <option value="">All</option>
                {(services.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
          </Field>
          <Field label="Search">
            {(p) => (
              <input {...p} className="input" placeholder="Person, email or account"
                value={search} onChange={(e) => setSearch(e.target.value)} />
            )}
          </Field>
        </div>
      </Card>

      <Card flush>
        {requests.loading && !requests.data && <Loading />}
        <ErrorNote error={requests.error} onRetry={requests.reload} />
        {requests.data?.length === 0 && <Empty title="Nothing matches these filters" />}
        {requests.data?.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Document</th><th>Customer</th><th>Came from</th><th>Asked</th><th>Status</th><th /></tr>
              </thead>
              <tbody>
                {requests.data.map((r) => (
                  <tr key={`${r.id}-${r.status}`}>
                    <td>
                      <div className="cell-title">{r.serviceName}</div>
                      {r.userNote && <div className="cell-sub">{r.userNote}</div>}
                    </td>
                    <td>
                      <div className="cell-title">{r.user.name}</div>
                      <div className="cell-sub">{r.user.email} · {r.organization.name}</div>
                    </td>
                    <td>
                      <Badge tone={r.source === 'registration' ? 'purple' : 'slate'}>{SOURCE_LABEL[r.source]}</Badge>
                    </td>
                    <td>{formatDate(r.createdAt)}</td>
                    <td>
                      <Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge>
                      {r.adminNote && <div className="cell-sub">{r.adminNote}</div>}
                    </td>
                    <td>
                      <div className="row-actions">
                        <Button size="sm" variant="outline" onClick={() => setWorking(r)}>Work on it</Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {working && (
        <WorkModal request={working} onClose={() => setWorking(null)}
          onSaved={() => { setWorking(null); requests.reload(); }} />
      )}
    </>
  );
}
