/**
 * Pure validation helpers for KYC identity data. No I/O; every function is deterministic
 * given its inputs (the reference "today" is injectable for testing).
 */

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

/** Parse a strict ISO-8601 calendar date (YYYY-MM-DD), rejecting impossible dates like 2023-02-30. */
export function parseCalendarDate(value: string): CalendarDate | null {
  const m = ISO_DATE_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { year, month, day };
}

/** Today's calendar date in UTC. */
export function todayUtc(now: Date = new Date()): CalendarDate {
  return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, day: now.getUTCDate() };
}

/** Whole years elapsed between `dob` and `today` (calendar arithmetic, leap-day safe). */
export function ageInYears(dob: CalendarDate, today: CalendarDate): number {
  let age = today.year - dob.year;
  if (today.month < dob.month || (today.month === dob.month && today.day < dob.day)) age -= 1;
  return age;
}

export function compareDates(a: CalendarDate, b: CalendarDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

export type DobProblem = 'format' | 'future' | 'too_young' | 'implausible';

/** Validate a date of birth against age policy; returns null when acceptable. */
export function checkDateOfBirth(
  value: string,
  minAge: number,
  maxAge: number,
  now: Date = new Date(),
): DobProblem | null {
  const dob = parseCalendarDate(value);
  if (!dob || dob.year < 1900) return dob ? 'implausible' : 'format';
  const today = todayUtc(now);
  if (compareDates(dob, today) > 0) return 'future';
  const age = ageInYears(dob, today);
  if (age < minAge) return 'too_young';
  if (age > maxAge) return 'implausible';
  return null;
}

// ---------------------------------------------------------------------------
// Tax identifiers
// ---------------------------------------------------------------------------

export type TaxIdScheme = 'US_SSN' | 'US_ITIN' | 'GB_NINO' | 'GB_UTR' | 'GENERIC';

export interface NormalizedTaxId {
  scheme: TaxIdScheme;
  /** Canonical form: separators removed, upper-cased. Never logged or returned. */
  value: string;
  last4: string;
}

const NINO_RE = /^(?!BG|GB|KN|NK|NT|TN|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]\d{6}[A-D]$/;

function normalizeSeparators(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

/** US SSN / ITIN with the SSA's never-issued ranges excluded. */
function parseUsTaxId(raw: string): NormalizedTaxId | null {
  if (!/^\d{3}-?\d{2}-?\d{4}$/.test(raw.trim())) return null;
  const digits = normalizeSeparators(raw);
  const area = Number(digits.slice(0, 3));
  const group = Number(digits.slice(3, 5));
  const serial = Number(digits.slice(5));
  if (serial === 0) return null;
  if (area >= 900) {
    // ITIN: area 9xx with group in the IRS-assigned ranges.
    const itinGroup = (group >= 50 && group <= 65) || (group >= 70 && group <= 88) || (group >= 90 && group <= 92) || (group >= 94 && group <= 99);
    return itinGroup ? { scheme: 'US_ITIN', value: digits, last4: digits.slice(-4) } : null;
  }
  if (area === 0 || area === 666 || group === 0) return null;
  // Publicly known invalid / advertising SSNs.
  if (digits === '078051120' || digits === '219099999' || /^(\d)\1{8}$/.test(digits) || digits === '123456789') return null;
  return { scheme: 'US_SSN', value: digits, last4: digits.slice(-4) };
}

function parseGbTaxId(raw: string): NormalizedTaxId | null {
  const v = normalizeSeparators(raw);
  if (NINO_RE.test(v)) return { scheme: 'GB_NINO', value: v, last4: v.slice(-4) };
  if (/^\d{10}$/.test(v) && !/^(\d)\1{9}$/.test(v)) return { scheme: 'GB_UTR', value: v, last4: v.slice(-4) };
  return null;
}

function parseGenericTaxId(raw: string): NormalizedTaxId | null {
  if (!/^[A-Za-z0-9 -]{5,30}$/.test(raw)) return null;
  const v = normalizeSeparators(raw);
  if (!/^[A-Z0-9]{5,20}$/.test(v) || !/\d/.test(v) || /^(.)\1+$/.test(v)) return null;
  return { scheme: 'GENERIC', value: v, last4: v.slice(-4) };
}

/**
 * Validate and canonicalize a tax identifier. US persons (nationals or residents) must provide
 * an SSN/ITIN, UK residents a NINO or UTR; other jurisdictions get a conservative generic rule.
 */
export function parseTaxId(raw: string, nationality: string, residenceCountry: string): NormalizedTaxId | null {
  if (raw.length > 40) return null;
  if (nationality === 'US' || residenceCountry === 'US') return parseUsTaxId(raw);
  if (residenceCountry === 'GB') return parseGbTaxId(raw);
  return parseGenericTaxId(raw);
}

/** Display form for the owner: everything but the last four characters is masked. */
export function maskTaxId(last4: string): string {
  return `*****${last4}`;
}

// ---------------------------------------------------------------------------
// Postal codes
// ---------------------------------------------------------------------------

const US_ZIP_RE = /^\d{5}(-\d{4})?$/;
const GB_POSTCODE_RE = /^(GIR ?0AA|[A-PR-UWYZ]([0-9]{1,2}|[A-HK-Y][0-9]{1,2}|[0-9][A-HJKPS-UW]|[A-HK-Y][0-9][ABEHMNPRV-Y]) ?[0-9][ABD-HJLNP-UW-Z]{2})$/;
const CA_POSTCODE_RE = /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] ?\d[ABCEGHJ-NPRSTV-Z]\d$/;
const GENERIC_POSTCODE_RE = /^[A-Z0-9](?:[A-Z0-9 -]{0,10}[A-Z0-9])?$/;

export function isValidPostalCode(code: string, country: string): boolean {
  const v = code.toUpperCase();
  switch (country) {
    case 'US':
      return US_ZIP_RE.test(v);
    case 'GB':
      return GB_POSTCODE_RE.test(v);
    case 'CA':
      return CA_POSTCODE_RE.test(v);
    default:
      return GENERIC_POSTCODE_RE.test(v);
  }
}

/** Banks must collect a residential address; PO boxes and similar are rejected. */
export function looksLikePoBox(line: string): boolean {
  return /\b(p\.?\s*o\.?\s*box|post\s+office\s+box|postfach|apartado\s+postal)\b/i.test(line);
}
