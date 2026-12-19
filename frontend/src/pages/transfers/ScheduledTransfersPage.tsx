import { useState, type FormEvent } from 'react';
import { scheduledApi, payeesApi } from '../../api/payments';
import type { ScheduleFrequency, ScheduledTransfer } from '../../api/types';
import type { NewScheduledTransferInput } from '../../api/payments';
import { useAsync } from '../../hooks/useAsync';
import { useAccounts } from '../../hooks/useAccounts';
import { useMutation } from '../../hooks/useMutation';
import { useCursorList } from '../../hooks/useCursorList';
import { useIdempotencyKey, fingerprintOf } from '../../hooks/useIdempotencyKey';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { SelectField, TextField } from '../../components/Field';
import { AccountSelect, accountLabel } from '../../components/AccountSelect';
import { MoneyInput } from '../../components/MoneyInput';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { formatDate, humanize, isoDate, maskAccountNumber } from '../../lib/format';
import { counterpartyText } from './TransferDetailPage';
import { validateAmountInput } from '../../lib/money';
import { cleanLine, isEmail, isIsoDate } from '../../lib/validation';

const FREQUENCIES: ReadonlyArray<{ value: ScheduleFrequency; label: string }> = [
  { value: 'once', label: 'One time' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
];

export function ScheduledTransfersPage() {
  useDocumentTitle('Scheduled transfers');
  const confirm = useConfirm();
  const toast = useToast();
  const { byId } = useAccounts();
  const list = useCursorList<ScheduledTransfer>((cursor, signal) => scheduledApi.list({ cursor, limit: 25 }, signal), 'schedules');
  const [open, setOpen] = useState(false);
  const replace = (u: ScheduledTransfer) => list.setItems((prev) => prev.map((x) => (x.id === u.id ? u : x)));

  const cancel = useMutation(async (s: ScheduledTransfer) => {
    replace(await scheduledApi.cancel(s.id));
    toast('Scheduled transfer cancelled');
  });
  const pause = useMutation(async (s: ScheduledTransfer) => {
    replace(await scheduledApi.pause(s.id));
    toast('Scheduled transfer paused');
  });
  const resume = useMutation(async (s: ScheduledTransfer) => {
    replace(await scheduledApi.resume(s.id));
    toast('Scheduled transfer resumed');
  });
  const busy = cancel.pending || pause.pending || resume.pending;
  const actionError = [cancel.error, pause.error, resume.error].find((e) => e && e.kind !== 'step_up_cancelled');

  const destination = (s: ScheduledTransfer) => {
    const own = s.counterparty.type === 'own_account' ? byId(s.counterparty.accountId) : undefined;
    return counterpartyText(s.counterparty, own ? accountLabel(own) : undefined);
  };

  return (
    <>
      <PageHeader title="Scheduled transfers" subtitle="Recurring and future-dated transfers." actions={<Button onClick={() => setOpen(true)}>Schedule transfer</Button>} />
      <ErrorAlert error={list.error ?? actionError} onRetry={list.refresh} />
      <Panel>
        <DataTable<ScheduledTransfer>
          caption="Scheduled transfers"
          loading={list.loading}
          rows={list.items}
          rowKey={(s) => s.id}
          empty="No scheduled transfers."
          columns={[
            { key: 'next', header: 'Next run', render: (s) => (s.status === 'active' && s.nextRunAt ? formatDate(s.nextRunAt) : '\u2014') },
            { key: 'freq', header: 'Frequency', render: (s) => humanize(s.frequency) },
            { key: 'from', header: 'From', render: (s) => { const a = byId(s.fromAccountId); return a ? maskAccountNumber(a.accountNumberMasked) : '\u2014'; } },
            { key: 'to', header: 'To', render: destination },
            {
              key: 'status',
              header: 'Status',
              render: (s) => (
                <>
                  <StatusBadge status={s.status} />
                  {s.lastErrorCode && <span className="muted small block">Last run: {humanize(s.lastErrorCode.toLowerCase())}</span>}
                </>
              ),
            },
            { key: 'amt', header: 'Amount', align: 'right', render: (s) => <Money amount={s.amount} currency={s.currency} /> },
            {
              key: 'x',
              header: '',
              align: 'right',
              render: (s) =>
                (s.status === 'active' || s.status === 'paused') && (
                  <span className="btn-group">
                    {s.status === 'active' ? (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void pause.run(s)}>
                        Pause
                      </Button>
                    ) : (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void resume.run(s)}>
                        Resume
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void confirm({ title: 'Cancel scheduled transfer?', message: 'Future runs will not happen.', confirmLabel: 'Cancel it', tone: 'danger' }).then(
                          (ok) => { if (ok) void cancel.run(s); },
                        )
                      }
                    >
                      Cancel
                    </Button>
                  </span>
                ),
            },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
      <ScheduleModal
        open={open}
        onClose={() => setOpen(false)}
        onCreated={(s) => {
          list.setItems((prev) => [s, ...prev]);
          setOpen(false);
          toast('Transfer scheduled');
        }}
      />
    </>
  );
}

function ScheduleModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (s: ScheduledTransfer) => void }) {
  const { active, byId } = useAccounts();
  const payees = useAsync((s) => payeesApi.list({ limit: 100 }, s).then((r) => r.items), []);
  const [kind, setKind] = useState<'internal' | 'p2p' | 'external'>('internal');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [payeeId, setPayeeId] = useState('');
  const [amount, setAmount] = useState('');
  const [memo, setMemo] = useState('');
  const [frequency, setFrequency] = useState<ScheduleFrequency>('monthly');
  const tomorrow = isoDate(new Date(Date.now() + 86400000));
  const [startDate, setStartDate] = useState(tomorrow);
  const [endDate, setEndDate] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const from = byId(fromId);
  const amt = validateAmountInput(amount);
  const idem = useIdempotencyKey(
    fingerprintOf({
      kind,
      fromId,
      toId: kind === 'internal' ? toId : '',
      payeeId: kind === 'external' ? payeeId : '',
      recipient: kind === 'p2p' ? recipientEmail.trim().toLowerCase() : '',
      amount: amt.ok ? amt.normalized : amount,
      memo: memo.trim(),
      frequency,
      startDate,
      endDate,
    }),
  );
  const create = useMutation(scheduledApi.create);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!from) errs.from = 'Choose an account';
    if (kind === 'internal' && (!toId || toId === fromId)) errs.to = 'Choose a different destination account';
    if (kind === 'internal' && from && byId(toId) && byId(toId)!.currency !== from.currency) errs.to = 'Currencies must match';
    if (kind === 'external' && !payeeId) errs.payee = 'Choose a payee';
    if (kind === 'p2p' && !isEmail(recipientEmail.trim())) errs.recipient = 'Enter the recipient\'s email address';
    if (!amt.ok) errs.amount = amt.error;
    if (!isIsoDate(startDate) || startDate < tomorrow) errs.startDate = 'Start date must be tomorrow or later';
    if (endDate && (!isIsoDate(endDate) || endDate < startDate)) errs.endDate = 'End date must be after the start date';
    setErrors(errs);
    if (Object.keys(errs).length || !from || !amt.ok) return;
    const common = {
      fromAccountId: from.id,
      amount: amt.normalized,
      currency: from.currency,
      ...(cleanLine(memo.trim(), 140) ? { memo: cleanLine(memo.trim(), 140) } : {}),
      frequency,
      startDate,
      ...(frequency !== 'once' && endDate ? { endDate } : {}),
    };
    const input: NewScheduledTransferInput =
      kind === 'internal'
        ? { ...common, kind, toAccountId: toId }
        : kind === 'external'
          ? { ...common, kind, payeeId }
          : { ...common, kind, recipientEmail: recipientEmail.trim().toLowerCase() };
    const s = await create.run(input, idem.keyFor());
    if (s) {
      idem.rotate();
      setRecipientEmail('');
      setAmount('');
      setMemo('');
      onCreated(s);
    }
  };

  return (
    <Modal open={open} title="Schedule a transfer" size="lg" onClose={onClose}>
      <form onSubmit={submit} noValidate>
        <SelectField
          label="Send to"
          value={kind}
          onValue={(v) => setKind(v === 'external' ? 'external' : v === 'p2p' ? 'p2p' : 'internal')}
          options={[
            { value: 'internal', label: 'One of my accounts' },
            { value: 'p2p', label: 'A SecureBank customer' },
            { value: 'external', label: 'A payee at another bank' },
          ]}
        />
        <div className="grid-2">
          <AccountSelect label="From" accounts={active} value={fromId} onValue={setFromId} error={errors.from} required />
          {kind === 'internal' ? (
            <AccountSelect label="To" accounts={active} value={toId} onValue={setToId} exclude={fromId} error={errors.to} required />
          ) : kind === 'p2p' ? (
            <TextField label="Recipient email" type="email" value={recipientEmail} onValue={setRecipientEmail} maxLength={254} autoComplete="off" error={errors.recipient} required />
          ) : (
            <SelectField
              label="Payee"
              value={payeeId}
              onValue={setPayeeId}
              placeholder="Select a payee"
              options={(payees.data ?? []).map((p) => ({ value: p.id, label: `${p.nickname || p.name} (${maskAccountNumber(p.accountNumberMasked)})` }))}
              error={errors.payee}
              required
            />
          )}
        </div>
        <div className="grid-2">
          <MoneyInput label="Amount" value={amount} onValue={setAmount} currency={from?.currency ?? 'USD'} error={errors.amount} required />
          <SelectField label="Frequency" value={frequency} onValue={(v) => setFrequency(FREQUENCIES.find((f) => f.value === v)?.value ?? 'monthly')} options={FREQUENCIES} />
        </div>
        <div className="grid-2">
          <TextField label="Start date" type="date" min={tomorrow} value={startDate} onValue={setStartDate} error={errors.startDate} required />
          {frequency !== 'once' && <TextField label="End date" type="date" min={startDate} value={endDate} onValue={setEndDate} error={errors.endDate} hint="Optional" />}
        </div>
        <TextField label="Memo" value={memo} onValue={setMemo} maxLength={140} hint="Optional" />
        {create.error && create.error.kind !== 'step_up_cancelled' && <ErrorAlert error={create.error} />}
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={create.pending}>
            Schedule
          </Button>
        </div>
      </form>
    </Modal>
  );
}
