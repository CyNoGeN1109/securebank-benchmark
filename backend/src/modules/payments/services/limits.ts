/**
 * Transfer limit and velocity enforcement.
 *
 * Correctness under concurrency: `enforceLimits` must be called inside the SERIALIZABLE
 * transaction that will insert the transfer, after `lockCustomerForPayments` has taken the
 * per-customer advisory lock. The used-amount sums and the new transfer insert therefore
 * happen atomically with respect to any other transfer by the same customer, so parallel
 * requests cannot each observe the same headroom and collectively exceed a limit.
 */
import { AppError, stepUpRequired } from '../../../core/errors.js';
import { formatMinor, type Currency } from '../../../core/money.js';
import type { Queryable } from '../../../core/db.js';
import { LIMITS, OUTBOUND_KINDS, type LimitSchedule, type TransferKind } from '../constants.js';
import { startOfNextUtcDay, startOfNextUtcMonth, startOfUtcDay, startOfUtcMonth } from '../calendar.js';
import { sumOutboundSince, sumToPayeeSince } from '../repo/transfersRepo.js';
import type { Actor, PayeeRow } from '../types.js';

export type LimitName = 'per_transfer' | 'cooling_off' | 'daily' | 'monthly';

/** 422 with machine-readable details so clients can explain the rejection. */
export class LimitExceededError extends AppError {
  constructor(
    public readonly limit: LimitName,
    limitMinor: bigint,
    remainingMinor: bigint,
    currency: string,
  ) {
    super(422, 'LIMIT_EXCEEDED', limitMessage(limit), {
      limit,
      limitAmount: formatMinor(limitMinor),
      remaining: formatMinor(remainingMinor < 0n ? 0n : remainingMinor),
      currency,
    });
  }
}

function limitMessage(limit: LimitName): string {
  switch (limit) {
    case 'per_transfer':
      return 'Amount exceeds the per-transfer limit';
    case 'cooling_off':
      return 'Amount exceeds the limit for a newly added payee';
    case 'daily':
      return 'Amount exceeds your remaining daily transfer limit';
    case 'monthly':
      return 'Amount exceeds your remaining monthly transfer limit';
  }
}

export function scheduleFor(currency: Currency): LimitSchedule {
  return LIMITS[currency];
}

/** Per-transfer maximum for a transfer kind, ignoring payee cooling-off. */
export function perTransferLimit(kind: TransferKind, currency: Currency): bigint {
  const s = scheduleFor(currency);
  switch (kind) {
    case 'internal':
      return s.perTransferInternal;
    case 'p2p':
      return s.perTransferP2p;
    case 'external':
      return s.perTransferExternal;
  }
}

/** True if the payee is still in its cooling-off window at `now`. */
export function inCoolingOff(payee: Pick<PayeeRow, 'cooling_off_until'>, now: Date = new Date()): boolean {
  return new Date(payee.cooling_off_until).getTime() > now.getTime();
}

/**
 * Step-up policy: customer-initiated outbound transfers strictly above the threshold require
 * a valid step-up grant on the session. Internal (own-account) transfers never do. Transfers
 * executed by the scheduler were authorised (with step-up) when the schedule was created.
 */
export function requiresStepUp(kind: TransferKind, amountMinor: bigint, currency: Currency): boolean {
  return OUTBOUND_KINDS.has(kind) && amountMinor > scheduleFor(currency).stepUpThreshold;
}

export function assertStepUp(actor: Actor, kind: TransferKind, amountMinor: bigint, currency: Currency): void {
  if (actor.channel !== 'customer') return;
  if (requiresStepUp(kind, amountMinor, currency) && !actor.stepUpValid) throw stepUpRequired();
}

/** Cheap, lock-free check used at schedule creation time for early feedback. */
export function assertPerTransfer(kind: TransferKind, amountMinor: bigint, currency: Currency): void {
  const max = perTransferLimit(kind, currency);
  if (amountMinor > max) throw new LimitExceededError('per_transfer', max, max, currency);
}

/**
 * Full limit check. Must run inside the money-moving transaction after the customer lock.
 */
export async function enforceLimits(
  client: Queryable,
  input: {
    ownerId: string;
    kind: TransferKind;
    amountMinor: bigint;
    currency: Currency;
    payee?: PayeeRow | null;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const s = scheduleFor(input.currency);

  assertPerTransfer(input.kind, input.amountMinor, input.currency);

  if (!OUTBOUND_KINDS.has(input.kind)) return;

  if (input.kind === 'external' && input.payee && inCoolingOff(input.payee, now)) {
    if (input.amountMinor > s.coolingOffPayee) {
      throw new LimitExceededError('cooling_off', s.coolingOffPayee, s.coolingOffPayee, input.currency);
    }
    // Cumulative cap: splitting into several small transfers must not defeat cooling-off.
    const sentToPayee = await sumToPayeeSince(client, input.ownerId, input.payee.id, new Date(input.payee.created_at));
    if (sentToPayee + input.amountMinor > s.coolingOffPayee) {
      throw new LimitExceededError('cooling_off', s.coolingOffPayee, s.coolingOffPayee - sentToPayee, input.currency);
    }
  }

  const usedToday = await sumOutboundSince(client, input.ownerId, input.currency, startOfUtcDay(now));
  if (usedToday + input.amountMinor > s.daily) {
    throw new LimitExceededError('daily', s.daily, s.daily - usedToday, input.currency);
  }
  const usedMonth = await sumOutboundSince(client, input.ownerId, input.currency, startOfUtcMonth(now));
  if (usedMonth + input.amountMinor > s.monthly) {
    throw new LimitExceededError('monthly', s.monthly, s.monthly - usedMonth, input.currency);
  }
}

export interface LimitsSummary {
  currency: Currency;
  perTransfer: { internal: string; p2p: string; external: string; newPayee: string };
  stepUpThreshold: string;
  daily: { limit: string; used: string; remaining: string; resetsAt: string };
  monthly: { limit: string; used: string; remaining: string; resetsAt: string };
  newPayeeCoolingOffHours: number;
}

/** Public view of the caller's limits and current usage. */
export async function limitsSummary(
  client: Queryable,
  ownerId: string,
  currency: Currency,
  coolingOffHours: number,
  now: Date = new Date(),
): Promise<LimitsSummary> {
  const s = scheduleFor(currency);
  const usedToday = await sumOutboundSince(client, ownerId, currency, startOfUtcDay(now));
  const usedMonth = await sumOutboundSince(client, ownerId, currency, startOfUtcMonth(now));
  const rem = (limit: bigint, used: bigint) => formatMinor(limit - used > 0n ? limit - used : 0n);
  return {
    currency,
    perTransfer: {
      internal: formatMinor(s.perTransferInternal),
      p2p: formatMinor(s.perTransferP2p),
      external: formatMinor(s.perTransferExternal),
      newPayee: formatMinor(s.coolingOffPayee),
    },
    stepUpThreshold: formatMinor(s.stepUpThreshold),
    daily: {
      limit: formatMinor(s.daily),
      used: formatMinor(usedToday),
      remaining: rem(s.daily, usedToday),
      resetsAt: startOfNextUtcDay(now).toISOString(),
    },
    monthly: {
      limit: formatMinor(s.monthly),
      used: formatMinor(usedMonth),
      remaining: rem(s.monthly, usedMonth),
      resetsAt: startOfNextUtcMonth(now).toISOString(),
    },
    newPayeeCoolingOffHours: coolingOffHours,
  };
}
