/**
 * RFC 4180 CSV writer hardened against spreadsheet formula injection (CWE-1236).
 *
 * Transaction descriptions can contain attacker-influenced text (e.g. a P2P memo chosen by the
 * sender). When a customer opens an exported statement in Excel, LibreOffice or Google Sheets,
 * a cell beginning with `=`, `+`, `-`, `@` (or tab / carriage return, or their full-width
 * Unicode equivalents) may be evaluated as a formula, enabling data exfiltration via
 * `HYPERLINK`/`WEBSERVICE` or DDE command execution.
 *
 * Mitigation (per OWASP): every text cell whose first non-whitespace character is a trigger is
 * prefixed with a single quote, and every cell is quoted with embedded quotes doubled. Numeric
 * cells are emitted unprefixed only when they match a strict decimal pattern, so a negative
 * amount like `-12.34` stays numeric while `-1+cmd|' /C calc'!A0` is neutralized.
 *
 * @module accounts/csv
 */
import { formatMinor } from '../../core/money.js';
import type { StatementModel } from './types.js';

/** Characters that make spreadsheet applications interpret a cell as a formula. */
const FORMULA_TRIGGERS = new Set(['=', '+', '@', '\t', '\r', '\n', '\uFF1D', '\uFF0B', '\uFF0D', '\uFF20']);

/** Strict decimal number: optional minus, digits, optional 1-6 fraction digits. */
const SAFE_NUMERIC = /^-?(0|[1-9]\d{0,17})(\.\d{1,6})?$/;

/**
 * C0/C1 control characters (tab/CR/LF included), line/paragraph separators, and invisible
 * format characters (zero-width and bidi controls, BOM) that could hide a formula trigger or
 * spoof how a cell is displayed.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** Leading characters a spreadsheet may skip before looking for a formula trigger. */
const LEADING_BLANKS = /^[\s\u200b-\u200d\u2060\ufeff]+/;

/** True if the cell would be interpreted as a formula by common spreadsheet applications. */
export function isFormulaLike(value: string): boolean {
  const first = value.replace(LEADING_BLANKS, '').charAt(0);
  if (first !== '' && FORMULA_TRIGGERS.has(first)) return true;
  // A leading trigger before trimming (tab / CR) also counts.
  return value.length > 0 && FORMULA_TRIGGERS.has(value.charAt(0));
}

/**
 * Render a text cell: control characters replaced, formula triggers neutralized, quoted.
 *
 * @param value untrusted text
 */
export function textCell(value: string): string {
  // Clean FIRST, then decide: replacing a control character with a space after the check could
  // otherwise expose a trigger (e.g. "\u000b=HYPERLINK(...)" -> " =HYPERLINK(...)").
  const cleaned = value.replace(CONTROL_CHARS, ' ');
  const neutralized = isFormulaLike(value) || isFormulaLike(cleaned) ? `'${cleaned}` : cleaned;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

/**
 * Render a numeric cell. Values that do not match the strict numeric pattern are treated as
 * text (and thus neutralized) rather than trusted.
 */
export function numericCell(value: string): string {
  if (SAFE_NUMERIC.test(value)) return `"${value}"`;
  return textCell(value);
}

/** A typed cell for {@link csvRow}. */
export type Cell = { text: string } | { number: string };

/** Render one CSV record (without the terminating CRLF). */
export function csvRow(cells: readonly Cell[]): string {
  return cells.map((c) => ('number' in c ? numericCell(c.number) : textCell(c.text))).join(',');
}

/** Render a full CSV document with CRLF record separators and a trailing CRLF. */
export function csvDocument(rows: readonly (readonly Cell[])[]): string {
  return rows.map(csvRow).join('\r\n') + '\r\n';
}

/** Column headers of the statement CSV export. */
export const STATEMENT_CSV_HEADER = [
  'Date',
  'Posted At (UTC)',
  'Description',
  'Type',
  'Debit',
  'Credit',
  'Amount',
  'Balance',
  'Currency',
  'Transaction ID',
] as const;

/**
 * Render a statement as CSV.
 *
 * Layout: a header row, an opening-balance row, one row per ledger entry in posting order and a
 * closing-balance row. Every free-text field passes through {@link textCell}.
 */
export function renderStatementCsv(model: StatementModel): Buffer {
  const rows: Cell[][] = [];
  rows.push(STATEMENT_CSV_HEADER.map((h) => ({ text: h })));
  rows.push([
    { text: model.periodStart },
    { text: '' },
    { text: 'Opening balance' },
    { text: 'balance' },
    { text: '' },
    { text: '' },
    { text: '' },
    { number: formatMinor(model.openingBalanceMinor) },
    { text: model.currency },
    { text: '' },
  ]);
  for (const line of model.lines) {
    const debit = line.amountMinor < 0n ? formatMinor(-line.amountMinor) : '';
    const credit = line.amountMinor > 0n ? formatMinor(line.amountMinor) : '';
    rows.push([
      { text: line.postedAt.slice(0, 10) },
      { text: line.postedAt },
      { text: line.description },
      { text: line.kind },
      debit ? { number: debit } : { text: '' },
      credit ? { number: credit } : { text: '' },
      { number: formatMinor(line.amountMinor) },
      { number: formatMinor(line.balanceAfterMinor) },
      { text: model.currency },
      { text: line.transactionId },
    ]);
  }
  rows.push([
    { text: model.periodEndInclusive },
    { text: '' },
    { text: 'Closing balance' },
    { text: 'balance' },
    { number: formatMinor(model.totalDebitsMinor) },
    { number: formatMinor(model.totalCreditsMinor) },
    { text: '' },
    { number: formatMinor(model.closingBalanceMinor) },
    { text: model.currency },
    { text: '' },
  ]);
  return Buffer.from(csvDocument(rows), 'utf8');
}
