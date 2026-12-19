import { describe, expect, it } from 'vitest';
import { anon, as, createUser, type TestUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';

const SECRET_NOTE = 'INTERNAL: customer flagged by fraud team, do not disclose case FR-2291';

async function openTicket(u: TestUser, overrides: Record<string, unknown> = {}) {
  const r = await as(u)
    .post('/api/support-tickets')
    .send({ subject: 'Card declined abroad', category: 'card', body: 'My card was declined in Paris.', ...overrides });
  if (r.status !== 201) throw new Error(`ticket create failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.ticket as { id: string; reference: string; status: string };
}

describe('support: customer tickets', () => {
  it('requires authentication', async () => {
    expect((await anon().get('/api/support-tickets')).status).toBe(401);
  });

  it('creates a ticket with first message and a reference', async () => {
    const u = await createUser();
    const r = await as(u).post('/api/support-tickets').send({ subject: '  Locked out  ', category: 'security', body: 'Help\r\nplease' });
    expect(r.status).toBe(201);
    expect(r.body.ticket).toMatchObject({ subject: 'Locked out', category: 'security', status: 'open', closedAt: null });
    expect(r.body.ticket.reference).toMatch(/^SB-[A-HJ-NP-Z2-9]{8}$/);
    expect(r.body.messages).toEqual([expect.objectContaining({ author: 'customer', body: 'Help\nplease' })]);
    expect(r.body.ticket).not.toHaveProperty('customerId');
    expect(r.body.ticket).not.toHaveProperty('assignedTo');
  });

  it('validates input strictly', async () => {
    const u = await createUser();
    const bad = [
      { subject: 'ab', category: 'card', body: 'x' },
      { subject: 'x'.repeat(151), category: 'card', body: 'x' },
      { subject: 'Fine subject', category: 'lottery', body: 'x' },
      { subject: 'Fine subject', category: 'card', body: '' },
      { subject: 'Fine subject', category: 'card', body: 'x'.repeat(5001) },
      { subject: 'Fine\nsubject', category: 'card', body: 'x' },
      { subject: 'Fine subject', category: 'card', body: 'bell\u0007' },
      { subject: 'Fine subject', category: 'card', body: 'x', internal: true },
      { subject: 'Fine subject', category: 'card', body: 'x', status: 'closed' },
    ];
    for (const b of bad) expect((await as(u).post('/api/support-tickets').send(b)).status, JSON.stringify(b).slice(0, 80)).toBe(400);
  });

  it('lists and gets only own tickets', async () => {
    const u = await createUser();
    const other = await createUser();
    const t = await openTicket(u);
    await openTicket(other);
    const list = await as(u).get('/api/support-tickets');
    expect(list.body.items.map((x: { id: string }) => x.id)).toEqual([t.id]);
    expect((await as(u).get(`/api/support-tickets/${t.id}`)).status).toBe(200);
  });

  it('IDOR: another customer cannot read, reply to, or close a ticket', async () => {
    const owner = await createUser();
    const attacker = await createUser();
    const t = await openTicket(owner);
    expect((await as(attacker).get(`/api/support-tickets/${t.id}`)).status).toBe(404);
    expect((await as(attacker).post(`/api/support-tickets/${t.id}/messages`).send({ body: 'hi' })).status).toBe(404);
    expect((await as(attacker).post(`/api/support-tickets/${t.id}/close`)).status).toBe(404);
    const n = await queryOne<{ n: number }>('SELECT count(*)::int AS n FROM support_ticket_messages WHERE ticket_id = $1', [t.id]);
    expect(n!.n).toBe(1);
  });

  it('customer replies move the ticket to awaiting_support; closed tickets reject replies', async () => {
    const u = await createUser();
    const t = await openTicket(u);
    const m = await as(u).post(`/api/support-tickets/${t.id}/messages`).send({ body: 'Any update?' });
    expect(m.status).toBe(201);
    expect((await as(u).get(`/api/support-tickets/${t.id}`)).body.ticket.status).toBe('awaiting_support');
    const c = await as(u).post(`/api/support-tickets/${t.id}/close`);
    expect(c.body.status).toBe('closed');
    expect(c.body.closedAt).toBeTruthy();
    const after = await as(u).post(`/api/support-tickets/${t.id}/messages`).send({ body: 'Reopen?' });
    expect(after.status).toBe(409);
    expect(after.body.error.code).toBe('TICKET_CLOSED');
    expect((await as(u).post(`/api/support-tickets/${t.id}/close`)).status).toBe(409);
  });

  it('limits open tickets per customer', async () => {
    const u = await createUser();
    for (let i = 0; i < 5; i++) await openTicket(u);
    const r = await as(u).post('/api/support-tickets').send({ subject: 'One more', category: 'other', body: 'x' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('TICKET_LIMIT_REACHED');
  });

  it('filters by status and rejects invalid filters', async () => {
    const u = await createUser();
    const a = await openTicket(u);
    await openTicket(u);
    await as(u).post(`/api/support-tickets/${a.id}/close`);
    const r = await as(u).get('/api/support-tickets?status=closed');
    expect(r.body.items.map((x: { id: string }) => x.id)).toEqual([a.id]);
    expect((await as(u).get('/api/support-tickets?status=deleted')).status).toBe(400);
    expect((await as(u).get('/api/support-tickets?customerId=x')).status).toBe(400);
  });
});

describe('support: staff console and internal notes', () => {
  it('customers cannot reach staff endpoints', async () => {
    const owner = await createUser();
    const t = await openTicket(owner);
    expect((await as(owner).get('/api/support-tickets/staff/queue')).status).toBe(403);
    expect((await as(owner).get(`/api/support-tickets/staff/${t.id}`)).status).toBe(403);
    expect((await as(owner).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'x', internal: true })).status).toBe(403);
  });

  it('internal notes are visible to staff and NEVER returned to the customer', async () => {
    const owner = await createUser();
    const agent = await createUser({ role: 'support' });
    const t = await openTicket(owner);

    const note = await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: SECRET_NOTE, internal: true });
    expect(note.status).toBe(201);
    expect(note.body.internal).toBe(true);
    const reply = await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'We are looking into it.' });
    expect(reply.status).toBe(201);

    const staffView = await as(agent).get(`/api/support-tickets/staff/${t.id}`);
    expect(staffView.body.messages.map((m: { internal: boolean }) => m.internal)).toEqual([false, true, false]);

    const custView = await as(owner).get(`/api/support-tickets/${t.id}`);
    expect(custView.status).toBe(200);
    expect(custView.body.messages).toHaveLength(2);
    expect(custView.body.messages.map((m: { author: string }) => m.author)).toEqual(['customer', 'staff']);
    const all = JSON.stringify(custView.body);
    expect(all).not.toContain('FR-2291');
    expect(all).not.toContain('internal');
    expect(all).not.toContain(agent.id);
    expect(custView.body.ticket).not.toHaveProperty('messageCount');

    const list = await as(owner).get('/api/support-tickets');
    expect(JSON.stringify(list.body)).not.toContain('FR-2291');

    // Customer reply response must not leak either.
    const cr = await as(owner).post(`/api/support-tickets/${t.id}/messages`).send({ body: 'Thanks' });
    expect(JSON.stringify(cr.body)).not.toContain('FR-2291');
  });

  it('internal notes do not change status; staff reply moves to awaiting_customer and notifies', async () => {
    const owner = await createUser();
    const agent = await createUser({ role: 'support' });
    const t = await openTicket(owner);
    await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'note', internal: true });
    expect((await as(owner).get(`/api/support-tickets/${t.id}`)).body.ticket.status).toBe('open');
    await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'reply' });
    expect((await as(owner).get(`/api/support-tickets/${t.id}`)).body.ticket.status).toBe('awaiting_customer');
    const notes = await query<{ channel: string; payload: Record<string, unknown> }>(
      `SELECT channel, payload FROM notification_outbox WHERE user_id = $1 AND template = 'support.reply' ORDER BY channel`,
      [owner.id],
    );
    expect(notes.map((n) => n.channel)).toEqual(['email', 'inapp']);
    expect(JSON.stringify(notes)).not.toContain('reply');
  });

  it('database rejects internal notes authored as customer and message edits', async () => {
    const owner = await createUser();
    const t = await openTicket(owner);
    await expect(
      query(
        `INSERT INTO support_ticket_messages (ticket_id, author_id, author_kind, internal, body) VALUES ($1, $2, 'customer', true, 'x')`,
        [t.id, owner.id],
      ),
    ).rejects.toThrow();
    await expect(query(`UPDATE support_ticket_messages SET body = 'edited' WHERE ticket_id = $1`, [t.id])).rejects.toThrow();
  });

  it('staff status machine: valid and invalid transitions', async () => {
    const owner = await createUser();
    const agent = await createUser({ role: 'support' });
    const t = await openTicket(owner);
    const set = (status: string) => as(agent).post(`/api/support-tickets/staff/${t.id}/status`).send({ status });
    expect((await set('awaiting_customer')).body.status).toBe('awaiting_customer');
    expect((await set('open')).status).toBe(409);
    expect((await set('closed')).body.status).toBe('closed');
    expect((await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'public' })).status).toBe(409);
    expect((await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'note', internal: true })).status).toBe(201);
    expect((await set('open')).body.status).toBe('open');
    expect((await set('bogus')).status).toBe(400);
  });

  it('staff cannot act on their own tickets', async () => {
    const agent = await createUser({ role: 'support' });
    const t = await openTicket(agent);
    expect((await as(agent).get(`/api/support-tickets/staff/${t.id}`)).status).toBe(403);
    expect((await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'x', internal: true })).status).toBe(403);
  });

  it('queue lists tickets, supports assignment filters, and staff views are audited', async () => {
    const owner = await createUser();
    const agent = await createUser({ role: 'support' });
    const agent2 = await createUser({ role: 'admin' });
    const t = await openTicket(owner, { category: 'kyc' });
    const a = await as(agent).post(`/api/support-tickets/staff/${t.id}/assign`);
    expect(a.body.assignedTo).toBe(agent.id);
    expect((await as(agent2).post(`/api/support-tickets/staff/${t.id}/assign`)).status).toBe(409);
    const mine = await as(agent).get('/api/support-tickets/staff/queue?assigned=me&category=kyc&limit=100');
    expect(mine.body.items.map((x: { id: string }) => x.id)).toContain(t.id);
    await as(agent).get(`/api/support-tickets/staff/${t.id}`);
    const row = await queryOne(
      `SELECT 1 FROM audit_log WHERE action = 'support.ticket.staff_viewed' AND actor_id = $1 AND target_id = $2`,
      [agent.id, t.id],
    );
    expect(row).toBeTruthy();
  });

  it('staff messages validate the internal flag type', async () => {
    const owner = await createUser();
    const agent = await createUser({ role: 'support' });
    const t = await openTicket(owner);
    expect((await as(agent).post(`/api/support-tickets/staff/${t.id}/messages`).send({ body: 'x', internal: 'yes' })).status).toBe(400);
  });
});
