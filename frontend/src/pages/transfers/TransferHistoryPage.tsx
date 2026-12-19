import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { transfersApi } from '../../api/payments';
import { TRANSFER_STATUSES, type Transfer, type TransferKind, type TransferStatus } from '../../api/types';
import { useCursorList } from '../../hooks/useCursorList';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { ErrorAlert } from '../../components/Alert';
import { SelectField } from '../../components/Field';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { paths } from '../../lib/routes';
import { formatDateTime, humanize, shortId } from '../../lib/format';
import { counterpartyText } from './TransferDetailPage';

const STATUSES: ReadonlyArray<TransferStatus> = TRANSFER_STATUSES;
const KINDS: ReadonlyArray<TransferKind> = ['internal', 'p2p', 'external'];

export function TransferHistoryPage() {
  useDocumentTitle('Transfer history');
  const navigate = useNavigate();
  const [status, setStatus] = useState<TransferStatus | ''>('');
  const [kind, setKind] = useState<TransferKind | ''>('');
  const list = useCursorList<Transfer>(
    (cursor, signal) => transfersApi.list({ cursor, limit: 25, status: status || undefined, kind: kind || undefined }, signal),
    `${status}|${kind}`,
  );

  return (
    <>
      <PageHeader
        title="Transfer history"
        actions={
          <Link to={paths.newTransfer} className="btn btn-primary">
            New transfer
          </Link>
        }
      />
      <Panel>
        <div className="toolbar">
          <SelectField
            label="Status"
            value={status}
            onValue={(v) => setStatus((STATUSES as readonly string[]).includes(v) ? (v as TransferStatus) : '')}
            options={[{ value: '', label: 'All statuses' }, ...STATUSES.map((s) => ({ value: s, label: humanize(s) }))]}
          />
          <SelectField
            label="Type"
            value={kind}
            onValue={(v) => setKind((KINDS as readonly string[]).includes(v) ? (v as TransferKind) : '')}
            options={[{ value: '', label: 'All types' }, ...KINDS.map((k) => ({ value: k, label: humanize(k) }))]}
          />
        </div>
        <ErrorAlert error={list.error} onRetry={list.refresh} />
        <DataTable<Transfer>
          caption="Transfers"
          loading={list.loading}
          rows={list.items}
          rowKey={(t) => t.id}
          onRowClick={(t) => navigate(paths.transfer(t.id))}
          empty="No transfers found."
          columns={[
            { key: 'date', header: 'Date', render: (t) => formatDateTime(t.createdAt) },
            { key: 'ref', header: 'Reference', render: (t) => <span className="mono">{shortId(t.id)}</span> },
            { key: 'type', header: 'Type', render: (t) => humanize(t.kind) },
            { key: 'to', header: 'Recipient', render: (t) => counterpartyText(t.counterparty) },
            { key: 'status', header: 'Status', render: (t) => <StatusBadge status={t.status} /> },
            { key: 'amount', header: 'Amount', align: 'right', render: (t) => <Money amount={t.amount} currency={t.currency} /> },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
    </>
  );
}
