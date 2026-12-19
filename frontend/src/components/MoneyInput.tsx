import { useState } from 'react';
import { FieldShell } from './Field';
import { validateAmountInput, type Currency } from '../lib/money';

const SYMBOL: Record<Currency, string> = { USD: '$', EUR: '\u20ac', GBP: '\u00a3' };

/**
 * Amount entry. Keeps the raw string the user typed (never parses to a number), filters
 * characters to digits, one dot and commas, and normalizes on blur.
 */
export function MoneyInput({
  label,
  value,
  onValue,
  currency,
  error,
  hint,
  maxMinor,
  required,
  disabled,
}: {
  label: string;
  value: string;
  onValue: (v: string) => void;
  currency: Currency;
  error?: string;
  hint?: string;
  maxMinor?: bigint;
  required?: boolean;
  disabled?: boolean;
}) {
  const [touched, setTouched] = useState(false);
  const check = value ? validateAmountInput(value, { maxMinor }) : null;
  const localError = touched && check && !check.ok ? check.error : undefined;
  return (
    <FieldShell label={label} hint={hint} error={error ?? localError} required={required}>
      {({ id, describedBy, invalid }) => (
        <div className="money-input">
          <span className="money-prefix" aria-hidden="true">
            {SYMBOL[currency]}
          </span>
          <input
            id={id}
            className="input"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            maxLength={16}
            placeholder="0.00"
            value={value}
            disabled={disabled}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            onChange={(e) => onValue(e.target.value.replace(/[^\d.,]/g, ''))}
            onBlur={() => {
              setTouched(true);
              const r = validateAmountInput(value, { maxMinor });
              if (r.ok) onValue(r.normalized);
            }}
          />
          <span className="money-suffix">{currency}</span>
        </div>
      )}
    </FieldShell>
  );
}
