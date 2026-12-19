/**
 * Strict request schemas for the payments API.
 *
 * Every object schema is `.strict()` so unknown keys are rejected rather than silently
 * dropped (defends against mass-assignment style mistakes and client confusion). Strings are
 * length-bounded before any transform runs. Amounts are parsed into bigint minor units by
 * core `amountSchema`, which rejects negatives, exponents and >2 decimal places.
 */
import { z } from 'zod';
import { amountSchema, currencySchema } from '../../core/money.js';
import { uuid } from '../../core/validate.js';
import { TRANSFER_KINDS } from './constants.js';
import { TRANSFER_STATUSES } from './stateMachine.js';
import {
  INTERNAL_ACCOUNT_NUMBER_PATTERN,
  isValidAccountNumber,
  normalizeDigits,
  routingErrorMessage,
  validateRoutingNumber,
} from './routing.js';
import { cleanText, hasForbiddenChars, isAcceptableMemo, isAcceptableName } from './sanitize.js';
import { parseIsoDate } from './calendar.js';

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Person or business name. Max 100 characters after cleaning. */
export const payeeNameSchema = z
  .string()
  .max(200)
  .refine((s) => !hasForbiddenChars(s), 'Contains forbidden characters')
  .transform(cleanText)
  .refine((s) => s.length >= 1 && s.length <= 100, 'Must be 1-100 characters')
  .refine(isAcceptableName, 'Contains unsupported characters');

export const nicknameSchema = z
  .string()
  .max(120)
  .refine((s) => !hasForbiddenChars(s), 'Contains forbidden characters')
  .transform(cleanText)
  .refine((s) => s.length >= 1 && s.length <= 60, 'Must be 1-60 characters')
  .refine(isAcceptableName, 'Contains unsupported characters');

/** Optional free-text memo, max 140 characters. Empty after cleaning becomes null. */
export const memoSchema = z
  .string()
  .max(280)
  .refine((s) => !hasForbiddenChars(s), 'Contains forbidden characters')
  .transform(cleanText)
  .refine((s) => s.length <= 140, 'Must be at most 140 characters')
  .refine(isAcceptableMemo, 'Contains unsupported characters')
  .transform((s) => (s.length === 0 ? null : s));

export const routingNumberSchema = z
  .string()
  .max(20)
  .transform(normalizeDigits)
  .superRefine((v, ctx) => {
    const err = validateRoutingNumber(v);
    if (err) ctx.addIssue({ code: 'custom', message: routingErrorMessage(err) });
  });

export const externalAccountNumberSchema = z
  .string()
  .max(30)
  .transform(normalizeDigits)
  .refine(isValidAccountNumber, 'Account number must be 4-17 digits');

/** SecureBank's own 12-digit account numbers (P2P by account number). */
export const internalAccountNumberSchema = z
  .string()
  .max(20)
  .transform(normalizeDigits)
  .refine((s) => INTERNAL_ACCOUNT_NUMBER_PATTERN.test(s), 'Account number must be 12 digits');

export const emailSchema = z
  .string()
  .max(254)
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.string().email().max(254));

export const isoDateSchema = z
  .string()
  .max(10)
  .refine((s) => parseIsoDate(s) !== null, 'Must be a valid date (YYYY-MM-DD)');

// ---------------------------------------------------------------------------
// Payees
// ---------------------------------------------------------------------------

export const createPayeeSchema = z
  .object({
    name: payeeNameSchema,
    accountNumber: externalAccountNumberSchema,
    routingNumber: routingNumberSchema,
    nickname: nicknameSchema.optional(),
  })
  .strict();
export type CreatePayeeInput = z.infer<typeof createPayeeSchema>;

export const listPayeesQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(200).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

export const internalTransferSchema = z
  .object({
    fromAccountId: uuid,
    toAccountId: uuid,
    amount: amountSchema,
    currency: currencySchema,
    memo: memoSchema.optional(),
  })
  .strict()
  .refine((v) => v.fromAccountId.toLowerCase() !== v.toAccountId.toLowerCase(), {
    message: 'Source and destination accounts must differ',
    path: ['toAccountId'],
  });
export type InternalTransferInput = z.infer<typeof internalTransferSchema>;

export const p2pTransferSchema = z
  .object({
    fromAccountId: uuid,
    recipientEmail: emailSchema.optional(),
    recipientAccountNumber: internalAccountNumberSchema.optional(),
    amount: amountSchema,
    currency: currencySchema,
    memo: memoSchema.optional(),
  })
  .strict()
  .refine((v) => (v.recipientEmail === undefined) !== (v.recipientAccountNumber === undefined), {
    message: 'Provide exactly one of recipientEmail or recipientAccountNumber',
    path: ['recipientEmail'],
  });
export type P2pTransferInput = z.infer<typeof p2pTransferSchema>;

export const externalTransferSchema = z
  .object({
    fromAccountId: uuid,
    payeeId: uuid,
    amount: amountSchema,
    currency: currencySchema,
    memo: memoSchema.optional(),
  })
  .strict();
export type ExternalTransferInput = z.infer<typeof externalTransferSchema>;

export const listTransfersQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
    status: z.enum(TRANSFER_STATUSES).optional(),
    kind: z.enum(TRANSFER_KINDS).optional(),
    accountId: uuid.optional(),
  })
  .strict();
export type ListTransfersQuery = z.infer<typeof listTransfersQuery>;

export const limitsQuery = z
  .object({
    currency: currencySchema.default('USD'),
  })
  .strict();

/** Body for POST /transfers/:id/cancel. Optional reason only. */
export const cancelTransferSchema = z
  .object({
    reason: memoSchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Scheduled transfers
// ---------------------------------------------------------------------------

const scheduleCommon = {
  fromAccountId: uuid,
  amount: amountSchema,
  currency: currencySchema,
  memo: memoSchema.optional(),
  frequency: z.enum(['once', 'weekly', 'monthly']),
  startDate: isoDateSchema,
  endDate: isoDateSchema.optional(),
  maxOccurrences: z.number().int().min(1).max(520).optional(),
};

const scheduleInternal = z
  .object({ kind: z.literal('internal'), toAccountId: uuid, ...scheduleCommon })
  .strict();
const scheduleP2p = z
  .object({
    kind: z.literal('p2p'),
    recipientEmail: emailSchema.optional(),
    recipientAccountNumber: internalAccountNumberSchema.optional(),
    ...scheduleCommon,
  })
  .strict();
const scheduleExternal = z
  .object({ kind: z.literal('external'), payeeId: uuid, ...scheduleCommon })
  .strict();

export const createScheduleSchema = z
  .discriminatedUnion('kind', [scheduleInternal, scheduleP2p, scheduleExternal])
  .superRefine((v, ctx) => {
    if (v.kind === 'internal' && v.fromAccountId.toLowerCase() === v.toAccountId.toLowerCase()) {
      ctx.addIssue({ code: 'custom', message: 'Source and destination accounts must differ', path: ['toAccountId'] });
    }
    if (v.kind === 'p2p' && (v.recipientEmail === undefined) === (v.recipientAccountNumber === undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide exactly one of recipientEmail or recipientAccountNumber',
        path: ['recipientEmail'],
      });
    }
    if (v.frequency === 'once' && (v.endDate !== undefined || v.maxOccurrences !== undefined)) {
      ctx.addIssue({ code: 'custom', message: 'One-off schedules cannot have an end date or occurrence cap', path: ['frequency'] });
    }
    if (v.endDate !== undefined && v.endDate < v.startDate) {
      ctx.addIssue({ code: 'custom', message: 'End date must not be before start date', path: ['endDate'] });
    }
  });
export type CreateScheduleInput = z.infer<typeof createScheduleSchema>;

export const listSchedulesQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
    status: z.enum(['active', 'paused', 'completed', 'cancelled', 'failed']).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Webhooks (clearing network -> SecureBank)
// ---------------------------------------------------------------------------

const eventId = z.string().regex(/^evt_[A-Za-z0-9]{8,64}$/);
const networkReference = z.string().regex(/^SBN[0-9A-Z]{20}$/);
const webhookAmount = z.string().regex(/^(0|[1-9]\d{0,9})\.\d{2}$/);

const settledEvent = z
  .object({
    id: eventId,
    type: z.literal('transfer.settled'),
    createdAt: z.string().datetime({ offset: false }),
    data: z
      .object({
        transferId: uuid,
        networkReference,
        amount: webhookAmount,
        currency: currencySchema,
      })
      .strict(),
  })
  .strict();

const returnedEvent = z
  .object({
    id: eventId,
    type: z.literal('transfer.returned'),
    createdAt: z.string().datetime({ offset: false }),
    data: z
      .object({
        transferId: uuid,
        networkReference,
        amount: webhookAmount,
        currency: currencySchema,
        returnCode: z.string().regex(/^R[0-9]{2}$/),
        reason: z.string().max(200).regex(/^[A-Za-z0-9 .,'()\-/]*$/).optional(),
      })
      .strict(),
  })
  .strict();

export const paymentWebhookEventSchema = z.discriminatedUnion('type', [settledEvent, returnedEvent]);
export type PaymentWebhookEvent = z.infer<typeof paymentWebhookEventSchema>;
