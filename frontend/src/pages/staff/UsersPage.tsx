import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { adminApi } from '../../api/admin';
import type { StaffUserSummary } from '../../api/types';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { ErrorAlert } from '../../components/Alert';
import { TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { StatusBadge, Badge } from '../../components/Badge';
import { useStaffCursorList } from './useStaffData';
import { ReasonGate } from './ReasonGate';
import { paths } from '../../lib/routes';
import { formatDate, humanize } from '../../lib/format';
import { cleanLine } from '../../lib/validation';

export function UsersPage() {
  useDocumentTitle('Users \u00b7 Staff');
  const navigate = useNavigate();
  const [input, setInput] = useState('');
  const [q, setQ] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const list = useStaffCursorList<StaffUserSummary>(
    (reason, cursor, signal) => (q ? adminApi.searchUsers({ q, cursor, limit: 25 }, reason, signal) : Promise.resolve({ items: [], nextCursor: null })),
    q,
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const v = cleanLine(input.trim(), 100);
    if (v.length < 3) return setErr('Enter at least 3 characters (name, email or user ID)');
    setErr(null);
    setQ(v);
  };

  return (
    <>
      <PageHeader title="Users" subtitle="Search by name, email or user ID." />
      <Panel>
        <form onSubmit={submit} className="search-row">
          <TextField label="Search" value={input} onValue={setInput} maxLength={100} error={err ?? undefined} />
          <Button type="submit">Search</Button>
        </form>
        {list.error?.code === 'ACCESS_REASON_REQUIRED' ? <ReasonGate onRetry={list.refresh} /> : <ErrorAlert error={list.error} onRetry={list.refresh} />}
        {q && (
          <DataTable<StaffUserSummary>
            caption="Users"
            loading={list.loading}
            rows={list.items}
            rowKey={(u) => u.id}
            onRowClick={(u) => navigate(paths.staffUser(u.id))}
            empty="No users match."
            columns={[
              { key: 'name', header: 'Name', render: (u) => <strong>{u.fullNameMasked ?? '\u2014'}</strong> },
              { key: 'email', header: 'Email', render: (u) => u.emailMasked ?? '\u2014' },
              { key: 'mfa', header: '2-step', render: (u) => (u.mfaEnabled ? 'On' : 'Off') },
              { key: 'role', header: 'Role', render: (u) => (u.role === 'customer' ? humanize(u.role) : <Badge tone="info">{humanize(u.role)}</Badge>) },
              { key: 'status', header: 'Status', render: (u) => <StatusBadge status={u.status} /> },
              { key: 'since', header: 'Created', render: (u) => formatDate(u.createdAt) },
            ]}
          />
        )}
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
    </>
  );
}
