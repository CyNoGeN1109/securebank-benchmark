import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { accountsApi } from '../../api/accounts';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { useIdempotencyKey, fingerprintOf } from '../../hooks/useIdempotencyKey';
import { useMutation } from '../../hooks/useMutation';
import { PageHeader, Panel } from '../../components/Panel';
import { SelectField, TextField, Checkbox } from '../../components/Field';
import { Button } from '../../components/Button';
import { ErrorAlert } from '../../components/Alert';
import { useToast } from '../../components/Toast';
import { paths } from '../../lib/routes';
import { SUPPORTED_CURRENCIES, isCurrency, type Currency } from '../../lib/money';
import { cleanLine } from '../../lib/validation';
import type { AccountType } from '../../api/types';

export function OpenAccountPage() {
  useDocumentTitle('Open account');
  const navigate = useNavigate();
  const toast = useToast();
  const [type, setType] = useState<AccountType>('checking');
  const [currency, setCurrency] = useState<Currency>('USD');
  const [nickname, setNickname] = useState('');
  const [agree, setAgree] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nick = cleanLine(nickname.trim(), 40);
  const idem = useIdempotencyKey(fingerprintOf({ type, currency, nick }));
  const open = useMutation(() => accountsApi.open({ type, currency, nickname: nick || undefined }, idem.keyFor()));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!agree) return setErr('Please accept the account disclosures.');
    setErr(null);
    const acct = await open.run();
    if (acct) {
      idem.rotate();
      toast('Your new account is open.');
      navigate(paths.account(acct.id));
    }
  };

  return (
    <>
      <PageHeader title="Open a new account" subtitle="Accounts are FDIC insured up to the maximum allowed by law." />
      <Panel>
        <form onSubmit={submit} className="form-narrow">
          <SelectField
            label="Account type"
            value={type}
            onValue={(v) => setType(v === 'savings' ? 'savings' : 'checking')}
            options={[
              { value: 'checking', label: 'Everyday Checking \u2014 no monthly fee' },
              { value: 'savings', label: 'High-Yield Savings \u2014 up to 6 withdrawals/month' },
            ]}
          />
          <SelectField
            label="Currency"
            value={currency}
            onValue={(v) => isCurrency(v) && setCurrency(v)}
            options={SUPPORTED_CURRENCIES.map((c) => ({ value: c, label: c }))}
          />
          <TextField label="Nickname" value={nickname} onValue={setNickname} maxLength={40} hint="Optional, e.g. 'Rainy day fund'" />
          <Checkbox label="I have read the Truth in Savings disclosure and fee schedule." checked={agree} onChange={setAgree} />
          {err && <div className="field-error">{err}</div>}
          <ErrorAlert error={open.error} />
          <div className="form-actions">
            <Button variant="secondary" onClick={() => navigate(paths.accounts)}>
              Cancel
            </Button>
            <Button type="submit" loading={open.pending}>
              Open account
            </Button>
          </div>
        </form>
      </Panel>
    </>
  );
}
