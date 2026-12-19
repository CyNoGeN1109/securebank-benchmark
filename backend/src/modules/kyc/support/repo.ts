import { query, queryOne, type Queryable } from '../../../core/db.js';
import { CURSOR_TS_SQL, type TimeCursor } from '../shared/cursor.js';
import type { TicketCategory } from './schemas.js';
import type { TicketStatus } from './stateMachine.js';

/**
 * Data access for support tickets.
 *
 * Two families of queries exist and they never share SQL:
 *  - customer* functions: always constrained by `customer_id = <caller>` and, for messages,
 *    by `internal = false` IN THE QUERY. Internal notes never leave the database on a
 *    customer code path, so no later mapping bug can leak them.
 *  - staff* functions: role-gated at the route layer, may see internal notes.
 */
export interface TicketRow {
  id: string;
  reference: string;
  customer_id: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  assigned_to: string | null;
  message_count: number;
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  cursor_ts: string;
}

const TICKET_COLUMNS = `t.id, t.reference, t.customer_id, t.subject, t.category, t.status, t.assigned_to,
  t.message_count, t.created_at, t.updated_at, t.closed_at, ${CURSOR_TS_SQL('t.created_at')} AS cursor_ts`;

export interface PublicMessageRow {
  id: string;
  author_kind: 'customer' | 'staff';
  body: string;
  created_at: Date;
}

export interface StaffMessageRow extends PublicMessageRow {
  author_id: string;
  internal: boolean;
}

// ---------------------------------------------------------------------------
// Customer scope
// ---------------------------------------------------------------------------

export async function customerCountOpen(client: Queryable, customerId: string): Promise<number> {
  const r = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM support_tickets WHERE customer_id = $1 AND status <> 'closed'`,
    [customerId],
    client,
  );
  return r?.n ?? 0;
}

export async function customerLockOwner(client: Queryable, customerId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('support_tickets:' || $1::text, 0))`, [customerId]);
}

export async function customerList(
  customerId: string,
  opts: { status?: TicketStatus; cursor?: TimeCursor; limit: number },
): Promise<TicketRow[]> {
  return query<TicketRow>(
    `SELECT ${TICKET_COLUMNS} FROM support_tickets t
     WHERE t.customer_id = $1
       AND ($2::text IS NULL OR t.status = $2)
       AND ($3::timestamptz IS NULL OR (t.created_at, t.id) < ($3::timestamptz, $4::uuid))
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT $5`,
    [customerId, opts.status ?? null, opts.cursor?.ts ?? null, opts.cursor?.id ?? null, opts.limit + 1],
  );
}

export async function customerFind(customerId: string, id: string, client?: Queryable): Promise<TicketRow | undefined> {
  return queryOne<TicketRow>(
    `SELECT ${TICKET_COLUMNS} FROM support_tickets t WHERE t.id = $1 AND t.customer_id = $2`,
    [id, customerId],
    client,
  );
}

export async function customerLock(client: Queryable, customerId: string, id: string): Promise<TicketRow | undefined> {
  return queryOne<TicketRow>(
    `SELECT ${TICKET_COLUMNS} FROM support_tickets t WHERE t.id = $1 AND t.customer_id = $2 FOR UPDATE`,
    [id, customerId],
    client,
  );
}

/** Customer-visible messages: ownership AND internal = false are enforced in SQL. */
export async function customerMessages(customerId: string, ticketId: string, client?: Queryable): Promise<PublicMessageRow[]> {
  return query<PublicMessageRow>(
    `SELECT m.id, m.author_kind, m.body, m.created_at
     FROM support_ticket_messages m
     JOIN support_tickets t ON t.id = m.ticket_id
     WHERE m.ticket_id = $1 AND t.customer_id = $2 AND m.internal = false
     ORDER BY m.created_at ASC, m.id ASC
     LIMIT 500`,
    [ticketId, customerId],
    client,
  );
}

// ---------------------------------------------------------------------------
// Staff scope
// ---------------------------------------------------------------------------

export async function staffFind(id: string, client?: Queryable): Promise<TicketRow | undefined> {
  return queryOne<TicketRow>(`SELECT ${TICKET_COLUMNS} FROM support_tickets t WHERE t.id = $1`, [id], client);
}

export async function staffLock(client: Queryable, id: string): Promise<TicketRow | undefined> {
  return queryOne<TicketRow>(`SELECT ${TICKET_COLUMNS} FROM support_tickets t WHERE t.id = $1 FOR UPDATE`, [id], client);
}

export async function staffMessages(ticketId: string, client?: Queryable): Promise<StaffMessageRow[]> {
  return query<StaffMessageRow>(
    `SELECT m.id, m.author_id, m.author_kind, m.internal, m.body, m.created_at
     FROM support_ticket_messages m
     WHERE m.ticket_id = $1
     ORDER BY m.created_at ASC, m.id ASC
     LIMIT 500`,
    [ticketId],
    client,
  );
}

export async function staffQueue(opts: {
  staffId: string;
  status?: TicketStatus;
  category?: TicketCategory;
  assigned: 'me' | 'unassigned' | 'any';
  cursor?: TimeCursor;
  limit: number;
}): Promise<TicketRow[]> {
  return query<TicketRow>(
    `SELECT ${TICKET_COLUMNS} FROM support_tickets t
     WHERE ($1::text IS NULL OR t.status = $1)
       AND ($2::text IS NULL OR t.category = $2)
       AND (
         $3::text = 'any'
         OR ($3::text = 'me' AND t.assigned_to = $4::uuid)
         OR ($3::text = 'unassigned' AND t.assigned_to IS NULL)
       )
       AND ($5::timestamptz IS NULL OR (t.created_at, t.id) > ($5::timestamptz, $6::uuid))
     ORDER BY t.created_at ASC, t.id ASC
     LIMIT $7`,
    [opts.status ?? null, opts.category ?? null, opts.assigned, opts.staffId, opts.cursor?.ts ?? null,
      opts.cursor?.id ?? null, opts.limit + 1],
  );
}

export async function assign(client: Queryable, ticketId: string, staffId: string): Promise<void> {
  await query('UPDATE support_tickets SET assigned_to = $2, updated_at = now() WHERE id = $1', [ticketId, staffId], client);
}

// ---------------------------------------------------------------------------
// Writes (callers have already authorized and locked)
// ---------------------------------------------------------------------------

export async function insertTicket(
  client: Queryable,
  t: { reference: string; customerId: string; subject: string; category: TicketCategory },
): Promise<TicketRow | undefined> {
  return queryOne<TicketRow>(
    `INSERT INTO support_tickets AS t (reference, customer_id, subject, category)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (reference) DO NOTHING
     RETURNING ${TICKET_COLUMNS}`,
    [t.reference, t.customerId, t.subject, t.category],
    client,
  );
}

export async function insertMessage(
  client: Queryable,
  m: { ticketId: string; authorId: string; authorKind: 'customer' | 'staff'; internal: boolean; body: string },
): Promise<StaffMessageRow> {
  const row = await queryOne<StaffMessageRow>(
    `INSERT INTO support_ticket_messages (ticket_id, author_id, author_kind, internal, body)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, author_id, author_kind, internal, body, created_at`,
    [m.ticketId, m.authorId, m.authorKind, m.internal, m.body],
    client,
  );
  if (!row) throw new Error('message insert returned no row');
  await query(
    'UPDATE support_tickets SET message_count = message_count + 1, updated_at = now() WHERE id = $1',
    [m.ticketId],
    client,
  );
  return row;
}

export async function setStatus(client: Queryable, ticketId: string, status: TicketStatus): Promise<void> {
  await query(
    `UPDATE support_tickets
     SET status = $2,
         closed_at = CASE WHEN $2 = 'closed' THEN COALESCE(closed_at, now()) ELSE NULL END,
         updated_at = now()
     WHERE id = $1`,
    [ticketId, status],
    client,
  );
}
