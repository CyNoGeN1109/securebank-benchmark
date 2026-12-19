import { useState, type FormEvent } from 'react';
import { adminApi } from '../../api/admin';
import type { Approval } from '../../api/types';
import { useMutation } from '../../hooks/useMutation';
import { useIdempotencyKey, fingerprintOf } from '../../hooks/useIdempotencyKey';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { SelectField, TextAreaField, TextField } from '../../components/Field';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { SUPPORTED_CURRENCIES, isCurrency, validateAmountInput, type Currency } from '../../lib/money';
import { cleanText, isUuid } from '../../lib/validation';
import { formatDateTime } from '../../lib/format';
import { sanitizeAccessReason } from '../../api/client';

type Step = 'edit' | 'review' | 'done';

/** Server bound (modules/admin/constants.ts ADJUSTMENT_REASON_MAX). */
const REASON_MAX = 500;

export function AdjustmentsPage() {
  useDocumentTitle('Adjustments \u00b7 Staff');
  const [accountId, setAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [direction, setDirection] = useState<'credit' | 'debit'>('credit');
  const [currency, setCurrency] = useState<Currency>('USD');
  const [reason, setReason] = useState('');
  const [step, setStep] = useState<Step>('edit');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<Approval | null>(null);
  const amt = validateAmountInput(amount);
  // Stored on the adjustment (up to 500 chars); its header-safe form doubles as the X-Access-Reason.
  const cleanReason = cleanText(reason.trim(), REASON_MAX);
  const idem = useIdempotencyKey(
    fingerprintOf({ accountId: accountId.trim().toLowerCase(), amount: amt.ok ? amt.normalized : amount, currency, direction, reason: cleanReason }),
  );
  const create = useMutation(adminApi.createAdjustment);

  const review = (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!isUuid(accountId.trim())) errs.accountId = 'Enter a valid account ID';
    if (!amt.ok) errs.amount = amt.error;
    if (cleanReason.length < 15) errs.reason = 'Give a detailed reason (at least 15 characters) including the case reference';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setStep('review');
  };

  const submit = async () => {
    if (!amt.ok) return;
    const r = await create.run(
      { accountId: accountId.trim().toLowerCase(), amount: amt.normalized, currency, direction, reason: cleanReason },
      sanitizeAccessReason(cleanReason),
      idem.keyFor(),
    );
    if (r) {
      idem.rotate();
      setResult(r);
      setStep('done');
    }
  };

  return (
    <>
      <PageHeader title="Ledger adjustments" subtitle="Adjustments require approval by a second staff member (maker-checker)." />
      <Panel>
        {step === 'edit' && (
          <form onSubmit={review} className="form-narrow" noValidate>
            <TextField label="Account ID" value={accountId} onValue={setAccountId} maxLength={36} spellCheck={false} error={errors.accountId} required />
            <SelectField
              label="Direction"
              value={direction}
              onValue={(v) => setDirection(v === 'debit' ? 'debit' : 'credit')}
              options={[
                { value: 'credit', label: 'Credit (add funds to customer)' },
                { value: 'debit', label: 'Debit (remove funds from customer)' },
              ]}
            />
            <SelectField
              label="Currency"
              value={currency}
              onValue={(v) => isCurrency(v) && setCurrency(v)}
              options={SUPPORTED_CURRENCIES.map((c) => ({ value: c, label: c }))}
              hint="Must match the account's currency."
            />
            <TextField label="Amount" inputMode="decimal" value={amount} onValue={(v) => setAmount(v.replace(/[^\d.,]/g, ''))} maxLength={16} error={errors.amount} required />
            <TextAreaField label="Reason" value={reason} onValue={setReason} maxLength={REASON_MAX} rows={3} error={errors.reason} required />
            <div className="form-actions">
              <Button type="submit">Review</Button>
            </div>
          </form>
        )}
        {step === 'review' && amt.ok && (
          <>
            <Alert tone="warning">This creates a pending request. Funds move only after another authorised staff member approves it.</Alert>
            <DefinitionList
              items={[
                ['Account', <span key="a" className="mono">{accountId.trim().toLowerCase()}</span>],
                ['Direction', direction === 'credit' ? 'Credit' : 'Debit'],
                ['Amount', `${amt.normalized} ${currency}`],
                ['Reason', cleanReason],
              ]}
            />
            {create.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={create.error} />}
            <div className="form-actions">
              <Button variant="secondary" onClick={() => setStep('edit')} disabled={create.pending}>
                Edit
              </Button>
              <Button onClick={() => void submit()} loading={create.pending}>
                Submit for approval
              </Button>
            </div>
          </>
        )}
        {step === 'done' && result && (
          <>
            <Alert tone="success" title="Adjustment request created" />
            <DefinitionList
              items={[
                ['Request ID', <span key="id" className="mono">{result.id}</span>],
                ['Status', <StatusBadge key="s" status={result.status} />],
                ['Amount', <Money key="m" amount={result.amount} currency={result.currency} />],
                ['Approvals needed', `${result.approvals} of ${result.requiredApprovals}`],
                ['Expires', formatDateTime(result.expiresAt)],
              ]}
            />
            <div className="form-actions">
              <Button
                onClick={() => {
                  setStep('edit');
                  setAmount('');
                  setReason('');
                  setResult(null);
                }}
              >
                New adjustment
              </Button>
            </div>
          </>
        )}
      </Panel>
    </>
  );
}
