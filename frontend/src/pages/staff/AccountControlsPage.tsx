import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { adminApi } from '../../api/admin';
import type { StaffAccountStatusEvent, StaffLedgerEntry } from '../../api/types';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { ErrorAlert, Alert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { TextField } from '../../components/Field';
import { DataTable } from '../../components/DataTable';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { useAccessReason } from '../../components/AccessReasonProvider';
import { useToast } from '../../components/Toast';
import { useStaffAsync } from './useStaffData';
import { ReasonGate } from './ReasonGate';
import { PermissionGate } from './StaffPermissions';
import { paths } from '../../lib/routes';
import { formatDate, formatDateTime, humanize, maskAccountNumber } from '../../lib/format';
import { isUuid } from '../../lib/validation';

/** Staff account lookup (GET /api/admin/accounts/:id) with freeze / unfreeze. */
export function AccountControlsPage() {
  useDocumentTitle('Account controls \u00b7 Staff');
  const [params] = useSearchParams();
  const initial = (params.get('id') ?? '').toLowerCase();
  const { askReason } = useAccessReason();
  const toast = useToast();
  const [input, setInput] = useState(isUuid(initial) ? initial : '');
  const [accountId, setAccountId] = useState(isUuid(initial) ? initial : '');
  const [err, setErr] = useState<string | null>(null);
  const detail = useStaffAsync(
    (reason, signal) => (accountId ? adminApi.getAccount(accountId, reason, signal) : Promise.resolve(null)),
    [accountId],
  );

  const run = useMutation(async (id: string, a: 'freeze' | 'unfreeze') => {
    const reason = await askReason(a === 'freeze' ? 'Freeze account' : 'Unfreeze account');
    if (!reason) return false;
    if (a === 'freeze') await adminApi.freezeAccount(id, reason);
    else await adminApi.unfreezeAccount(id, reason);
    toast(a === 'freeze' ? 'Account frozen' : 'Account unfrozen');
    detail.reload();
    return true;
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const id = input.trim().toLowerCase();
    if (!isUuid(id)) return setErr('Enter a valid account ID');
    setErr(null);
    setAccountId(id);
  };

  const d = detail.data;
  return (
    <>
      <PageHeader title="Account controls" subtitle="Look up an account. Freezing blocks all outgoing payments and card spend immediately; the customer is notified." />
      <Panel>
        <form onSubmit={submit} className="search-row">
          <TextField label="Account ID" value={input} onValue={setInput} maxLength={36} spellCheck={false} error={err ?? undefined} required />
          <Button type="submit">Look up</Button>
        </form>
      </Panel>
      {detail.needsReason && <ReasonGate onRetry={detail.retry} />}
      {!detail.needsReason && <ErrorAlert error={detail.error} onRetry={detail.reload} />}
      {d && (
        <>
          <div className="grid-2">
            <Panel title="Account">
              <DefinitionList
                items={[
                  ['Account ID', <span key="id" className="mono">{d.account.id}</span>],
                  ['Owner', <Link key="o" to={paths.staffUser(d.account.ownerId)}>{d.account.ownerId}</Link>],
                  ['Number', <span key="n" className="mono">{maskAccountNumber(d.account.accountNumberMasked)}</span>],
                  ['Type', humanize(d.account.type)],
                  ['Status', <StatusBadge key="s" status={d.account.status} />],
                  ['Balance', <Money key="b" amount={d.account.balance} currency={d.account.currency} />],
                  ['Overdraft limit', <Money key="ol" amount={d.account.overdraftLimit} currency={d.account.currency} />],
                  ['Opened', formatDate(d.account.createdAt)],
                  ...(d.account.closedAt ? ([['Closed', formatDate(d.account.closedAt)]] as Array<[string, string]>) : []),
                ]}
              />
            </Panel>
            <PermissionGate permission="accounts:freeze">
              <Panel title="Controls">
                <Alert tone="warning">Freeze only for an open investigation and record the case reference in your reason.</Alert>
                {d.account.status === 'active' && (
                  <Button variant="danger" loading={run.pending} onClick={() => void run.run(d.account.id, 'freeze')}>
                    Freeze account
                  </Button>
                )}
                {d.account.status === 'frozen' && (
                  <Button loading={run.pending} onClick={() => void run.run(d.account.id, 'unfreeze')}>
                    Unfreeze account
                  </Button>
                )}
                {run.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={run.error} />}
              </Panel>
            </PermissionGate>
          </div>
          <Panel title="Recent ledger entries">
            <DataTable<StaffLedgerEntry>
              caption="Recent ledger entries"
              rows={d.recentEntries}
              rowKey={(e) => e.id}
              empty="No entries."
              columns={[
                { key: 'at', header: 'Date', render: (e) => formatDateTime(e.createdAt) },
                { key: 'desc', header: 'Description', render: (e) => e.description },
                { key: 'kind', header: 'Type', render: (e) => humanize(e.kind) },
                { key: 'amt', header: 'Amount', align: 'right', render: (e) => <Money amount={e.amount} currency={e.currency} signed /> },
                { key: 'bal', header: 'Balance', align: 'right', render: (e) => <Money amount={e.balanceAfter} currency={e.currency} /> },
              ]}
            />
          </Panel>
          <Panel title="Status history">
            <DataTable<StaffAccountStatusEvent>
              caption="Status history"
              rows={d.statusHistory}
              rowKey={(e) => e.id}
              empty="No status changes."
              columns={[
                { key: 'at', header: 'When', render: (e) => formatDateTime(e.createdAt) },
                { key: 'action', header: 'Action', render: (e) => humanize(e.action) },
                { key: 'to', header: 'New status', render: (e) => <StatusBadge status={e.toStatus} /> },
                { key: 'by', header: 'By', render: (e) => (e.actorRole ? humanize(e.actorRole) : 'System') },
                { key: 'reason', header: 'Reason', render: (e) => e.reason ?? '\u2014' },
              ]}
            />
          </Panel>
        </>
      )}
    </>
  );
}
