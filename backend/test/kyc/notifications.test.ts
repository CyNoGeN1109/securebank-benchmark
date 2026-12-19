import { afterEach, describe, expect, it, vi } from 'vitest';
import { anon, as, createUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { notify } from '../../src/core/notify.js';
import { logger } from '../../src/core/logger.js';
import { drainOutbox } from '../../src/modules/kyc/notifications/outboxJob.js';
import type { NotificationTransport, OutboundMessage, SendResult } from '../../src/modules/kyc/notifications/transport.js';
import { module as kycModule } from '../../src/modules/kyc/index.js';

async function inapp(userId: string, template: string, payload: Record<string, unknown> = {}): Promise<string> {
  await notify(userId, template, payload, 'inapp');
  const r = await queryOne<{ id: string }>(
    `SELECT id::text AS id FROM notification_outbox WHERE user_id = $1 AND channel = 'inapp' ORDER BY id DESC LIMIT 1`,
    [userId],
  );
  return r!.id;
}

class RecordingTransport implements NotificationTransport {
  readonly name = 'recording';
  sent: OutboundMessage[] = [];
  constructor(private readonly behavior: (m: OutboundMessage) => SendResult = () => ({ ok: true, providerMessageId: 'msg_1' })) {}
  async send(m: OutboundMessage): Promise<SendResult> {
    this.sent.push(m);
    return this.behavior(m);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('notifications: inbox', () => {
  it('requires authentication', async () => {
    expect((await anon().get('/api/notifications')).status).toBe(401);
  });

  it('lists only the caller in-app notifications, newest first, with unread count', async () => {
    const u = await createUser();
    const other = await createUser();
    await inapp(u.id, 'a.one');
    await inapp(u.id, 'a.two');
    await inapp(other.id, 'b.secret');
    await notify(u.id, 'auth.password_reset', { token: 'super-secret-reset-token' }, 'email');
    const r = await as(u).get('/api/notifications');
    expect(r.status).toBe(200);
    expect(r.body.items.map((n: { template: string }) => n.template)).toEqual(['a.two', 'a.one']);
    expect(r.body.unreadCount).toBe(2);
    expect(JSON.stringify(r.body)).not.toContain('super-secret-reset-token');
    expect(JSON.stringify(r.body)).not.toContain('b.secret');
  });

  it('strips secret-looking and non-scalar payload fields', async () => {
    const u = await createUser();
    await inapp(u.id, 'x.test', {
      reference: 'SB-ABCDEFGH',
      amount: '12.50',
      token: 't0k3n',
      otpCode: '123456',
      accountNumber: '123456789012',
      nested: { a: 1 },
      list: [1, 2],
      ['__proto__']: 'polluted',
    });
    const r = await as(u).get('/api/notifications');
    expect(r.body.items[0].data).toEqual({ reference: 'SB-ABCDEFGH', amount: '12.50' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('filters unread and paginates with a keyset cursor', async () => {
    const u = await createUser();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await inapp(u.id, `t.${i}`));
    await as(u).post(`/api/notifications/${ids[0]}/read`);
    const unread = await as(u).get('/api/notifications?unread=true');
    expect(unread.body.items).toHaveLength(4);
    const p1 = await as(u).get('/api/notifications?limit=3');
    expect(p1.body.items).toHaveLength(3);
    const p2 = await as(u).get(`/api/notifications?limit=3&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(2);
    expect(p2.body.nextCursor).toBeNull();
  });

  it('validates query parameters strictly', async () => {
    const u = await createUser();
    expect((await as(u).get('/api/notifications?unread=1')).status).toBe(400);
    expect((await as(u).get('/api/notifications?cursor=1%20OR%201=1')).status).toBe(400);
    expect((await as(u).get('/api/notifications?limit=1000')).status).toBe(400);
    expect((await as(u).get('/api/notifications?userId=x')).status).toBe(400);
  });

  it('marks one read (idempotent) and reports unread count', async () => {
    const u = await createUser();
    const id = await inapp(u.id, 'x.read');
    const r1 = await as(u).post(`/api/notifications/${id}/read`);
    expect(r1.status).toBe(200);
    expect(r1.body.read).toBe(true);
    const r2 = await as(u).post(`/api/notifications/${id}/read`);
    expect(r2.body.readAt).toBe(r1.body.readAt);
    expect((await as(u).get('/api/notifications/unread-count')).body).toEqual({ unreadCount: 0 });
  });

  it('IDOR: cannot mark another user notification read (404, unchanged)', async () => {
    const owner = await createUser();
    const attacker = await createUser();
    const id = await inapp(owner.id, 'x.private');
    const r = await as(attacker).post(`/api/notifications/${id}/read`);
    expect(r.status).toBe(404);
    const row = await queryOne('SELECT read_at FROM notification_outbox WHERE id = $1', [id]);
    expect(row!.read_at).toBeNull();
  });

  it('cannot mark email/sms outbox rows via the inbox', async () => {
    const u = await createUser();
    await notify(u.id, 'x.email', {}, 'email');
    const row = await queryOne<{ id: string }>(`SELECT id::text AS id FROM notification_outbox WHERE user_id = $1 AND channel = 'email'`, [u.id]);
    expect((await as(u).post(`/api/notifications/${row!.id}/read`)).status).toBe(404);
  });

  it('rejects malformed ids', async () => {
    const u = await createUser();
    expect((await as(u).post('/api/notifications/abc/read')).status).toBe(400);
    expect((await as(u).post('/api/notifications/-1/read')).status).toBe(400);
    expect((await as(u).post('/api/notifications/99999999999999999999/read')).status).toBe(400);
  });

  it('read-all affects only the caller', async () => {
    const u = await createUser();
    const other = await createUser();
    await inapp(u.id, 'a');
    await inapp(u.id, 'b');
    const otherId = await inapp(other.id, 'c');
    const r = await as(u).post('/api/notifications/read-all');
    expect(r.body).toEqual({ updated: 2 });
    const row = await queryOne('SELECT read_at FROM notification_outbox WHERE id = $1', [otherId]);
    expect(row!.read_at).toBeNull();
  });

  it('state changes require CSRF', async () => {
    const u = await createUser();
    const r = await anon().post('/api/notifications/read-all').set('Cookie', u.cookie).set('Origin', 'http://localhost:5173');
    expect(r.status).toBe(403);
  });
});

describe('notifications: outbox drain job', () => {
  it('is registered as a module job', () => {
    expect(kycModule.jobs?.map((j) => j.name)).toContain('kyc.notification-outbox-drain');
  });

  it('sends email rows to the account email (not a payload address) and marks them sent', async () => {
    const u = await createUser();
    await notify(u.id, 'kyc.approved', { to: 'attacker@evil.example', email: 'attacker@evil.example' }, 'email');
    const t = new RecordingTransport();
    // Other suites may leave pending rows; drain the whole backlog (FIFO, bounded batches).
    for (let i = 0; i < 100 && (await drainOutbox(t)).claimed > 0; i++);
    const mine = t.sent.filter((m) => m.to === u.email);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.subject).toBe('Your identity has been verified');
    expect(t.sent.some((m) => m.to.includes('evil.example'))).toBe(false);
    const row = await queryOne(`SELECT sent_at, attempts FROM notification_outbox WHERE user_id = $1 AND channel = 'email'`, [u.id]);
    expect(row!.sent_at).not.toBeNull();
    expect(row!.attempts).toBe(1);
    const d = await queryOne(`SELECT outcome, provider FROM notification_deliveries d JOIN notification_outbox o ON o.id = d.outbox_id WHERE o.user_id = $1`, [u.id]);
    expect(d).toEqual({ outcome: 'sent', provider: 'recording' });
  });

  it('never sends inapp rows and does not send twice', async () => {
    const u = await createUser();
    await notify(u.id, 'x.inapp', {}, 'inapp');
    await notify(u.id, 'x.mail', {}, 'email');
    const t = new RecordingTransport();
    await drainOutbox(t);
    await drainOutbox(t);
    expect(t.sent.filter((m) => m.to === u.email)).toHaveLength(1);
    const inappRow = await queryOne(`SELECT sent_at FROM notification_outbox WHERE user_id = $1 AND channel = 'inapp'`, [u.id]);
    expect(inappRow!.sent_at).toBeNull();
  });

  it('marks SMS to users without a phone as a permanent failure', async () => {
    const u = await createUser();
    await notify(u.id, 'x.sms', {}, 'sms');
    await drainOutbox(new RecordingTransport());
    const row = await queryOne<{ attempts: number; sent_at: Date | null }>(
      `SELECT attempts, sent_at FROM notification_outbox WHERE user_id = $1 AND channel = 'sms'`,
      [u.id],
    );
    expect(row!.sent_at).toBeNull();
    expect(row!.attempts).toBeGreaterThanOrEqual(5);
  });

  it('suppresses delivery to closed accounts', async () => {
    const u = await createUser();
    await notify(u.id, 'x.mail', {}, 'email');
    await query(`UPDATE users SET status = 'closed' WHERE id = $1`, [u.id]);
    const t = new RecordingTransport();
    await drainOutbox(t);
    expect(t.sent.some((m) => m.to === u.email)).toBe(false);
    const d = await queryOne(`SELECT outcome FROM notification_deliveries d JOIN notification_outbox o ON o.id = d.outbox_id WHERE o.user_id = $1`, [u.id]);
    expect(d!.outcome).toBe('suppressed');
  });

  it('retries transient failures with backoff', async () => {
    const u = await createUser();
    await notify(u.id, 'x.mail', {}, 'email');
    const failing = new RecordingTransport((m) => (m.to === u.email ? { ok: false, retryable: true, errorCode: 'UPSTREAM_TIMEOUT' } : { ok: true, providerMessageId: 'x' }));
    await drainOutbox(failing);
    await drainOutbox(failing); // still in backoff window, not re-attempted
    expect(failing.sent.filter((m) => m.to === u.email)).toHaveLength(1);
    const row = await queryOne(`SELECT attempts, sent_at FROM notification_outbox WHERE user_id = $1 AND channel = 'email'`, [u.id]);
    expect(row).toEqual({ attempts: 1, sent_at: null });
  });

  it('treats a throwing transport as transient and logs no payload', async () => {
    const u = await createUser();
    await notify(u.id, 'auth.password_reset', { token: 'very-secret-token-value' }, 'email');
    const spy = vi.spyOn(logger, 'info');
    const errSpy = vi.spyOn(logger, 'error');
    const throwing: NotificationTransport = {
      name: 'throwing',
      send: async (m) => {
        throw new Error(`boom ${m.text}`);
      },
    };
    await drainOutbox(throwing);
    const logged = JSON.stringify([...spy.mock.calls, ...errSpy.mock.calls]);
    expect(logged).not.toContain('very-secret-token-value');
    expect(logged).not.toContain(u.email);
    expect(logged).toContain('auth.password_reset');
  });

  it('renders unknown templates generically without payload content', async () => {
    const u = await createUser();
    await notify(u.id, 'some.unknown', { headline: 'Click http://evil.example now' }, 'email');
    const t = new RecordingTransport();
    await drainOutbox(t);
    const m = t.sent.find((x) => x.to === u.email)!;
    expect(m.subject).toBe('You have a new message from SecureBank');
    expect(m.text).not.toContain('evil.example');
  });
});
