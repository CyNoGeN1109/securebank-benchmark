import crypto from 'node:crypto';
import { audit } from '../../../core/audit.js';
import { withTransaction } from '../../../core/db.js';
import { AppError, conflict, forbidden, notFound } from '../../../core/errors.js';
import { notify } from '../../../core/notify.js';
import type { Actor } from '../shared/actor.js';
import { decodeTimeCursor, encodeTimeCursor, pageOf } from '../shared/cursor.js';
import { LIMITS } from '../shared/limits.js';
import * as repo from './repo.js';
import type { TicketCategory } from './schemas.js';
import { nextStatus, staffEventFor, type TicketEvent, type TicketStatus } from './stateMachine.js';

/**
 * Support ticket business logic for customers and staff.
 *
 * Confidentiality rule: internal notes, staff identities, assignment and total message counts
 * (which would reveal how many internal notes exist) are never part of a customer view.
 */

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface CustomerTicketView {
  id: string;
  reference: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  createdAt: string;
  closedAt: string | null;
}

export interface CustomerMessageView {
  id: string;
  author: 'customer' | 'staff';
  body: string;
  createdAt: string;
}

export interface StaffTicketView extends CustomerTicketView {
  customerId: string;
  assignedTo: string | null;
  messageCount: number;
  updatedAt: string;
}

export interface StaffMessageView extends CustomerMessageView {
  authorId: string;
  internal: boolean;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

export function toCustomerTicket(t: repo.TicketRow): CustomerTicketView {
  return {
    id: t.id,
    reference: t.reference,
    subject: t.subject,
    category: t.category,
    status: t.status,
    createdAt: new Date(t.created_at).toISOString(),
    closedAt: iso(t.closed_at),
  };
}

export function toCustomerMessage(m: repo.PublicMessageRow): CustomerMessageView {
  return { id: m.id, author: m.author_kind, body: m.body, createdAt: new Date(m.created_at).toISOString() };
}

export function toStaffTicket(t: repo.TicketRow): StaffTicketView {
  return {
    ...toCustomerTicket(t),
    customerId: t.customer_id,
    assignedTo: t.assigned_to,
    messageCount: t.message_count,
    updatedAt: new Date(t.updated_at).toISOString(),
  };
}

export function toStaffMessage(m: repo.StaffMessageRow): StaffMessageView {
  return { ...toCustomerMessage(m), authorId: m.author_id, internal: m.internal };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REFERENCE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Human-friendly, unguessable-enough reference (32^8 space; never used for authorization). */
export function generateReference(): string {
  let s = 'SB-';
  for (let i = 0; i < 8; i++) s += REFERENCE_ALPHABET[crypto.randomInt(REFERENCE_ALPHABET.length)];
  return s;
}

function transition(from: TicketStatus, event: TicketEvent): TicketStatus {
  const to = nextStatus(from, event);
  if (!to) {
    if (from === 'closed') throw new AppError(409, 'TICKET_CLOSED', 'Ticket is closed');
    throw new AppError(409, 'INVALID_TRANSITION', `Cannot ${event.replace(/_/g, ' ')} from status ${from}`);
  }
  return to;
}

function assertMessageCapacity(t: repo.TicketRow): void {
  if (t.message_count >= LIMITS.support.maxMessagesPerTicket) {
    throw new AppError(409, 'TICKET_MESSAGE_LIMIT', 'This ticket has reached its message limit; please open a new ticket');
  }
}

/** Staff must not handle tickets they raised themselves as a customer (segregation of duties). */
function assertNotOwnTicket(actor: Actor, t: repo.TicketRow): void {
  if (t.customer_id === actor.userId) throw forbidden('Staff cannot act on their own tickets');
}

function auditEvent(actor: Actor, action: string, ticketId: string, metadata: Record<string, unknown> = {}) {
  return { actorId: actor.userId, actorRole: actor.role, ip: actor.ip, action, targetType: 'support_ticket', targetId: ticketId, metadata };
}

// ---------------------------------------------------------------------------
// Customer operations
// ---------------------------------------------------------------------------

export async function createTicket(
  actor: Actor,
  input: { subject: string; category: TicketCategory; body: string },
): Promise<{ ticket: CustomerTicketView; messages: CustomerMessageView[] }> {
  return withTransaction(async (client) => {
    await repo.customerLockOwner(client, actor.userId);
    if ((await repo.customerCountOpen(client, actor.userId)) >= LIMITS.support.maxOpenTicketsPerCustomer) {
      throw new AppError(409, 'TICKET_LIMIT_REACHED', `At most ${LIMITS.support.maxOpenTicketsPerCustomer} open tickets are allowed`);
    }
    let ticket: repo.TicketRow | undefined;
    for (let attempt = 0; attempt < 5 && !ticket; attempt++) {
      ticket = await repo.insertTicket(client, {
        reference: generateReference(),
        customerId: actor.userId,
        subject: input.subject,
        category: input.category,
      });
    }
    if (!ticket) throw new Error('could not allocate a unique ticket reference');
    const msg = await repo.insertMessage(client, {
      ticketId: ticket.id,
      authorId: actor.userId,
      authorKind: 'customer',
      internal: false,
      body: input.body,
    });
    await audit(auditEvent(actor, 'support.ticket.created', ticket.id, { category: input.category }), client);
    await notify(actor.userId, 'support.created', { reference: ticket.reference }, 'inapp', client);
    return { ticket: toCustomerTicket(ticket), messages: [toCustomerMessage(msg)] };
  });
}

export async function listCustomerTickets(
  customerId: string,
  q: { status?: TicketStatus | undefined; limit: number; cursor?: string | undefined },
): Promise<{ items: CustomerTicketView[]; nextCursor: string | null }> {
  const cursor = decodeTimeCursor(q.cursor);
  const rows = await repo.customerList(customerId, {
    limit: q.limit,
    ...(q.status ? { status: q.status } : {}),
    ...(cursor ? { cursor } : {}),
  });
  return pageOf(rows, q.limit, toCustomerTicket, (r) => encodeTimeCursor(r.cursor_ts, r.id));
}

export async function getCustomerTicket(
  customerId: string,
  id: string,
): Promise<{ ticket: CustomerTicketView; messages: CustomerMessageView[] }> {
  const ticket = await repo.customerFind(customerId, id);
  if (!ticket) throw notFound('Ticket not found');
  const messages = await repo.customerMessages(customerId, id);
  return { ticket: toCustomerTicket(ticket), messages: messages.map(toCustomerMessage) };
}

export async function addCustomerMessage(actor: Actor, id: string, body: string): Promise<CustomerMessageView> {
  return withTransaction(async (client) => {
    const ticket = await repo.customerLock(client, actor.userId, id);
    if (!ticket) throw notFound('Ticket not found');
    const to = transition(ticket.status, 'customer_message');
    assertMessageCapacity(ticket);
    const msg = await repo.insertMessage(client, {
      ticketId: ticket.id,
      authorId: actor.userId,
      authorKind: 'customer',
      internal: false,
      body,
    });
    if (to !== ticket.status) await repo.setStatus(client, ticket.id, to);
    await audit(auditEvent(actor, 'support.ticket.customer_message', ticket.id, { from: ticket.status, to }), client);
    return toCustomerMessage(msg);
  });
}

export async function closeCustomerTicket(actor: Actor, id: string): Promise<CustomerTicketView> {
  return withTransaction(async (client) => {
    const ticket = await repo.customerLock(client, actor.userId, id);
    if (!ticket) throw notFound('Ticket not found');
    transition(ticket.status, 'customer_close');
    await repo.setStatus(client, ticket.id, 'closed');
    await audit(auditEvent(actor, 'support.ticket.closed', ticket.id, { by: 'customer' }), client);
    const updated = await repo.customerFind(actor.userId, id, client);
    if (!updated) throw notFound('Ticket not found');
    return toCustomerTicket(updated);
  });
}

// ---------------------------------------------------------------------------
// Staff operations (routes are role-gated to support/compliance/admin)
// ---------------------------------------------------------------------------

export async function staffQueue(
  actor: Actor,
  q: {
    status?: TicketStatus | undefined;
    category?: TicketCategory | undefined;
    assigned: 'me' | 'unassigned' | 'any';
    limit: number;
    cursor?: string | undefined;
  },
): Promise<{ items: StaffTicketView[]; nextCursor: string | null }> {
  const cursor = decodeTimeCursor(q.cursor);
  const rows = await repo.staffQueue({
    staffId: actor.userId,
    assigned: q.assigned,
    limit: q.limit,
    ...(q.status ? { status: q.status } : {}),
    ...(q.category ? { category: q.category } : {}),
    ...(cursor ? { cursor } : {}),
  });
  return pageOf(rows, q.limit, toStaffTicket, (r) => encodeTimeCursor(r.cursor_ts, r.id));
}

export async function staffGetTicket(
  actor: Actor,
  id: string,
): Promise<{ ticket: StaffTicketView; messages: StaffMessageView[] }> {
  const ticket = await repo.staffFind(id);
  if (!ticket) throw notFound('Ticket not found');
  assertNotOwnTicket(actor, ticket);
  const messages = await repo.staffMessages(id);
  await audit(auditEvent(actor, 'support.ticket.staff_viewed', ticket.id));
  return { ticket: toStaffTicket(ticket), messages: messages.map(toStaffMessage) };
}

export async function staffAddMessage(
  actor: Actor,
  id: string,
  input: { body: string; internal: boolean },
): Promise<StaffMessageView> {
  return withTransaction(async (client) => {
    const ticket = await repo.staffLock(client, id);
    if (!ticket) throw notFound('Ticket not found');
    assertNotOwnTicket(actor, ticket);
    const event: TicketEvent = input.internal ? 'internal_note' : 'staff_reply';
    const to = transition(ticket.status, event);
    assertMessageCapacity(ticket);
    const msg = await repo.insertMessage(client, {
      ticketId: ticket.id,
      authorId: actor.userId,
      authorKind: 'staff',
      internal: input.internal,
      body: input.body,
    });
    if (to !== ticket.status) await repo.setStatus(client, ticket.id, to);
    if (ticket.assigned_to === null) await repo.assign(client, ticket.id, actor.userId);
    await audit(
      auditEvent(actor, input.internal ? 'support.ticket.internal_note' : 'support.ticket.staff_reply', ticket.id, {
        from: ticket.status,
        to,
      }),
      client,
    );
    if (!input.internal) {
      // Customer is told there is a reply; the reply text itself only lives in the ticket.
      await notify(ticket.customer_id, 'support.reply', { reference: ticket.reference }, 'inapp', client);
      await notify(ticket.customer_id, 'support.reply', { reference: ticket.reference }, 'email', client);
    }
    return toStaffMessage(msg);
  });
}

export async function staffSetStatus(actor: Actor, id: string, target: TicketStatus): Promise<StaffTicketView> {
  return withTransaction(async (client) => {
    const ticket = await repo.staffLock(client, id);
    if (!ticket) throw notFound('Ticket not found');
    assertNotOwnTicket(actor, ticket);
    if (ticket.status === target) return toStaffTicket(ticket);
    const event = staffEventFor(target, ticket.status);
    if (!event) throw new AppError(409, 'INVALID_TRANSITION', `Cannot move ticket from ${ticket.status} to ${target}`);
    transition(ticket.status, event);
    await repo.setStatus(client, ticket.id, target);
    await audit(auditEvent(actor, 'support.ticket.status_changed', ticket.id, { from: ticket.status, to: target }), client);
    if (target === 'closed') {
      await notify(ticket.customer_id, 'support.closed', { reference: ticket.reference }, 'inapp', client);
    }
    const updated = await repo.staffFind(id, client);
    if (!updated) throw notFound('Ticket not found');
    return toStaffTicket(updated);
  });
}

export async function staffAssignSelf(actor: Actor, id: string): Promise<StaffTicketView> {
  return withTransaction(async (client) => {
    const ticket = await repo.staffLock(client, id);
    if (!ticket) throw notFound('Ticket not found');
    assertNotOwnTicket(actor, ticket);
    if (ticket.status === 'closed') throw new AppError(409, 'TICKET_CLOSED', 'Ticket is closed');
    if (ticket.assigned_to !== null && ticket.assigned_to !== actor.userId) throw conflict('Ticket is already assigned');
    await repo.assign(client, ticket.id, actor.userId);
    await audit(auditEvent(actor, 'support.ticket.assigned', ticket.id, { assignee: actor.userId }), client);
    const updated = await repo.staffFind(id, client);
    if (!updated) throw notFound('Ticket not found');
    return toStaffTicket(updated);
  });
}
