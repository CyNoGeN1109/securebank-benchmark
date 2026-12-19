import type pg from 'pg';
import { unprocessable } from './errors.js';

/**
 * The ONLY code path allowed to change account balances. Every module that moves money
 * must call post() inside a SERIALIZABLE transaction (core/db.withTransaction).
 */
export interface LedgerLeg {
  accountId: string;
  /** signed minor units: negative = debit (money leaves), positive = credit */
  amountMinor: bigint;
}

export interface PostInput {
  kind: string;
  description: string;
  legs: LedgerLeg[];
  createdBy?: string | null;
  referenceType?: string;
  referenceId?: string;
  reverses?: string;
  /** When false, internal accounts may still go negative but customer accounts must respect overdraft. Default true. */
  enforceFunds?: boolean;
}

interface LockedAccount {
  id: string;
  type: string;
  status: string;
  currency: string;
  balance_minor: string;
  overdraft_limit_minor: string;
}

export async function post(client: pg.PoolClient, input: PostInput): Promise<{ transactionId: string }> {
  if (input.legs.length < 2) throw new Error('ledger.post requires at least two legs');
  const sum = input.legs.reduce((a, l) => a + l.amountMinor, 0n);
  if (sum !== 0n) throw new Error('ledger.post legs do not balance');
  for (const l of input.legs) if (l.amountMinor === 0n) throw new Error('ledger.post zero leg');

  // Lock accounts in a deterministic order to avoid deadlocks.
  const ids = [...new Set(input.legs.map((l) => l.accountId))].sort();
  const res = await client.query<LockedAccount>(
    `SELECT id, type, status, currency, balance_minor, overdraft_limit_minor
     FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [ids],
  );
  if (res.rows.length !== ids.length) throw unprocessable('Account not found', 'ACCOUNT_NOT_FOUND');
  const byId = new Map(res.rows.map((r) => [r.id, r]));
  const currencies = new Set(res.rows.map((r) => r.currency));
  if (currencies.size !== 1) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');
  const currency = res.rows[0]!.currency;

  const net = new Map<string, bigint>();
  for (const l of input.legs) net.set(l.accountId, (net.get(l.accountId) ?? 0n) + l.amountMinor);

  for (const [id, delta] of net) {
    const a = byId.get(id)!;
    if (a.status === 'closed') throw unprocessable('Account is closed', 'ACCOUNT_CLOSED');
    if (a.status === 'frozen' && delta < 0n && a.type !== 'internal') {
      throw unprocessable('Account is frozen', 'ACCOUNT_FROZEN');
    }
    if (input.enforceFunds !== false && a.type !== 'internal' && delta < 0n) {
      const after = BigInt(a.balance_minor) + delta;
      if (after < -BigInt(a.overdraft_limit_minor)) throw unprocessable('Insufficient funds', 'INSUFFICIENT_FUNDS');
    }
  }

  const tx = await client.query<{ id: string }>(
    `INSERT INTO ledger_transactions (kind, description, reference_type, reference_id, created_by, reverses)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [input.kind, input.description.slice(0, 140), input.referenceType ?? null, input.referenceId ?? null,
      input.createdBy ?? null, input.reverses ?? null],
  );
  const txId = tx.rows[0]!.id;

  for (const l of input.legs) {
    const upd = await client.query<{ balance_minor: string }>(
      `UPDATE accounts SET balance_minor = balance_minor + $2, version = version + 1 WHERE id = $1 RETURNING balance_minor`,
      [l.accountId, l.amountMinor.toString()],
    );
    await client.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, amount_minor, currency, balance_after_minor)
       VALUES ($1,$2,$3,$4,$5)`,
      [txId, l.accountId, l.amountMinor.toString(), currency, upd.rows[0]!.balance_minor],
    );
  }
  return { transactionId: txId };
}

/** Post the exact inverse of an existing transaction. A transaction can be reversed only once. */
export async function reverse(
  client: pg.PoolClient,
  transactionId: string,
  createdBy: string | null,
  description: string,
): Promise<{ transactionId: string }> {
  const entries = await client.query<{ account_id: string; amount_minor: string }>(
    'SELECT account_id, amount_minor FROM ledger_entries WHERE transaction_id = $1',
    [transactionId],
  );
  if (entries.rows.length === 0) throw unprocessable('Transaction not found', 'TX_NOT_FOUND');
  return post(client, {
    kind: 'reversal',
    description,
    legs: entries.rows.map((e) => ({ accountId: e.account_id, amountMinor: -BigInt(e.amount_minor) })),
    createdBy,
    reverses: transactionId,
    enforceFunds: false,
  });
}

export async function systemAccountId(client: pg.PoolClient, code: string): Promise<string> {
  const r = await client.query<{ id: string }>('SELECT id FROM accounts WHERE system_code = $1', [code]);
  if (!r.rows[0]) throw new Error(`System account ${code} missing`);
  return r.rows[0].id;
}
