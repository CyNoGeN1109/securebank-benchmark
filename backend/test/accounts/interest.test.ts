import { beforeAll, describe, expect, it } from 'vitest';
import { query, queryOne } from '../../src/core/db.js';
import {
  accrueInterest,
  dailyAccrualMicro,
  microToMinor,
  postMonthlyInterest,
  runInterestCycle,
} from '../../src/modules/accounts/interest.js';
import { as, createUser, openViaApi, postToAccount, type TestUser } from './fixtures.js';

const today = () => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
const nextMonthStart = () => new Date(Date.UTC(today().getUTCFullYear(), today().getUTCMonth() + 1, 1));
/** Noon on the first day of next month: accruals run through the last day of this month. */
const asOfNextMonth = () => new Date(nextMonthStart().getTime() + 12 * 3600_000);
const daysLeftInMonth = () => Math.round((nextMonthStart().getTime() - today().getTime()) / 86_400_000);
const thisMonthIso = () => `${today().toISOString().slice(0, 7)}-01`;

async function interestEntries(accountId: string) {
  return query<{ amount_minor: string; transaction_id: string }>(
    `SELECT e.amount_minor, e.transaction_id FROM ledger_entries e
     JOIN ledger_transactions t ON t.id = e.transaction_id
     WHERE e.account_id = $1 AND t.kind = 'interest'`,
    [accountId],
  );
}

describe('savings interest', () => {
  let owner: TestUser;
  let savings: string;
  let checking: string;
  let emptySavings: string;
  let expectedMinor: bigint;

  beforeAll(async () => {
    owner = await createUser({ stepUp: true });
    savings = await openViaApi(owner, { type: 'savings', currency: 'USD' });
    checking = await openViaApi(owner, { type: 'checking', currency: 'USD' });
    emptySavings = await openViaApi(owner, { type: 'savings', currency: 'EUR' });
    await postToAccount(savings, 1_000_000n, 'Initial deposit');
    await postToAccount(checking, 1_000_000n, 'Initial deposit');
    expectedMinor = microToMinor(dailyAccrualMicro(1_000_000n, 425) * BigInt(daysLeftInMonth()));
  });

  it('does not accrue for the current (incomplete) day', async () => {
    await accrueInterest({ asOf: new Date() });
    const r = await query('SELECT 1 FROM interest_accruals WHERE account_id = $1', [savings]);
    expect(r).toHaveLength(0);
  });

  it('accrues daily and posts the month once via the ledger', async () => {
    const { accrual, posting } = await runInterestCycle({ asOf: asOfNextMonth() });
    expect(accrual.failures).toBe(0);
    expect(posting.failures).toBe(0);

    const accruals = await query<{ accrual_date: string; balance_minor: string; annual_rate_bps: number; accrued_micro_minor: string }>(
      'SELECT accrual_date::text, balance_minor, annual_rate_bps, accrued_micro_minor FROM interest_accruals WHERE account_id = $1 ORDER BY accrual_date',
      [savings],
    );
    expect(accruals).toHaveLength(daysLeftInMonth());
    for (const a of accruals) {
      expect(a).toMatchObject({ balance_minor: '1000000', annual_rate_bps: 425, accrued_micro_minor: '116438356' });
    }

    const entries = await interestEntries(savings);
    expect(entries).toHaveLength(1);
    expect(BigInt(entries[0]!.amount_minor)).toBe(expectedMinor);
    // Independent float sanity check (within one cent)
    const approx = (1_000_000 * 0.0425 * daysLeftInMonth()) / 365;
    expect(Math.abs(Number(expectedMinor) - approx)).toBeLessThan(1);

    const postingRow = await queryOne<{ status: string; amount_minor: string; ledger_tx_id: string }>(
      'SELECT status, amount_minor, ledger_tx_id FROM interest_postings WHERE account_id = $1 AND period_month = $2::date',
      [savings, thisMonthIso()],
    );
    expect(postingRow).toMatchObject({ status: 'posted', amount_minor: expectedMinor.toString(), ledger_tx_id: entries[0]!.transaction_id });

    // Funded from the bank's interest expense account (double entry)
    const legs = await query<{ system_code: string | null; amount_minor: string }>(
      `SELECT a.system_code, e.amount_minor FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
       WHERE e.transaction_id = $1 ORDER BY e.id`,
      [entries[0]!.transaction_id],
    );
    expect(legs).toEqual([
      { system_code: 'INTEREST_EXPENSE_USD', amount_minor: (-expectedMinor).toString() },
      { system_code: null, amount_minor: expectedMinor.toString() },
    ]);

    const acct = await as(owner).get(`/api/accounts/${savings}`);
    expect(acct.body.balance).toBe(`${(1_000_000n + expectedMinor) / 100n}.${String((1_000_000n + expectedMinor) % 100n).padStart(2, '0')}`);
  });

  it('is idempotent across re-runs and concurrent runners', async () => {
    await runInterestCycle({ asOf: asOfNextMonth() });
    await Promise.all([postMonthlyInterest({ asOf: asOfNextMonth() }), postMonthlyInterest({ asOf: asOfNextMonth() })]);
    expect(await interestEntries(savings)).toHaveLength(1);
    const accruals = await query('SELECT 1 FROM interest_accruals WHERE account_id = $1', [savings]);
    expect(accruals).toHaveLength(daysLeftInMonth());
  });

  it('never accrues on checking accounts', async () => {
    expect(await query('SELECT 1 FROM interest_accruals WHERE account_id = $1', [checking])).toHaveLength(0);
    expect(await interestEntries(checking)).toHaveLength(0);
  });

  it('records zero postings without touching the ledger', async () => {
    const p = await queryOne<{ status: string; amount_minor: string; ledger_tx_id: string | null }>(
      'SELECT status, amount_minor, ledger_tx_id FROM interest_postings WHERE account_id = $1',
      [emptySavings],
    );
    expect(p).toEqual({ status: 'zero', amount_minor: '0', ledger_tx_id: null });
    expect(await interestEntries(emptySavings)).toHaveLength(0);
  });

  it('accrual and posting records are immutable', async () => {
    await expect(query('UPDATE interest_accruals SET accrued_micro_minor = 999999999999 WHERE account_id = $1', [savings])).rejects.toThrow(
      /immutable/,
    );
    await expect(query('DELETE FROM interest_postings WHERE account_id = $1', [savings])).rejects.toThrow(/immutable/);
  });

  it('forfeits unposted interest when the account is closed before posting', async () => {
    const u = await createUser({ stepUp: true });
    const s = await openViaApi(u, { type: 'savings', currency: 'GBP' });
    await postToAccount(s, 500_000n, 'Deposit');
    const tomorrow = new Date(today().getTime() + 86_400_000 + 3600_000);
    await accrueInterest({ asOf: tomorrow });
    const acc = await queryOne<{ accrued_micro_minor: string }>('SELECT accrued_micro_minor FROM interest_accruals WHERE account_id = $1', [s]);
    expect(BigInt(acc!.accrued_micro_minor)).toBe(dailyAccrualMicro(500_000n, 400));

    await postToAccount(s, -500_000n, 'Withdrawal');
    expect((await as(u).post(`/api/accounts/${s}/close`).send({ confirm: true })).status).toBe(200);
    const res = await postMonthlyInterest({ asOf: asOfNextMonth() });
    expect(res.failures).toBe(0);
    const p = await queryOne<{ status: string; amount_minor: string }>('SELECT status, amount_minor FROM interest_postings WHERE account_id = $1', [s]);
    expect(p).toEqual({ status: 'forfeited', amount_minor: '0' });
    expect(await interestEntries(s)).toHaveLength(0);
  });

  it('does not post a month that is not fully accrued', async () => {
    const u = await createUser();
    const s = await openViaApi(u, { type: 'savings', currency: 'USD' });
    await postToAccount(s, 100_000n, 'Deposit');
    if (daysLeftInMonth() < 2) return; // the partial-accrual scenario needs at least two days left
    const tomorrow = new Date(today().getTime() + 86_400_000 + 3600_000);
    await accrueInterest({ asOf: tomorrow });
    await postMonthlyInterest({ asOf: asOfNextMonth() });
    expect(await query('SELECT 1 FROM interest_postings WHERE account_id = $1', [s])).toHaveLength(0);
  });

  it('waits for the settlement grace after midnight before accruing a day', async () => {
    const u = await createUser();
    const s = await openViaApi(u, { type: 'savings', currency: 'USD' });
    await postToAccount(s, 100_000n, 'Deposit');
    const tomorrowStart = new Date(today().getTime() + 86_400_000);
    // Just after midnight a transaction begun before midnight may still be in flight.
    await accrueInterest({ asOf: new Date(tomorrowStart.getTime() + 5 * 60_000) });
    expect(await query('SELECT 1 FROM interest_accruals WHERE account_id = $1', [s])).toHaveLength(0);
    await accrueInterest({ asOf: new Date(tomorrowStart.getTime() + 3600_000) });
    const r = await query<{ accrual_date: string }>(
      'SELECT accrual_date::text FROM interest_accruals WHERE account_id = $1',
      [s],
    );
    expect(r.map((x) => x.accrual_date)).toEqual([today().toISOString().slice(0, 10)]);
  });

  it('keeps the ledger balanced', async () => {
    const r = await queryOne<{ s: string }>('SELECT COALESCE(SUM(amount_minor), 0)::bigint AS s FROM ledger_entries');
    expect(r!.s).toBe('0');
    const drift = await query(
      `SELECT a.id FROM accounts a
       LEFT JOIN (SELECT account_id, SUM(amount_minor) AS s FROM ledger_entries GROUP BY account_id) e ON e.account_id = a.id
       WHERE a.balance_minor <> COALESCE(e.s, 0)`,
    );
    expect(drift).toHaveLength(0);
  });
});
