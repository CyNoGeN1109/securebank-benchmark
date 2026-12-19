/**
 * Card PIN policy, hashing and terminal verification.
 *
 *  - PINs are 4-6 digits and must not be trivially guessable: repeated digits, ascending or
 *    descending runs, repeated short patterns, a blocklist of the most common PINs, or values
 *    derived from data printed on the card (last four of the PAN, expiry MMYY / YYMM).
 *  - PINs are stored only as argon2id hashes. Parameters are tuned for a short secret that is
 *    additionally protected by the online attempt counter.
 *  - Terminal verification increments a per-card failure counter; at PIN_MAX_FAILED_ATTEMPTS
 *    the PIN is locked and every subsequent PIN-based authorization is declined until the
 *    customer sets a new PIN (step-up protected).
 */

import argon2 from 'argon2';
import type pg from 'pg';
import { PIN_MAX_FAILED_ATTEMPTS, PIN_MAX_LENGTH, PIN_MIN_LENGTH } from './constants.js';
import * as repo from './repo.js';
import type { CardRow } from './types.js';

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

/**
 * The most frequently chosen PINs (from public PIN-frequency studies) that are not already
 * caught by the structural checks below.
 */
const COMMON_PINS: ReadonlySet<string> = new Set([
  '1004', '2000', '2580', '0852', '1010', '6969', '1122', '1313', '4321', '2001', '1999',
  '1984', '1998', '2020', '2021', '2022', '2023', '2024', '2025', '2026', '0007', '1007',
  '7777', '5683', '0911', '9111', '1066', '1776', '0101', '1101', '1231', '0420', '8008',
  '112233', '121212', '123123', '159753', '654321', '666666', '696969', '111222', '147258',
  '159357', '000007', '102030', '852456', '789456', '123321', '456654',
]);

export type PinWeakness =
  | 'format'
  | 'repeated_digits'
  | 'sequential'
  | 'repeating_pattern'
  | 'common'
  | 'derived_from_card'
  | 'palindrome_pair';

/** Context printed on the card; PINs derived from it are rejected. */
export interface PinCardContext {
  last4: string;
  expMonth: number;
  expYear: number;
}

/** True when every step between consecutive digits equals `step` (mod 10 wrap-around NOT allowed). */
function isArithmeticRun(pin: string, step: 1 | -1): boolean {
  for (let i = 1; i < pin.length; i++) {
    if (pin.charCodeAt(i) - pin.charCodeAt(i - 1) !== step) return false;
  }
  return true;
}

/** True when the PIN is a repetition of a shorter block (e.g. 1212, 123123, 454545). */
function isRepeatingPattern(pin: string): boolean {
  for (let size = 1; size <= pin.length / 2; size++) {
    if (pin.length % size !== 0) continue;
    const block = pin.slice(0, size);
    if (block.repeat(pin.length / size) === pin) return true;
  }
  return false;
}

/**
 * Evaluate PIN strength. Returns `undefined` when acceptable, otherwise the first weakness
 * found. The specific weakness is surfaced to the customer so they can choose better.
 */
export function pinWeakness(pin: string, card?: PinCardContext): PinWeakness | undefined {
  const re = new RegExp(`^\\d{${PIN_MIN_LENGTH},${PIN_MAX_LENGTH}}$`);
  if (!re.test(pin)) return 'format';
  if (/^(\d)\1+$/.test(pin)) return 'repeated_digits';
  if (isArithmeticRun(pin, 1) || isArithmeticRun(pin, -1)) return 'sequential';
  if (isRepeatingPattern(pin)) return 'repeating_pattern';
  if (COMMON_PINS.has(pin)) return 'common';
  // "abba" / "abccba" style mirrored pairs on 4-digit PINs are among the most guessed shapes.
  if (pin.length === 4 && pin[0] === pin[3] && pin[1] === pin[2]) return 'palindrome_pair';
  if (card) {
    const mm = String(card.expMonth).padStart(2, '0');
    const yy = String(card.expYear % 100).padStart(2, '0');
    const derived = new Set([card.last4, `${mm}${yy}`, `${yy}${mm}`, String(card.expYear)]);
    for (const d of derived) if (pin === d || pin.startsWith(d) || pin.endsWith(d)) return 'derived_from_card';
  }
  return undefined;
}

/** argon2id hash of a PIN. Only call after {@link pinWeakness} accepted it. */
export async function hashPin(pin: string): Promise<string> {
  return argon2.hash(pin, ARGON2_OPTIONS);
}

/** Dummy hash used to equalize timing when a card has no PIN set. */
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= argon2.hash('not-a-real-pin-000000', ARGON2_OPTIONS);
  return dummyHash;
}

export type PinCheckOutcome =
  | { ok: true }
  | { ok: false; reason: 'pin_not_set' | 'pin_locked' | 'incorrect_pin'; locked: boolean; attempts: number };

/**
 * Verify a PIN presented at a terminal and update the card's attempt counter. MUST be called
 * with the card row locked FOR UPDATE inside the caller's transaction, and the caller MUST
 * commit even when the outcome is a failure so the counter increment persists.
 */
export async function verifyTerminalPin(
  client: pg.PoolClient,
  card: Pick<CardRow, 'id' | 'pin_hash' | 'pin_locked_at' | 'pin_failed_attempts'>,
  pin: string,
): Promise<PinCheckOutcome> {
  if (card.pin_locked_at) {
    // Still burn a hash so a locked card cannot be distinguished by latency.
    await argon2.verify(await getDummyHash(), pin).catch(() => false);
    return { ok: false, reason: 'pin_locked', locked: true, attempts: card.pin_failed_attempts };
  }
  if (!card.pin_hash) {
    await argon2.verify(await getDummyHash(), pin).catch(() => false);
    return { ok: false, reason: 'pin_not_set', locked: false, attempts: card.pin_failed_attempts };
  }
  const match = await argon2.verify(card.pin_hash, pin).catch(() => false);
  if (match) {
    if (card.pin_failed_attempts !== 0) await repo.resetPinAttempts(client, card.id);
    return { ok: true };
  }
  const updated = await repo.recordPinFailure(client, card.id, PIN_MAX_FAILED_ATTEMPTS);
  return {
    ok: false,
    reason: updated.locked ? 'pin_locked' : 'incorrect_pin',
    locked: updated.locked,
    attempts: updated.attempts,
  };
}
