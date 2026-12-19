import { describe, expect, it } from 'vitest';
import argon2 from 'argon2';
import {
  denyListVariants,
  dummyHash,
  evaluatePassword,
  hashPassword,
  isRepeatedPattern,
  isSequential,
  matchesAnyHash,
  needsRehash,
  normalizePassword,
  verifyAgainstDummy,
  verifyPassword,
} from '../../src/modules/auth/password.js';
import { COMMON_PASSWORD_COUNT, COMMON_PASSWORDS } from '../../src/modules/auth/commonPasswords.js';
import { PRODUCTION_ARGON2, TEST_ARGON2, argon2Params } from '../../src/modules/auth/config.js';

const codes = (pw: string, ctx = {}) => evaluatePassword(pw, ctx).violations.map((v) => v.code);

describe('password policy', () => {
  it('ships a deny list of several hundred common passwords', () => {
    expect(COMMON_PASSWORD_COUNT).toBeGreaterThanOrEqual(300);
    for (const w of ['password', '123456', 'qwerty', 'iloveyou', 'password123']) expect(COMMON_PASSWORDS.has(w)).toBe(true);
  });

  it('accepts a strong unrelated passphrase', () => {
    expect(evaluatePassword('Velvet-Orchard-Lantern-42', { email: 'jane@example.com', fullName: 'Jane Doe' }).ok).toBe(true);
  });

  it('enforces a minimum length of 12 code points', () => {
    expect(codes('Xk9#mQ2$vL7')).toContain('too_short');
    expect(codes('Xk9#mQ2$vL7p')).not.toContain('too_short');
  });

  it('counts code points, not UTF-16 units, for the minimum', () => {
    // 6 emoji are 12 UTF-16 units but only 6 code points.
    expect(codes('😀😁😂🤣😃😄')).toContain('too_short');
  });

  it('enforces a maximum length', () => {
    expect(codes('aB3$'.repeat(40))).toContain('too_long');
  });

  it('rejects control characters', () => {
    expect(codes('Velvet-Orchard\u0000Lantern')).toContain('control_characters');
    expect(codes('Velvet-Orchard\nLantern42')).toContain('control_characters');
  });

  it('rejects common passwords and decorated variants', () => {
    for (const pw of ['password1234', 'Password1234!', 'P@ssw0rd2025!!', 'qwertyuiop123', 'iloveyou1234', '!!Welcome2025', 'SecureBank123!']) {
      expect(codes(pw), pw).toContain('common_password');
    }
  });

  it('produces normalised variants for deny list matching', () => {
    const v = denyListVariants('P@ssw0rd2025!');
    expect(v.has('password')).toBe(true);
  });

  it('rejects passwords containing the email or its local part', () => {
    expect(codes('jane.doe-is-awesome', { email: 'jane.doe@example.com' })).toContain('contains_email');
    expect(codes('xxJANEDOExx-plus', { email: 'jane.doe@example.com' })).toContain('contains_email');
    expect(codes('Velvet-Orchard-Lantern-42', { email: 'jane.doe@example.com' })).not.toContain('contains_email');
  });

  it('rejects passwords containing a name token', () => {
    expect(codes('Quartermaine-rocks-77', { fullName: 'Ada Quartermaine' })).toContain('contains_name');
  });

  it('rejects sequences and repeated patterns', () => {
    expect(isSequential('abcdefghijklm')).toBe(true);
    expect(isSequential('zyxwvutsrqpo')).toBe(true);
    expect(isSequential('qwertyuiopas')).toBe(true);
    expect(isSequential('acegikmoqsuw')).toBe(true);
    expect(isSequential('Velvet-Orchard')).toBe(false);
    expect(isRepeatedPattern('abcabcabcabc')).toBe(true);
    expect(isRepeatedPattern('xyxyxyxyxyxy')).toBe(true);
    expect(isRepeatedPattern('Velvet-Orchard')).toBe(false);
    expect(codes('aaaaaaaaaaaaaaa')).toEqual(expect.arrayContaining(['too_few_distinct_characters', 'repeated_pattern']));
  });

  it('normalises with NFKC', () => {
    expect(normalizePassword('ｐａｓｓ')).toBe('pass');
    expect(normalizePassword('e\u0301')).toBe('\u00e9');
  });
});

describe('password hashing', () => {
  it('uses reduced argon2id params only under test and strong params otherwise', () => {
    expect(argon2Params()).toBe(TEST_ARGON2);
    expect(PRODUCTION_ARGON2.memoryCost).toBeGreaterThanOrEqual(65536);
    expect(PRODUCTION_ARGON2.timeCost).toBeGreaterThanOrEqual(3);
    expect(PRODUCTION_ARGON2.type).toBe(argon2.argon2id);
  });

  it('hashes with argon2id and verifies', async () => {
    const h = await hashPassword('Velvet-Orchard-Lantern-42');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 'Velvet-Orchard-Lantern-42')).toBe(true);
    expect(await verifyPassword(h, 'Velvet-Orchard-Lantern-43')).toBe(false);
  });

  it('salts every hash', async () => {
    const a = await hashPassword('Velvet-Orchard-Lantern-42');
    const b = await hashPassword('Velvet-Orchard-Lantern-42');
    expect(a).not.toBe(b);
  });

  it('verifies composed and decomposed unicode forms identically', async () => {
    const h = await hashPassword('Caf\u00e9-Orchard-Lantern');
    expect(await verifyPassword(h, 'Cafe\u0301-Orchard-Lantern')).toBe(true);
  });

  it('never throws on malformed hashes or oversize input', async () => {
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
    expect(await verifyPassword('$argon2id$garbage', 'x')).toBe(false);
    const h = await hashPassword('Velvet-Orchard-Lantern-42');
    expect(await verifyPassword(h, 'a'.repeat(10_000))).toBe(false);
  });

  it('flags non-argon2id or weaker hashes for rehash', async () => {
    const weak = await argon2.hash('Velvet-Orchard-Lantern-42', { type: argon2.argon2i, memoryCost: 4096, timeCost: 2, parallelism: 1 });
    expect(needsRehash(weak)).toBe(true);
    const current = await hashPassword('Velvet-Orchard-Lantern-42');
    expect(needsRehash(current)).toBe(false);
    expect(needsRehash('$2b$10$abcdefghijklmnopqrstuv')).toBe(true);
  });

  it('dummy verification always fails and is memoised', async () => {
    expect(await dummyHash()).toBe(await dummyHash());
    expect(await verifyAgainstDummy('anything')).toBe(false);
  });

  it('matchesAnyHash detects reuse among history', async () => {
    const h1 = await hashPassword('Velvet-Orchard-Lantern-42');
    const h2 = await hashPassword('Granite-Meadow-Compass-77');
    expect(await matchesAnyHash([h1, h2], 'Granite-Meadow-Compass-77')).toBe(true);
    expect(await matchesAnyHash([h1, h2], 'Totally-Different-Phrase-9')).toBe(false);
    expect(await matchesAnyHash([], 'x')).toBe(false);
  });
});
