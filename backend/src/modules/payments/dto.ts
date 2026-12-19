/**
 * Response mappers. These are the only place rows become client-visible JSON, which keeps
 * what is disclosed easy to review:
 *   - payee account numbers are masked (last four only) and never decrypted for responses;
 *   - P2P counterparties are shown as "First L." with a masked account number;
 *   - internal ledger ids, network references for non-owners and failure internals are not exposed.
 * Money is always a decimal string plus currency.
 */
import { formatMinor } from '../../core/money.js';
import { maskAccountNumber } from './routing.js';
import { maskPersonName } from './sanitize.js';
import { isCancellable } from './stateMachine.js';
import type { TransferEventRow } from './repo/transfersRepo.js';
import type { PayeeRow, ScheduledTransferViewRow, TransferViewRow } from './types.js';

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

export interface PayeeDto {
  id: string;
  name: string;
  nickname: string | null;
  accountNumberMasked: string;
  routingNumber: string;
  currency: string;
  status: string;
  coolingOff: boolean;
  coolingOffUntil: string;
  createdAt: string;
}

export function payeeDto(p: PayeeRow, now: Date = new Date()): PayeeDto {
  return {
    id: p.id,
    name: p.name,
    nickname: p.nickname,
    accountNumberMasked: maskAccountNumber(p.account_number_last4),
    routingNumber: p.routing_number,
    currency: p.currency,
    status: p.status,
    coolingOff: new Date(p.cooling_off_until).getTime() > now.getTime(),
    coolingOffUntil: iso(p.cooling_off_until)!,
    createdAt: iso(p.created_at)!,
  };
}

export interface CounterpartyDto {
  type: 'own_account' | 'customer' | 'payee';
  accountId?: string;
  payeeId?: string;
  displayName: string;
  accountNumberMasked: string | null;
}

function counterparty(t: {
  kind: string;
  to_account_id: string | null;
  payee_id: string | null;
  payee_name: string | null;
  payee_last4: string | null;
  to_account_number: string | null;
  recipient_full_name: string | null;
}): CounterpartyDto {
  switch (t.kind) {
    case 'internal':
      return {
        type: 'own_account',
        accountId: t.to_account_id!,
        displayName: 'Own account',
        accountNumberMasked: t.to_account_number ? maskAccountNumber(t.to_account_number) : null,
      };
    case 'p2p':
      // The recipient's account id is deliberately omitted: it is another customer's object.
      return {
        type: 'customer',
        displayName: maskPersonName(t.recipient_full_name),
        accountNumberMasked: t.to_account_number ? maskAccountNumber(t.to_account_number) : null,
      };
    default:
      return {
        type: 'payee',
        payeeId: t.payee_id!,
        displayName: t.payee_name ?? 'Payee',
        accountNumberMasked: t.payee_last4 ? maskAccountNumber(t.payee_last4) : null,
      };
  }
}

export interface TransferDto {
  id: string;
  kind: string;
  status: string;
  fromAccountId: string;
  counterparty: CounterpartyDto;
  amount: string;
  fee: string;
  total: string;
  currency: string;
  memo: string | null;
  cancellable: boolean;
  networkReference: string | null;
  returnCode: string | null;
  scheduledTransferId: string | null;
  createdAt: string;
  submittedAt: string | null;
  settledAt: string | null;
  returnedAt: string | null;
  cancelledAt: string | null;
  failedAt: string | null;
  history?: Array<{ from: string | null; to: string; by: string; at: string; reason: string | null }>;
}

export function transferDto(t: TransferViewRow, events?: TransferEventRow[]): TransferDto {
  const amount = BigInt(t.amount_minor);
  const fee = BigInt(t.fee_minor);
  const dto: TransferDto = {
    id: t.id,
    kind: t.kind,
    status: t.status,
    fromAccountId: t.from_account_id,
    counterparty: counterparty(t),
    amount: formatMinor(amount),
    fee: formatMinor(fee),
    total: formatMinor(amount + fee),
    currency: t.currency,
    memo: t.memo,
    cancellable: isCancellable(t.kind, t.status),
    networkReference: t.network_reference,
    returnCode: t.return_code,
    scheduledTransferId: t.scheduled_transfer_id,
    createdAt: iso(t.created_at)!,
    submittedAt: iso(t.submitted_at),
    settledAt: iso(t.settled_at),
    returnedAt: iso(t.returned_at),
    cancelledAt: iso(t.cancelled_at),
    failedAt: iso(t.failed_at),
  };
  if (events) {
    dto.history = events.map((e) => ({
      from: e.from_status,
      to: e.to_status,
      by: e.actor_type,
      at: iso(e.created_at)!,
      reason: e.reason,
    }));
  }
  return dto;
}

export interface ScheduleDto {
  id: string;
  kind: string;
  status: string;
  fromAccountId: string;
  counterparty: CounterpartyDto;
  amount: string;
  currency: string;
  memo: string | null;
  frequency: string;
  startDate: string;
  endDate: string | null;
  maxOccurrences: number | null;
  occurrencesRun: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastTransferId: string | null;
  lastErrorCode: string | null;
  consecutiveFailures: number;
  createdAt: string;
  cancelledAt: string | null;
}

export function scheduleDto(s: ScheduledTransferViewRow): ScheduleDto {
  return {
    id: s.id,
    kind: s.kind,
    status: s.status,
    fromAccountId: s.from_account_id,
    counterparty: counterparty(s),
    amount: formatMinor(BigInt(s.amount_minor)),
    currency: s.currency,
    memo: s.memo,
    frequency: s.frequency,
    startDate: s.start_date,
    endDate: s.end_date,
    maxOccurrences: s.max_occurrences,
    occurrencesRun: s.occurrences_run,
    nextRunAt: iso(s.next_run_at),
    lastRunAt: iso(s.last_run_at),
    lastTransferId: s.last_transfer_id,
    lastErrorCode: s.last_error_code,
    consecutiveFailures: s.consecutive_failures,
    createdAt: iso(s.created_at)!,
    cancelledAt: iso(s.cancelled_at),
  };
}
