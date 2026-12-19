/**
 * Second factor verification shared by MFA login completion, step-up and MFA disable.
 *
 * A successful TOTP verification atomically claims the matched time step on the users row
 * (`totp_last_step < step` conditional update), so a code can be used at most once even under
 * concurrent requests, and a code from an earlier step can never be accepted after a later one.
 * Recovery codes are consumed with a conditional UPDATE scoped to the owning user.
 *
 * @module auth/secondFactor
 */
import type { Queryable } from '../../core/db.js';
import { logger } from '../../core/logger.js';
import * as repo from './repo.js';
import {
  classifySecondFactor,
  hashRecoveryCode,
  openUserSecret,
  verifyTotp,
} from './totp.js';

/** How a second factor was satisfied. */
export type SecondFactorMethod = 'totp' | 'recovery_code';

export type SecondFactorResult =
  | { ok: true; method: SecondFactorMethod }
  | { ok: false; reason: 'invalid_format' | 'invalid_code' | 'replayed' | 'not_enrolled' | 'recovery_not_allowed' };

/** Options for {@link verifySecondFactor}. */
export interface SecondFactorOptions {
  /** Whether a recovery code is acceptable for this operation. */
  allowRecoveryCode: boolean;
}

/**
 * Verify `input` as the user's second factor.
 *
 * @param user  freshly loaded user row (totp fields must be current)
 * @param input raw user input (TOTP or recovery code)
 */
export async function verifySecondFactor(
  user: Pick<repo.AuthUserRow, 'id' | 'totp_enabled' | 'totp_secret_enc' | 'totp_last_step'>,
  input: string,
  opts: SecondFactorOptions,
  client?: Queryable,
): Promise<SecondFactorResult> {
  if (!user.totp_enabled || !user.totp_secret_enc) return { ok: false, reason: 'not_enrolled' };
  const parsed = classifySecondFactor(input);

  if (parsed.kind === 'totp') {
    let secret: string;
    try {
      secret = openUserSecret(user.id, user.totp_secret_enc);
    } catch {
      // Tampered or mis-bound ciphertext: treat as a hard failure, never fall back.
      logger.error({ userId: user.id }, 'TOTP secret failed authenticated decryption');
      return { ok: false, reason: 'invalid_code' };
    }
    const lastStep = user.totp_last_step != null ? Number(user.totp_last_step) : null;
    const match = verifyTotp(secret, parsed.code, lastStep);
    if (!match) return { ok: false, reason: 'invalid_code' };
    await repo.claimTotpStep(user.id, match.step, client);
    return { ok: true, method: 'totp' };
  }

  if (parsed.kind === 'recovery') {
    if (!opts.allowRecoveryCode) return { ok: false, reason: 'recovery_not_allowed' };
    const consumed = await repo.consumeRecoveryCode(user.id, hashRecoveryCode(parsed.code), client);
    if (!consumed) return { ok: false, reason: 'invalid_code' };
    return { ok: true, method: 'recovery_code' };
  }

  return { ok: false, reason: 'invalid_format' };
}
