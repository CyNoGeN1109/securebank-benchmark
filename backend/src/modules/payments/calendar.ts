/**
 * Date arithmetic for scheduled transfers and limit windows. All calculations are in UTC.
 *
 * Scheduled occurrences execute at EXECUTION_HOUR_UTC on their run date. Monthly schedules
 * keep an "anchor day" (the day-of-month of the start date) and clamp to the last day of
 * shorter months, so a schedule anchored on the 31st runs on Feb 28/29, Apr 30, etc. and
 * returns to the 31st when the month allows.
 */
import type { ScheduleFrequency } from './types.js';

export const EXECUTION_HOUR_UTC = 0;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse a strict YYYY-MM-DD string into a UTC midnight Date, or null when invalid. */
export function parseIsoDate(s: string): Date | null {
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1) return null;
  if (d > daysInMonth(y, mo - 1)) return null;
  return new Date(Date.UTC(y, mo - 1, d));
}

export function formatIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Number of days in a month (month is 0-based). */
export function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/** UTC midnight of the given instant's day. */
export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** UTC midnight of the first day of the given instant's month. */
export function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

export function startOfNextUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
}

export function startOfNextUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

/** Execution instant for a run date. */
export function runInstant(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), EXECUTION_HOUR_UTC));
}

/** Add whole days to a UTC date. */
export function addDays(d: Date, days: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, d.getUTCHours()));
}

/** Same anchor day in the following month, clamped to that month's length. */
export function nextMonthly(d: Date, anchorDay: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const targetYear = y + Math.floor(m / 12);
  const targetMonth = m % 12;
  const day = Math.min(anchorDay, daysInMonth(targetYear, targetMonth));
  return new Date(Date.UTC(targetYear, targetMonth, day, d.getUTCHours()));
}

/**
 * Compute the next occurrence after `current` for a schedule, or null if the schedule has
 * no further occurrences (one-off, end date passed, or occurrence cap reached).
 */
export function nextOccurrence(opts: {
  frequency: ScheduleFrequency;
  current: Date;
  anchorDay: number;
  endDate: Date | null;
  maxOccurrences: number | null;
  occurrencesRun: number;
}): Date | null {
  if (opts.frequency === 'once') return null;
  if (opts.maxOccurrences !== null && opts.occurrencesRun >= opts.maxOccurrences) return null;
  const next = opts.frequency === 'weekly' ? addDays(opts.current, 7) : nextMonthly(opts.current, opts.anchorDay);
  if (opts.endDate && startOfUtcDay(next).getTime() > opts.endDate.getTime()) return null;
  return next;
}
