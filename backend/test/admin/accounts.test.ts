import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { createFundedAccount, lastAudit, mk, notificationsFor, staff } from './fixtures.js';
import { query, queryOne, withTransaction } from '../../src/core/db.js';
import { post, systemAccountId } from '../../src/core/ledger.js';

const statusOf = async (id: string) =>
  (await queryOne<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [id]))!.status;

describe('GET /api/admin/accounts/:id', () => {
  it('support sees masked account detail, entries and history; read is audited', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    const acct = await createFundedAccount(c.id, 5_000n);
    const r = await staff(sup).get(`/api/admin/accounts/${acct}`);
    expect(r.status).toBe(200);
    expect(r.body.account.balance).toBe('50.00');
    expect(r.body.account.ownerId).toBe(c.id);
    expect(r.body.account.accountNumberMasked).toMatch(/^\*{8}\d{4}$/);
    expect(r.body.account).not.toHaveProperty('accountNumber');
    expect(r.body.recentEntries).toHaveLength(1);
    expect(r.body.recentEntries[0].amount).toBe('50.00');
    expect((await lastAudit('admin.account.view', acct))!.actor_id).toBe(sup.id);
  });

  it('internal bank accounts are hidden from support', async () => {
    const sup = await mk('support');
    const clearing = await queryOne<{ id: string }>(`SELECT id FROM accounts WHERE system_code = 'CLEARING_USD'`);
    expect((await staff(sup).get(`/api/admin/accounts/${clearing!.id}`)).status).toBe(404);
    const comp = await mk('compliance');
    expect((await staff(comp).get(`/api/admin/accounts/${clearing!.id}`)).status).toBe(200);
  });

  it('404 on unknown accounts', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get(`/api/admin/accounts/${crypto.randomUUID()}`)).status).toBe(404);
  });
});

describe('freeze / unfreeze', () => {
  it('compliance freezes: debits blocked, credits allowed, owner notified, history + audit written', async () => {
    const comp = await mk('compliance');
    const c = await mk('customer');
    const acct = await createFundedAccount(c.id, 10_000n);
    const r = await staff(comp).post(`/api/admin/accounts/${acct}/freeze`).send({});
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('frozen');
    expect(await statusOf(acct)).toBe('frozen');
    expect(await notificationsFor(c.id, 'account_frozen')).toBe(1);
    expect((await lastAudit('admin.account.freeze', acct))!.actor_id).toBe(comp.id);
    const hist = await queryOne<{ action: string; reason: string }>(
      'SELECT action, reason FROM admin_account_status_events WHERE account_id = $1 ORDER BY id DESC LIMIT 1',
      [acct],
    );
    expect(hist!.action).toBe('freeze');
    expect(hist!.reason).toMatch(/Ticket/);

    // ledger enforces the freeze for debits
    await expect(
      withTransaction(async (cl) =>
        post(cl, {
          kind: 'test',
          description: 'debit attempt',
          legs: [
            { accountId: acct, amountMinor: -100n },
            { accountId: await systemAccountId(cl, 'CLEARING_USD'), amountMinor: 100n },
          ],
        }),
      ),
    ).rejects.toMatchObject({ code: 'ACCOUNT_FROZEN' });

    const detail = await staff(comp).get(`/api/admin/accounts/${acct}`);
    expect(detail.body.statusHistory[0].action).toBe('freeze');

    const u = await staff(comp).post(`/api/admin/accounts/${acct}/unfreeze`).send({});
    expect(u.status).toBe(200);
    expect(await statusOf(acct)).toBe('active');
    expect(await notificationsFor(c.id, 'account_unfrozen')).toBe(1);
  });

  it('rejects repeated transitions and closed accounts', async () => {
    const comp = await mk('compliance');
    const c = await mk('customer');
    const acct = await createFundedAccount(c.id, 0n);
    expect((await staff(comp).post(`/api/admin/accounts/${acct}/unfreeze`).send({})).status).toBe(409);
    expect((await staff(comp).post(`/api/admin/accounts/${acct}/freeze`).send({})).status).toBe(200);
    expect((await staff(comp).post(`/api/admin/accounts/${acct}/freeze`).send({})).status).toBe(409);
    const closed = await createFundedAccount(c.id, 0n);
    await query(`UPDATE accounts SET status = 'closed', closed_at = now() WHERE id = $1`, [closed]);
    expect((await staff(comp).post(`/api/admin/accounts/${closed}/freeze`).send({})).status).toBe(422);
  });

  it('support cannot freeze', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    const acct = await createFundedAccount(c.id, 0n);
    expect((await staff(sup).post(`/api/admin/accounts/${acct}/freeze`).send({})).status).toBe(403);
    expect(await statusOf(acct)).toBe('active');
  });

  it('cannot freeze own account or accounts of equal/higher staff', async () => {
    const comp = await mk('compliance');
    const own = await createFundedAccount(comp.id, 0n);
    expect((await staff(comp).post(`/api/admin/accounts/${own}/freeze`).send({})).status).toBe(403);
    const peer = await mk('compliance');
    const peerAcct = await createFundedAccount(peer.id, 0n);
    expect((await staff(comp).post(`/api/admin/accounts/${peerAcct}/freeze`).send({})).status).toBe(403);
    const adm = await mk('admin');
    const admAcct = await createFundedAccount(adm.id, 0n);
    expect((await staff(comp).post(`/api/admin/accounts/${admAcct}/freeze`).send({})).status).toBe(403);
    // ... but a support member's account is within reach
    const sup = await mk('support');
    const supAcct = await createFundedAccount(sup.id, 0n);
    expect((await staff(comp).post(`/api/admin/accounts/${supAcct}/freeze`).send({})).status).toBe(200);
  });

  it('internal accounts cannot be frozen', async () => {
    const adm = await mk('admin');
    const clearing = await queryOne<{ id: string }>(`SELECT id FROM accounts WHERE system_code = 'CLEARING_EUR'`);
    expect((await staff(adm).post(`/api/admin/accounts/${clearing!.id}/freeze`).send({})).status).toBe(404);
    expect(await statusOf(clearing!.id)).toBe('active');
  });

  it('status history is append-only', async () => {
    const comp = await mk('compliance');
    const c = await mk('customer');
    const acct = await createFundedAccount(c.id, 0n);
    await staff(comp).post(`/api/admin/accounts/${acct}/freeze`).send({});
    await expect(query('UPDATE admin_account_status_events SET reason = $2 WHERE account_id = $1', [acct, 'x'.repeat(20)])).rejects.toThrow(/append-only/);
    await expect(query('DELETE FROM admin_account_status_events WHERE account_id = $1', [acct])).rejects.toThrow(/append-only/);
  });

  it('concurrent freezes: exactly one succeeds', async () => {
    const a = await mk('compliance');
    const b = await mk('admin');
    const c = await mk('customer');
    const acct = await createFundedAccount(c.id, 0n);
    const res = await Promise.all([
      staff(a).post(`/api/admin/accounts/${acct}/freeze`).send({}),
      staff(b).post(`/api/admin/accounts/${acct}/freeze`).send({}),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    const n = await queryOne<{ n: string }>('SELECT count(*)::text AS n FROM admin_account_status_events WHERE account_id = $1', [acct]);
    expect(n!.n).toBe('1');
  });
});
