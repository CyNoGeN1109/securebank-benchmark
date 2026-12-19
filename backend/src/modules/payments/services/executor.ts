/**
 * The transfer executor: the single code path that turns a validated instruction into a
 * transfer record plus ledger postings. Used by the HTTP API (inside runIdempotent) and by
 * the scheduler (inside its claimed-row transaction).
 *
 * Invariants enforced here, in order:
 *   1. The acting customer is still active and a customer.
 *   2. The source account exists, is owned by the actor, is a customer account, is active.
 *   3. The requested currency matches the source and the destination.
 *   4. The destination is valid for the transfer kind (own account / eligible customer /
 *      own active payee) and is not the source.
 *   5. Step-up is present when policy requires it (customer channel only).
 *   6. Limits and velocity pass, evaluated under a per-customer lock in this transaction.
 *   7. Funds are moved with ledger.post (which re-checks funds, frozen and closed status
 *      under row locks), the transfer row is advanced through the state machine, and audit
 *      + notifications are written in the same transaction.
 */
import type pg from 'pg';
import { forbidden, notFound, unprocessable } from '../../../core/errors.js';
import { post, systemAccountId } from '../../../core/ledger.js';
import type { Currency } from '../../../core/money.js';
import {
  AUDIT,
  CUSTOMER_ACCOUNT_TYPES,
  EXTERNAL_TRANSFER_FEE,
  LEDGER_KIND,
  LEDGER_REFERENCE_TYPE,
  TEMPLATES,
  type TransferKind,
} from '../constants.js';
import { findOwnedAccount, findUserState, lockCustomerForPayments } from '../repo/accountsRepo.js';
import { findActivePayee } from '../repo/payeesRepo.js';
import { insertTransfer, insertTransferEvent, setLedgerTx, transitionStatus } from '../repo/transfersRepo.js';
import { assertTransition } from '../stateMachine.js';
import { maskAccountNumber } from '../routing.js';
import { maskPersonName } from '../sanitize.js';
import { auditActor, money, notifyUser } from '../events.js';
import { assertStepUp, enforceLimits } from './limits.js';
import { recipientUnavailable, revalidateRecipient } from './recipients.js';
import type { AccountRow, Actor, PayeeRow, TransferInstruction, TransferRow } from '../types.js';

/** Fee for a transfer kind in the given currency. */
export function feeFor(kind: TransferKind, currency: Currency): bigint {
  return kind === 'external' ? EXTERNAL_TRANSFER_FEE[currency] : 0n;
}

/** Validate the source account for an outgoing transfer. */
export function assertUsableSource(src: AccountRow | undefined, currency: Currency): AccountRow {
  if (!src || !CUSTOMER_ACCOUNT_TYPES.has(src.type)) throw notFound('Account not found');
  if (src.status === 'closed') throw unprocessable('Account is closed', 'ACCOUNT_CLOSED');
  if (src.status === 'frozen') throw unprocessable('Account is frozen', 'ACCOUNT_FROZEN');
  if (src.currency !== currency) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');
  return src;
}

/** Re-check the acting customer at execution time (matters for scheduled execution). */
export async function assertActiveCustomer(client: pg.PoolClient, userId: string): Promise<{ fullName: string }> {
  const u = await findUserState(client, userId);
  if (!u || u.status !== 'active') throw forbidden('Customer is not active');
  if (u.role !== 'customer') throw forbidden('Only customers can initiate transfers');
  return { fullName: u.full_name };
}

function ledgerDescription(kind: TransferKind, memo: string | null): string {
  const base = kind === 'internal' ? 'Transfer between own accounts' : kind === 'p2p' ? 'P2P transfer' : 'External transfer';
  return memo ? `${base}: ${memo}`.slice(0, 140) : base;
}

interface ResolvedDestination {
  toAccount?: AccountRow;
  recipient?: { accountId: string; ownerId: string; accountNumber: string; fullName: string };
  payee?: PayeeRow;
}

async function resolveDestination(
  client: pg.PoolClient,
  actor: Actor,
  instr: TransferInstruction,
): Promise<ResolvedDestination> {
  switch (instr.kind) {
    case 'internal': {
      if (!instr.toAccountId) throw notFound('Account not found');
      if (instr.toAccountId === instr.fromAccountId) {
        throw unprocessable('Source and destination accounts must differ', 'SAME_ACCOUNT');
      }
      const to = await findOwnedAccount(client, instr.toAccountId, actor.userId);
      if (!to) throw notFound('Account not found');
      if (to.status !== 'active') throw unprocessable('Destination account is not active', 'DESTINATION_INACTIVE');
      if (to.currency !== instr.currency) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');
      return { toAccount: to };
    }
    case 'p2p': {
      if (!instr.toAccountId || !instr.recipientUserId) throw recipientUnavailable();
      const r = await revalidateRecipient(client, actor.userId, instr.toAccountId, instr.recipientUserId, instr.currency);
      if (!r) throw recipientUnavailable();
      return {
        recipient: { accountId: r.account_id, ownerId: r.owner_id, accountNumber: r.account_number, fullName: r.full_name },
      };
    }
    case 'external': {
      if (!instr.payeeId) throw notFound('Payee not found');
      const payee = await findActivePayee(client, instr.payeeId, actor.userId, { forUpdate: true });
      if (!payee) throw notFound('Payee not found');
      if (payee.currency !== instr.currency) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');
      return { payee };
    }
  }
}

/**
 * Execute a transfer instruction inside the caller's SERIALIZABLE transaction.
 * Returns the final transfer row. Throws AppError for every business rejection, in which
 * case the caller must roll back.
 */
export async function executeTransfer(
  client: pg.PoolClient,
  actor: Actor,
  instr: TransferInstruction,
): Promise<TransferRow> {
  const sender = await assertActiveCustomer(client, actor.userId);

  // Serialise this customer's money movement for the rest of the transaction.
  await lockCustomerForPayments(client, actor.userId);

  const src = assertUsableSource(await findOwnedAccount(client, instr.fromAccountId, actor.userId), instr.currency);
  const dest = await resolveDestination(client, actor, instr);

  assertStepUp(actor, instr.kind, instr.amountMinor, instr.currency);
  await enforceLimits(client, {
    ownerId: actor.userId,
    kind: instr.kind,
    amountMinor: instr.amountMinor,
    currency: instr.currency,
    payee: dest.payee ?? null,
  });

  const fee = feeFor(instr.kind, instr.currency);
  const transfer = await insertTransfer(client, {
    ownerId: actor.userId,
    kind: instr.kind,
    fromAccountId: src.id,
    toAccountId: dest.toAccount?.id ?? dest.recipient?.accountId ?? null,
    recipientUserId: dest.recipient?.ownerId ?? null,
    payeeId: dest.payee?.id ?? null,
    amountMinor: instr.amountMinor,
    feeMinor: fee,
    currency: instr.currency,
    memo: instr.memo,
    scheduledTransferId: instr.scheduledTransferId ?? null,
    scheduledOccurrence: instr.scheduledOccurrence ?? null,
  });
  await insertTransferEvent(client, {
    transferId: transfer.id,
    from: null,
    to: 'pending',
    actorType: actor.channel === 'customer' ? 'customer' : 'system',
    actorId: actor.userId,
    reason: instr.scheduledTransferId ? 'scheduled' : null,
  });

  // Ledger legs. ledger.post re-validates funds, frozen and closed status under row locks.
  const legs =
    instr.kind === 'external'
      ? [
          { accountId: src.id, amountMinor: -(instr.amountMinor + fee) },
          { accountId: await systemAccountId(client, `CLEARING_${instr.currency}`), amountMinor: instr.amountMinor },
          ...(fee > 0n ? [{ accountId: await systemAccountId(client, `FEES_${instr.currency}`), amountMinor: fee }] : []),
        ]
      : [
          { accountId: src.id, amountMinor: -instr.amountMinor },
          { accountId: (dest.toAccount?.id ?? dest.recipient?.accountId)!, amountMinor: instr.amountMinor },
        ];

  const { transactionId } = await post(client, {
    kind: LEDGER_KIND[instr.kind],
    description: ledgerDescription(instr.kind, instr.memo),
    legs,
    createdBy: actor.userId,
    referenceType: LEDGER_REFERENCE_TYPE,
    referenceId: transfer.id,
  });
  await setLedgerTx(client, transfer.id, transactionId);

  let final: TransferRow = { ...transfer, ledger_tx_id: transactionId };
  if (instr.kind !== 'external') {
    // Book transfers settle atomically with the posting.
    assertTransition(instr.kind, 'pending', 'settled');
    const settled = await transitionStatus(client, transfer.id, 'pending', 'settled');
    if (!settled) throw new Error('book transfer settlement lost a race it cannot lose');
    await insertTransferEvent(client, {
      transferId: transfer.id,
      from: 'pending',
      to: 'settled',
      actorType: 'system',
      actorId: null,
      reason: 'book transfer',
    });
    final = settled;
  }

  await auditActor(client, actor, {
    action: AUDIT.transferCreated,
    targetType: 'transfer',
    targetId: transfer.id,
    metadata: {
      kind: instr.kind,
      status: final.status,
      fromAccountId: src.id,
      toAccountId: instr.kind === 'internal' ? dest.toAccount!.id : undefined,
      recipientUserId: dest.recipient?.ownerId,
      payeeId: dest.payee?.id,
      amountMinor: instr.amountMinor.toString(),
      feeMinor: fee.toString(),
      currency: instr.currency,
      ledgerTxId: transactionId,
      scheduledTransferId: instr.scheduledTransferId ?? undefined,
    },
  });

  await notifyUser(client, actor.userId, instr.kind === 'external' ? TEMPLATES.transferInitiated : TEMPLATES.transferSent, {
    transferId: transfer.id,
    kind: instr.kind,
    ...money(instr.amountMinor, instr.currency),
    fee: money(fee, instr.currency).amount,
    fromAccount: maskAccountNumber(src.account_number),
    to:
      instr.kind === 'external'
        ? { payee: dest.payee!.name, account: maskAccountNumber(dest.payee!.account_number_last4) }
        : instr.kind === 'p2p'
          ? { name: maskPersonName(dest.recipient!.fullName), account: maskAccountNumber(dest.recipient!.accountNumber) }
          : { account: maskAccountNumber(dest.toAccount!.account_number) },
  });
  if (instr.kind === 'p2p') {
    await notifyUser(client, dest.recipient!.ownerId, TEMPLATES.transferReceived, {
      ...money(instr.amountMinor, instr.currency),
      from: maskPersonName(sender.fullName),
      toAccount: maskAccountNumber(dest.recipient!.accountNumber),
      memo: instr.memo,
    });
  }

  return final;
}
