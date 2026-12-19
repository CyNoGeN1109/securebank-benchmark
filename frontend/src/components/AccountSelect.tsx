import type { Account } from '../api/types';
import { SelectField } from './Field';
import { formatMoney } from '../lib/money';
import { maskAccountNumber, humanize } from '../lib/format';

export function accountLabel(a: Account): string {
  const name = a.nickname?.trim() || `${humanize(a.type)} account`;
  return `${name} (${maskAccountNumber(a.accountNumberMasked)}) \u2014 ${formatMoney(a.available, a.currency)} available`;
}

export function AccountSelect({
  label,
  accounts,
  value,
  onValue,
  error,
  exclude,
  required,
}: {
  label: string;
  accounts: Account[];
  value: string;
  onValue: (v: string) => void;
  error?: string;
  exclude?: string;
  required?: boolean;
}) {
  const options = accounts
    .filter((a) => a.status === 'active' && a.id !== exclude)
    .map((a) => ({ value: a.id, label: accountLabel(a) }));
  return (
    <SelectField label={label} value={value} onValue={onValue} options={options} placeholder="Select an account" error={error} required={required} />
  );
}
