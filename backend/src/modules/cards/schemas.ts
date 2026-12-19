/**
 * Strict zod schemas for every input the cards module accepts: customer API bodies, params and
 * query strings, and the card processor's webhook events.
 *
 * All object schemas are `.strict()` (unknown keys are rejected rather than silently dropped),
 * all strings are length-bounded, and all money is parsed into bigint minor units.
 */

import { z } from 'zod';
import { amountSchema, currencySchema } from '../../core/money.js';
import { uuid } from '../../core/validate.js';
import { BLOCK_REASONS, CARD_KINDS, CARD_STATUSES, PIN_MAX_LENGTH, PIN_MIN_LENGTH } from './constants.js';

// =============================================================================================
// Shared primitives
// =============================================================================================

/**
 * Non-negative decimal limit amount (e.g. "0", "1500", "250.50"). Unlike `amountSchema`, zero is
 * allowed so a customer can disable spending entirely. Upper bounds are product policy and are
 * checked in limits.ts so that the error can name the specific bound.
 */
export const limitAmountSchema = z
  .string()
  .max(13)
  .regex(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/, 'Invalid amount format')
  .transform((v) => {
    const [whole, frac = ''] = v.split('.') as [string, string?];
    return BigInt(whole) * 100n + BigInt((frac ?? '').padEnd(2, '0'));
  });

/** Opaque keyset cursor as emitted by {@link encodeCursor}. */
const cursorSchema = z.string().max(200).regex(/^[A-Za-z0-9_-]+$/, 'Invalid cursor');

const limitSchema = z.coerce.number().int().min(1).max(100).default(25);

// =============================================================================================
// Customer API
// =============================================================================================

export const cardIdParams = z.object({ id: uuid }).strict();
export const authorizationParams = z.object({ id: uuid, authId: uuid }).strict();

export const issueCardBody = z
  .object({
    accountId: uuid,
    kind: z.enum(CARD_KINDS),
  })
  .strict();
export type IssueCardBody = z.infer<typeof issueCardBody>;

export const listCardsQuery = z
  .object({
    limit: limitSchema,
    cursor: cursorSchema.optional(),
    accountId: uuid.optional(),
    status: z.enum(CARD_STATUSES).optional(),
  })
  .strict();
export type ListCardsQuery = z.infer<typeof listCardsQuery>;

/** Bodies for action endpoints that take no parameters: absent or `{}` only. */
export const emptyBody = z.object({}).strict();

export const reportLostBody = z
  .object({
    reason: z.enum(BLOCK_REASONS).extract(['lost', 'stolen']).default('lost'),
  })
  .strict();
export type ReportLostBody = z.infer<typeof reportLostBody>;

export const limitsPatchBody = z
  .object({
    dailySpend: limitAmountSchema.optional(),
    atmDaily: limitAmountSchema.optional(),
    ecommerceEnabled: z.boolean().optional(),
    internationalEnabled: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.dailySpend !== undefined ||
      v.atmDaily !== undefined ||
      v.ecommerceEnabled !== undefined ||
      v.internationalEnabled !== undefined,
    { message: 'At least one limit must be provided' },
  );
export type LimitsPatchBody = z.infer<typeof limitsPatchBody>;

export const setPinBody = z
  .object({
    pin: z
      .string()
      .min(PIN_MIN_LENGTH)
      .max(PIN_MAX_LENGTH)
      .regex(/^\d+$/, 'PIN must contain digits only'),
  })
  .strict();
export type SetPinBody = z.infer<typeof setPinBody>;

export const listAuthorizationsQuery = z
  .object({
    limit: limitSchema,
    cursor: cursorSchema.optional(),
    status: z.enum(['approved', 'declined', 'reversed', 'cleared']).optional(),
  })
  .strict();
export type ListAuthorizationsQuery = z.infer<typeof listAuthorizationsQuery>;

// =============================================================================================
// Keyset cursors
// =============================================================================================

const CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Encode a (created_at, id) keyset position as an opaque base64url token. */
export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, 'utf8').toString('base64url');
}

/**
 * Decode a cursor; returns undefined for anything malformed (callers turn this into a 400).
 * Both halves are validated against strict patterns before they reach SQL as parameters.
 */
export function decodeCursor(cursor: string): { createdAt: string; id: string } | undefined {
  let raw: string;
  try {
    raw = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return undefined;
  }
  const parts = raw.split('|');
  if (parts.length !== 2) return undefined;
  const [createdAt, id] = parts as [string, string];
  if (!CURSOR_TS_RE.test(createdAt) || !UUID_RE.test(id)) return undefined;
  if (Number.isNaN(Date.parse(createdAt))) return undefined;
  return { createdAt, id };
}

// =============================================================================================
// Card processor webhook events
// =============================================================================================

export const eventIdSchema = z.string().regex(/^evt_[A-Za-z0-9]{8,64}$/, 'Invalid event id');
export const processorAuthIdSchema = z.string().regex(/^auth_[A-Za-z0-9]{8,64}$/, 'Invalid authorization id');
const clearingIdSchema = z.string().regex(/^clr_[A-Za-z0-9]{8,64}$/, 'Invalid clearing id');
const refundIdSchema = z.string().regex(/^rfd_[A-Za-z0-9]{8,64}$/, 'Invalid refund id');
const panSchema = z.string().regex(/^\d{16}$/, 'Invalid PAN');
const terminalPinSchema = z.string().regex(/^\d{4,6}$/, 'Invalid PIN');

/** Printable merchant text: no control characters, bounded length. */
const merchantText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u, 'Invalid characters');

const merchantSchema = z
  .object({
    name: merchantText(100),
    mcc: z.string().regex(/^\d{4}$/, 'Invalid MCC'),
    country: z.string().regex(/^[A-Z]{2}$/, 'Invalid country'),
    city: merchantText(60).optional(),
  })
  .strict();

export const CARD_CHANNELS = ['pos', 'contactless', 'ecommerce', 'atm', 'moto'] as const;

const authorizationRequestData = z
  .object({
    authorizationId: processorAuthIdSchema,
    pan: panSchema,
    expiry: z.string().regex(/^(0[1-9]|1[0-2])\/\d{2}$/, 'Invalid expiry').optional(),
    cvv: z.string().regex(/^\d{3}$/, 'Invalid CVV').optional(),
    pin: terminalPinSchema.optional(),
    amount: amountSchema,
    currency: currencySchema,
    channel: z.enum(CARD_CHANNELS),
    merchant: merchantSchema,
  })
  .strict();

const authorizationReversalData = z
  .object({
    authorizationId: processorAuthIdSchema,
    reason: z.enum(['customer_cancelled', 'merchant_cancelled', 'timeout', 'system_error']).optional(),
  })
  .strict();

const clearingData = z
  .object({
    authorizationId: processorAuthIdSchema,
    clearingId: clearingIdSchema,
    amount: amountSchema,
    currency: currencySchema,
  })
  .strict();

const refundData = z
  .object({
    authorizationId: processorAuthIdSchema,
    refundId: refundIdSchema,
    amount: amountSchema,
    currency: currencySchema,
  })
  .strict();

const pinVerificationData = z
  .object({
    verificationId: z.string().regex(/^pinv_[A-Za-z0-9]{8,64}$/, 'Invalid verification id'),
    pan: panSchema,
    pin: terminalPinSchema,
  })
  .strict();

const envelope = <T extends string, D extends z.ZodTypeAny>(type: T, data: D) =>
  z
    .object({
      id: eventIdSchema,
      type: z.literal(type),
      created: z.number().int().positive(),
      data,
    })
    .strict();

export const processorEventSchema = z.discriminatedUnion('type', [
  envelope('authorization.request', authorizationRequestData),
  envelope('authorization.reversal', authorizationReversalData),
  envelope('clearing', clearingData),
  envelope('refund', refundData),
  envelope('pin.verification', pinVerificationData),
]);
export type ProcessorEvent = z.infer<typeof processorEventSchema>;
export type ProcessorEventType = ProcessorEvent['type'];

export type AuthorizationRequestEvent = Extract<ProcessorEvent, { type: 'authorization.request' }>;
export type AuthorizationReversalEvent = Extract<ProcessorEvent, { type: 'authorization.reversal' }>;
export type ClearingEvent = Extract<ProcessorEvent, { type: 'clearing' }>;
export type RefundEvent = Extract<ProcessorEvent, { type: 'refund' }>;
export type PinVerificationEvent = Extract<ProcessorEvent, { type: 'pin.verification' }>;
