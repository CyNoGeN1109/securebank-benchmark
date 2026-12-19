/**
 * Regression tests for scheduled-transfer hardening:
 *   - POST /api/scheduled-transfers requires an Idempotency-Key and replays on retry, so a
 *     double-submitted one-off schedule cannot pay twice;
 *   - a non-AppError while executing one occurrence is isolated (savepoint rollback, generic
 *     INTERNAL_ERROR code, counted toward the consecutive-failure rule) and never stalls other
 *     customers' schedules;
 *   - after scheduler downtime only the most recent missed occurrence is executed per schedule.
 */
import { describe, expect, it } from 'vitest';
import { as } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { runDueSchedules } from '../../src/modules/payments/services/scheduler.js';
import { balanceOf, fundedCustomer, key } from './fixtures.js';

const today = () => new Date().toISOString().slice(0, 10);

const createSchedule = (u: Parameters<typeof as>[0], body: Record<string, unknown>, idem: string | null = key()) => {
  const req = as(u).post('/api/scheduled-transfers');
  return (idem === null ? req : req.set('Idempotency-Key', idem)).send(body);
};

const scheduleRow = (id: string) =>
  queryOne<{
    status: string;
    occurrences_run: number;
    consecutive_failures: number;
    last_error_code: string | null;
    next_run_at: Date | null;
  }>(
    'SELECT status, occurrences_run, consecutive_failures, last_error_code, next_run_at FROM scheduled_transfers WHERE id = $1',
    [id],
  );

const transfersOf = (scheduleId: string) =>
  query<{ id: string; scheduled_occurrence: Date }>(
    'SELECT id, scheduled_occurrence FROM transfers WHERE scheduled_transfer_id = $1 ORDER BY scheduled_occurrence',
    [scheduleId],
  );

describe('scheduled transfer creation is idempotent', () => {
  it('requires an Idempotency-Key', async () => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    const r = await createSchedule(
      user,
      { kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD', frequency: 'once', startDate: today() },
      null,
    );
    expect(r.status).toBe(400);
    const n = await queryOne<{ n: string }>('SELECT count(*)::text n FROM scheduled_transfers WHERE owner_id = $1', [user.id]);
    expect(n!.n).toBe('0');
  });

  it('replays a retried request instead of creating a second schedule (no double payment)', async () => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    const body = { kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '25.00', currency: 'USD', frequency: 'once', startDate: today() };
    const idem = key();
    const [a, b] = await Promise.all([createSchedule(user, body, idem), createSchedule(user, body, idem)]);
    const statuses = [a.status, b.status].sort();
    // Either both succeed (one replayed) or the concurrent duplicate is told it is in progress.
    expect(statuses[0]).toBe(201);
    const c = await createSchedule(user, body, idem);
    expect(c.status).toBe(201);
    expect(c.headers['idempotent-replayed']).toBe('true');
    expect(c.body.id).toBe(a.status === 201 ? a.body.id : b.body.id);

    const n = await queryOne<{ n: string }>('SELECT count(*)::text n FROM scheduled_transfers WHERE owner_id = $1', [user.id]);
    expect(n!.n).toBe('1');

    await query(`UPDATE scheduled_transfers SET next_run_at = now() - interval '1 second' WHERE id = $1`, [c.body.id]);
    await runDueSchedules(new Date());
    expect(await balanceOf(accounts[1]!)).toBe(2_500n);
  });

  it('rejects reuse of a key with a different body', async () => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    const body = { kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD', frequency: 'once', startDate: today() };
    const idem = key();
    expect((await createSchedule(user, body, idem)).status).toBe(201);
    const r = await createSchedule(user, { ...body, amount: '2.00' }, idem);
    expect(r.status).toBe(409);
  });
});

describe('scheduler isolates internal failures', () => {
  it('records INTERNAL_ERROR without internals, keeps processing other schedules, and fails after 3', async () => {
    const poisoned = await fundedCustomer([100_000n, 0n]);
    const healthy = await fundedCustomer([100_000n, 0n]);
    const base = { kind: 'internal', amount: '10.00', currency: 'USD', frequency: 'weekly', startDate: today() };
    const p = await createSchedule(poisoned.user, { ...base, fromAccountId: poisoned.accounts[0], toAccountId: poisoned.accounts[1] });
    const h = await createSchedule(healthy.user, { ...base, fromAccountId: healthy.accounts[0], toAccountId: healthy.accounts[1] });
    expect(p.status).toBe(201);
    expect(h.status).toBe(201);

    // A plain (non-AppError, non-retryable) database error for this schedule only.
    const fn = `test_poison_${p.body.id.replace(/-/g, '')}`;
    await query(`CREATE FUNCTION ${fn}() RETURNS trigger AS $$
      BEGIN
        IF NEW.scheduled_transfer_id = '${p.body.id}' THEN
          RAISE EXCEPTION 'secret internal detail xyz';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await query(`CREATE TRIGGER ${fn} BEFORE INSERT ON transfers FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try {
      for (let i = 1; i <= 3; i++) {
        // The poisoned schedule is due first, so it would block the healthy one if it stalled the queue.
        await query(`UPDATE scheduled_transfers SET next_run_at = now() - interval '2 hours' WHERE id = $1`, [p.body.id]);
        await query(`UPDATE scheduled_transfers SET next_run_at = now() - interval '1 hour' WHERE id = $1`, [h.body.id]);
        await expect(runDueSchedules(new Date())).resolves.toBeDefined();

        const ps = await scheduleRow(p.body.id);
        expect(ps!.last_error_code).toBe('INTERNAL_ERROR');
        expect(ps!.consecutive_failures).toBe(i);
        expect(ps!.status).toBe(i < 3 ? 'active' : 'failed');
        expect(JSON.stringify(ps)).not.toContain('secret');

        expect(await balanceOf(healthy.accounts[1]!)).toBe(1_000n * BigInt(i));
      }
      expect(await transfersOf(p.body.id)).toHaveLength(0);
      expect(await balanceOf(poisoned.accounts[0]!)).toBe(100_000n);
      const leaked = await queryOne<{ n: string }>(
        `SELECT count(*)::text n FROM notification_outbox WHERE payload::text LIKE '%secret internal detail%'`,
      );
      expect(leaked!.n).toBe('0');
    } finally {
      await query(`DROP TRIGGER IF EXISTS ${fn} ON transfers`);
      await query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
  });
});

describe('scheduler catch-up after downtime', () => {
  it('executes only the most recent missed weekly occurrence and skips the rest', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const r = await createSchedule(user, {
      kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '10.00', currency: 'USD', frequency: 'weekly', startDate: today(),
    });
    expect(r.status).toBe(201);
    // Pretend the scheduler was down for ~3.5 weeks: 4 occurrences are due.
    const midnight = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z').getTime();
    const due = new Date(midnight - (3 * 7 + 3) * 86_400_000); // run instants are 00:00 UTC
    await query('UPDATE scheduled_transfers SET next_run_at = $2 WHERE id = $1', [r.body.id, due]);

    await runDueSchedules(new Date());
    const txs = await transfersOf(r.body.id);
    expect(txs).toHaveLength(1);
    expect(new Date(txs[0]!.scheduled_occurrence).getTime()).toBe(due.getTime() + 3 * 7 * 86_400_000);
    expect(await balanceOf(accounts[1]!)).toBe(1_000n);

    const s = await scheduleRow(r.body.id);
    expect(s!.status).toBe('active');
    expect(s!.occurrences_run).toBe(4);
    expect(new Date(s!.next_run_at!).getTime()).toBeGreaterThan(Date.now());

    await runDueSchedules(new Date());
    expect(await transfersOf(r.body.id)).toHaveLength(1);
  });

  it('respects the occurrence cap while catching up', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const r = await createSchedule(user, {
      kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '10.00', currency: 'USD',
      frequency: 'weekly', startDate: today(), maxOccurrences: 2,
    });
    expect(r.status).toBe(201);
    await query('UPDATE scheduled_transfers SET next_run_at = $2 WHERE id = $1', [r.body.id, new Date(Date.now() - 40 * 86_400_000)]);
    await runDueSchedules(new Date());
    expect(await transfersOf(r.body.id)).toHaveLength(1);
    const s = await scheduleRow(r.body.id);
    expect(s).toMatchObject({ status: 'completed', occurrences_run: 2, next_run_at: null });
  });
});
