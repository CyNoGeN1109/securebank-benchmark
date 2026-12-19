import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { transfersApi, payeesApi, perTransferLimit } from '../../api/payments';
import type { Account, Payee, Transfer, TransferKind } from '../../api/types';
import { useAccounts } from '../../hooks/useAccounts';
import { useAsync } from '../../hooks/useAsync';
import { useMutation } from '../../hooks/useMutation';
import { useIdempotencyKey, fingerprintOf } from '../../hooks/useIdempotencyKey';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { Tabs } from '../../components/Tabs';
import { AccountSelect, accountLabel } from '../../components/AccountSelect';
import { MoneyInput } from '../../components/MoneyInput';
import { SelectField, TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { ErrorAlert, Alert } from '../../components/Alert';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { PageLoader } from '../../components/Spinner';
import { LimitsPanel } from './LimitsPanel';
import { paths } from '../../lib/routes';
import { compareAmounts, formatMoney, isZero, validateAmountInput, type Currency } from '../../lib/money';
import { cleanLine, isEmail, isInternalAccountNumber } from '../../lib/validation';
import { formatDateTime, maskAccountNumber } from '../../lib/format';

type Step = 'edit' | 'review' | 'done';
type RecipientMode = 'email' | 'account';

const TYPES: ReadonlyArray<{ key: TransferKind; label: string }> = [
  { key: 'internal', label: 'Between my accounts' },
  { key: 'p2p', label: 'To a SecureBank customer' },
  { key: 'external', label: 'To another bank' },
];

function isTransferType(v: string | null): v is TransferKind {
  return v === 'internal' || v === 'p2p' || v === 'external';
}

export function NewTransferPage() {
  useDocumentTitle('Move money');
  const [params] = useSearchParams();
  const initialType = params.get('type');
  const [type, setType] = useState<TransferKind>(isTransferType(initialType) ? initialType : 'internal');
  const [step, setStep] = useState<Step>('edit');
  const { accounts, active, loading, error, byId } = useAccounts();
  const payees = useAsync((s) => payeesApi.list({ limit: 100 }, s).then((r) => r.items), []);

  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [payeeId, setPayeeId] = useState('');
  const [recipientMode, setRecipientMode] = useState<RecipientMode>('email');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [memo, setMemo] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<Transfer | null>(null);

  const from: Account | undefined = byId(fromId);
  const currency: Currency = from?.currency ?? 'USD';
  const limits = useAsync((s) => transfersApi.limits(currency, s), [currency]);
  const to = byId(toId);
  const payee: Payee | undefined = payees.data?.find((p) => p.id === payeeId);
  const normalizedAmount = validateAmountInput(amount);
  const cleanMemo = cleanLine(memo.trim(), 140);
  const cleanRecipient = recipient.trim();

  const fingerprint = fingerprintOf({
    type,
    fromId,
    toId: type === 'internal' ? toId : '',
    payeeId: type === 'external' ? payeeId : '',
    recipientMode: type === 'p2p' ? recipientMode : '',
    recipient: type === 'p2p' ? cleanRecipient.toLowerCase() : '',
    amount: normalizedAmount.ok ? normalizedAmount.normalized : amount,
    currency,
    memo: cleanMemo,
  });
  const idem = useIdempotencyKey(fingerprint);

  const submit = useMutation(async () => {
    if (!normalizedAmount.ok || !from) return undefined;
    const base = { fromAccountId: from.id, amount: normalizedAmount.normalized, currency, memo: cleanMemo || undefined };
    const key = idem.keyFor();
    if (type === 'internal') return transfersApi.internal({ ...base, toAccountId: toId }, key);
    if (type === 'external') return transfersApi.external({ ...base, payeeId }, key);
    return transfersApi.p2p(
      recipientMode === 'email' ? { ...base, recipientEmail: cleanRecipient } : { ...base, recipientAccountNumber: cleanRecipient },
      key,
    );
  });

  const limitForCcy = limits.data?.currency === currency ? limits.data : undefined;
  const perTransfer = limitForCcy ? perTransferLimit(limitForCcy, type, type === 'external' && Boolean(payee?.coolingOff)) : undefined;

  const validate = (): boolean => {
    const e: Record<string, string> = {};
    if (!from) e.from = 'Choose the account to send from';
    if (type === 'internal') {
      if (!to) e.to = 'Choose the account to send to';
      else if (to.id === fromId) e.to = 'Choose a different account';
      else if (from && to.currency !== from.currency) e.to = 'Both accounts must use the same currency';
    }
    if (type === 'p2p') {
      if (recipientMode === 'email' && !isEmail(cleanRecipient)) e.recipient = 'Enter the recipient\'s email address';
      if (recipientMode === 'account' && !isInternalAccountNumber(cleanRecipient)) e.recipient = 'Enter the 12-digit SecureBank account number';
    }
    if (type === 'external' && !payee) e.payee = 'Choose a payee';
    else if (type === 'external' && payee && from && payee.currency !== from.currency) e.payee = `This payee receives ${payee.currency}`;
    if (!normalizedAmount.ok) e.amount = normalizedAmount.error;
    else if (from && compareAmounts(normalizedAmount.normalized, from.available) > 0) e.amount = 'Amount exceeds the available balance';
    else if (perTransfer && compareAmounts(normalizedAmount.normalized, perTransfer) > 0)
      e.amount = `The per-transfer limit is ${formatMoney(perTransfer, currency)}`;
    else if (limitForCcy && type !== 'internal' && compareAmounts(normalizedAmount.normalized, limitForCcy.daily.remaining) > 0)
      e.amount = `This exceeds your remaining daily limit of ${formatMoney(limitForCcy.daily.remaining, currency)}`;
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const toReview = (ev: FormEvent) => {
    ev.preventDefault();
    submit.reset();
    if (validate()) {
      if (normalizedAmount.ok) setAmount(normalizedAmount.normalized);
      setStep('review');
    }
  };

  const confirm = async () => {
    const r = await submit.run();
    if (r) {
      idem.rotate();
      setResult(r);
      setStep('done');
    }
  };

  const reset = () => {
    setStep('edit');
    setResult(null);
    setAmount('');
    setMemo('');
    setRecipient('');
    submit.reset();
  };

  if (loading) return <PageLoader />;

  const recipientText =
    type === 'internal' && to
      ? accountLabel(to)
      : type === 'external' && payee
        ? `${payee.nickname || payee.name} (${maskAccountNumber(payee.accountNumberMasked)})`
        : type === 'p2p'
          ? recipientMode === 'email'
            ? cleanRecipient
            : maskAccountNumber(cleanRecipient)
          : '\u2014';

  return (
    <>
      <PageHeader title="Move money" subtitle="Transfers between your accounts are instant. External transfers settle in 1\u20133 business days." />
      <ErrorAlert error={error} />
      <div className="grid-main-side">
        <Panel>
          {step === 'edit' && (
            <>
              <Tabs label="Transfer type" value={type} onChange={(t) => { setType(t); setErrors({}); }} tabs={TYPES} />
              {accounts.length === 0 ? (
                <Alert tone="info">
                  You need an open account to make transfers. <Link to={paths.openAccount}>Open an account</Link>
                </Alert>
              ) : (
                <form onSubmit={toReview} noValidate>
                  <AccountSelect label="From" accounts={active} value={fromId} onValue={setFromId} error={errors.from} required />
                  {type === 'internal' && (
                    <AccountSelect label="To" accounts={active} value={toId} onValue={setToId} exclude={fromId} error={errors.to} required />
                  )}
                  {type === 'p2p' && (
                    <>
                      <SelectField
                        label="Find recipient by"
                        value={recipientMode}
                        onValue={(v) => { setRecipientMode(v === 'account' ? 'account' : 'email'); setRecipient(''); }}
                        options={[
                          { value: 'email', label: 'Email address' },
                          { value: 'account', label: 'SecureBank account number' },
                        ]}
                      />
                      <TextField
                        label={recipientMode === 'email' ? 'Recipient email' : 'Recipient account number'}
                        value={recipient}
                        onValue={(v) => setRecipient(recipientMode === 'account' ? v.replace(/\D/g, '') : v)}
                        inputMode={recipientMode === 'account' ? 'numeric' : 'email'}
                        maxLength={recipientMode === 'account' ? 12 : 254}
                        autoComplete="off"
                        error={errors.recipient}
                        required
                      />
                    </>
                  )}
                  {type === 'external' && (
                    <>
                      <SelectField
                        label="Payee"
                        value={payeeId}
                        onValue={setPayeeId}
                        placeholder={payees.data?.length ? 'Select a payee' : 'No payees yet'}
                        options={(payees.data ?? []).map((p) => ({
                          value: p.id,
                          label: `${p.nickname || p.name} (${maskAccountNumber(p.accountNumberMasked)})`,
                        }))}
                        error={errors.payee}
                        required
                      />
                      <p className="small">
                        <Link to={paths.payees}>Manage payees</Link>
                      </p>
                      {payee?.coolingOff && (
                        <Alert tone="warning">
                          This payee was added recently. A reduced limit applies until {formatDateTime(payee.coolingOffUntil)}.
                        </Alert>
                      )}
                    </>
                  )}
                  <MoneyInput label="Amount" value={amount} onValue={setAmount} currency={currency} error={errors.amount} required />
                  <TextField label="Memo" value={memo} onValue={setMemo} maxLength={140} hint="Optional. Visible to the recipient." />
                  <div className="form-actions">
                    <Button type="submit">Review transfer</Button>
                  </div>
                </form>
              )}
            </>
          )}

          {step === 'review' && from && normalizedAmount.ok && (
            <div>
              <h2 className="h3">Review your transfer</h2>
              <Alert tone="warning">
                Check the details carefully. {type === 'internal' ? '' : 'Payments to other people usually cannot be reversed once sent. '}
                SecureBank staff will never ask you to move money to a "safe account".
              </Alert>
              <DefinitionList
                items={[
                  ['Type', TYPES.find((t) => t.key === type)?.label ?? type],
                  ['From', accountLabel(from)],
                  ['To', recipientText],
                  ['Amount', <strong key="a"><Money amount={normalizedAmount.normalized} currency={currency} /></strong>],
                  ['Memo', cleanMemo || '\u2014'],
                ]}
              />
              {submit.error && submit.error.kind !== 'step_up_cancelled' && <ErrorAlert error={submit.error} />}
              {submit.error?.kind === 'step_up_cancelled' && <Alert tone="info">Verification is required to send this transfer.</Alert>}
              <div className="form-actions">
                <Button variant="secondary" onClick={() => setStep('edit')} disabled={submit.pending}>
                  Edit
                </Button>
                <Button onClick={() => void confirm()} loading={submit.pending}>
                  Send {formatMoney(normalizedAmount.normalized, currency)}
                </Button>
              </div>
            </div>
          )}

          {step === 'done' && result && (
            <div className="result">
              <h2 className="h3">{result.status === 'settled' ? 'Transfer complete' : 'Transfer submitted'}</h2>
              <DefinitionList
                items={[
                  ['Amount', <Money key="a" amount={result.amount} currency={result.currency} />],
                  ...(isZero(result.fee) ? [] : ([['Fee', <Money key="f" amount={result.fee} currency={result.currency} />]] as Array<[string, JSX.Element]>)),
                  ['To', type === 'p2p' ? result.counterparty.displayName : recipientText],
                  ['Status', <StatusBadge key="s" status={result.status} />],
                  ['Confirmation', <span key="c" className="mono">{result.id}</span>],
                ]}
              />
              <div className="form-actions">
                <Link to={paths.transfer(result.id)} className="btn btn-secondary">
                  View details
                </Link>
                <Button onClick={reset}>Make another transfer</Button>
              </div>
            </div>
          )}
        </Panel>
        <LimitsPanel limits={limits.data} error={limits.error} />
      </div>
    </>
  );
}
