import { formatMoney, isNegative } from '../lib/money';

/** Displays a decimal-string amount; signed amounts get credit/debit colouring. */
export function Money({ amount, currency, signed }: { amount: string; currency: string; signed?: boolean }) {
  const neg = isNegative(amount);
  const cls = signed ? (neg ? 'money money-debit' : 'money money-credit') : 'money';
  const text = formatMoney(amount, currency);
  return <span className={cls}>{signed && !neg && text !== '\u2014' ? `+${text}` : text}</span>;
}
