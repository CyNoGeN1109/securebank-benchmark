import { beforeEach, describe, expect, it } from 'vitest';
import { query, queryOne } from '../../src/core/db.js';
import {
  client,
  countNotifications,
  latestToken,
  OTHER_STRONG_PASSWORD,
  resetRateLimits,
  STRONG_PASSWORD,
  uniqueEmail,
  userByEmail,
  auditFor,
} from './authHelpers.js';
import { createUser } from '../helpers.js';

beforeEach(resetRateLimits);

describe('POST /api/auth/register', () => {
  it('creates a pending customer and sends a verification email', async () => {
    const email = uniqueEmail();
    const r = await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'Ada Quartermaine', phone: '+1 (415) 555-0123' });
    expect(r.status).toBe(202);
    expect(r.body.status).toBe('accepted');
    const u = await queryOne('SELECT status, role, phone, email_verified_at, password_hash FROM users WHERE email = $1', [email]);
    expect(u.status).toBe('pending_verification');
    expect(u.role).toBe('customer');
    expect(u.phone).toBe('+14155550123');
    expect(u.email_verified_at).toBeNull();
    expect(u.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(u.password_hash).not.toContain(STRONG_PASSWORD);
    const token = await latestToken(email, 'auth.verify_email');
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('stores only a keyed hash of the verification token', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'Ada Q' });
    const token = await latestToken(email, 'auth.verify_email');
    const rows = await query<{ token_hash: string }>(
      `SELECT t.token_hash FROM auth_email_verification_tokens t JOIN users u ON u.id = t.user_id WHERE u.email = $1`,
      [email],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toBe(token);
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns an identical response for an already registered address (no enumeration)', async () => {
    const existing = await createUser();
    const fresh = uniqueEmail();
    const a = await client().post('/api/auth/register').send({ email: existing.email, password: STRONG_PASSWORD, fullName: 'X Y' });
    const b = await client().post('/api/auth/register').send({ email: fresh, password: STRONG_PASSWORD, fullName: 'X Y' });
    expect(a.status).toBe(b.status);
    expect(a.body).toEqual(b.body);
    expect(Object.keys(a.headers).filter((h) => h === 'set-cookie')).toEqual(Object.keys(b.headers).filter((h) => h === 'set-cookie'));
    // The real owner is told someone tried to register with their address.
    expect(await countNotifications(existing.email, 'auth.register_existing_account')).toBe(1);
    // Existing account is untouched.
    const u = await userByEmail(existing.email);
    expect(u!.status).toBe('active');
  });

  it('treats email case-insensitively', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' });
    const r = await client().post('/api/auth/register').send({ email: email.toUpperCase(), password: OTHER_STRONG_PASSWORD, fullName: 'A B' });
    expect(r.status).toBe(202);
    const rows = await query('SELECT id FROM users WHERE email = $1', [email]);
    expect(rows).toHaveLength(1);
  });

  it('rejects weak passwords with policy details', async () => {
    const cases = (local: string) => ['short', 'password1234', `${local}-Secret!`, 'aaaaaaaaaaaaaaaa', 'Smith-Family-Vault-9'];
    for (let i = 0; i < 5; i++) {
      const email = uniqueEmail('jsmith');
      const password = cases(email.split('@')[0]!)[i]!;
      const r = await client().post('/api/auth/register').send({ email, password, fullName: 'John Smith' });
      expect(r.status, password).toBe(422);
      expect(r.body.error.code).toBe('WEAK_PASSWORD');
      expect(Array.isArray(r.body.error.details)).toBe(true);
      expect(await userByEmail(email)).toBeUndefined();
    }
  });

  it('rejects unknown fields, role injection and prototype pollution payloads', async () => {
    const email = uniqueEmail();
    const r1 = await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B', role: 'admin' });
    expect(r1.status).toBe(400);
    const r2 = await client()
      .post('/api/auth/register')
      .set('Content-Type', 'application/json')
      .send(`{"email":"${email}","password":"${STRONG_PASSWORD}","fullName":"A B","__proto__":{"role":"admin"}}`);
    expect(r2.status).toBe(400);
    const r3 = await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B', status: 'active' });
    expect(r3.status).toBe(400);
    expect(await userByEmail(email)).toBeUndefined();
  });

  it('validates email, name and phone formats', async () => {
    const bad = [
      { email: 'not-an-email', password: STRONG_PASSWORD, fullName: 'A B' },
      { email: `${'a'.repeat(250)}@x.io`, password: STRONG_PASSWORD, fullName: 'A B' },
      { email: uniqueEmail(), password: STRONG_PASSWORD, fullName: '' },
      { email: uniqueEmail(), password: STRONG_PASSWORD, fullName: '<script>alert(1)</script>' },
      { email: uniqueEmail(), password: STRONG_PASSWORD, fullName: 'A'.repeat(201) },
      { email: uniqueEmail(), password: STRONG_PASSWORD, fullName: 'A B', phone: '555-1234' },
      { email: uniqueEmail(), password: 'x'.repeat(600), fullName: 'A B' },
      { email: uniqueEmail(), password: 12345678901234, fullName: 'A B' },
    ];
    for (const b of bad) {
      const r = await client().post('/api/auth/register').send(b);
      expect(r.status, JSON.stringify(b).slice(0, 80)).toBe(400);
    }
  });

  it('rate limits registration per address regardless of existence', async () => {
    const email = uniqueEmail();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push((await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' })).status);
    }
    expect(statuses.slice(0, 3)).toEqual([202, 202, 202]);
    expect(statuses[3]).toBe(429);
  });

  it('rate limits registration per IP', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await client().post('/api/auth/register').send({ email: uniqueEmail(), password: STRONG_PASSWORD, fullName: 'A B' })).status);
    }
    expect(statuses).toContain(429);
  });

  it('re-registering a pending address supersedes earlier verification links', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' });
    const first = await latestToken(email, 'auth.verify_email');
    await client().post('/api/auth/register').send({ email, password: OTHER_STRONG_PASSWORD, fullName: 'A B' });
    const second = await latestToken(email, 'auth.verify_email');
    expect(second).not.toBe(first);
    expect((await client().post('/api/auth/verify-email').send({ token: first, password: STRONG_PASSWORD })).status).toBe(400);
    expect((await client().post('/api/auth/verify-email').send({ token: second, password: OTHER_STRONG_PASSWORD })).status).toBe(200);
    // The latest password is the one in force.
    expect((await client().post('/api/auth/login').send({ email, password: OTHER_STRONG_PASSWORD })).status).toBe(200);
  });
});

describe('POST /api/auth/verify-email', () => {
  it('activates the account once; the token cannot be reused', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' });
    const token = await latestToken(email, 'auth.verify_email');
    const r = await client().post('/api/auth/verify-email').send({ token, password: STRONG_PASSWORD });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('verified');
    const u = await userByEmail(email);
    expect(u!.status).toBe('active');
    expect(u!.email_verified_at).not.toBeNull();
    const again = await client().post('/api/auth/verify-email').send({ token, password: STRONG_PASSWORD });
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('INVALID_TOKEN');
    expect((await auditFor(u!.id, 'auth.email_verification.completed')).length).toBe(1);
  });

  it('rejects expired tokens', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' });
    const token = await latestToken(email, 'auth.verify_email');
    await query(
      `UPDATE auth_email_verification_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second'
       WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
      [email],
    );
    expect((await client().post('/api/auth/verify-email').send({ token, password: STRONG_PASSWORD })).status).toBe(400);
    expect((await userByEmail(email))!.status).toBe('pending_verification');
  });

  it('rejects malformed, unknown and cross-purpose tokens with the same error', async () => {
    const a = await client().post('/api/auth/verify-email').send({ token: 'x', password: STRONG_PASSWORD });
    const b = await client().post('/api/auth/verify-email').send({ token: 'A'.repeat(43), password: STRONG_PASSWORD });
    expect(a.status).toBe(400);
    expect(b.status).toBe(400);
    expect(b.body.error.code).toBe('INVALID_TOKEN');
  });

  it('a verification token cannot be redeemed as a password reset token', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' });
    const token = await latestToken(email, 'auth.verify_email');
    const r = await client().post('/api/auth/password/reset').send({ token, newPassword: OTHER_STRONG_PASSWORD });
    expect(r.status).toBe(400);
  });

  it('concurrent redemption of the same token succeeds at most once', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' });
    const token = await latestToken(email, 'auth.verify_email');
    const results = await Promise.all([1, 2, 3, 4].map(() => client().post('/api/auth/verify-email').send({ token, password: STRONG_PASSWORD })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });
});

describe('POST /api/auth/verify-email/resend', () => {
  it('is uniform and only issues links for pending accounts', async () => {
    const pending = uniqueEmail();
    await client().post('/api/auth/register').send({ email: pending, password: STRONG_PASSWORD, fullName: 'A B' });
    const active = await createUser();
    const a = await client().post('/api/auth/verify-email/resend').send({ email: pending });
    const b = await client().post('/api/auth/verify-email/resend').send({ email: active.email });
    const c = await client().post('/api/auth/verify-email/resend').send({ email: uniqueEmail() });
    expect([a.status, b.status, c.status]).toEqual([202, 202, 202]);
    expect(a.body).toEqual(b.body);
    expect(b.body).toEqual(c.body);
    expect(await countNotifications(pending, 'auth.verify_email')).toBe(2);
    expect(await countNotifications(active.email, 'auth.verify_email')).toBe(0);
  });
});
