/**
 * Accounts module constants. Business limits live here (and nowhere else) so that they can be
 * reviewed in one place and referenced from validation, services and tests alike.
 *
 * @module accounts/constants
 */

/** Account products a customer may open themselves. `internal` accounts are bank-owned only. */
export const CUSTOMER_ACCOUNT_TYPES = ['checking', 'savings'] as const;
export type CustomerAccountType = (typeof CUSTOMER_ACCOUNT_TYPES)[number];

/** Lifecycle states of an account as stored in the core `account_status` enum. */
export const ACCOUNT_STATUSES = ['active', 'frozen', 'closed'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** Maximum number of non-closed accounts a single customer may hold across all products. */
export const MAX_OPEN_ACCOUNTS_PER_USER = 10;

/** Maximum number of non-closed accounts of one product type a single customer may hold. */
export const MAX_OPEN_ACCOUNTS_PER_TYPE = 5;

/** Maximum nickname length, mirrored by the CHECK constraint on `accounts.nickname`. */
export const NICKNAME_MAX_LENGTH = 60;

/**
 * Account numbers are 12 digits: an 11-digit random body followed by a Luhn check digit.
 * Customer numbers never start with `9`; that prefix is reserved for internal system accounts.
 */
export const ACCOUNT_NUMBER_LENGTH = 12;
export const ACCOUNT_NUMBER_BODY_LENGTH = ACCOUNT_NUMBER_LENGTH - 1;
export const RESERVED_INTERNAL_PREFIX = '9';

/** How many times number generation is retried on a uniqueness collision before failing. */
export const ACCOUNT_NUMBER_MAX_ATTEMPTS = 8;

/** Number of trailing digits shown in masked account numbers. */
export const MASK_VISIBLE_DIGITS = 4;

/**
 * Bank routing information returned by the step-up protected details endpoint. These are the
 * institution's public identifiers, not secrets, but they are only shown alongside the full
 * account number, which is sensitive.
 */
export const BANK_ROUTING = {
  bankName: 'SecureBank N.A.',
  routingNumber: '021000089',
  swiftBic: 'SECBUS33XXX',
  bankAddress: '1 Ledger Plaza, New York, NY 10004, USA',
} as const;

/** Transaction history pagination bounds. */
export const TX_PAGE_DEFAULT = 25;
export const TX_PAGE_MAX = 100;

/** Maximum span of a transaction history date filter, in days. */
export const TX_MAX_RANGE_DAYS = 731;

/** Maximum length of a free-text transaction search term. */
export const TX_SEARCH_MAX_LENGTH = 64;

/** Statement list pagination bounds. */
export const STATEMENT_PAGE_DEFAULT = 12;
export const STATEMENT_PAGE_MAX = 60;

/** Maximum ledger entries rendered into a single statement file (defensive bound). */
export const STATEMENT_MAX_LINES = 20_000;

/** How many accounts a single statement job run processes. */
export const STATEMENT_JOB_BATCH = 200;

/** How many months back the statement job will backfill for a single account per run. */
export const STATEMENT_JOB_MAX_MONTHS_PER_ACCOUNT = 24;

/** How many accounts a single interest job run processes. */
export const INTEREST_JOB_BATCH = 500;

/** Maximum number of days of interest a single run will catch up for one account. */
export const INTEREST_MAX_CATCHUP_DAYS = 62;

/**
 * How long after UTC midnight a day must have been over before it is accrued, so that ledger
 * transactions which started before midnight (their `created_at`) have committed.
 */
export const INTEREST_SETTLE_GRACE_MS = 30 * 60 * 1000;

/** Day-count basis for interest accrual (Actual/365 Fixed). */
export const INTEREST_DAY_COUNT_BASIS = 365n;

/** Accruals are stored in micro-minor units: 1 minor unit (cent) = 1,000,000 micro-minor. */
export const MICRO_PER_MINOR = 1_000_000n;

/** Basis points per unit (100% = 10,000 bps). */
export const BPS_PER_UNIT = 10_000n;

/** Rate limits (requests per window) for sensitive or expensive endpoints. */
export const RATE_LIMITS = {
  open: { limit: 5, windowSec: 3600 },
  details: { limit: 10, windowSec: 3600 },
  close: { limit: 5, windowSec: 3600 },
  search: { limit: 120, windowSec: 60 },
  statementDownload: { limit: 30, windowSec: 300 },
} as const;

/** Audit action names emitted by this module. */
export const AUDIT = {
  opened: 'account.opened',
  openRejected: 'account.open_rejected',
  renamed: 'account.renamed',
  closed: 'account.closed',
  closeRejected: 'account.close_rejected',
  detailsViewed: 'account.details_viewed',
  statementDownloaded: 'statement.downloaded',
  statementIntegrityFailure: 'statement.integrity_failure',
  statementsGenerated: 'statement.batch_generated',
  interestPosted: 'interest.posted',
  interestForfeited: 'interest.forfeited',
} as const;

/** Notification templates enqueued by this module. */
export const NOTIFY = {
  opened: 'account_opened',
  closed: 'account_closed',
  statementReady: 'statement_ready',
  interestPosted: 'interest_posted',
} as const;
