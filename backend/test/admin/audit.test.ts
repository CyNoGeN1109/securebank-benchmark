import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { mk, staff } from './fixtures.js';
import { audit } from '../../src/core/audit.js';
import { getPool, queryOne } from '../../src/core/db.js';
import { computeAuditHash } from '../../src/core/audit.js';
import {
  GENESIS_HASH,
  computeRecordHash,
  startChain,
  verifyBatch,
  type ChainRecord,
} from '../../src/modules/admin/services/auditChain.js';
import { verifyAuditChainWith } from '../../src/modules/admin/services/auditVerify.service.js';

/** Build a synthetic, correctly chained list of records exactly the way core/audit.ts would. */
function syntheticChain(n: number, metadataOf: (i: number) => Record<string, unknown> = (i) => ({ i })): ChainRecord[] {
  const out: ChainRecord[] = [];
  let prev = GENESIS_HASH;
  for (let i = 0; i < n; i++) {
    const occurredAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const md = metadataOf(i);
    const hash = computeAuditHash(prev, {
      occurredAt, actorId: `actor-${i}`, actorRole: 'support', action: 'admin.x',
      targetType: 'user', targetId: `t${i}`, ip: '127.0.0.1', metadata: md,
    });
    out.push({
      seq: String(i + 1),
      occurredAt,
      actorId: `actor-${i}`,
      actorRole: 'support',
      action: 'admin.x',
      targetType: 'user',
      targetId: `t${i}`,
      ip: '127.0.0.1',
      metadata: JSON.parse(JSON.stringify(md)),
      prevHash: prev,
      hash,
    });
    prev = hash;
  }
  return out;
}

describe('audit chain: pure verification', () => {
  it('computeRecordHash matches core/audit canonicalisation', () => {
    const [r] = syntheticChain(1);
    expect(computeRecordHash(GENESIS_HASH, r!)).toBe(r!.hash);
  });

  it('verifies an intact synthetic chain', () => {
    const chain = syntheticChain(50);
    const p = verifyBatch(startChain(), chain);
    expect(p.failure).toBeNull();
    expect(p.checked).toBe(50);
    expect(p.expectedPrevHash).toBe(chain[49]!.hash);
  });

  it('detects a modified field', () => {
    const chain = syntheticChain(10);
    chain[4] = { ...chain[4]!, actorRole: 'admin' };
    const p = verifyBatch(startChain(), chain);
    expect(p.failure).toMatchObject({ seq: '5', reason: 'HASH_MISMATCH' });
    expect(p.checked).toBe(4);
  });

  it('detects modified metadata values', () => {
    const chain = syntheticChain(10, (i) => ({ amount: `${i}.00`, ok: true }));
    chain[2] = { ...chain[2]!, metadata: { amount: '9999.00', ok: true } };
    expect(verifyBatch(startChain(), chain).failure).toMatchObject({ seq: '3', reason: 'HASH_MISMATCH' });
  });

  it('detects a deleted record (broken linkage)', () => {
    const chain = syntheticChain(10);
    chain.splice(6, 1);
    expect(verifyBatch(startChain(), chain).failure).toMatchObject({ seq: '8', reason: 'PREV_HASH_MISMATCH' });
  });

  it('detects re-ordered records', () => {
    const chain = syntheticChain(5);
    [chain[1], chain[2]] = [chain[2]!, chain[1]!];
    expect(verifyBatch(startChain(), chain).failure?.reason).toBe('PREV_HASH_MISMATCH');
  });

  it('detects a fully re-hashed forged suffix only via the anchor, and a forged record via its successor', () => {
    const chain = syntheticChain(5);
    const forged = { ...chain[2]!, targetId: 'someone-else' };
    forged.hash = computeRecordHash(forged.prevHash, forged);
    chain[2] = forged;
    expect(verifyBatch(startChain(), chain).failure).toMatchObject({ seq: '4', reason: 'PREV_HASH_MISMATCH' });
  });

  it('detects a wrong genesis anchor', () => {
    const chain = syntheticChain(3);
    expect(verifyBatch(startChain('f'.repeat(64)), chain).failure).toMatchObject({ seq: '1', reason: 'PREV_HASH_MISMATCH' });
  });

  it('verifies regardless of the key order metadata is read back in (JSONB reorders keys)', () => {
    const chain = syntheticChain(3, (i) => ({ zeta: i, a: 'x', mid: { yy: 1, b: [{ q: 1, aa: 2 }] } }));
    for (const r of chain) {
      const md = r.metadata as Record<string, unknown>;
      r.metadata = { a: md.a, mid: { b: [{ aa: 2, q: 1 }], yy: 1 }, zeta: md.zeta };
    }
    expect(verifyBatch(startChain(), chain).failure).toBeNull();
  });

  it('never accepts changed metadata content', () => {
    const chain = syntheticChain(2, () => ({ b: 1, a: 2, c: 3 }));
    chain[1]!.metadata = { a: 2, b: 1, c: 4 };
    expect(verifyBatch(startChain(), chain).failure?.reason).toBe('HASH_MISMATCH');
  });
});

describe('audit chain: live database', () => {
  it('GET /api/admin/audit/verify reports a valid chain', async () => {
    const comp = await mk('compliance');
    // generate some fresh traffic, including events written by other code paths
    await audit({ action: 'test.event', metadata: { z: 1, a: 'two', nested: { y: true, b: null } } });
    await staff(comp).get('/api/admin/users?q=someone');
    const r = await staff(comp).get('/api/admin/audit/verify');
    expect(r.status).toBe(200);
    expect(r.body.valid).toBe(true);
    expect(r.body.failure).toBeNull();
    expect(r.body.checked).toBeGreaterThan(0);
    expect(r.body.anchoredAtGenesis).toBe(true);
    const ev = await queryOne<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE action = 'admin.audit.verify' AND actor_id = $1 ORDER BY seq DESC LIMIT 1`,
      [comp.id],
    );
    expect(ev!.metadata.valid).toBe(true);
  });

  it('supports incremental verification from a sequence number', async () => {
    const comp = await mk('compliance');
    const max = await queryOne<{ seq: string }>('SELECT max(seq)::text AS seq FROM audit_log');
    const r = await staff(comp).get(`/api/admin/audit/verify?fromSeq=${max!.seq}&maxRows=5`);
    expect(r.status).toBe(200);
    expect(r.body.valid).toBe(true);
    expect(r.body.anchoredAtGenesis).toBe(false);
    const part = await staff(comp).get('/api/admin/audit/verify?maxRows=1');
    expect(part.body.checked).toBe(1);
    expect(part.body.complete).toBe(false);
    expect(part.body.nextFromSeq).toBeTruthy();
    const next = await staff(comp).get(`/api/admin/audit/verify?fromSeq=${part.body.nextFromSeq}&maxRows=3`);
    expect(next.body.valid).toBe(true);
  });

  it('detects TAMPERING with a stored record (simulated in a rolled-back transaction)', async () => {
    const comp = await mk('compliance');
    await staff(comp).get('/api/admin/users?q=tamper-target');
    const victim = await queryOne<{ seq: string }>(
      `SELECT seq::text FROM audit_log WHERE action='admin.users.search' AND actor_id=$1 ORDER BY seq DESC LIMIT 1`,
      [comp.id],
    );
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update');
      await client.query(`UPDATE audit_log SET metadata = jsonb_set(metadata, '{query}', '"innocent"') WHERE seq = $1`, [victim!.seq]);
      const r = await verifyAuditChainWith(client, {});
      expect(r.valid).toBe(false);
      expect(r.failure).toMatchObject({ seq: victim!.seq, reason: 'HASH_MISMATCH' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('detects TAMPERING by deletion of a record', async () => {
    const comp = await mk('compliance');
    await audit({ action: 'test.to_delete', metadata: {} });
    await audit({ action: 'test.after_delete', metadata: {} });
    const victim = await queryOne<{ seq: string }>(`SELECT seq::text FROM audit_log WHERE action='test.to_delete' ORDER BY seq DESC LIMIT 1`);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_no_update');
      await client.query('DELETE FROM audit_log WHERE seq = $1', [victim!.seq]);
      const r = await verifyAuditChainWith(client, {});
      expect(r.valid).toBe(false);
      expect(r.failure?.reason).toBe('PREV_HASH_MISMATCH');
      expect(BigInt(r.failure!.seq)).toBeGreaterThan(BigInt(victim!.seq));
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    void comp;
  });

  it('the trigger keeps audit_log append-only', async () => {
    await expect(getPool().query(`UPDATE audit_log SET action='x' WHERE seq = (SELECT min(seq) FROM audit_log)`)).rejects.toThrow(/append-only/);
    await expect(getPool().query(`DELETE FROM audit_log WHERE seq = (SELECT min(seq) FROM audit_log)`)).rejects.toThrow(/append-only/);
  });

  it('verify requires audit:verify (support denied)', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get('/api/admin/audit/verify')).status).toBe(403);
  });

  it('rejects invalid verify parameters', async () => {
    const comp = await mk('compliance');
    expect((await staff(comp).get('/api/admin/audit/verify?fromSeq=0')).status).toBe(400);
    expect((await staff(comp).get('/api/admin/audit/verify?maxRows=999999999')).status).toBe(400);
    expect((await staff(comp).get('/api/admin/audit/verify?fromSeq=1;DROP')).status).toBe(400);
  });
});

describe('GET /api/admin/audit (query)', () => {
  it('compliance filters by actor, action, target and paginates by seq', async () => {
    const comp = await mk('compliance');
    const sup = await mk('support');
    const cust = await mk('customer');
    for (let i = 0; i < 3; i++) await staff(sup).get(`/api/admin/users/${cust.id}`);
    const seen: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const url: string = `/api/admin/audit?actorId=${sup.id}&action=admin.user.view&targetType=user&targetId=${cust.id}&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const r = await staff(comp).get(url);
      expect(r.status).toBe(200);
      for (const it of r.body.items) {
        expect(it.actorId).toBe(sup.id);
        expect(it.action).toBe('admin.user.view');
        seen.push(it.seq);
      }
      cursor = r.body.nextCursor;
    } while (cursor && ++guard < 5);
    expect(seen).toHaveLength(3);
    expect([...seen].sort((a, b) => Number(BigInt(b) - BigInt(a)))).toEqual(seen);
    const prefix = await staff(comp).get(`/api/admin/audit?actorId=${sup.id}&actionPrefix=admin.user`);
    expect(prefix.body.items.length).toBe(3);
  });

  it('actionPrefix treats LIKE wildcards literally', async () => {
    const comp = await mk('compliance');
    const r = await staff(comp).get('/api/admin/audit?actionPrefix=a_min');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(0);
  });

  it('support may only read audit of a named customer', async () => {
    const sup = await mk('support');
    const cust = await mk('customer');
    const other = await mk('customer');
    const adm = await mk('admin');
    await staff(sup).get(`/api/admin/users/${cust.id}`);
    await staff(sup).get(`/api/admin/users/${other.id}`);

    expect((await staff(sup).get('/api/admin/audit')).status).toBe(403);
    expect((await staff(sup).get(`/api/admin/audit?actorId=${adm.id}`)).status).toBe(403);
    expect((await staff(sup).get(`/api/admin/audit?userId=${adm.id}`)).status).toBe(403);
    expect((await staff(sup).get(`/api/admin/audit?userId=${crypto.randomUUID()}`)).status).toBe(403);

    const ok = await staff(sup).get(`/api/admin/audit?userId=${cust.id}`);
    expect(ok.status).toBe(200);
    expect(ok.body.items.length).toBeGreaterThan(0);
    for (const it of ok.body.items) {
      expect(it.actorId === cust.id || (it.targetType === 'user' && it.targetId === cust.id)).toBe(true);
    }
    // trying to widen the scope with other filters cannot escape the subject restriction
    const widened = await staff(sup).get(`/api/admin/audit?userId=${cust.id}&targetId=${other.id}`);
    expect(widened.body.items).toHaveLength(0);
  });

  it("support cannot read a demoted former staff member's back-office activity", async () => {
    const sup = await mk('support');
    const former = await mk('compliance');
    const victim = await mk('customer');
    // While compliance, `former` views another customer's record.
    expect((await staff(former).get(`/api/admin/users/${victim.id}`)).status).toBe(200);
    // Later demoted to customer, now acting as a customer.
    await audit({ actorId: former.id, actorRole: 'compliance', action: 'admin.user.view', targetType: 'user', targetId: victim.id });
    await getPool().query(`UPDATE users SET role = 'customer' WHERE id = $1`, [former.id]);
    await audit({ actorId: former.id, actorRole: 'customer', action: 'auth.login', targetType: 'user', targetId: former.id, ip: '203.0.113.77' });

    const r = await staff(sup).get(`/api/admin/audit?userId=${former.id}`);
    expect(r.status).toBe(200);
    expect(r.body.items.length).toBeGreaterThan(0);
    for (const it of r.body.items) {
      expect(it.actorRole === 'customer' || (it.targetType === 'user' && it.targetId === former.id)).toBe(true);
      expect(it.targetId).not.toBe(victim.id);
    }
    // Support sees customer IPs only at network granularity.
    const login = r.body.items.find((it: { action: string }) => it.action === 'auth.login');
    expect(login.ip).toBe('203.0.113.0');

    // Compliance (audit:read:all) still sees everything, unmasked.
    const comp = await mk('compliance');
    const all = await staff(comp).get(`/api/admin/audit?userId=${former.id}`);
    expect(all.body.items.some((it: { targetId: string }) => it.targetId === victim.id)).toBe(true);
    expect(all.body.items.find((it: { action: string }) => it.action === 'auth.login').ip).toBe('203.0.113.77');
  });

  it('the audit query itself is audited', async () => {
    const comp = await mk('compliance');
    await staff(comp).get('/api/admin/audit?action=admin.user.lock');
    const ev = await queryOne<{ metadata: { filters: Record<string, unknown>; scope: string } }>(
      `SELECT metadata FROM audit_log WHERE action='admin.audit.query' AND actor_id=$1 ORDER BY seq DESC LIMIT 1`,
      [comp.id],
    );
    expect(ev!.metadata.filters.action).toBe('admin.user.lock');
    expect(ev!.metadata.scope).toBe('all');
  });

  it('validates filters', async () => {
    const comp = await mk('compliance');
    expect((await staff(comp).get("/api/admin/audit?action=x'%20OR%201=1")).status).toBe(400);
    expect((await staff(comp).get('/api/admin/audit?actorId=nope')).status).toBe(400);
    expect((await staff(comp).get('/api/admin/audit?cursor=abc')).status).toBe(400);
    expect((await staff(comp).get('/api/admin/audit?limit=0')).status).toBe(400);
  });
});
