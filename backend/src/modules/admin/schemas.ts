import { z } from 'zod';
import { amountSchema, currencySchema } from '../../core/money.js';
import {
  ADJUSTMENT_REASON_MAX,
  ADJUSTMENT_REASON_MIN,
  AUDIT_VERIFY_MAX_ROWS,
  DECISION_NOTE_MAX,
  DECISION_NOTE_MIN,
  KYC_NOTE_MAX,
  KYC_NOTE_MIN,
  SEARCH_QUERY_MAX,
  SEARCH_QUERY_MIN,
} from './constants.js';

/**
 * Request schemas for the admin API. Every object schema is `.strict()` so unknown fields are
 * rejected rather than silently ignored (mass-assignment protection), every string is bounded,
 * and every state is an enum.
 */

const uuid = z.string().uuid();

/** Free text: trimmed, bounded, no control characters except plain newlines/tabs. */
const freeText = (min: number, max: number) =>
  z
    .string()
    .max(max * 2)
    .transform((s) => s.trim())
    .pipe(
      z
        .string()
        .min(min)
        .max(max)
        .refine((s) => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u.test(s), {
          message: 'Contains forbidden characters',
        }),
    );

const limit = z.coerce.number().int().min(1).max(100).default(25);
const cursor = z.string().max(200).optional();

export const userRoleSchema = z.enum(['customer', 'support', 'compliance', 'admin']);
export const userStatusSchema = z.enum(['pending_verification', 'active', 'locked', 'closed']);

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

export const userSearchQuery = z
  .object({
    q: z.string().trim().min(SEARCH_QUERY_MIN).max(SEARCH_QUERY_MAX).optional(),
    role: userRoleSchema.optional(),
    status: userStatusSchema.optional(),
    limit,
    cursor,
  })
  .strict();
export type UserSearchQuery = z.infer<typeof userSearchQuery>;

export const userIdParam = z.object({ id: uuid }).strict();

export const roleChangeBody = z
  .object({
    role: userRoleSchema,
  })
  .strict();

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

export const accountIdParam = z.object({ id: uuid }).strict();

// ---------------------------------------------------------------------------------------------
// Adjustments (maker-checker)
// ---------------------------------------------------------------------------------------------

export const adjustmentDirectionSchema = z.enum(['credit', 'debit']);
export const adjustmentStatusSchema = z.enum(['pending', 'executed', 'rejected', 'cancelled', 'expired']);

export const createAdjustmentBody = z
  .object({
    accountId: uuid,
    amount: amountSchema,
    currency: currencySchema,
    direction: adjustmentDirectionSchema,
    reason: freeText(ADJUSTMENT_REASON_MIN, ADJUSTMENT_REASON_MAX),
  })
  .strict();
export type CreateAdjustmentInput = z.infer<typeof createAdjustmentBody>;

export const approvalsQuery = z
  .object({
    status: adjustmentStatusSchema.default('pending'),
    accountId: uuid.optional(),
    limit,
    cursor,
  })
  .strict();
export type ApprovalsQuery = z.infer<typeof approvalsQuery>;

export const approvalIdParam = z.object({ id: uuid }).strict();

export const rejectBody = z
  .object({
    note: freeText(DECISION_NOTE_MIN, DECISION_NOTE_MAX),
  })
  .strict();

export const cancelBody = z
  .object({
    note: freeText(DECISION_NOTE_MIN, DECISION_NOTE_MAX).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------------------------

const actionName = z.string().min(1).max(100).regex(/^[a-z][a-z0-9_.]*$/);

export const auditQuery = z
  .object({
    /** Subject filter: records where this user is the actor or the (user) target. */
    userId: uuid.optional(),
    actorId: uuid.optional(),
    targetType: z.string().min(1).max(40).regex(/^[a-z][a-z0-9_]*$/).optional(),
    targetId: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
    action: actionName.optional(),
    actionPrefix: actionName.optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    limit,
    cursor,
  })
  .strict()
  .refine((q) => !(q.action && q.actionPrefix), { message: 'Use either action or actionPrefix' })
  .refine((q) => !(q.from && q.to) || Date.parse(q.from) <= Date.parse(q.to), { message: 'from must be <= to' });
export type AuditQuery = z.infer<typeof auditQuery>;

export const auditVerifyQuery = z
  .object({
    fromSeq: z.string().regex(/^[1-9]\d{0,18}$/).optional(),
    maxRows: z.coerce.number().int().min(1).max(AUDIT_VERIFY_MAX_ROWS).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------------------------
// KYC
// ---------------------------------------------------------------------------------------------

export const kycStatusSchema = z.enum(['not_started', 'submitted', 'approved', 'rejected']);

export const kycQueueQuery = z
  .object({
    status: kycStatusSchema.default('submitted'),
    limit,
    cursor,
  })
  .strict();
export type KycQueueQuery = z.infer<typeof kycQueueQuery>;

export const kycUserParam = z.object({ userId: uuid }).strict();

export const kycDecisionBody = z
  .object({
    decision: z.enum(['approve', 'reject']),
    /** INTERNAL reviewer note: recorded for compliance, never shown to the customer. */
    note: freeText(KYC_NOTE_MIN, KYC_NOTE_MAX),
    /** Optional message shown to the customer (e.g. what to fix before resubmitting). */
    customerMessage: freeText(KYC_NOTE_MIN, KYC_NOTE_MAX).optional(),
  })
  .strict();
export type KycDecisionInput = z.infer<typeof kycDecisionBody>;

// ---------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------

export const emptyQuery = z.object({}).strict();

/** Accepts an absent body or an empty JSON object; anything else is rejected. */
export const emptyBody = z.union([z.undefined(), z.object({}).strict()]);
