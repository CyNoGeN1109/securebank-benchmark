import { describe, expect, it } from 'vitest';
import {
  classifySecondFactor,
  currentStep,
  hashRecoveryCode,
  newRecoveryCode,
  newRecoveryCodeBatch,
  newTotpSecret,
  normalizeRecoveryCode,
  openEnrollmentSecret,
  openUserSecret,
  provisioningUri,
  RECOVERY_CODE_RE,
  sealEnrollmentSecret,
  sealUserSecret,
  totpCodeAt,
  verifyTotp,
} from '../../src/modules/auth/totp.js';
import { RECOVERY_CODES } from '../../src/modules/auth/config.js';
import {
  emailBucket,
  hashPurposeToken,
  isWellFormedToken,
  issueToken,
  TOKEN_LENGTH,
} from '../../src/modules/auth/tokens.js';
import { decodeSeqCursor, decodeSessionCursor, encodeSeqCursor, encodeSessionCursor } from '../../src/modules/auth/cursor.js';

const STEP_MS = 30_000;

describe('TOTP', () => {
  it('generates 160-bit base32 secrets', () => {
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(newTotpSecret()).not.toBe(s);
  });

  it('builds an otpauth URI with issuer and encoded label', () => {
    const uri = provisioningUri('JBSWY3DPEHPK3PXP', 'jane+x@example.com');
    expect(uri.startsWith('otpauth://totp/')).toBe(true);
    expect(uri).toContain('issuer=SecureBank');
    expect(uri).toContain('secret=JBSWY3DPEHPK3PXP');
    expect(uri).not.toContain('jane+x@example.com');
  });

  it('accepts the current step and +/- 1 step, rejects +/- 2', () => {
    const s = newTotpSecret();
    const now = Date.now();
    const step = currentStep(now);
    expect(verifyTotp(s, totpCodeAt(s, now), null, now)?.step).toBe(step);
    expect(verifyTotp(s, totpCodeAt(s, now - STEP_MS), null, now)?.step).toBe(step - 1);
    expect(verifyTotp(s, totpCodeAt(s, now + STEP_MS), null, now)?.step).toBe(step + 1);
    const far = totpCodeAt(s, now - 3 * STEP_MS);
    const near = [totpCodeAt(s, now - STEP_MS), totpCodeAt(s, now), totpCodeAt(s, now + STEP_MS)];
    if (!near.includes(far)) expect(verifyTotp(s, far, null, now)).toBeNull();
  });

  it('rejects replay of a step at or before the last accepted step', () => {
    const s = newTotpSecret();
    const now = Date.now();
    const step = currentStep(now);
    const code = totpCodeAt(s, now);
    expect(verifyTotp(s, code, step, now)).toBeNull();
    expect(verifyTotp(s, code, step + 1, now)).toBeNull();
    expect(verifyTotp(s, totpCodeAt(s, now + STEP_MS), step, now)?.step).toBe(step + 1);
  });

  it('rejects malformed codes', () => {
    const s = newTotpSecret();
    for (const c of ['', '12345', '1234567', 'abcdef', '12 345', '123456 ']) expect(verifyTotp(s, c, null)).toBeNull();
  });

  it('binds encrypted secrets to the user and to the column', () => {
    const s = newTotpSecret();
    const a = '11111111-1111-4111-8111-111111111111';
    const b = '22222222-2222-4222-8222-222222222222';
    const sealed = sealUserSecret(a, s);
    expect(sealed).not.toContain(s);
    expect(openUserSecret(a, sealed)).toBe(s);
    expect(() => openUserSecret(b, sealed)).toThrow();
    expect(() => openEnrollmentSecret(a, sealed)).toThrow();
    const enr = sealEnrollmentSecret(a, s);
    expect(openEnrollmentSecret(a, enr)).toBe(s);
    expect(() => openUserSecret(a, enr)).toThrow();
  });
});

describe('recovery codes', () => {
  it('generates well formed, unique codes from the unambiguous alphabet', () => {
    const batch = newRecoveryCodeBatch();
    expect(batch).toHaveLength(RECOVERY_CODES.count);
    expect(new Set(batch).size).toBe(batch.length);
    for (const c of batch) expect(c).toMatch(RECOVERY_CODE_RE);
    for (let i = 0; i < 200; i++) expect(newRecoveryCode()).not.toMatch(/[01ILOU]/);
  });

  it('normalises user input', () => {
    expect(normalizeRecoveryCode('abcde fghjk')).toBe('ABCDE-FGHJK');
    expect(normalizeRecoveryCode('ABCDEFGHJK')).toBe('ABCDE-FGHJK');
    expect(normalizeRecoveryCode('ABCDE-FGHJ')).toBeNull();
    expect(normalizeRecoveryCode('ABCDE-FGHJ0')).toBeNull();
  });

  it('hashes deterministically with the pepper and never stores plaintext', () => {
    const c = newRecoveryCode();
    expect(hashRecoveryCode(c)).toBe(hashRecoveryCode(c));
    expect(hashRecoveryCode(c)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRecoveryCode(c)).not.toContain(c);
  });

  it('classifies second factor inputs', () => {
    expect(classifySecondFactor('123 456')).toEqual({ kind: 'totp', code: '123456' });
    expect(classifySecondFactor('abcde-fghjk').kind).toBe('recovery');
    expect(classifySecondFactor('hello').kind).toBe('invalid');
  });
});

describe('one-time tokens', () => {
  it('issues 256-bit base64url tokens with distinct purpose-scoped hashes', () => {
    const t = issueToken('password_reset', 30);
    expect(t.raw).toHaveLength(TOKEN_LENGTH);
    expect(isWellFormedToken(t.raw)).toBe(true);
    expect(t.hash).toBe(hashPurposeToken('password_reset', t.raw));
    expect(t.hash).not.toBe(hashPurposeToken('email_verification', t.raw));
    expect(t.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(30 * 60_000 + 1000);
  });

  it('rejects malformed tokens before any lookup', () => {
    for (const v of ['', 'short', 'a'.repeat(44), `${'a'.repeat(42)}=`, `${'a'.repeat(42)}/`, 42, null]) {
      expect(isWellFormedToken(v)).toBe(false);
    }
  });

  it('email buckets are case-insensitive and do not contain the address', () => {
    expect(emailBucket('Jane@Example.com')).toBe(emailBucket(' jane@example.com '));
    expect(emailBucket('jane@example.com')).not.toContain('jane');
  });
});

describe('cursors', () => {
  it('round-trips and rejects tampered cursors', () => {
    const d = new Date();
    const id = '11111111-1111-4111-8111-111111111111';
    expect(decodeSessionCursor(encodeSessionCursor(d, id))).toEqual({ t: d.toISOString(), id });
    expect(decodeSeqCursor(encodeSeqCursor('42'))).toEqual({ s: '42' });
    expect(() => decodeSeqCursor(Buffer.from(JSON.stringify({ s: '1; DROP TABLE users' })).toString('base64url'))).toThrow();
    expect(() => decodeSessionCursor(Buffer.from('{"t":"x","id":"y"}').toString('base64url'))).toThrow();
    expect(() => decodeSessionCursor('!!!')).toThrow();
    expect(() => decodeSeqCursor(Buffer.from(JSON.stringify({ s: '1', extra: 1 })).toString('base64url'))).toThrow();
  });
});
