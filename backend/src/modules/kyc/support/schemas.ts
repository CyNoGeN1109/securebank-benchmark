import { z } from 'zod';
import { multiLineText, singleLineText } from '../shared/text.js';
import { LIMITS } from '../shared/limits.js';
import { TICKET_STATUSES } from './stateMachine.js';

export const TICKET_CATEGORIES = ['account', 'card', 'payment', 'kyc', 'security', 'other'] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

const subject = singleLineText(LIMITS.support.subjectMin, LIMITS.support.subjectMax);
const messageBody = multiLineText(1, LIMITS.support.bodyMax);

export const createTicketSchema = z
  .object({
    subject,
    category: z.enum(TICKET_CATEGORIES),
    body: messageBody,
  })
  .strict();

/** Customer message. There is deliberately no `internal` field: customers cannot set it. */
export const customerMessageSchema = z.object({ body: messageBody }).strict();

/** Staff message; `internal: true` makes it a staff-only note. Default is a public reply. */
export const staffMessageSchema = z
  .object({
    body: messageBody,
    internal: z.boolean().default(false),
  })
  .strict();

export const staffStatusSchema = z.object({ status: z.enum(TICKET_STATUSES) }).strict();

export const ticketIdParamsSchema = z.object({ id: z.string().uuid() }).strict();

export const listTicketsQuerySchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().max(200).optional(),
  })
  .strict();

export const staffQueueQuerySchema = z
  .object({
    status: z.enum(TICKET_STATUSES).optional(),
    category: z.enum(TICKET_CATEGORIES).optional(),
    assigned: z.enum(['me', 'unassigned', 'any']).default('any'),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
  })
  .strict();
