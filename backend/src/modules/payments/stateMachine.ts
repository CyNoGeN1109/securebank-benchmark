/**
 * Transfer status machine.
 *
 *   pending ──► submitted ──► settled ──► returned
 *      │            │  │
 *      │            │  └──► returned
 *      │            └─────► failed
 *      ├──► settled        (book transfers: internal / p2p only)
 *      ├──► cancelled      (customer, external only, before submission)
 *      └──► failed
 *
 * The same rules are enforced in the database by the `payments_transfer_guard` trigger,
 * so a bug in application code cannot produce an illegal transition. Code paths must call
 * `assertTransition` before issuing the UPDATE so that violations surface as clean 409s.
 */
import { conflict } from '../../core/errors.js';
import type { TransferKind } from './constants.js';

export const TRANSFER_STATUSES = ['pending', 'submitted', 'settled', 'returned', 'cancelled', 'failed'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

/** Terminal statuses never change again. */
export const TERMINAL_STATUSES: ReadonlySet<TransferStatus> = new Set<TransferStatus>(['returned', 'cancelled', 'failed']);

const TRANSITIONS: Readonly<Record<TransferStatus, readonly TransferStatus[]>> = Object.freeze({
  pending: ['submitted', 'settled', 'cancelled', 'failed'],
  submitted: ['settled', 'returned', 'failed'],
  settled: ['returned'],
  returned: [],
  cancelled: [],
  failed: [],
});

/** Statuses that only exist on the external (clearing network) rail. */
const NETWORK_ONLY: ReadonlySet<TransferStatus> = new Set<TransferStatus>(['submitted', 'returned']);

/**
 * Returns true if a transfer of `kind` may move from `from` to `to`.
 * Self-transitions are never "allowed" here; callers treat them as idempotent no-ops explicitly.
 */
export function canTransition(kind: TransferKind, from: TransferStatus, to: TransferStatus): boolean {
  if (from === to) return false;
  if (!TRANSITIONS[from].includes(to)) return false;
  if (NETWORK_ONLY.has(to) && kind !== 'external') return false;
  // External transfers must pass through the network before they can settle.
  if (kind === 'external' && from === 'pending' && to === 'settled') return false;
  // Book transfers cannot be cancelled: they settle atomically at creation.
  if (kind !== 'external' && to === 'cancelled') return false;
  return true;
}

/** Throws a 409 if the transition is not allowed. */
export function assertTransition(kind: TransferKind, from: TransferStatus, to: TransferStatus): void {
  if (!canTransition(kind, from, to)) {
    throw conflict(`Transfer cannot move from ${from} to ${to}`);
  }
}

/** Whether a customer may still cancel a transfer in this state. */
export function isCancellable(kind: TransferKind, status: TransferStatus): boolean {
  return canTransition(kind, status, 'cancelled');
}

/** Lists every legal transition for documentation and exhaustive tests. */
export function allowedTransitions(): ReadonlyArray<readonly [TransferStatus, TransferStatus]> {
  const out: Array<readonly [TransferStatus, TransferStatus]> = [];
  for (const from of TRANSFER_STATUSES) for (const to of TRANSITIONS[from]) out.push([from, to] as const);
  return out;
}
