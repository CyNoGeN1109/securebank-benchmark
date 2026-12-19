import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { balanceOf, createFundedAccount, idemKey, lastAudit, mk, notificationsFor, staff, type TestUser } from './fixtures.js';
import { query, queryOne } from '../../src/core/db.js';
import { expireOverdueAdjustments } from '../../src/modules/admin/services/adjustments.service.js';

const create = (maker: TestUser, body: Record<string, unknown>, key = idemKey()) =>
  staff(maker).post('/api/admin/adjustments').set('Idempotency-Key', key).send(body);

const approve = (checker: TestUser, id: string, key = idemKey()) =>
  staff(checker).post(`/api/admin/approvals/${id}/approve`).set('Idempotency-Key', key).send({});

const REASON = 'Refund of duplicated monthly fee';

async function setup(funds = 10_000n, currency = 'USD') {
  const maker = await mk('support');
  const checker = await mk('compliance');
  const cust = await mk('customer');
  const acct = await createFundedAccount(cust.id, funds, currency);
  return { maker, checker, cust, acct };
}

async function clearingBalance(currency = 'USD') {
  const r = await queryOne<{ balance_minor: string }>(`SELECT balance_minor FROM accounts WHERE system_code = $1`, [`CLEARING_${currency}`]);
  return BigInt(r!.balance_minor);
}

describe('maker: POST /api/admin/adjustments', () => {
  it('creates a pending request without moving money', async () => {
    const { maker, acct } = await setup();
    const r = await create(maker, { accountId: acct, amount: '25.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('pending');
    expect(r.body.amount).toBe('25.00');
    expect(r.body.requiredApprovals).toBe(1);
    expect(r.body.makerId).toBe(maker.id);
    expect(Date.parse(r.body.expiresAt) - Date.parse(r.body.createdAt)).toBe(24 * 3600 * 1000);
    expect(await balanceOf(acct)).toBe(10_000n);
    expect((await lastAudit('admin.adjustment.create', r.body.id))!.actor_id).toBe(maker.id);
  });

  it('requires an Idempotency-Key and replays identical requests', async () => {
    const { maker, acct } = await setup();
    const body = { accountId: acct, amount: '5.00', currency: 'USD', direction: 'credit', reason: REASON };
    const noKey = await staff(maker).post('/api/admin/adjustments').send(body);
    expect(noKey.status).toBe(400);
    const key = idemKey();
    const a = await create(maker, body, key);
    const b = await create(maker, body, key);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body.id).toBe(a.body.id);
    const c = await create(maker, { ...body, amount: '6.00' }, key);
    expect(c.status).toBe(409);
    const n = await queryOne<{ n: string }>('SELECT count(*)::text AS n FROM admin_adjustment_requests WHERE account_id=$1', [acct]);
    expect(n!.n).toBe('1');
  });

  it('flags large amounts for dual approval', async () => {
    const { maker, acct } = await setup();
    const r = await create(maker, { accountId: acct, amount: '10000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(r.body.requiredApprovals).toBe(2);
    const other = await setup();
    const s = await create(other.maker, { accountId: other.acct, amount: '9999.99', currency: 'USD', direction: 'credit', reason: REASON });
    expect(s.body.requiredApprovals).toBe(1);
  });

  it('validates input', async () => {
    const { maker, acct } = await setup();
    const base = { accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON };
    for (const bad of [
      { ...base, amount: '0' },
      { ...base, amount: '-5.00' },
      { ...base, amount: '1.001' },
      { ...base, amount: 100 },
      { ...base, amount: '10000000.01' },
      { ...base, direction: 'transfer' },
      { ...base, reason: 'too short' },
      { ...base, reason: 'x'.repeat(501) },
      { ...base, accountId: 'not-a-uuid' },
      { ...base, makerId: crypto.randomUUID() },
      { ...base, status: 'executed' },
    ]) {
      expect((await create(maker, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('enforces currency, account state and existence', async () => {
    const { maker, acct, cust } = await setup();
    expect((await create(maker, { accountId: acct, amount: '1.00', currency: 'EUR', direction: 'credit', reason: REASON })).status).toBe(422);
    expect((await create(maker, { accountId: crypto.randomUUID(), amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON })).status).toBe(404);
    const clearing = await queryOne<{ id: string }>(`SELECT id FROM accounts WHERE system_code='CLEARING_USD'`);
    expect((await create(maker, { accountId: clearing!.id, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON })).status).toBe(404);
    const frozen = await createFundedAccount(cust.id, 100n);
    await query(`UPDATE accounts SET status='frozen' WHERE id=$1`, [frozen]);
    expect((await create(maker, { accountId: frozen, amount: '1.00', currency: 'USD', direction: 'debit', reason: REASON })).status).toBe(422);
    expect((await create(maker, { accountId: frozen, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON })).status).toBe(201);
  });

  it('staff cannot file adjustments on their own accounts or on higher staff', async () => {
    const maker = await mk('support');
    const own = await createFundedAccount(maker.id, 0n);
    expect((await create(maker, { accountId: own, amount: '500.00', currency: 'USD', direction: 'credit', reason: REASON })).status).toBe(403);
    const adm = await mk('admin');
    const admAcct = await createFundedAccount(adm.id, 0n);
    expect((await create(maker, { accountId: admAcct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON })).status).toBe(403);
  });
});

describe('checker: approve', () => {
  it('credit: executes once via the ledger against CLEARING, notifies, audits', async () => {
    const { maker, checker, cust, acct } = await setup(1_000n);
    const before = await clearingBalance();
    const r = await create(maker, { accountId: acct, amount: '12.34', currency: 'USD', direction: 'credit', reason: REASON });
    const a = await approve(checker, r.body.id);
    expect(a.status).toBe(200);
    expect(a.body.status).toBe('executed');
    expect(a.body.approverIds).toEqual([checker.id]);
    expect(a.body.decidedBy).toBe(checker.id);
    expect(await balanceOf(acct)).toBe(2_234n);
    expect(await clearingBalance()).toBe(before - 1_234n);
    const tx = await queryOne<{ kind: string; reference_type: string; reference_id: string; created_by: string }>(
      'SELECT kind, reference_type, reference_id, created_by FROM ledger_transactions WHERE id = $1',
      [a.body.ledgerTransactionId],
    );
    expect(tx).toMatchObject({ kind: 'adjustment', reference_type: 'admin_adjustment', reference_id: r.body.id, created_by: checker.id });
    expect(await notificationsFor(cust.id, 'account_adjusted')).toBe(1);
    const ev = await lastAudit('admin.adjustment.execute', r.body.id);
    expect(ev!.actor_id).toBe(checker.id);
    expect(ev!.metadata.makerId).toBe(maker.id);
  });

  it('debit: respects available funds', async () => {
    const { maker, checker, acct } = await setup(1_000n);
    const tooMuch = await create(maker, { accountId: acct, amount: '10.01', currency: 'USD', direction: 'debit', reason: REASON });
    const f = await approve(checker, tooMuch.body.id);
    expect(f.status).toBe(422);
    expect(f.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOf(acct)).toBe(1_000n);
    // the failed attempt left no approval behind and the request is still pending
    const still = await staff(checker).get(`/api/admin/approvals/${tooMuch.body.id}`);
    expect(still.body.status).toBe('pending');
    expect(still.body.approvals).toBe(0);

    const ok = await create(maker, { accountId: acct, amount: '10.00', currency: 'USD', direction: 'debit', reason: REASON });
    expect((await approve(checker, ok.body.id)).body.status).toBe('executed');
    expect(await balanceOf(acct)).toBe(0n);
  });

  it('debit on an account frozen after filing is refused at execution', async () => {
    const { maker, checker, acct } = await setup(1_000n);
    const r = await create(maker, { accountId: acct, amount: '1.00', currency: 'USD', direction: 'debit', reason: REASON });
    await query(`UPDATE accounts SET status='frozen' WHERE id=$1`, [acct]);
    const a = await approve(checker, r.body.id);
    expect(a.status).toBe(422);
    expect(a.body.error.code).toBe('ACCOUNT_FROZEN');
    expect(await balanceOf(acct)).toBe(1_000n);
  });

  it('SELF-APPROVAL: the maker can never approve their own request', async () => {
    const maker = await mk('compliance');
    const cust = await mk('customer');
    const acct = await createFundedAccount(cust.id, 0n);
    const r = await create(maker, { accountId: acct, amount: '99.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(r.status).toBe(201);
    const a = await approve(maker, r.body.id);
    expect(a.status).toBe(403);
    expect(await balanceOf(acct)).toBe(0n);
    const rej = await staff(maker).post(`/api/admin/approvals/${r.body.id}/reject`).send({ note: 'self decide' });
    expect(rej.status).toBe(403);
  });

  it('SELF-APPROVAL is also refused by the database trigger', async () => {
    const maker = await mk('compliance');
    const cust = await mk('customer');
    const acct = await createFundedAccount(cust.id, 0n);
    const r = await create(maker, { accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON });
    await expect(
      query(`INSERT INTO admin_adjustment_approvals (request_id, approver_id, approver_role) VALUES ($1,$2,'compliance')`, [r.body.id, maker.id]),
    ).rejects.toThrow(/maker cannot approve/);
  });

  it('support cannot approve (lacks permission)', async () => {
    const { maker, acct } = await setup();
    const r = await create(maker, { accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON });
    const otherSupport = await mk('support');
    expect((await approve(otherSupport, r.body.id)).status).toBe(403);
    expect((await staff(otherSupport).post(`/api/admin/approvals/${r.body.id}/reject`).send({ note: 'nope' })).status).toBe(403);
  });

  it('checker cannot approve adjustments to their own account', async () => {
    const maker = await mk('support');
    const checker = await mk('compliance');
    // maker can't target compliance-owned accounts anyway, so file via an admin maker
    const adminMaker = await mk('admin');
    const acct = await createFundedAccount(checker.id, 0n);
    const r = await create(adminMaker, { accountId: acct, amount: '50.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(r.status).toBe(201);
    expect((await approve(checker, r.body.id)).status).toBe(403);
    expect(await balanceOf(acct)).toBe(0n);
    void maker;
  });

  it('DOUBLE APPROVAL RACE: concurrent approvals execute exactly once', async () => {
    const { maker, acct } = await setup(0n);
    const c1 = await mk('compliance');
    const c2 = await mk('compliance');
    const c3 = await mk('admin');
    const r = await create(maker, { accountId: acct, amount: '100.00', currency: 'USD', direction: 'credit', reason: REASON });
    const results = await Promise.all([approve(c1, r.body.id), approve(c2, r.body.id), approve(c3, r.body.id)]);
    const ok = results.filter((x) => x.status === 200);
    expect(ok).toHaveLength(1);
    for (const x of results.filter((y) => y.status !== 200)) expect(x.status).toBe(409);
    expect(await balanceOf(acct)).toBe(10_000n);
    const txs = await queryOne<{ n: string }>(
      `SELECT count(*)::text AS n FROM ledger_transactions WHERE reference_type='admin_adjustment' AND reference_id=$1`,
      [r.body.id],
    );
    expect(txs!.n).toBe('1');
  });

  it('same checker racing themselves with different idempotency keys executes once', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '7.00', currency: 'USD', direction: 'credit', reason: REASON });
    const results = await Promise.all([approve(checker, r.body.id), approve(checker, r.body.id), approve(checker, r.body.id)]);
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
    expect(await balanceOf(acct)).toBe(700n);
  });

  it('approve is idempotent per key: replay returns the stored response and does not post again', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '3.00', currency: 'USD', direction: 'credit', reason: REASON });
    const key = idemKey();
    const a = await approve(checker, r.body.id, key);
    const b = await approve(checker, r.body.id, key);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(await balanceOf(acct)).toBe(300n);
    expect((await approve(checker, r.body.id)).status).toBe(409);
  });

  it('approve requires an Idempotency-Key', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '3.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect((await staff(checker).post(`/api/admin/approvals/${r.body.id}/approve`).send({})).status).toBe(400);
  });

  it('EXPIRED requests cannot be approved, rejected or cancelled', async () => {
    const { maker, checker, acct } = await setup(0n);
    const row = await queryOne<{ id: string }>(
      `INSERT INTO admin_adjustment_requests
         (account_id, currency, amount_minor, direction, reason, required_approvals, maker_id, maker_role, created_at, expires_at)
       VALUES ($1, 'USD', 5000, 'credit', $2, 1, $3, 'support', now() - interval '25 hours', now() - interval '1 hour')
       RETURNING id`,
      [acct, REASON, maker.id],
    );
    const a = await approve(checker, row!.id);
    expect(a.status).toBe(422);
    expect(a.body.error.code).toBe('ADJUSTMENT_EXPIRED');
    expect(await balanceOf(acct)).toBe(0n);
    expect((await staff(checker).post(`/api/admin/approvals/${row!.id}/reject`).send({ note: 'late' })).status).toBe(422);
    expect((await staff(maker).post(`/api/admin/adjustments/${row!.id}/cancel`).send({})).status).toBe(422);
    const view = await staff(checker).get(`/api/admin/approvals/${row!.id}`);
    expect(view.body.status).toBe('expired');
    // and the database refuses an approval row too
    await expect(
      query(`INSERT INTO admin_adjustment_approvals (request_id, approver_id, approver_role) VALUES ($1,$2,'compliance')`, [row!.id, checker.id]),
    ).rejects.toThrow(/not open for approval/);
    // housekeeping job finalises it
    expect(await expireOverdueAdjustments()).toBeGreaterThanOrEqual(1);
    const st = await queryOne<{ status: string }>('SELECT status FROM admin_adjustment_requests WHERE id=$1', [row!.id]);
    expect(st!.status).toBe('expired');
  });

  it('expiry window cannot exceed 24 hours (database constraint)', async () => {
    const { maker, acct } = await setup(0n);
    await expect(
      query(
        `INSERT INTO admin_adjustment_requests
           (account_id, currency, amount_minor, direction, reason, required_approvals, maker_id, maker_role, expires_at)
         VALUES ($1, 'USD', 1, 'credit', $2, 1, $3, 'support', now() + interval '30 days')`,
        [acct, REASON, maker.id],
      ),
    ).rejects.toThrow(/adj_expiry_window/);
  });
});

describe('dual approval: aggregate threshold (anti-splitting)', () => {
  it('requests that together reach the threshold within 24h need two approvers', async () => {
    const { maker, acct } = await setup(0n);
    const a = await create(maker, { accountId: acct, amount: '6000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(a.body.requiredApprovals).toBe(1);
    const b = await create(maker, { accountId: acct, amount: '4000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(b.body.requiredApprovals).toBe(2);
    // Both directions count, and so do the owner's other accounts in the same currency.
    const { maker: m2, cust, acct: acct2 } = await setup(1_000_000n);
    const acct3 = await createFundedAccount(cust.id, 0n);
    expect((await create(m2, { accountId: acct2, amount: '5000.00', currency: 'USD', direction: 'debit', reason: REASON })).body.requiredApprovals).toBe(1);
    expect((await create(m2, { accountId: acct3, amount: '5000.00', currency: 'USD', direction: 'credit', reason: REASON })).body.requiredApprovals).toBe(2);
    // Other currencies are separate aggregates.
    const eur = await createFundedAccount(cust.id, 0n, 'EUR');
    expect((await create(m2, { accountId: eur, amount: '100.00', currency: 'EUR', direction: 'credit', reason: REASON })).body.requiredApprovals).toBe(1);
  });

  it('executed adjustments in the trailing 24h count; older, rejected, cancelled and expired ones do not', async () => {
    const { maker, checker, acct } = await setup(0n);
    const a = await create(maker, { accountId: acct, amount: '9000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect((await approve(checker, a.body.id)).body.status).toBe('executed');
    expect((await create(maker, { accountId: acct, amount: '1000.00', currency: 'USD', direction: 'credit', reason: REASON })).body.requiredApprovals).toBe(2);

    const fresh = await setup(0n);
    const x = await create(fresh.maker, { accountId: fresh.acct, amount: '9000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect((await staff(fresh.maker).post(`/api/admin/adjustments/${x.body.id}/cancel`).send({})).status).toBe(200);
    expect((await create(fresh.maker, { accountId: fresh.acct, amount: '1000.00', currency: 'USD', direction: 'credit', reason: REASON })).body.requiredApprovals).toBe(1);
  });

  it('re-evaluates at approval time under lock and escalates instead of executing', async () => {
    const { maker, checker, acct } = await setup(0n);
    // b is filed while the aggregate is still below the threshold (single approval)...
    const b = await create(maker, { accountId: acct, amount: '4000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(b.body.requiredApprovals).toBe(1);
    // ...then a pushes the aggregate over it, gets dual approval and executes first.
    const a = await create(maker, { accountId: acct, amount: '6000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(a.body.requiredApprovals).toBe(2);
    await approve(checker, a.body.id);
    expect((await approve(await mk('admin'), a.body.id)).body.status).toBe('executed');
    // Approving b now must not execute on a single approval.
    const first = await approve(checker, b.body.id);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: 'pending', requiredApprovals: 2, approvals: 1 });
    expect(await balanceOf(acct)).toBe(600_000n);
    const ev = await lastAudit('admin.adjustment.approve', b.body.id);
    expect(ev!.metadata).toMatchObject({ escalated: true, executed: false, requiredApprovals: 2 });
    const second = await approve(await mk('admin'), b.body.id);
    expect(second.body.status).toBe('executed');
    expect(await balanceOf(acct)).toBe(1_000_000n);
  });

  it('concurrent small requests cannot both stay single-approval', async () => {
    const { maker, acct } = await setup(0n);
    const results = await Promise.all(
      [1, 2, 3].map(() => create(maker, { accountId: acct, amount: '4000.00', currency: 'USD', direction: 'credit', reason: REASON })),
    );
    const singles = results.filter((r) => r.body.requiredApprovals === 1);
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(singles.length).toBe(2);
  });

  it('the database allows escalating but never lowering the approval requirement', async () => {
    const { maker, acct } = await setup(0n);
    const big = await create(maker, { accountId: acct, amount: '20000.00', currency: 'USD', direction: 'credit', reason: REASON });
    await expect(query('UPDATE admin_adjustment_requests SET required_approvals = 1 WHERE id = $1', [big.body.id])).rejects.toThrow(
      /cannot be lowered/,
    );
    const other = await setup(0n);
    const small = await create(other.maker, { accountId: other.acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON });
    await query('UPDATE admin_adjustment_requests SET required_approvals = 2 WHERE id = $1', [small.body.id]);
    await expect(query(`UPDATE admin_adjustment_requests SET amount_minor = 5 WHERE id = $1`, [small.body.id])).rejects.toThrow(/immutable/);
  });
});

describe('dual approval for large adjustments', () => {
  it('needs two distinct approvers; the same approver twice does not count', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '20000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect(r.body.requiredApprovals).toBe(2);
    const first = await approve(checker, r.body.id);
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('pending');
    expect(first.body.approvals).toBe(1);
    expect(await balanceOf(acct)).toBe(0n);
    const again = await approve(checker, r.body.id);
    expect(again.status).toBe(409);
    expect(await balanceOf(acct)).toBe(0n);
    const second = await approve(await mk('admin'), r.body.id);
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('executed');
    expect(second.body.approverIds).toHaveLength(2);
    expect(await balanceOf(acct)).toBe(2_000_000n);
  });

  it('maker cannot be one of the two approvers', async () => {
    const maker = await mk('compliance');
    const cust = await mk('customer');
    const acct = await createFundedAccount(cust.id, 0n);
    const r = await create(maker, { accountId: acct, amount: '50000.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect((await approve(await mk('compliance'), r.body.id)).body.approvals).toBe(1);
    expect((await approve(maker, r.body.id)).status).toBe(403);
    expect(await balanceOf(acct)).toBe(0n);
  });

  it('the database refuses executing with fewer approvals than required', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '20000.00', currency: 'USD', direction: 'credit', reason: REASON });
    await approve(checker, r.body.id);
    const tx = await queryOne<{ id: string }>('SELECT id FROM ledger_transactions ORDER BY created_at DESC LIMIT 1');
    await expect(
      query(
        `UPDATE admin_adjustment_requests SET status='executed', decided_at=now(), decided_by=$2, ledger_transaction_id=$3 WHERE id=$1`,
        [r.body.id, checker.id, tx!.id],
      ),
    ).rejects.toThrow(/lacks required approvals/);
  });
});

describe('reject, cancel and immutability', () => {
  it('checker rejects with a note; maker notified; cannot approve afterwards', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON });
    const j = await staff(checker).post(`/api/admin/approvals/${r.body.id}/reject`).send({ note: 'Not supported by evidence' });
    expect(j.status).toBe(200);
    expect(j.body.status).toBe('rejected');
    expect(j.body.decisionNote).toBe('Not supported by evidence');
    expect(await notificationsFor(maker.id, 'adjustment_rejected')).toBe(1);
    expect((await approve(await mk('admin'), r.body.id)).status).toBe(409);
    expect(await balanceOf(acct)).toBe(0n);
    expect((await staff(checker).post(`/api/admin/approvals/${r.body.id}/reject`).send({})).status).toBe(400);
  });

  it('only the maker can cancel', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON });
    expect((await staff(await mk('support')).post(`/api/admin/adjustments/${r.body.id}/cancel`).send({})).status).toBe(403);
    const c = await staff(maker).post(`/api/admin/adjustments/${r.body.id}/cancel`).send({ note: 'filed in error' });
    expect(c.status).toBe(200);
    expect(c.body.status).toBe('cancelled');
    expect((await approve(checker, r.body.id)).status).toBe(409);
  });

  it('terms are immutable in the database', async () => {
    const { maker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON });
    await expect(query('UPDATE admin_adjustment_requests SET amount_minor = 99999999 WHERE id = $1', [r.body.id])).rejects.toThrow(/immutable/);
    await expect(query(`UPDATE admin_adjustment_requests SET direction = 'debit' WHERE id = $1`, [r.body.id])).rejects.toThrow(/immutable/);
    await expect(query('DELETE FROM admin_adjustment_requests WHERE id = $1', [r.body.id])).rejects.toThrow(/cannot be deleted/);
  });

  it('final requests cannot be re-opened', async () => {
    const { maker, checker, acct } = await setup(0n);
    const r = await create(maker, { accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: REASON });
    await approve(checker, r.body.id);
    await expect(
      query(`UPDATE admin_adjustment_requests SET status='pending', decided_at=NULL, ledger_transaction_id=NULL WHERE id=$1`, [r.body.id]),
    ).rejects.toThrow(/already final/);
  });
});

describe('GET /api/admin/approvals', () => {
  it('lists by effective status with keyset pagination', async () => {
    const { maker, checker, acct } = await setup(0n);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await create(maker, { accountId: acct, amount: `${i + 1}.00`, currency: 'USD', direction: 'credit', reason: REASON })).body.id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const url: string = `/api/admin/approvals?accountId=${acct}&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const p = await staff(checker).get(url);
      expect(p.status).toBe(200);
      seen.push(...p.body.items.map((i: { id: string }) => i.id));
      cursor = p.body.nextCursor;
    } while (cursor && ++guard < 5);
    expect(seen).toEqual([...ids].reverse());
    await approve(checker, ids[0]!);
    const executed = await staff(checker).get(`/api/admin/approvals?accountId=${acct}&status=executed`);
    expect(executed.body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
  });

  it('support can view the queue; customers cannot', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get('/api/admin/approvals')).status).toBe(200);
    const cust = await mk('customer');
    expect((await staff(cust).get('/api/admin/approvals')).status).toBe(403);
  });

  it('rejects invalid filters', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get('/api/admin/approvals?status=approved')).status).toBe(400);
    expect((await staff(sup).get('/api/admin/approvals?accountId=x')).status).toBe(400);
    expect((await staff(sup).get(`/api/admin/approvals/${crypto.randomUUID()}`)).status).toBe(404);
  });
});
