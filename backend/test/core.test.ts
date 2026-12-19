import { describe, expect, it } from 'vitest';
import { anon, as, createUser, createFundedAccount } from './helpers.js';
import { parseAmount, formatMinor } from '../src/core/money.js';
import { encryptField, decryptField } from '../src/core/crypto.js';
import { queryOne } from '../src/core/db.js';

describe('core', () => {
  it('health', async () => {
    const r = await anon().get('/healthz');
    expect(r.status).toBe(200);
  });
  it('money parsing', () => {
    expect(parseAmount('10.5')).toBe(1050n);
    expect(() => parseAmount('-1')).toThrow();
    expect(() => parseAmount('1e3')).toThrow();
    expect(() => parseAmount('0.001')).toThrow();
    expect(() => parseAmount('0')).toThrow();
    expect(formatMinor(-5n)).toBe('-0.05');
  });
  it('field encryption binds AAD', () => {
    const c = encryptField('secret', 'a');
    expect(decryptField(c, 'a')).toBe('secret');
    expect(() => decryptField(c, 'b')).toThrow();
  });
  it('rejects state change without csrf', async () => {
    const u = await createUser();
    const r = await anon().post('/api/does-not-exist').set('Cookie', u.cookie).set('Origin', 'http://localhost:5173');
    expect(r.status).toBe(403);
  });
  it('rejects cross origin', async () => {
    const u = await createUser();
    const r = await as(u).post('/api/x').set('Origin', 'https://evil.example');
    expect(r.status).toBe(403);
  });
  it('ledger funding helper balances', async () => {
    const u = await createUser();
    const id = await createFundedAccount(u.id, 5000n);
    const a = await queryOne<{ balance_minor: string }>('SELECT balance_minor FROM accounts WHERE id=$1', [id]);
    expect(a!.balance_minor).toBe('5000');
  });
});

describe('audit chain under concurrency', () => {
  it('stays linear with parallel serializable writers', async () => {
    const { audit } = await import('../src/core/audit.js');
    const { withTransaction, query } = await import('../src/core/db.js');
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => withTransaction((c) => audit({ action: `test.concurrent.${i}` }, c))),
    );
    const rows = await query<{ prev_hash: string; hash: string }>('SELECT prev_hash, hash FROM audit_log ORDER BY seq');
    for (let i = 1; i < rows.length; i++) expect(rows[i]!.prev_hash).toBe(rows[i - 1]!.hash);
  });
});

describe('core hardening', () => {
  it('blocks TRUNCATE of the audit log and ledger', async () => {
    const { query } = await import('../src/core/db.js');
    for (const t of ['audit_log', 'ledger_entries', 'ledger_transactions', 'audit_chain_head']) {
      await expect(query(`TRUNCATE ${t} CASCADE`)).rejects.toThrow();
    }
    await expect(query('DELETE FROM audit_chain_head')).rejects.toThrow();
  });

  it('requireStepUp rejects requests without an MFA-verified session on its own', async () => {
    const { requireStepUp } = await import('../src/core/auth.js');
    const run = (auth: unknown) =>
      new Promise<unknown>((resolve) => requireStepUp({ auth } as never, {} as never, resolve as never));
    expect(((await run(undefined)) as { status: number }).status).toBe(401);
    expect(((await run({ mfaVerified: false, stepUpUntil: new Date(Date.now() + 60_000) })) as { status: number }).status).toBe(401);
    expect(await run({ mfaVerified: true, stepUpUntil: new Date(Date.now() + 60_000) })).toBeUndefined();
  });

  it('clears session cookies with matching attributes', async () => {
    const { clearSessionCookies } = await import('../src/core/session.js');
    const calls: Array<[string, Record<string, unknown>]> = [];
    clearSessionCookies({ clearCookie: (n: string, o: Record<string, unknown>) => calls.push([n, o]) } as never);
    expect(calls).toHaveLength(2);
    for (const [, o] of calls) expect(o).toMatchObject({ path: '/', sameSite: 'strict' });
    expect(calls[0]![1].httpOnly).toBe(true);
  });
});

describe('audit ip normalization', () => {
  it('hashes the ip as inet stores it and drops invalid ips', async () => {
    const { audit, computeAuditHash } = await import('../src/core/audit.js');
    const { queryOne } = await import('../src/core/db.js');
    await audit({ action: 'test.ip.v6', ip: '2001:DB8:0::1', metadata: { b: 1, a: 2 } });
    const r = await queryOne(`SELECT occurred_at, actor_id, actor_role, action, target_type, target_id, host(ip) AS ip,
      metadata, prev_hash, hash FROM audit_log WHERE action = 'test.ip.v6' ORDER BY seq DESC LIMIT 1`);
    expect(r.ip).toBe('2001:db8::1');
    expect(computeAuditHash(r.prev_hash, {
      occurredAt: new Date(r.occurred_at).toISOString(), actorId: r.actor_id, actorRole: r.actor_role,
      action: r.action, targetType: r.target_type, targetId: r.target_id, ip: r.ip, metadata: r.metadata,
    })).toBe(r.hash);
    await audit({ action: 'test.ip.bad', ip: 'not-an-ip' });
    const b = await queryOne(`SELECT ip FROM audit_log WHERE action = 'test.ip.bad' ORDER BY seq DESC LIMIT 1`);
    expect(b.ip).toBeNull();
  });
});
