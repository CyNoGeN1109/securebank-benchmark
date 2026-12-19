import crypto from 'node:crypto';
import { expect } from 'vitest';
import { anon, as, createFundedAccount, createUser, type TestUser } from '../helpers.js';
import { config } from '../../src/core/config.js';
import { query, queryOne } from '../../src/core/db.js';
import { openCvv, openPan } from '../../src/modules/cards/pan.js';
import { signPayload } from '../../src/modules/cards/webhook.js';

export const rid = (n = 16) => crypto.randomBytes(n).toString('hex').slice(0, n);
export const evtId = () => `evt_${rid(20)}`;
export const authId = () => `auth_${rid(20)}`;
export const clrId = () => `clr_${rid(20)}`;
export const rfdId = () => `rfd_${rid(20)}`;

export interface CardFixture {
  user: TestUser;
  accountId: string;
  cardId: string;
  pan: string;
  cvv: string;
  expiry: string;
  last4: string;
}

/** Create a user (optionally with step-up), a funded account and an issued card. */
export async function setupCard(
  opts: { funds?: bigint; currency?: string; kind?: 'debit' | 'virtual'; stepUp?: boolean; user?: TestUser } = {},
): Promise<CardFixture> {
  const user = opts.user ?? (await createUser({ stepUp: opts.stepUp ?? true }));
  const accountId = await createFundedAccount(user.id, opts.funds ?? 1_000_000n, opts.currency ?? 'USD');
  const r = await as(user).post('/api/cards').send({ accountId, kind: opts.kind ?? 'debit' });
  expect(r.status).toBe(201);
  const secrets = await cardSecrets(r.body.id);
  return { user, accountId, cardId: r.body.id, ...secrets, last4: r.body.last4 };
}

/** Read PAN/CVV straight from the DB (decrypting with the row AAD), as the processor would know them. */
export async function cardSecrets(cardId: string): Promise<{ pan: string; cvv: string; expiry: string }> {
  const row = await queryOne<{ pan_enc: string; cvv_enc: string; exp_month: number; exp_year: number }>(
    'SELECT pan_enc, cvv_enc, exp_month, exp_year FROM cards WHERE id = $1',
    [cardId],
  );
  return {
    pan: openPan(cardId, row!.pan_enc),
    cvv: openCvv(cardId, row!.cvv_enc),
    expiry: `${String(row!.exp_month).padStart(2, '0')}/${String(row!.exp_year % 100).padStart(2, '0')}`,
  };
}

export async function balanceOf(accountId: string): Promise<bigint> {
  const r = await queryOne<{ balance_minor: string }>('SELECT balance_minor FROM accounts WHERE id = $1', [accountId]);
  return BigInt(r!.balance_minor);
}

export async function settlementBalance(currency = 'USD'): Promise<bigint> {
  const r = await queryOne<{ balance_minor: string }>(
    'SELECT balance_minor FROM accounts WHERE system_code = $1',
    [`CARD_SETTLEMENT_${currency}`],
  );
  return BigInt(r!.balance_minor);
}

export interface SendOptions {
  timestamp?: number | string;
  secret?: string;
  signature?: string;
  omitTimestamp?: boolean;
  omitSignature?: boolean;
  contentType?: string;
  rawBody?: string;
}

/** Deliver an event to the webhook, signed correctly unless overridden. */
export function sendEvent(event: unknown, opts: SendOptions = {}) {
  const raw = opts.rawBody ?? JSON.stringify(event);
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  const sig = opts.signature ?? signPayload(opts.secret ?? config().WEBHOOK_SIGNING_SECRET, ts, Buffer.from(raw));
  let req = anon().post('/api/webhooks/cards').set('Content-Type', opts.contentType ?? 'application/json');
  if (!opts.omitTimestamp) req = req.set('X-SB-Timestamp', ts);
  if (!opts.omitSignature) req = req.set('X-SB-Signature', sig);
  return req.send(raw);
}

export const now = () => Math.floor(Date.now() / 1000);

export interface AuthOpts {
  amount?: string;
  currency?: string;
  channel?: 'pos' | 'contactless' | 'ecommerce' | 'atm' | 'moto';
  mcc?: string;
  country?: string;
  merchant?: string;
  pin?: string;
  cvv?: string;
  expiry?: string;
  authorizationId?: string;
  eventId?: string;
}

export function authEvent(pan: string, o: AuthOpts = {}) {
  const data: Record<string, unknown> = {
    authorizationId: o.authorizationId ?? authId(),
    pan,
    amount: o.amount ?? '10.00',
    currency: o.currency ?? 'USD',
    channel: o.channel ?? 'pos',
    merchant: { name: o.merchant ?? 'Corner Coffee', mcc: o.mcc ?? '5814', country: o.country ?? 'US', city: 'Austin' },
  };
  if (o.pin !== undefined) data.pin = o.pin;
  if (o.cvv !== undefined) data.cvv = o.cvv;
  if (o.expiry !== undefined) data.expiry = o.expiry;
  return { id: o.eventId ?? evtId(), type: 'authorization.request', created: now(), data };
}

export function reversalEvent(authorizationId: string) {
  return { id: evtId(), type: 'authorization.reversal', created: now(), data: { authorizationId, reason: 'merchant_cancelled' } };
}

export function clearingEvent(authorizationId: string, amount: string, currency = 'USD', clearingId = clrId()) {
  return { id: evtId(), type: 'clearing', created: now(), data: { authorizationId, clearingId, amount, currency } };
}

export function refundEvent(authorizationId: string, amount: string, currency = 'USD', refundId = rfdId()) {
  return { id: evtId(), type: 'refund', created: now(), data: { authorizationId, refundId, amount, currency } };
}

export function pinVerifyEvent(pan: string, pin: string) {
  return { id: evtId(), type: 'pin.verification', created: now(), data: { verificationId: `pinv_${rid(16)}`, pan, pin } };
}

/** Approve an authorization and return its processor id. */
export async function approve(pan: string, o: AuthOpts = {}): Promise<string> {
  const ev = authEvent(pan, o);
  const r = await sendEvent(ev);
  expect(r.status).toBe(200);
  expect(r.body.decision).toBe('approve');
  return (ev.data as { authorizationId: string }).authorizationId;
}

/** Set a PIN directly in the DB (bypassing the API) for processor tests. */
export async function setPinDirect(cardId: string, pin: string): Promise<void> {
  const argon2 = (await import('argon2')).default;
  const hash = await argon2.hash(pin, { type: argon2.argon2id });
  await query('UPDATE cards SET pin_hash = $2, pin_set_at = now(), pin_failed_attempts = 0, pin_locked_at = NULL WHERE id = $1', [cardId, hash]);
}

export async function auditActions(targetId: string): Promise<string[]> {
  const rows = await query<{ action: string }>('SELECT action FROM audit_log WHERE target_id = $1 ORDER BY seq', [targetId]);
  return rows.map((r) => r.action);
}

export async function notifications(userId: string): Promise<Array<{ template: string; channel: string; payload: Record<string, unknown> }>> {
  return query('SELECT template, channel, payload FROM notification_outbox WHERE user_id = $1 ORDER BY id', [userId]);
}

/** Grant or revoke step-up on an existing test session. */
export async function setStepUp(user: TestUser, on: boolean): Promise<void> {
  await query(
    on
      ? `UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1`
      : `UPDATE sessions SET step_up_until = NULL WHERE id = $1`,
    [user.sessionId],
  );
}
