/**
 * UTC calendar helpers. Statements and interest are computed on UTC calendar boundaries so that
 * results are independent of server time zone and DST transitions.
 *
 * Dates are handled as `YYYY-MM-DD` strings (the wire format of the `date` SQL type) or as
 * `Date` objects at 00:00:00.000Z. Never use local-time Date methods in this module.
 *
 * @module accounts/dates
 */

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

/** Format a Date as its UTC calendar date, `YYYY-MM-DD`. */
export function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Parse a strict `YYYY-MM-DD` string into a Date at UTC midnight. Rejects impossible dates such
 * as 2026-02-30 (which `Date` would silently roll over).
 *
 * @throws RangeError on malformed or impossible dates
 */
export function parseIsoDate(s: string): Date {
  const m = ISO_DATE.exec(s);
  if (!m) throw new RangeError('Invalid date');
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new RangeError('Invalid date');
  }
  return dt;
}

/** True if `s` is a strict, real calendar date. */
export function isValidIsoDate(s: string): boolean {
  try {
    parseIsoDate(s);
    return true;
  } catch {
    return false;
  }
}

/** UTC midnight of the day containing `d`. */
export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Add whole days (may be negative) to a UTC-midnight date. */
export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * MS_PER_DAY);
}

/** First day (UTC midnight) of the month containing `d`. */
export function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** Add whole months to a first-of-month date. */
export function addMonths(monthStart: Date, months: number): Date {
  return new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + months, 1));
}

/** Whole days between two UTC-midnight dates (`b - a`). */
export function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / MS_PER_DAY);
}

/** `YYYY-MM` label for a month start. */
export function monthLabel(monthStart: Date): string {
  return toIsoDate(monthStart).slice(0, 7);
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

/** Human-readable month name, e.g. "March 2026". */
export function monthDisplayName(monthStart: Date): string {
  return `${MONTH_NAMES[monthStart.getUTCMonth()]} ${monthStart.getUTCFullYear()}`;
}

/**
 * Enumerate the month starts in `[from, toExclusive)`.
 *
 * @param from any date; normalized to its month start
 * @param toExclusive month start that is NOT included
 * @param max hard cap on the number of months returned
 */
export function monthsInRange(from: Date, toExclusive: Date, max: number): Date[] {
  const out: Date[] = [];
  for (let m = startOfUtcMonth(from); m < toExclusive && out.length < max; m = addMonths(m, 1)) out.push(m);
  return out;
}

/** Normalize a value returned by pg for a `date` column (string or Date) to `YYYY-MM-DD`. */
export function pgDateToIso(v: string | Date): string {
  if (v instanceof Date) {
    // node-postgres parses `date` as local-midnight Date; rebuild from local components.
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return v.slice(0, 10);
}
