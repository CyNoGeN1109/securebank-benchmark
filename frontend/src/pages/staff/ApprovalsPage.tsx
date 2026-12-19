import { useState, type FormEvent } from 'react';
import { adminApi } from '../../api/admin';
import { newIdempotencyKey } from '../../api/client';
import type { Approval, ApprovalStatus } from '../../api/types';
import { PermissionGate, useStaffPermissions } from './StaffPermissions';
import { Modal } from '../../components/Modal';
import { TextAreaField } from '../../components/Field';
import { cleanText } from '../../lib/validation';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { Tabs } from '../../components/Tabs';
import { useAccessReason } from '../../components/AccessReasonProvider';
import { useConfirm } from '../../components/ConfirmDialog';
import { useMe } from '../../components/SessionProvider';
import { useToast } from '../../components/Toast';
import { useStaffCursorList } from './useStaffData';
import { ReasonGate } from './ReasonGate';
import { formatDateTime, humanize, shortId, truncate } from '../../lib/format';
import { formatMoney } from '../../lib/money';

export function ApprovalsPage() {
  useDocumentTitle('Approvals \u00b7 Staff');
  const me = useMe();
  const toast = useToast();
  const confirm = useConfirm();
  const { askReason } = useAccessReason();
  const [status, setStatus] = useState<ApprovalStatus>('pending');
  // One idempotency key per approval id, so a retried approve cannot post twice.
  const [keys] = useState(() => new Map<string, string>());
  const { has } = useStaffPermissions();
  const [rejecting, setRejecting] = useState<Approval | null>(null);
  const [note, setNote] = useState('');
  const [noteErr, setNoteErr] = useState<string | null>(null);
  const list = useStaffCursorList<Approval>((reason, cursor, signal) => adminApi.approvals({ cursor, limit: 25, status }, reason, signal), status);

  /** Replace the row with the server's view; drop it if it no longer matches the current tab. */
  const applyUpdate = (u: Approval) =>
    list.setItems((items) => (u.status === status ? items.map((x) => (x.id === u.id ? u : x)) : items.filter((x) => x.id !== u.id)));

  const approve = useMutation(async (a: Approval) => {
    const ok = await confirm({
      title: 'Approve adjustment?',
      message: `${a.direction === 'credit' ? 'Credit' : 'Debit'} of ${formatMoney(a.amount, a.currency)} to account ${shortId(a.accountId)}.`,
      confirmLabel: 'Approve',
      tone: 'primary',
    });
    if (!ok) return false;
    const reason = await askReason('Approve adjustment');
    if (!reason) return false;
    let key = keys.get(a.id);
    if (!key) {
      key = newIdempotencyKey();
      keys.set(a.id, key);
    }
    const u = await adminApi.approve(a.id, reason, key);
    applyUpdate(u);
    // The server decides how many approvals are needed (it may escalate); never assume.
    toast(
      u.status === 'executed'
        ? 'Adjustment approved and posted'
        : `Approval recorded (${u.approvals} of ${u.requiredApprovals}). Another approver is needed.`,
    );
    return true;
  });

  const reject = useMutation(async (a: Approval, n: string) => {
    const reason = await askReason('Reject adjustment');
    if (!reason) return false;
    applyUpdate(await adminApi.reject(a.id, n, reason));
    setRejecting(null);
    toast('Adjustment rejected');
    return true;
  });

  const cancelOwn = useMutation(async (a: Approval) => {
    const ok = await confirm({ title: 'Withdraw your request?', message: 'The adjustment will not be posted.', confirmLabel: 'Withdraw', tone: 'danger' });
    if (!ok) return false;
    const reason = await askReason('Withdraw adjustment request');
    if (!reason) return false;
    applyUpdate(await adminApi.cancelAdjustment(a.id, reason));
    toast('Request withdrawn');
    return true;
  });

  const busy = approve.pending || reject.pending || cancelOwn.pending;
  const actionError = [approve.error, cancelOwn.error].find((e) => e && e.kind !== 'step_up_cancelled');

  const submitReject = (e: FormEvent) => {
    e.preventDefault();
    if (!rejecting) return;
    const n = cleanText(note.trim(), 500);
    if (n.length < 3) return setNoteErr('Explain why (at least 3 characters).');
    setNoteErr(null);
    void reject.run(rejecting, n);
  };

  return (
    <>
      <PageHeader title="Approvals" subtitle="You cannot approve requests you created." />
      <Panel>
        <Tabs
          label="Status"
          value={status}
          onChange={setStatus}
          tabs={[
            { key: 'pending', label: 'Pending' },
            { key: 'executed', label: 'Executed' },
            { key: 'rejected', label: 'Rejected' },
            { key: 'cancelled', label: 'Withdrawn' },
            { key: 'expired', label: 'Expired' },
          ]}
        />
        {list.error?.code === 'ACCESS_REASON_REQUIRED' ? <ReasonGate onRetry={list.refresh} /> : <ErrorAlert error={list.error ?? actionError} onRetry={list.refresh} />}
        <DataTable<Approval>
          caption="Approvals"
          loading={list.loading}
          rows={list.items}
          rowKey={(a) => a.id}
          empty="No requests."
          columns={[
            { key: 'date', header: 'Requested', render: (a) => formatDateTime(a.createdAt) },
            { key: 'acct', header: 'Account', render: (a) => <span className="mono">{shortId(a.accountId)}</span> },
            { key: 'dir', header: 'Direction', render: (a) => (a.direction === 'credit' ? 'Credit' : 'Debit') },
            { key: 'amt', header: 'Amount', align: 'right', render: (a) => <Money amount={a.amount} currency={a.currency} /> },
            { key: 'reason', header: 'Reason', render: (a) => truncate(a.reason, 80) },
            { key: 'maker', header: 'Maker', render: (a) => (a.makerId === me.id ? 'You' : `${shortId(a.makerId)} (${humanize(a.makerRole)})`) },
            {
              key: 'status',
              header: 'Status',
              render: (a) => (
                <>
                  <StatusBadge status={a.status} />
                  {a.status === 'pending' && (
                    <span className="muted small block">
                      {a.approvals} of {a.requiredApprovals} approvals
                    </span>
                  )}
                  {a.decisionNote && <span className="muted small block">{truncate(a.decisionNote, 80)}</span>}
                </>
              ),
            },
            {
              key: 'x',
              header: '',
              align: 'right',
              render: (a) =>
                a.status === 'pending' && (
                  <span className="btn-group">
                    {has('adjustments:approve') && a.makerId !== me.id && (
                      <>
                        <Button
                          size="sm"
                          disabled={busy || a.approverIds.includes(me.id)}
                          title={a.approverIds.includes(me.id) ? 'You already approved this request' : undefined}
                          onClick={() => void approve.run(a)}
                        >
                          Approve
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setRejecting(a); setNote(''); setNoteErr(null); reject.reset(); }}>
                          Reject
                        </Button>
                      </>
                    )}
                    {a.makerId === me.id && (
                      <PermissionGate permission="adjustments:create">
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void cancelOwn.run(a)}>
                          Withdraw
                        </Button>
                      </PermissionGate>
                    )}
                  </span>
                ),
            },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
      <Modal open={rejecting !== null} title="Reject adjustment" size="sm" onClose={() => setRejecting(null)}>
        <form onSubmit={submitReject}>
          <TextAreaField label="Reason for rejection" value={note} onValue={setNote} maxLength={500} rows={3} required data-autofocus />
          {noteErr && <div className="field-error">{noteErr}</div>}
          {reject.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={reject.error} />}
          <div className="form-actions">
            <Button variant="secondary" onClick={() => setRejecting(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" loading={reject.pending}>
              Reject
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
