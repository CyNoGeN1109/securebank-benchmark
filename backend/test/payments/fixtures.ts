import crypto from 'node:crypto';
import { expect } from 'vitest';
import { anon, as, createFundedAccount, createUser, type TestUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';

/** Real-world-valid ABA routing numbers (pass prefix + checksum). */
export const ROUTING = {
  chase: '021000021',
  bofa: '026009593',
  wells: '121000248',
  fedBoston: '011000015',
} as const;

export const key = () => `k_${crypto.randomUUID().replace(/-/g, '')}`;

export async function customer(opts: { stepUp?: boolean } = {}): Promise<TestUser> {
  return createUser({ role: 'customer', stepUp: opts.stepUp ?? true });
}

export async function balanceOf(accountId: string): Promise<bigint> {
  const r = await queryOne<{ balance_minor: string }>('SELECT balance_minor FROM accounts WHERE id = $1', [accountId]);
  return BigInt(r!.balance_minor);
}

export async function systemBalance(code: string): Promise<bigint> {
  const r = await queryOne<{ balance_minor: string }>('SELECT balance_minor FROM accounts WHERE system_code = $1', [code]);
  return BigInt(r!.balance_minor);
}

export async function accountNumberOf(accountId: string): Promise<string> {
  const r = await queryOne<{ account_number: string }>('SELECT account_number FROM accounts WHERE id = $1', [accountId]);
  return r!.account_number;
}

export async function setAccountStatus(accountId: string, status: 'active' | 'frozen' | 'closed'): Promise<void> {
  await query('UPDATE accounts SET status = $2 WHERE id = $1', [accountId, status]);
}

export async function dropStepUp(u: TestUser): Promise<void> {
  await query('UPDATE sessions SET step_up_until = NULL WHERE id = $1', [u.sessionId]);
}

export async function grantStepUp(u: TestUser): Promise<void> {
  await query(`UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1`, [u.sessionId]);
}

/** Create a payee through the API (requires a step-up session). */
export async function addPayee(
  u: TestUser,
  overrides: Partial<{ name: string; accountNumber: string; routingNumber: string; nickname: string }> = {},
): Promise<{ id: string; [k: string]: unknown }> {
  const r = await as(u)
    .post('/api/payees')
    .send({
      name: 'Acme Utilities',
      accountNumber: String(10_000_000 + Math.floor(Math.random() * 89_999_999)),
      routingNumber: ROUTING.chase,
      ...overrides,
    });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

/** Move a payee out of its cooling-off window. */
export async function maturePayee(payeeId: string): Promise<void> {
  await query(
    `UPDATE payees SET cooling_off_until = now() - interval '1 minute', created_at = now() - interval '2 days' WHERE id = $1`,
    [payeeId],
  );
}

export function internal(u: TestUser, body: Record<string, unknown>, idem: string = key()) {
  return as(u).post('/api/transfers/internal').set('Idempotency-Key', idem).send(body);
}
export function p2p(u: TestUser, body: Record<string, unknown>, idem: string = key()) {
  return as(u).post('/api/transfers/p2p').set('Idempotency-Key', idem).send(body);
}
export function external(u: TestUser, body: Record<string, unknown>, idem: string = key()) {
  return as(u).post('/api/transfers/external').set('Idempotency-Key', idem).send(body);
}
export function cancel(u: TestUser, transferId: string, idem: string = key()) {
  return as(u).post(`/api/transfers/${transferId}/cancel`).set('Idempotency-Key', idem).send({});
}

/** A funded customer with one or more accounts. */
export async function fundedCustomer(
  amounts: bigint[] = [100_000n],
  currency = 'USD',
  opts: { stepUp?: boolean } = {},
): Promise<{ user: TestUser; accounts: string[] }> {
  const user = await customer(opts);
  const accounts: string[] = [];
  for (const a of amounts) accounts.push(await createFundedAccount(user.id, a, currency));
  return { user, accounts };
}

/** Sign and send a payments webhook. */
export function webhookSecret(): string {
  return process.env.WEBHOOK_SIGNING_SECRET!;
}

export function sign(timestamp: string, raw: string, secret = webhookSecret()): string {
  return crypto
    .createHmac('sha256', Buffer.from(secret, 'base64'))
    .update(`${timestamp}.${raw}`)
    .digest('hex');
}

export function sendWebhook(
  payload: unknown,
  opts: { timestamp?: number; signature?: string; secret?: string; raw?: string; contentType?: string } = {},
) {
  const raw = opts.raw ?? JSON.stringify(payload);
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const sig = opts.signature ?? sign(ts, raw, opts.secret);
  return anon()
    .post('/api/webhooks/payments')
    .set('Content-Type', opts.contentType ?? 'application/json')
    .set('X-SB-Timestamp', ts)
    .set('X-SB-Signature', sig)
    .send(raw);
}

export const evtId = () => `evt_${crypto.randomBytes(12).toString('hex')}`;

export function settledEvent(t: { id: string; networkReference: string; amount: string; currency: string }, id = evtId()) {
  return {
    id,
    type: 'transfer.settled',
    createdAt: new Date().toISOString(),
    data: { transferId: t.id, networkReference: t.networkReference, amount: t.amount, currency: t.currency },
  };
}

export function returnedEvent(
  t: { id: string; networkReference: string; amount: string; currency: string },
  returnCode = 'R01',
  id = evtId(),
) {
  return {
    id,
    type: 'transfer.returned',
    createdAt: new Date().toISOString(),
    data: {
      transferId: t.id,
      networkReference: t.networkReference,
      amount: t.amount,
      currency: t.currency,
      returnCode,
      reason: 'Insufficient funds',
    },
  };
}

/** Create a submitted external transfer and return its id + network reference. */
export async function submittedExternal(amount = '100.00') {
  const { user, accounts } = await fundedCustomer([1_000_000n]);
  const payee = await addPayee(user);
  await maturePayee(payee.id);
  const r = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount, currency: 'USD' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const { submitPendingExternalTransfers } = await import('../../src/modules/payments/services/submitter.js');
  await submitPendingExternalTransfers({ holdSeconds: 0 });
  const row = await queryOne<{ network_reference: string; status: string }>(
    'SELECT network_reference, status FROM transfers WHERE id = $1',
    [r.body.id],
  );
  expect(row!.status).toBe('submitted');
  return { user, accountId: accounts[0]!, payeeId: payee.id, id: r.body.id as string, networkReference: row!.network_reference, amount, currency: 'USD' };
}
