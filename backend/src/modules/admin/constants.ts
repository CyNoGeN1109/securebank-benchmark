import type { Currency } from '../../core/money.js';

/**
 * Tunables for the admin (back-office) module. They are deliberately code constants rather
 * than environment configuration: changing a control threshold in a regulated system is a
 * reviewed code change, not an operational toggle.
 */

/** Header that carries the business justification for every staff access. */
export const ACCESS_REASON_HEADER = 'x-access-reason';

/** Bounds for the access reason (after whitespace normalisation). */
export const ACCESS_REASON_MIN = 10;
export const ACCESS_REASON_MAX = 256;

/** Maker-checker requests become unapprovable after this many hours. */
export const ADJUSTMENT_TTL_HOURS = 24;

/**
 * Adjustments at or above this amount (per currency, minor units) require two distinct
 * approvers, neither of whom may be the maker.
 */
export const DUAL_APPROVAL_THRESHOLD_MINOR: Readonly<Record<Currency, bigint>> = Object.freeze({
  USD: 1_000_000n, // 10,000.00
  EUR: 1_000_000n,
  GBP: 1_000_000n,
});

/** Free-text bounds for adjustment reasons and decision notes. */
export const ADJUSTMENT_REASON_MIN = 10;
export const ADJUSTMENT_REASON_MAX = 500;
export const DECISION_NOTE_MIN = 3;
export const DECISION_NOTE_MAX = 500;

/** KYC review notes. */
export const KYC_NOTE_MIN = 3;
export const KYC_NOTE_MAX = 1000;

/** User search bounds. */
/** At least 3 characters: substring search stays useful without being a cheap enumeration tool. */
export const SEARCH_QUERY_MIN = 3;
export const SEARCH_QUERY_MAX = 100;

/** Audit chain verification is performed in batches and capped per request. */
export const AUDIT_VERIFY_BATCH = 1_000;
export const AUDIT_VERIFY_MAX_ROWS = 200_000;
export const AUDIT_VERIFY_DEFAULT_ROWS = 50_000;

/**
 * Upper bound on alternative metadata key orderings tried per audit row when the stored JSONB
 * key order differs from the order the record was hashed with (see services/auditChain.ts).
 */

/** Integrity report: how many offending rows of each kind are listed in the response. */
export const INTEGRITY_REPORT_MAX_FINDINGS = 100;

/** Per-staff-user rate limits (requests per window). */
export const STAFF_READ_LIMIT = 600;
export const STAFF_MUTATION_LIMIT = 60;
export const STAFF_RATE_WINDOW_SEC = 60;
export const AUDIT_VERIFY_LIMIT = 10;
export const AUDIT_VERIFY_WINDOW_SEC = 300;

/** Interval of the background job that marks stale adjustment requests as expired. */
export const ADJUSTMENT_EXPIRY_JOB_INTERVAL_MS = 5 * 60 * 1000;

/** System code of the clearing account used as the contra leg for adjustments. */
export const clearingCodeFor = (currency: Currency): string => `CLEARING_${currency}`;
