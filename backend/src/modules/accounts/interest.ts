/**
 * Savings interest: daily accrual and monthly posting.
 *
 * Model
 * - Rate: annual rate in basis points from `interest_rates`, the latest row effective on the
 *   accrual date for (savings, currency).
 * - Day count: Actual/365 Fixed.
 * - Daily accrual = EOD balance x rate / (10,000 x 365), computed in micro-minor units
 *   (1 cent = 1,000,000 micro) with banker's rounding, stored one row per account per day.
 *   The end-of-day balance is the SUM of ledger entries before the next UTC midnight, so it is
 *   immune to commit ordering. Non-positive balances accrue zero.
 * - Monthly posting: the month's micro accruals are summed and rounded half-to-even to whole
 *   minor units, then credited via `ledger.post` from `INTEREST_EXPENSE_<CCY>` (bank expense)
 *   to the savings account. A zero result is recorded as status `zero` with no ledger entry.
 *
 * Idempotency
 * - Accruals: primary key (account_id, accrual_date) + `ON CONFLICT DO NOTHING`.
 * - Postings: unique (account_id, period_month). The posting row and the ledger transaction are
 *   written in the same SERIALIZABLE transaction, so a month is credited exactly once even if
 *   several job runners race; the loser's whole transaction (including its ledger post) rolls
 *   back on the unique violation.
 * - A month is posted only once every day of it has been accrued, so a lagging accrual run can
 *   never cause a short posting that would then be locked in forever.
 *
 * @module accounts/interest
 */
import type pg from 'pg';
import { audit } from '../../core/audit.js';
import { query, queryOne, withTransaction, type Queryable } from '../../core/db.js';
import { post, systemAccountId } from '../../core/ledger.js';
import { logger } from '../../core/logger.js';
import { formatMinor, SUPPORTED_CURRENCIES, type Currency } from '../../core/money.js';
import { notify } from '../../core/notify.js';
import { lastFour } from './accountNumber.js';
import {
  AUDIT,
  BPS_PER_UNIT,
  INTEREST_DAY_COUNT_BASIS,
  INTEREST_JOB_BATCH,
  INTEREST_MAX_CATCHUP_DAYS,
  INTEREST_SETTLE_GRACE_MS,
  MICRO_PER_MINOR,
  NOTIFY,
} from './constants.js';
import { addDays, addMonths, daysBetween, monthDisplayName, startOfUtcDay, startOfUtcMonth, toIsoDate } from './dates.js';
import { divRoundHalfEven } from './money.js';

// ---------------------------------------------------------------------------------------------
// Pure math
// ---------------------------------------------------------------------------------------------

/**
 * Interest accrued for one day, in micro-minor units.
 *
 * @param balanceMinor end-of-day balance in minor units
 * @param annualRateBps annual rate in basis points (425 = 4.25%)
 * @param basis day-count denominator (365 for Actual/365F)
 */
export function dailyAccrualMicro(balanceMinor: bigint, annualRateBps: number, basis = INTEREST_DAY_COUNT_BASIS): bigint {
  if (!Number.isInteger(annualRateBps) || annualRateBps < 0) throw new RangeError('Invalid rate');
  if (balanceMinor <= 0n || annualRateBps === 0) return 0n;
  return divRoundHalfEven(balanceMinor * BigInt(annualRateBps) * MICRO_PER_MINOR, BPS_PER_UNIT * basis);
}

/** Convert a month's total micro-minor accrual into postable minor units (banker's rounding). */
export function microToMinor(totalMicro: bigint): bigint {
  if (totalMicro < 0n) throw new RangeError('Accrual total cannot be negative');
  return divRoundHalfEven(totalMicro, MICRO_PER_MINOR);
}

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

interface AccrualCandidate {
  id: string;
  currency: Currency;
  created_at: Date;
  last_accrual: string | null;
}

async function accrualCandidates(throughIso: string, afterId: string | null, limit: number): Promise<AccrualCandidate[]> {
  return query<AccrualCandidate>(
    `SELECT a.id, a.currency, a.created_at,
            (SELECT MAX(ia.accrual_date)::text FROM interest_accruals ia WHERE ia.account_id = a.id) AS last_accrual
     FROM accounts a
     WHERE a.type = 'savings' AND a.status IN ('active', 'frozen')
       AND (a.created_at AT TIME ZONE 'UTC')::date <= $1::date
       AND ($2::uuid IS NULL OR a.id > $2::uuid)
       AND NOT EXISTS (SELECT 1 FROM interest_accruals ia WHERE ia.account_id = a.id AND ia.accrual_date = $1::date)
     ORDER BY a.id
     LIMIT $3`,
    [throughIso, afterId, limit],
  );
}

/** Applicable annual rate (bps) for a savings account in `currency` on `dateIso`. */
export async function rateOn(client: Queryable, currency: Currency, dateIso: string): Promise<number> {
  const r = await queryOne<{ annual_rate_bps: number }>(
    `SELECT annual_rate_bps FROM interest_rates
     WHERE account_type = 'savings' AND currency = $1 AND effective_from <= $2::date
     ORDER BY effective_from DESC LIMIT 1`,
    [currency, dateIso],
    client,
  );
  return r?.annual_rate_bps ?? 0;
}

async function balanceAtEndOfDay(client: Queryable, accountId: string, dayIso: string): Promise<bigint> {
  const r = await queryOne<{ s: string }>(
    `SELECT COALESCE(SUM(amount_minor), 0)::bigint AS s FROM ledger_entries
     WHERE account_id = $1 AND created_at < ($2::date + 1)::timestamp AT TIME ZONE 'UTC'`,
    [accountId, dayIso],
    client,
  );
  return BigInt(r?.s ?? '0');
}

// ---------------------------------------------------------------------------------------------
// Accrual
// ---------------------------------------------------------------------------------------------

/** Result of an accrual run. */
export interface AccrualResult {
  accounts: number;
  daysAccrued: number;
  failures: number;
}

/**
 * Accrue daily interest for every eligible savings account through the last COMPLETE UTC day
 * before `asOf`. Catches up missed days (bounded per run) and is safe to re-run.
 */
export async function accrueInterest(opts: { asOf?: Date } = {}): Promise<AccrualResult> {
  // A day is only accrued once it has been over for INTEREST_SETTLE_GRACE_MS: ledger rows carry
  // their transaction's START time, so a transfer begun just before midnight can commit after a
  // run that starts just after it. Without the grace, its legs could be seen on one account's
  // end-of-day balance and missed on the other's (or missed entirely), mis-paying interest.
  const asOf = opts.asOf ?? new Date();
  const through = addDays(startOfUtcDay(new Date(asOf.getTime() - INTEREST_SETTLE_GRACE_MS)), -1);
  const throughIso = toIsoDate(through);
  const res: AccrualResult = { accounts: 0, daysAccrued: 0, failures: 0 };
  let afterId: string | null = null;
  for (;;) {
    const batch = await accrualCandidates(throughIso, afterId, INTEREST_JOB_BATCH);
    if (batch.length === 0) break;
    for (const acct of batch) {
      res.accounts++;
      try {
        res.daysAccrued += await accrueAccount(acct, through);
      } catch (err) {
        res.failures++;
        logger.error({ err, accountId: acct.id }, 'interest accrual failed for account');
      }
    }
    afterId = batch[batch.length - 1]!.id;
  }
  return res;
}

async function accrueAccount(acct: AccrualCandidate, through: Date): Promise<number> {
  const opened = startOfUtcDay(new Date(acct.created_at));
  let start = acct.last_accrual ? addDays(new Date(`${acct.last_accrual}T00:00:00Z`), 1) : opened;
  if (start < opened) start = opened;
  // Bound catch-up work per run; the remainder is picked up by the next run.
  if (daysBetween(start, through) >= INTEREST_MAX_CATCHUP_DAYS) {
    through = addDays(start, INTEREST_MAX_CATCHUP_DAYS - 1);
  }
  let count = 0;
  await withTransaction(
    async (client) => {
      for (let day = start; day <= through; day = addDays(day, 1)) {
        const dayIso = toIsoDate(day);
        const balance = await balanceAtEndOfDay(client, acct.id, dayIso);
        const rate = await rateOn(client, acct.currency, dayIso);
        const micro = dailyAccrualMicro(balance, rate);
        const ins = await client.query(
          `INSERT INTO interest_accruals (account_id, accrual_date, balance_minor, annual_rate_bps, accrued_micro_minor)
           VALUES ($1, $2::date, $3, $4, $5)
           ON CONFLICT (account_id, accrual_date) DO NOTHING`,
          [acct.id, dayIso, balance.toString(), rate, micro.toString()],
        );
        count += ins.rowCount ?? 0;
      }
    },
    { isolation: 'REPEATABLE READ' },
  );
  return count;
}

// ---------------------------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------------------------

/** Result of a posting run. */
export interface PostingResult {
  posted: number;
  zero: number;
  forfeited: number;
  failures: number;
}

interface DueMonthRow {
  account_id: string;
  period_month: string;
  total_micro: string;
}

/**
 * Post interest for every completed month before `asOf` that has fully accrued and has not yet
 * been posted.
 */
export async function postMonthlyInterest(opts: { asOf?: Date } = {}): Promise<PostingResult> {
  const cutoff = toIsoDate(startOfUtcMonth(opts.asOf ?? new Date()));
  const res: PostingResult = { posted: 0, zero: 0, forfeited: 0, failures: 0 };
  for (;;) {
    const due = await query<DueMonthRow>(
      `SELECT ia.account_id, date_trunc('month', ia.accrual_date)::date::text AS period_month,
              SUM(ia.accrued_micro_minor)::bigint AS total_micro
       FROM interest_accruals ia
       JOIN accounts a ON a.id = ia.account_id
       WHERE ia.accrual_date < $1::date
         AND NOT EXISTS (
           SELECT 1 FROM interest_postings p
           WHERE p.account_id = ia.account_id AND p.period_month = date_trunc('month', ia.accrual_date)::date
         )
       GROUP BY ia.account_id, date_trunc('month', ia.accrual_date), a.status
       HAVING a.status = 'closed'
           OR MAX(ia.accrual_date) >= (date_trunc('month', ia.accrual_date) + interval '1 month' - interval '1 day')::date
       ORDER BY 2, 1
       LIMIT $2`,
      [cutoff, INTEREST_JOB_BATCH],
    );
    if (due.length === 0) break;
    let progressed = 0;
    for (const d of due) {
      try {
        const outcome = await postAccountMonth(d.account_id, d.period_month, BigInt(d.total_micro));
        if (outcome) {
          res[outcome]++;
          progressed++;
        }
      } catch (err) {
        res.failures++;
        logger.error({ err, accountId: d.account_id, period: d.period_month }, 'interest posting failed');
      }
    }
    if (progressed === 0) break; // every row failed; avoid a hot loop, retry next run
  }
  return res;
}

type PostingOutcome = 'posted' | 'zero' | 'forfeited';

/**
 * Post one account-month. Returns the outcome, or null if another runner already posted it.
 */
export async function postAccountMonth(
  accountId: string,
  periodMonth: string,
  totalMicro: bigint,
): Promise<PostingOutcome | null> {
  try {
    return await withTransaction(async (client) => postWithinTx(client, accountId, periodMonth, totalMicro));
  } catch (err) {
    if ((err as { code?: string })?.code === '23505') return null; // unique (account, month): already posted
    throw err;
  }
}

async function postWithinTx(
  client: pg.PoolClient,
  accountId: string,
  periodMonth: string,
  totalMicro: bigint,
): Promise<PostingOutcome | null> {
  const acct = await queryOne<{ id: string; owner_id: string; status: string; currency: string; type: string; account_number: string }>(
    `SELECT id, owner_id, status, currency, type, account_number FROM accounts WHERE id = $1 FOR UPDATE`,
    [accountId],
    client,
  );
  if (!acct || acct.type !== 'savings') throw new Error('Interest posting target is not a savings account');
  if (!(SUPPORTED_CURRENCIES as readonly string[]).includes(acct.currency)) throw new Error('Unsupported currency');

  const already = await queryOne(
    'SELECT 1 FROM interest_postings WHERE account_id = $1 AND period_month = $2::date',
    [accountId, periodMonth],
    client,
  );
  if (already) return null;

  // Re-sum inside the transaction so the posted amount matches the committed accruals exactly.
  const sum = await queryOne<{ s: string }>(
    `SELECT COALESCE(SUM(accrued_micro_minor), 0)::bigint AS s FROM interest_accruals
     WHERE account_id = $1 AND accrual_date >= $2::date AND accrual_date < ($2::date + interval '1 month')::date`,
    [accountId, periodMonth],
    client,
  );
  const micro = BigInt(sum?.s ?? totalMicro.toString());
  const amount = microToMinor(micro);
  const monthStart = new Date(`${periodMonth}T00:00:00Z`);

  if (acct.status === 'closed') {
    await insertPosting(client, accountId, periodMonth, micro, 0n, 'forfeited', null);
    await audit(
      {
        action: AUDIT.interestForfeited,
        targetType: 'account',
        targetId: accountId,
        metadata: { period: periodMonth.slice(0, 7), accruedMicro: micro.toString() },
      },
      client,
    );
    return 'forfeited';
  }
  if (amount === 0n) {
    await insertPosting(client, accountId, periodMonth, micro, 0n, 'zero', null);
    return 'zero';
  }

  const currency = acct.currency as Currency;
  const expense = await systemAccountId(client, `INTEREST_EXPENSE_${currency}`);
  const { transactionId } = await post(client, {
    kind: 'interest',
    description: `Interest paid - ${monthDisplayName(monthStart)}`,
    legs: [
      { accountId: expense, amountMinor: -amount },
      { accountId, amountMinor: amount },
    ],
    referenceType: 'interest_posting',
    referenceId: `${accountId}:${periodMonth.slice(0, 7)}`,
  });
  await insertPosting(client, accountId, periodMonth, micro, amount, 'posted', transactionId);
  await audit(
    {
      action: AUDIT.interestPosted,
      targetType: 'account',
      targetId: accountId,
      metadata: { period: periodMonth.slice(0, 7), amountMinor: amount.toString(), currency, transactionId },
    },
    client,
  );
  await notify(
    acct.owner_id,
    NOTIFY.interestPosted,
    { accountId, last4: lastFour(acct.account_number), amount: formatMinor(amount), currency, period: periodMonth.slice(0, 7) },
    'inapp',
    client,
  );
  return 'posted';
}

async function insertPosting(
  client: Queryable,
  accountId: string,
  periodMonth: string,
  micro: bigint,
  amount: bigint,
  status: PostingOutcome,
  ledgerTxId: string | null,
): Promise<void> {
  await client.query(
    `INSERT INTO interest_postings (account_id, period_month, accrued_micro_minor, amount_minor, status, ledger_tx_id)
     VALUES ($1, $2::date, $3, $4, $5, $6)`,
    [accountId, periodMonth, micro.toString(), amount.toString(), status, ledgerTxId],
  );
}

/** Run a full interest cycle: accrue through yesterday, then post completed months. */
export async function runInterestCycle(opts: { asOf?: Date } = {}): Promise<{ accrual: AccrualResult; posting: PostingResult }> {
  const accrual = await accrueInterest(opts);
  const posting = await postMonthlyInterest(opts);
  return { accrual, posting };
}

/** Month starts helper re-exported for tests that reason about posting periods. */
export const nextMonth = (d: Date) => addMonths(startOfUtcMonth(d), 1);
