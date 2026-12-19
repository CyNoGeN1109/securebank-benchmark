/**
 * Strict zod schemas for every input accepted by the accounts and statements endpoints.
 * All object schemas are `.strict()` so unknown keys (including `__proto__`, `owner_id`,
 * `balance`, `status`...) are rejected rather than silently ignored.
 *
 * @module accounts/schemas
 */
import { z } from 'zod';
import { currencySchema, parseAmount } from '../../core/money.js';
import { uuid } from '../../core/validate.js';
import {
  CUSTOMER_ACCOUNT_TYPES,
  NICKNAME_MAX_LENGTH,
  STATEMENT_PAGE_DEFAULT,
  STATEMENT_PAGE_MAX,
  TX_MAX_RANGE_DAYS,
  TX_PAGE_DEFAULT,
  TX_PAGE_MAX,
  TX_SEARCH_MAX_LENGTH,
} from './constants.js';
import { CURSOR_MAX_LENGTH } from './cursor.js';
import { daysBetween, isValidIsoDate, parseIsoDate } from './dates.js';

// ---------------------------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------------------------

/**
 * Characters permitted in a nickname: letters and digits in any script, spaces and a small set
 * of punctuation. Excludes control characters, bidi overrides, angle brackets, quotes and
 * spreadsheet formula triggers at the start (handled below), so a nickname is inert in HTML,
 * CSV, PDF and notification templates.
 */
const NICKNAME_CHARS = /^[\p{L}\p{N} .,&()_#/'-]+$/u;
const FORMULA_TRIGGER = /^[=+\-@]/;

export const nicknameSchema = z
  .string()
  .max(NICKNAME_MAX_LENGTH * 4) // pre-normalization bound to cap work on huge inputs
  .transform((s) => s.normalize('NFC').trim().replace(/\s+/g, ' '))
  .pipe(
    z
      .string()
      .min(1, 'Nickname must not be empty')
      .max(NICKNAME_MAX_LENGTH, `Nickname must be at most ${NICKNAME_MAX_LENGTH} characters`)
      .regex(NICKNAME_CHARS, 'Nickname contains unsupported characters')
      .refine((s) => !FORMULA_TRIGGER.test(s), 'Nickname must not start with = + - or @'),
  );

/** Decimal amount filter ("0" allowed, unlike transfer amounts) -> bigint minor units. */
const amountFilterSchema = z
  .string()
  .max(16)
  .transform((v, ctx) => {
    if (v === '0' || v === '0.0' || v === '0.00') return 0n;
    try {
      return parseAmount(v);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid amount' });
      return z.NEVER;
    }
  });

/**
 * A date filter: either `YYYY-MM-DD` (a whole UTC day) or a full ISO-8601 instant with an
 * explicit offset. Anything `Date.parse` would leniently accept beyond that is rejected.
 */
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const dateFilterSchema = z
  .string()
  .max(40)
  .refine((v) => (v.length === 10 ? isValidIsoDate(v) : DATE_TIME.test(v) && !Number.isNaN(Date.parse(v))), {
    message: 'Invalid date',
  });

const cursorSchema = z.string().min(1).max(CURSOR_MAX_LENGTH);

const boolString = z.enum(['true', 'false']).transform((v) => v === 'true');

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

export const openAccountBody = z
  .object({
    type: z.enum(CUSTOMER_ACCOUNT_TYPES),
    currency: currencySchema,
    nickname: nicknameSchema.optional(),
  })
  .strict();
export type OpenAccountInput = z.infer<typeof openAccountBody>;

export const patchAccountBody = z
  .object({
    nickname: nicknameSchema.nullable(),
  })
  .strict();
export type PatchAccountInput = z.infer<typeof patchAccountBody>;

export const CLOSE_REASONS = ['no_longer_needed', 'switching_banks', 'consolidating', 'fees', 'other'] as const;

export const closeAccountBody = z
  .object({
    /** Explicit confirmation guards against accidental or replayed one-click closes. */
    confirm: z.literal(true),
    reason: z.enum(CLOSE_REASONS).optional(),
  })
  .strict();
export type CloseAccountInput = z.infer<typeof closeAccountBody>;

export const listAccountsQuery = z
  .object({
    includeClosed: boolString.optional(),
  })
  .strict();

export const accountIdParams = z.object({ id: uuid }).strict();

export const transactionParams = z.object({ id: uuid, txId: uuid }).strict();

// ---------------------------------------------------------------------------------------------
// Transaction history
// ---------------------------------------------------------------------------------------------

/** Allow-listed sort identifiers. Mapped to fixed SQL fragments in repo.ts, never interpolated. */
export const TX_SORTS = ['date_desc', 'date_asc', 'amount_desc', 'amount_asc'] as const;
export type TxSort = (typeof TX_SORTS)[number];

export const TX_DIRECTIONS = ['credit', 'debit'] as const;
export type TxDirection = (typeof TX_DIRECTIONS)[number];

/** Allow-listed ledger transaction kinds that can be used as a filter. */
export const TX_KINDS = [
  'internal_transfer',
  'p2p_transfer',
  'external_transfer',
  'card_auth',
  'card_clearing',
  'fee',
  'adjustment',
  'interest',
  'reversal',
] as const;
export type TxKind = (typeof TX_KINDS)[number];

export const transactionsQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(TX_PAGE_MAX).default(TX_PAGE_DEFAULT),
    cursor: cursorSchema.optional(),
    from: dateFilterSchema.optional(),
    to: dateFilterSchema.optional(),
    minAmount: amountFilterSchema.optional(),
    maxAmount: amountFilterSchema.optional(),
    q: z
      .string()
      .max(TX_SEARCH_MAX_LENGTH * 2)
      .transform((s) => s.normalize('NFC').trim())
      .pipe(z.string().min(1).max(TX_SEARCH_MAX_LENGTH))
      .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), 'Search contains control characters')
      .optional(),
    sort: z.enum(TX_SORTS).default('date_desc'),
    direction: z.enum(TX_DIRECTIONS).optional(),
    kind: z.enum(TX_KINDS).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (typeof v.minAmount === 'bigint' && typeof v.maxAmount === 'bigint' && v.minAmount > v.maxAmount) {
      ctx.addIssue({ code: 'custom', path: ['minAmount'], message: 'minAmount must not exceed maxAmount' });
    }
    // Field-level checks may already have failed; never let a malformed value throw here.
    const from = safeInstant(v.from, 'start');
    const to = safeInstant(v.to, 'end');
    if (from && to) {
      // `to` is an exclusive bound, so an empty or inverted window is rejected.
      if (from >= to) ctx.addIssue({ code: 'custom', path: ['from'], message: 'from must be before to' });
      else if (daysBetween(from, to) > TX_MAX_RANGE_DAYS) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: `Date range must not exceed ${TX_MAX_RANGE_DAYS} days` });
      }
    }
  });
export type TransactionsQuery = z.infer<typeof transactionsQuery>;

/**
 * Resolve a validated date filter into an instant. A bare date used as `from` means the start
 * of that UTC day; as `to` it means the start of the FOLLOWING day (exclusive upper bound), so
 * `to=2026-03-31` includes all of March 31st.
 */
export function filterInstant(value: string, edge: 'start' | 'end'): Date {
  if (value.length === 10) {
    const d = parseIsoDate(value);
    return edge === 'start' ? d : new Date(d.getTime() + 86_400_000);
  }
  return new Date(value);
}

/** {@link filterInstant} that yields undefined for absent or invalid input instead of throwing. */
function safeInstant(value: unknown, edge: 'start' | 'end'): Date | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const d = filterInstant(value, edge);
    return Number.isNaN(d.getTime()) ? undefined : d;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------------------------

export const statementsQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(STATEMENT_PAGE_MAX).default(STATEMENT_PAGE_DEFAULT),
    cursor: cursorSchema.optional(),
    year: z.coerce.number().int().min(2000).max(2100).optional(),
  })
  .strict();
export type StatementsQuery = z.infer<typeof statementsQuery>;

export const STATEMENT_FORMATS = ['csv', 'pdf'] as const;
export type StatementFormat = (typeof STATEMENT_FORMATS)[number];

export const statementDownloadQuery = z
  .object({
    format: z.enum(STATEMENT_FORMATS).default('pdf'),
  })
  .strict();

export const statementIdParams = z.object({ id: uuid }).strict();
