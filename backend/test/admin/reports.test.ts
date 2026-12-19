import { describe, expect, it } from 'vitest';
import { createFundedAccount, idemKey, mk, staff } from './fixtures.js';
import { getPool, queryOne } from '../../src/core/db.js';
import { buildIntegrityReportWith } from '../../src/modules/admin/services/ledgerIntegrity.service.js';

describe('GET /api/admin/reports/ledger-integrity', () => {
  it('reports a consistent ledger after normal activity (incl. executed adjustments)', async () => {
    const comp = await mk('compliance');
    const sup = await mk('support');
    const cust = await mk('customer');
    const acct = await createFundedAccount(cust.id, 50_000n);
    await createFundedAccount(cust.id, 7_000n, 'EUR');
    const r1 = await staff(sup).post('/api/admin/adjustments').set('Idempotency-Key', idemKey())
      .send({ accountId: acct, amount: '12.00', currency: 'USD', direction: 'debit', reason: 'Chargeback recovery adjustment' });
    await staff(comp).post(`/api/admin/approvals/${r1.body.id}/approve`).set('Idempotency-Key', idemKey()).send({});

    const r = await staff(comp).get('/api/admin/reports/ledger-integrity');
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const usd = r.body.currencies.find((c: { currency: string }) => c.currency === 'USD');
    expect(usd).toMatchObject({ entriesSum: '0.00', balancesSum: '0.00', ok: true });
    for (const k of ['balanceMismatches', 'unbalancedTransactions', 'entryCurrencyMismatches', 'runningBalanceBreaks', 'overdraftBreaches']) {
      expect(r.body.checks[k].total, k).toBe(0);
    }
    const ev = await queryOne<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE action='admin.report.ledger_integrity' AND actor_id=$1 ORDER BY seq DESC LIMIT 1`,
      [comp.id],
    );
    expect(ev!.metadata.ok).toBe(true);
  });

  it('detects a balance that drifted from its entries (simulated, rolled back)', async () => {
    const cust = await mk('customer');
    const acct = await createFundedAccount(cust.id, 1_000n);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE accounts SET balance_minor = balance_minor + 500 WHERE id = $1', [acct]);
      const rep = await buildIntegrityReportWith(client);
      expect(rep.ok).toBe(false);
      expect(rep.checks.balanceMismatches.total).toBe(1);
      expect(rep.checks.balanceMismatches.items[0]).toMatchObject({ accountId: acct, balance: '15.00', entriesSum: '10.00' });
      const usd = rep.currencies.find((c) => c.currency === 'USD')!;
      expect(usd.balancesSum).toBe('5.00');
      expect(usd.entriesSum).toBe('0.00');
      expect(usd.ok).toBe(false);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('detects unbalanced transactions, running-balance breaks and currency mismatches (simulated, rolled back)', async () => {
    const cust = await mk('customer');
    const acct = await createFundedAccount(cust.id, 1_000n);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      // Bypass ledger.post entirely: a one-legged transaction in the wrong currency. The
      // deferred balance trigger would reject it at COMMIT; the report must see it before that.
      const tx = await client.query<{ id: string }>(
        `INSERT INTO ledger_transactions (kind, description) VALUES ('forged', 'forged') RETURNING id`,
      );
      await client.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, amount_minor, currency, balance_after_minor)
         VALUES ($1, $2, 999, 'EUR', 123)`,
        [tx.rows[0]!.id, acct],
      );
      const rep = await buildIntegrityReportWith(client);
      expect(rep.ok).toBe(false);
      expect(rep.checks.unbalancedTransactions.items.map((i) => i.transactionId)).toContain(tx.rows[0]!.id);
      expect(rep.checks.entryCurrencyMismatches.total).toBeGreaterThanOrEqual(1);
      expect(rep.checks.runningBalanceBreaks.items.some((i) => i.accountId === acct)).toBe(true);
      expect(rep.checks.balanceMismatches.items.some((i) => i.accountId === acct)).toBe(true);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('requires reports:ledger', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get('/api/admin/reports/ledger-integrity')).status).toBe(403);
    const cust = await mk('customer');
    expect((await staff(cust).get('/api/admin/reports/ledger-integrity')).status).toBe(403);
  });

  it('rejects query parameters', async () => {
    const comp = await mk('compliance');
    expect((await staff(comp).get('/api/admin/reports/ledger-integrity?currency=USD')).status).toBe(400);
  });
});
