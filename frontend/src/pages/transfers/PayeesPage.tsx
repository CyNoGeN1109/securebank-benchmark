import { useState, type FormEvent } from 'react';
import { payeesApi } from '../../api/payments';
import type { Payee } from '../../api/types';
import { useCursorList } from '../../hooks/useCursorList';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { TextField } from '../../components/Field';
import { Badge } from '../../components/Badge';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { formatDate, formatDateTime, maskAccountNumber } from '../../lib/format';
import { cleanLine, isAccountNumber, isRoutingNumber } from '../../lib/validation';

export function PayeesPage() {
  useDocumentTitle('Payees');
  const confirm = useConfirm();
  const toast = useToast();
  const payees = useCursorList<Payee>((cursor, signal) => payeesApi.list({ cursor, limit: 50 }, signal), 'payees');
  const [open, setOpen] = useState(false);

  const remove = useMutation(async (p: Payee) => {
    await payeesApi.remove(p.id);
    payees.setItems((prev) => prev.filter((x) => x.id !== p.id));
    toast('Payee removed');
  });

  const onRemove = async (p: Payee) => {
    const ok = await confirm({
      title: 'Remove payee?',
      message: `${p.nickname || p.name} will be removed. Scheduled transfers to this payee will be cancelled.`,
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (ok) await remove.run(p);
  };

  return (
    <>
      <PageHeader title="Payees" subtitle="People and businesses at other banks you can send money to." actions={<Button onClick={() => setOpen(true)}>Add payee</Button>} />
      <ErrorAlert error={payees.error ?? remove.error} onRetry={payees.refresh} />
      <Panel>
        <DataTable<Payee>
          caption="Payees"
          loading={payees.loading}
          rows={payees.items}
          rowKey={(p) => p.id}
          empty="You haven't added any payees yet."
          columns={[
            {
              key: 'name',
              header: 'Name',
              render: (p) => (
                <>
                  <strong>{p.nickname || p.name}</strong>
                  {p.nickname && <span className="muted block small">{p.name}</span>}
                </>
              ),
            },
            { key: 'acct', header: 'Account', render: (p) => <span className="mono">{maskAccountNumber(p.accountNumberMasked)}</span> },
            { key: 'ccy', header: 'Currency', render: (p) => p.currency },
            { key: 'rt', header: 'Routing', render: (p) => <span className="mono">{p.routingNumber}</span> },
            {
              key: 'hold',
              header: 'Status',
              render: (p) =>
                p.coolingOff ? (
                  <Badge tone="warning">{`Security hold until ${formatDateTime(p.coolingOffUntil)}`}</Badge>
                ) : (
                  <Badge tone="success">Ready</Badge>
                ),
            },
            { key: 'added', header: 'Added', render: (p) => formatDate(p.createdAt) },
            {
              key: 'x',
              header: '',
              align: 'right',
              render: (p) => (
                <Button size="sm" variant="ghost" onClick={() => void onRemove(p)}>
                  Remove
                </Button>
              ),
            },
          ]}
        />
        <LoadMore hasMore={payees.hasMore} loading={payees.loading} onLoadMore={payees.loadMore} />
      </Panel>
      <AddPayeeModal
        open={open}
        onClose={() => setOpen(false)}
        onAdded={(p) => {
          payees.setItems((prev) => [p, ...prev]);
          setOpen(false);
          toast('Payee added. A 24-hour security hold with a reduced limit now applies.');
        }}
      />
    </>
  );
}

function AddPayeeModal({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: (p: Payee) => void }) {
  const [name, setName] = useState('');
  const [nickname, setNickname] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [confirmNumber, setConfirmNumber] = useState('');
  const [routing, setRouting] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useMutation(payeesApi.create);

  const reset = () => {
    setName('');
    setNickname('');
    setAccountNumber('');
    setConfirmNumber('');
    setRouting('');
    setErrors({});
    create.reset();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    const n = cleanLine(name.trim(), 100);
    if (n.length < 2) errs.name = 'Enter the account holder\'s name';
    if (!isAccountNumber(accountNumber)) errs.accountNumber = 'Account numbers are 4 to 17 digits';
    if (confirmNumber !== accountNumber) errs.confirmNumber = 'Account numbers do not match';
    if (!isRoutingNumber(routing)) errs.routing = 'Enter a valid 9-digit ABA routing number';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const p = await create.run({ name: n, accountNumber, routingNumber: routing, nickname: cleanLine(nickname.trim(), 60) || undefined });
    if (p) {
      reset();
      onAdded(p);
    }
  };

  return (
    <Modal
      open={open}
      title="Add a payee"
      onClose={() => {
        reset();
        onClose();
      }}
    >
      <form onSubmit={submit} noValidate autoComplete="off">
        <Alert tone="info">You'll be asked to confirm it's you. New payees have a 24-hour security hold with a reduced limit.</Alert>
        <TextField label="Account holder name" value={name} onValue={setName} maxLength={100} error={errors.name} required data-autofocus />
        <TextField label="Nickname" value={nickname} onValue={setNickname} maxLength={60} hint="Optional" />
        <TextField label="Routing number" inputMode="numeric" value={routing} onValue={(v) => setRouting(v.replace(/\D/g, '').slice(0, 9))} error={errors.routing} required />
        <TextField label="Account number" inputMode="numeric" value={accountNumber} onValue={(v) => setAccountNumber(v.replace(/\D/g, '').slice(0, 17))} error={errors.accountNumber} required />
        <TextField
          label="Confirm account number"
          inputMode="numeric"
          value={confirmNumber}
          onValue={(v) => setConfirmNumber(v.replace(/\D/g, '').slice(0, 17))}
          onPaste={(e) => e.preventDefault()}
          error={errors.confirmNumber}
          hint="Type it again; pasting is disabled to catch mistakes."
          required
        />
        {create.error && create.error.kind !== 'step_up_cancelled' && <ErrorAlert error={create.error} />}
        <div className="form-actions">
          <Button variant="secondary" onClick={() => { reset(); onClose(); }}>
            Cancel
          </Button>
          <Button type="submit" loading={create.pending}>
            Add payee
          </Button>
        </div>
      </form>
    </Modal>
  );
}
