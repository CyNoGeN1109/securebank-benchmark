import { useState, type FormEvent } from 'react';
import { TextField, SelectField } from '../../components/Field';
import { Button } from '../../components/Button';
import { TX_KINDS, type TransactionQuery, type TransactionSort, type TxDirection, type TxKind } from '../../api/types';
import { validateAmountInput, compareAmounts } from '../../lib/money';
import { isIsoDate, cleanLine } from '../../lib/validation';
import { humanize } from '../../lib/format';

export type TxFilters = Pick<TransactionQuery, 'from' | 'to' | 'minAmount' | 'maxAmount' | 'q' | 'sort' | 'direction' | 'kind'>;

/** Server limit on the from..to window (modules/accounts/constants.ts TX_MAX_RANGE_DAYS). */
const MAX_RANGE_DAYS = 731;

const SORTS: ReadonlyArray<{ value: TransactionSort; label: string }> = [
  { value: 'date_desc', label: 'Newest first' },
  { value: 'date_asc', label: 'Oldest first' },
  { value: 'amount_desc', label: 'Largest amount' },
  { value: 'amount_asc', label: 'Smallest amount' },
];

function isSort(v: string): v is TransactionSort {
  return SORTS.some((s) => s.value === v);
}

export function TransactionFilters({ value, onApply }: { value: TxFilters; onApply: (f: TxFilters) => void }) {
  const [from, setFrom] = useState(value.from ?? '');
  const [to, setTo] = useState(value.to ?? '');
  const [min, setMin] = useState(value.minAmount ?? '');
  const [max, setMax] = useState(value.maxAmount ?? '');
  const [q, setQ] = useState(value.q ?? '');
  const [sort, setSort] = useState<TransactionSort>(value.sort ?? 'date_desc');
  const [direction, setDirection] = useState<TxDirection | ''>(value.direction ?? '');
  const [kind, setKind] = useState<TxKind | ''>(value.kind ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const apply = (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (from && !isIsoDate(from)) errs.from = 'Invalid date';
    if (to && !isIsoDate(to)) errs.to = 'Invalid date';
    if (from && to && isIsoDate(from) && isIsoDate(to)) {
      if (from > to) errs.to = 'End date must be after start date';
      else if ((Date.parse(to) - Date.parse(from)) / 86_400_000 >= MAX_RANGE_DAYS) errs.to = 'Choose a range of at most two years';
    }
    const minR = min ? validateAmountInput(min) : null;
    const maxR = max ? validateAmountInput(max) : null;
    if (minR && !minR.ok) errs.min = minR.error;
    if (maxR && !maxR.ok) errs.max = maxR.error;
    if (minR?.ok && maxR?.ok && compareAmounts(minR.normalized, maxR.normalized) > 0) errs.max = 'Max must be at least min';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    onApply({
      from: from || undefined,
      to: to || undefined,
      minAmount: minR?.ok ? minR.normalized : undefined,
      maxAmount: maxR?.ok ? maxR.normalized : undefined,
      q: cleanLine(q.trim(), 100) || undefined,
      sort,
      direction: direction || undefined,
      kind: kind || undefined,
    });
  };

  const clear = () => {
    setFrom('');
    setTo('');
    setMin('');
    setMax('');
    setQ('');
    setSort('date_desc');
    setDirection('');
    setKind('');
    setErrors({});
    onApply({ sort: 'date_desc' });
  };

  return (
    <form className="filters" onSubmit={apply}>
      <TextField label="Search" value={q} onValue={setQ} maxLength={100} placeholder="Description or memo" />
      <TextField label="From" type="date" value={from} onValue={setFrom} error={errors.from} />
      <TextField label="To" type="date" value={to} onValue={setTo} error={errors.to} />
      <TextField label="Min amount" inputMode="decimal" value={min} onValue={setMin} error={errors.min} maxLength={16} />
      <TextField label="Max amount" inputMode="decimal" value={max} onValue={setMax} error={errors.max} maxLength={16} />
      <SelectField
        label="Direction"
        value={direction}
        onValue={(v) => setDirection(v === 'credit' || v === 'debit' ? v : '')}
        options={[
          { value: '', label: 'Money in and out' },
          { value: 'credit', label: 'Money in' },
          { value: 'debit', label: 'Money out' },
        ]}
      />
      <SelectField
        label="Type"
        value={kind}
        onValue={(v) => setKind((TX_KINDS as readonly string[]).includes(v) ? (v as TxKind) : '')}
        options={[{ value: '', label: 'All types' }, ...TX_KINDS.map((k) => ({ value: k, label: humanize(k) }))]}
      />
      <SelectField label="Sort" value={sort} onValue={(v) => isSort(v) && setSort(v)} options={SORTS} />
      <div className="filters-actions">
        <Button type="submit" size="sm">
          Apply
        </Button>
        <Button variant="ghost" size="sm" onClick={clear}>
          Clear
        </Button>
      </div>
    </form>
  );
}
