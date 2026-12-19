import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { staffSupportApi, type StaffQueueAssigned } from '../../api/support';
import { TICKET_CATEGORIES, TICKET_STATUSES, type StaffTicket, type TicketCategory, type TicketStatus } from '../../api/types';
import { useCursorList } from '../../hooks/useCursorList';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { ErrorAlert } from '../../components/Alert';
import { SelectField } from '../../components/Field';
import { StatusBadge } from '../../components/Badge';
import { useMe } from '../../components/SessionProvider';
import { paths } from '../../lib/routes';
import { formatDateTime, humanize } from '../../lib/format';

/** Staff support console queue (GET /api/support-tickets/staff/queue). */
export function StaffSupportPage() {
  useDocumentTitle('Support queue \u00b7 Staff');
  const navigate = useNavigate();
  const me = useMe();
  const [status, setStatus] = useState<TicketStatus | ''>('awaiting_support');
  const [category, setCategory] = useState<TicketCategory | ''>('');
  const [assigned, setAssigned] = useState<StaffQueueAssigned>('any');
  const list = useCursorList<StaffTicket>(
    (cursor, signal) =>
      staffSupportApi.queue({ cursor, limit: 25, status: status || undefined, category: category || undefined, assigned }, signal),
    `${status}|${category}|${assigned}`,
  );
  return (
    <>
      <PageHeader title="Support queue" subtitle="Customer support requests. Never ask customers for passwords, PINs or codes." />
      <Panel>
        <div className="toolbar">
          <SelectField
            label="Status"
            value={status}
            onValue={(v) => setStatus((TICKET_STATUSES as readonly string[]).includes(v) ? (v as TicketStatus) : '')}
            options={[{ value: '', label: 'All statuses' }, ...TICKET_STATUSES.map((s) => ({ value: s, label: humanize(s) }))]}
          />
          <SelectField
            label="Category"
            value={category}
            onValue={(v) => setCategory((TICKET_CATEGORIES as readonly string[]).includes(v) ? (v as TicketCategory) : '')}
            options={[{ value: '', label: 'All categories' }, ...TICKET_CATEGORIES.map((c) => ({ value: c, label: humanize(c) }))]}
          />
          <SelectField
            label="Assigned"
            value={assigned}
            onValue={(v) => setAssigned(v === 'me' || v === 'unassigned' ? v : 'any')}
            options={[
              { value: 'any', label: 'Anyone' },
              { value: 'me', label: 'Me' },
              { value: 'unassigned', label: 'Unassigned' },
            ]}
          />
        </div>
        <ErrorAlert error={list.error} onRetry={list.refresh} />
        <DataTable<StaffTicket>
          caption="Support tickets"
          loading={list.loading}
          rows={list.items}
          rowKey={(t) => t.id}
          onRowClick={(t) => navigate(paths.staffTicket(t.id))}
          empty="No tickets match."
          columns={[
            { key: 'ref', header: 'Ref', render: (t) => <span className="mono">{t.reference}</span> },
            { key: 'subject', header: 'Subject', render: (t) => <strong>{t.subject}</strong> },
            { key: 'cat', header: 'Category', render: (t) => humanize(t.category) },
            { key: 'status', header: 'Status', render: (t) => <StatusBadge status={t.status} /> },
            { key: 'assigned', header: 'Assigned', render: (t) => (t.assignedTo ? (t.assignedTo === me.id ? 'You' : 'Someone else') : 'Unassigned') },
            { key: 'msgs', header: 'Messages', align: 'right', render: (t) => String(t.messageCount) },
            { key: 'upd', header: 'Last update', render: (t) => formatDateTime(t.updatedAt) },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
    </>
  );
}
