/**
 * Integer money helpers specific to the accounts module. All arithmetic is performed on bigint
 * minor (or micro-minor) units; floating point never touches a monetary value.
 *
 * @module accounts/money
 */

/**
 * Divide `numerator` by a positive `denominator`, rounding half to even ("banker's rounding").
 *
 * Banker's rounding is unbiased over many operations, which matters for interest: rounding every
 * half-cent up would systematically overpay customers across millions of postings.
 *
 * @example divRoundHalfEven(5n, 2n) === 2n   // 2.5 -> 2
 * @example divRoundHalfEven(7n, 2n) === 4n   // 3.5 -> 4
 * @example divRoundHalfEven(-5n, 2n) === -2n // -2.5 -> -2
 * @throws RangeError if `denominator` is not positive
 */
export function divRoundHalfEven(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new RangeError('denominator must be positive');
  const negative = numerator < 0n;
  const n = negative ? -numerator : numerator;
  let q = n / denominator;
  const r = n % denominator;
  const twice = r * 2n;
  if (twice > denominator || (twice === denominator && q % 2n === 1n)) q += 1n;
  return negative ? -q : q;
}

/** Parse a BIGINT column value (returned as a string by our pg type parser) to bigint. */
export function toBigInt(value: string | number | bigint | null | undefined): bigint {
  if (value === null || value === undefined) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('Unsafe integer for money');
    return BigInt(value);
  }
  if (!/^-?\d+$/.test(value)) throw new RangeError('Malformed integer');
  return BigInt(value);
}

/** Absolute value for bigint. */
export function absBig(v: bigint): bigint {
  return v < 0n ? -v : v;
}

/** Larger of two bigints. */
export function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
