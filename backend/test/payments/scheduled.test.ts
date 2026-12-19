import { describe, expect, it } from 'vitest';
import { as, createFundedAccount } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { runDueSchedules, rollForward } from '../../src/modules/payments/services/scheduler.js';
import {
  accountNumberOf,
  addPayee,
  balanceOf,
  customer,
  dropStepUp,
  fundedCustomer,
  key,
  maturePayee,
  setAccountStatus,
} from './fixtures.js';

const today = () => new Date().toISOString().slice(0, 10);
const daysFromNow = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** Make a schedule due now and run the job until it is no longer due. */
async function runNow(scheduleId: string) {
  await query(`UPDATE scheduled_transfers SET next_run_at = now() - interval '1 second' WHERE id = $1`, [scheduleId]);
  return runDueSchedules(new Date());
}

const schedule = (id: string) =>
  queryOne<{
    status: string;
    occurrences_run: number;
    consecutive_failures: number;
    last_error_code: string | null;
    next_run_at: Date | null;
    last_transfer_id: string | null;
  }>('SELECT status, occurrences_run, consecutive_failures, last_error_code, next_run_at, last_transfer_id FROM scheduled_transfers WHERE id = $1', [id]);

describe('scheduled transfers: CRUD', () => {
  it('creates, lists, reads and cancels an internal schedule', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'internal',
      fromAccountId: accounts[0],
      toAccountId: accounts[1],
      amount: '25.00',
      currency: 'USD',
      frequency: 'monthly',
      startDate: daysFromNow(3),
      maxOccurrences: 12,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ kind: 'internal', status: 'active', amount: '25.00', frequency: 'monthly', occurrencesRun: 0 });
    expect(r.body.nextRunAt.slice(0, 10)).toBe(daysFromNow(3));
    const list = await as(user).get('/api/scheduled-transfers');
    expect(list.body.items.map((s: { id: string }) => s.id)).toEqual([r.body.id]);
    expect((await as(user).get(`/api/scheduled-transfers/${r.body.id}`)).status).toBe(200);
    const d = await as(user).delete(`/api/scheduled-transfers/${r.body.id}`);
    expect(d.status).toBe(200);
    expect(d.body.status).toBe('cancelled');
    expect(d.body.nextRunAt).toBeNull();
    expect((await as(user).delete(`/api/scheduled-transfers/${r.body.id}`)).status).toBe(409);
  });

  it('is owner scoped (IDOR on read, cancel, pause, resume)', async () => {
    const owner = await fundedCustomer([100_000n, 0n]);
    const attacker = await customer();
    const r = await as(owner.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'internal',
      fromAccountId: owner.accounts[0],
      toAccountId: owner.accounts[1],
      amount: '1.00',
      currency: 'USD',
      frequency: 'once',
      startDate: daysFromNow(1),
    });
    const id = r.body.id;
    expect((await as(attacker).get(`/api/scheduled-transfers/${id}`)).status).toBe(404);
    expect((await as(attacker).delete(`/api/scheduled-transfers/${id}`)).status).toBe(404);
    expect((await as(attacker).post(`/api/scheduled-transfers/${id}/pause`)).status).toBe(404);
    expect((await as(attacker).post(`/api/scheduled-transfers/${id}/resume`)).status).toBe(404);
    expect((await as(attacker).get('/api/scheduled-transfers')).body.items).toHaveLength(0);
    expect((await schedule(id))!.status).toBe('active');
  });

  it('rejects schedules from accounts the user does not own, or to accounts/payees of others', async () => {
    const victim = await fundedCustomer([100_000n, 0n]);
    const attacker = await fundedCustomer([100_000n]);
    const victimPayee = await addPayee(victim.user);
    const base = { amount: '1.00', currency: 'USD', frequency: 'once', startDate: daysFromNow(1) };
    const a = await as(attacker.user)
      .post('/api/scheduled-transfers').set('Idempotency-Key', key())
      .send({ ...base, kind: 'internal', fromAccountId: victim.accounts[0], toAccountId: attacker.accounts[0] });
    expect(a.status).toBe(404);
    const b = await as(attacker.user)
      .post('/api/scheduled-transfers').set('Idempotency-Key', key())
      .send({ ...base, kind: 'internal', fromAccountId: attacker.accounts[0], toAccountId: victim.accounts[1] });
    expect(b.status).toBe(404);
    const c = await as(attacker.user)
      .post('/api/scheduled-transfers').set('Idempotency-Key', key())
      .send({ ...base, kind: 'external', fromAccountId: attacker.accounts[0], payeeId: victimPayee.id });
    expect(c.status).toBe(404);
  });

  it('validates dates and kind-specific rules', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const base = { kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' };
    const past = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({ ...base, frequency: 'once', startDate: daysFromNow(-1) });
    expect(past.status).toBe(422);
    const far = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({ ...base, frequency: 'once', startDate: daysFromNow(400) });
    expect(far.status).toBe(422);
    const bad = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({ ...base, frequency: 'once', startDate: '2027-02-30' });
    expect(bad.status).toBe(400);
    const unknownKey = await as(user)
      .post('/api/scheduled-transfers').set('Idempotency-Key', key())
      .send({ ...base, frequency: 'once', startDate: today(), status: 'completed' });
    expect(unknownKey.status).toBe(400);
    const p2pMissing = await as(user)
      .post('/api/scheduled-transfers').set('Idempotency-Key', key())
      .send({ kind: 'p2p', fromAccountId: accounts[0], amount: '1.00', currency: 'USD', frequency: 'once', startDate: today() });
    expect(p2pMissing.status).toBe(400);
  });

  it('requires step-up for outbound schedules and for resuming them', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    await dropStepUp(user);
    const body = { kind: 'external', fromAccountId: accounts[0], payeeId: payee.id, amount: '1.00', currency: 'USD', frequency: 'weekly', startDate: daysFromNow(2) };
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send(body);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
    await query(`UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1`, [user.sessionId]);
    const ok = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send(body);
    expect(ok.status).toBe(201);
    expect((await as(user).post(`/api/scheduled-transfers/${ok.body.id}/pause`)).body.status).toBe('paused');
    await dropStepUp(user);
    expect((await as(user).post(`/api/scheduled-transfers/${ok.body.id}/resume`)).status).toBe(403);
  });

  it('rejects amounts over the per-transfer limit at creation', async () => {
    const sender = await fundedCustomer([1_000_000n]);
    const recipient = await fundedCustomer([0n]);
    const r = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'p2p',
      fromAccountId: sender.accounts[0],
      recipientEmail: recipient.user.email,
      amount: '3000.00',
      currency: 'USD',
      frequency: 'once',
      startDate: daysFromNow(1),
    });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('applies the uniform recipient error for scheduled P2P', async () => {
    const sender = await fundedCustomer([100_000n]);
    const r = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'p2p',
      fromAccountId: sender.accounts[0],
      recipientEmail: 'ghost@example.test',
      amount: '1.00',
      currency: 'USD',
      frequency: 'once',
      startDate: daysFromNow(1),
    });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('RECIPIENT_UNAVAILABLE');
  });
});

describe('scheduled transfers: execution job', () => {
  it('executes a due one-off internal schedule exactly once', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '10.00', currency: 'USD', frequency: 'once', startDate: today(),
    });
    expect(r.status).toBe(201);
    await runDueSchedules(new Date());
    await runDueSchedules(new Date());
    const s = await schedule(r.body.id);
    expect(s).toMatchObject({ status: 'completed', occurrences_run: 1, consecutive_failures: 0, next_run_at: null });
    expect(await balanceOf(accounts[1]!)).toBe(1_000n);
    const t = await queryOne('SELECT kind, status, scheduled_transfer_id FROM transfers WHERE id = $1', [s!.last_transfer_id]);
    expect(t).toMatchObject({ kind: 'internal', status: 'settled', scheduled_transfer_id: r.body.id });
    const viaApi = await as(user).get(`/api/transfers/${s!.last_transfer_id}`);
    expect(viaApi.body.scheduledTransferId).toBe(r.body.id);
  });

  it('advances recurring schedules and completes at the occurrence cap', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD', frequency: 'weekly', startDate: today(), maxOccurrences: 2,
    });
    await runNow(r.body.id);
    const s1 = await schedule(r.body.id);
    expect(s1!.status).toBe('active');
    expect(s1!.occurrences_run).toBe(1);
    expect(new Date(s1!.next_run_at!).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    await runNow(r.body.id);
    const s2 = await schedule(r.body.id);
    expect(s2).toMatchObject({ status: 'completed', occurrences_run: 2, next_run_at: null });
    expect(await balanceOf(accounts[1]!)).toBe(200n);
  });

  it('executes scheduled P2P and external transfers with re-validation and limits', async () => {
    const sender = await fundedCustomer([1_000_000n]);
    const recipient = await fundedCustomer([0n]);
    const p = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'p2p', fromAccountId: sender.accounts[0], recipientAccountNumber: await accountNumberOf(recipient.accounts[0]!),
      amount: '15.00', currency: 'USD', frequency: 'once', startDate: today(),
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body.counterparty).not.toHaveProperty('accountId');
    const payee = await addPayee(sender.user);
    const e = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'external', fromAccountId: sender.accounts[0], payeeId: payee.id, amount: '600.00', currency: 'USD', frequency: 'once', startDate: today(),
    });
    expect(e.status).toBe(201);
    await runDueSchedules(new Date());
    expect(await balanceOf(recipient.accounts[0]!)).toBe(1_500n);
    // External to a payee still in cooling-off: 600 > 500 cap, so the occurrence fails.
    const se = await schedule(e.body.id);
    expect(se).toMatchObject({ status: 'failed', last_error_code: 'LIMIT_EXCEEDED' });
    const n = await queryOne(
      `SELECT template FROM notification_outbox WHERE user_id = $1 AND payload->>'scheduleId' = $2 ORDER BY id DESC LIMIT 1`,
      [sender.user.id, e.body.id],
    );
    expect(n!.template).toBe('payments.schedule_failed');
    // Mature payee schedules succeed and create a pending external transfer.
    await maturePayee(payee.id);
    const e2 = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'external', fromAccountId: sender.accounts[0], payeeId: payee.id, amount: '600.00', currency: 'USD', frequency: 'once', startDate: today(),
    });
    await runDueSchedules(new Date());
    const s2 = await schedule(e2.body.id);
    expect(s2!.status).toBe('completed');
    const t = await queryOne('SELECT status, fee_minor FROM transfers WHERE id = $1', [s2!.last_transfer_id]);
    expect(t).toMatchObject({ status: 'pending', fee_minor: '150' });
  });

  it('re-validates ownership and status at execution time', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const mk = async () =>
      (await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
        kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD', frequency: 'weekly', startDate: daysFromNow(1),
      })).body.id as string;

    // Source account changes hands after scheduling (e.g. admin re-assignment): must not execute.
    const stolen = await mk();
    const other = await customer();
    await query('UPDATE accounts SET owner_id = $2 WHERE id = $1', [accounts[0], other.id]);
    await runNow(stolen);
    expect((await schedule(stolen))!.last_error_code).toBe('NOT_FOUND');
    await query('UPDATE accounts SET owner_id = $2 WHERE id = $1', [accounts[0], user.id]);

    // Frozen source.
    const frozen = await mk();
    await setAccountStatus(accounts[0]!, 'frozen');
    await runNow(frozen);
    expect((await schedule(frozen))!.last_error_code).toBe('ACCOUNT_FROZEN');
    await setAccountStatus(accounts[0]!, 'active');

    // Locked user.
    const locked = await mk();
    await query(`UPDATE users SET status = 'locked' WHERE id = $1`, [user.id]);
    await runNow(locked);
    expect((await schedule(locked))!.last_error_code).toBe('FORBIDDEN');
    await query(`UPDATE users SET status = 'active' WHERE id = $1`, [user.id]);

    expect(await balanceOf(accounts[1]!)).toBe(0n);
  });

  it('re-validates P2P recipients at execution time', async () => {
    const sender = await fundedCustomer([100_000n]);
    const recipient = await fundedCustomer([0n]);
    const r = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'p2p', fromAccountId: sender.accounts[0], recipientEmail: recipient.user.email, amount: '5.00', currency: 'USD', frequency: 'weekly', startDate: daysFromNow(1),
    });
    await setAccountStatus(recipient.accounts[0]!, 'closed');
    await runNow(r.body.id);
    expect((await schedule(r.body.id))!.last_error_code).toBe('RECIPIENT_UNAVAILABLE');
    expect(await balanceOf(sender.accounts[0]!)).toBe(100_000n);
  });

  it('marks a recurring schedule failed after consecutive failures and notifies', async () => {
    const { user, accounts } = await fundedCustomer([100n, 0n]);
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '50.00', currency: 'USD', frequency: 'weekly', startDate: today(),
    });
    for (let i = 0; i < 3; i++) await runNow(r.body.id);
    const s = await schedule(r.body.id);
    expect(s).toMatchObject({ status: 'failed', consecutive_failures: 3, last_error_code: 'INSUFFICIENT_FUNDS', next_run_at: null });
    const n = await query(`SELECT template FROM notification_outbox WHERE user_id = $1 AND template LIKE 'payments.schedule_%fail%'`, [user.id]);
    expect(n.length).toBe(3);
  });

  it('skips paused schedules and resumes without back-filling missed runs', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD', frequency: 'weekly', startDate: daysFromNow(1),
    });
    await as(user).post(`/api/scheduled-transfers/${r.body.id}/pause`);
    await query(`UPDATE scheduled_transfers SET next_run_at = now() - interval '15 days' WHERE id = $1`, [r.body.id]);
    await runDueSchedules(new Date());
    expect(await balanceOf(accounts[1]!)).toBe(0n);
    const resumed = await as(user).post(`/api/scheduled-transfers/${r.body.id}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.status).toBe('active');
    expect(new Date(resumed.body.nextRunAt).getTime()).toBeGreaterThanOrEqual(new Date(today()).getTime());
    expect(resumed.body.occurrencesRun).toBe(3);
  });

  it('deleting a payee cancels its schedules', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'external', fromAccountId: accounts[0], payeeId: payee.id, amount: '5.00', currency: 'USD', frequency: 'monthly', startDate: daysFromNow(5),
    });
    await as(user).delete(`/api/payees/${payee.id}`);
    expect((await schedule(r.body.id))!.status).toBe('cancelled');
  });

  it('concurrent scheduler runs never execute an occurrence twice', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
        kind: 'internal', fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD', frequency: 'once', startDate: today(),
      });
      ids.push(r.body.id);
    }
    await Promise.all(Array.from({ length: 4 }, () => runDueSchedules(new Date())));
    expect(await balanceOf(accounts[1]!)).toBe(500n);
    const n = await queryOne<{ n: string }>(`SELECT count(*)::text n FROM transfers WHERE scheduled_transfer_id = ANY($1::uuid[])`, [ids]);
    expect(n!.n).toBe('5');
  });

  it('enforces the live schedule cap', async () => {
    const user = await customer();
    const a = await createFundedAccount(user.id, 1_000n);
    const b = await createFundedAccount(user.id, 0n);
    for (let i = 0; i < 25; i++) {
      await query(
        `INSERT INTO scheduled_transfers (owner_id, kind, from_account_id, to_account_id, amount_minor, currency, frequency, anchor_day, start_date, next_run_at)
         VALUES ($1, 'internal', $2, $3, 100, 'USD', 'monthly', 1, current_date + 10, now() + interval '10 days')`,
        [user.id, a, b],
      );
    }
    const r = await as(user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send({
      kind: 'internal', fromAccountId: a, toAccountId: b, amount: '1.00', currency: 'USD', frequency: 'once', startDate: daysFromNow(1),
    });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('SCHEDULE_LIMIT');
  });

  it('rollForward skips missed occurrences and honours end dates', () => {
    const base = {
      frequency: 'weekly' as const,
      anchor_day: 1,
      end_date: null,
      max_occurrences: null,
      occurrences_run: 0,
      next_run_at: new Date(Date.now() - 20 * 86_400_000),
    };
    const { next, skipped } = rollForward(base as never, new Date());
    expect(skipped).toBe(3);
    expect(next!.getTime()).toBeGreaterThan(Date.now() - 86_400_000);
    const ended = rollForward({ ...base, end_date: daysFromNow(-1) } as never, new Date());
    expect(ended.next).toBeNull();
  });
});
