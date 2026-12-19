/**
 * Bank routing and account number validation for external (ACH) payees.
 *
 * ABA routing transit numbers (RTNs) are nine digits:
 *   - digits 1-2: Federal Reserve routing symbol. Valid prefixes are
 *       00        U.S. Government
 *       01-12     Federal Reserve districts (primary)
 *       21-32     thrift institutions (primary + 20)
 *       61-72     electronic transactions (primary + 60)
 *       80        traveller's cheques
 *   - digits 3-8: institution identifier
 *   - digit 9:   check digit with weights 3,7,1 repeating, sum mod 10 == 0.
 *
 * Validation is purely syntactic: it catches typos and fabricated numbers, which is what
 * the checksum is for. It does not prove the institution exists.
 */

const ABA_WEIGHTS = [3, 7, 1, 3, 7, 1, 3, 7, 1] as const;

/** Inclusive ranges of valid two-digit Federal Reserve routing symbols. */
const VALID_PREFIX_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 12],
  [21, 32],
  [61, 72],
  [80, 80],
];

/** Routing numbers that pass the checksum but are reserved/known-invalid. */
const RESERVED_ROUTING_NUMBERS: ReadonlySet<string> = new Set(['000000000']);

export type RoutingValidationError = 'FORMAT' | 'PREFIX' | 'CHECKSUM' | 'RESERVED';

/**
 * Compute the ABA weighted checksum (sum of digit*weight) for a 9-digit string.
 * Callers must have verified the input is exactly nine ASCII digits.
 */
export function abaChecksum(routing: string): number {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const d = routing.charCodeAt(i) - 48;
    sum += d * ABA_WEIGHTS[i]!;
  }
  return sum;
}

/**
 * Validate an ABA routing number. Returns null when valid, otherwise an error code that
 * maps to a client-facing message in `routingErrorMessage`.
 */
export function validateRoutingNumber(routing: string): RoutingValidationError | null {
  if (typeof routing !== 'string' || !/^[0-9]{9}$/.test(routing)) return 'FORMAT';
  if (RESERVED_ROUTING_NUMBERS.has(routing)) return 'RESERVED';
  const prefix = Number.parseInt(routing.slice(0, 2), 10);
  if (!VALID_PREFIX_RANGES.some(([lo, hi]) => prefix >= lo && prefix <= hi)) return 'PREFIX';
  if (abaChecksum(routing) % 10 !== 0) return 'CHECKSUM';
  return null;
}

export function isValidRoutingNumber(routing: string): boolean {
  return validateRoutingNumber(routing) === null;
}

export function routingErrorMessage(err: RoutingValidationError): string {
  switch (err) {
    case 'FORMAT':
      return 'Routing number must be exactly 9 digits';
    case 'PREFIX':
      return 'Routing number has an invalid Federal Reserve prefix';
    case 'CHECKSUM':
      return 'Routing number checksum is invalid';
    case 'RESERVED':
      return 'Routing number is not valid';
  }
}

/** Domestic ACH account numbers: 4 to 17 digits. */
export const ACCOUNT_NUMBER_PATTERN = /^[0-9]{4,17}$/;

/**
 * Validate a beneficiary account number. Rejects all-zero numbers and trivially fabricated
 * numbers consisting of a single repeated digit, which are common in fraud probing.
 */
export function isValidAccountNumber(acct: string): boolean {
  if (typeof acct !== 'string' || !ACCOUNT_NUMBER_PATTERN.test(acct)) return false;
  if (/^0+$/.test(acct)) return false;
  if (/^(\d)\1+$/.test(acct)) return false;
  return true;
}

/** Remove the separators customers commonly type (spaces and dashes). Nothing else is stripped. */
export function normalizeDigits(input: string): string {
  return input.replace(/[\s-]/g, '');
}

/** Mask all but the last four digits: "••••1234". Never returns more than four real digits. */
export function maskAccountNumber(last4OrFull: string): string {
  const last4 = last4OrFull.slice(-4);
  return `••••${last4}`;
}

/** SecureBank internal account numbers are exactly 12 digits (see accounts table check). */
export const INTERNAL_ACCOUNT_NUMBER_PATTERN = /^[0-9]{12}$/;
