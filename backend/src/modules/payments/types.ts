/**
 * Row and domain types for the payments module.
 *
 * Row types mirror the SQL in migrations/300_payments.sql. BIGINT columns arrive as strings
 * (see core/db.ts type parsers) and are converted to bigint at the service boundary.
 */
import type { Currency } from '../../core/money.js';
import type { TransferKind } from './constants.js';
import type { TransferStatus } from './stateMachine.js';

export interface PayeeRow {
  id: string;
  owner_id: string;
  name: string;
  nickname: string | null;
  account_number_enc: string;
  account_number_last4: string;
  account_fingerprint: string;
  routing_number: string;
  currency: Currency;
  status: 'active' | 'deleted';
  cooling_off_until: Date;
  created_at: Date;
  deleted_at: Date | null;
}

export interface TransferRow {
  id: string;
  owner_id: string;
  kind: TransferKind;
  status: TransferStatus;
  from_account_id: string;
  to_account_id: string | null;
  recipient_user_id: string | null;
  payee_id: string | null;
  amount_minor: string;
  fee_minor: string;
  currency: Currency;
  memo: string | null;
  ledger_tx_id: string | null;
  reversal_tx_id: string | null;
  network_reference: string | null;
  return_code: string | null;
  failure_reason: string | null;
  scheduled_transfer_id: string | null;
  scheduled_occurrence: Date | null;
  created_at: Date;
  updated_at: Date;
  submitted_at: Date | null;
  settled_at: Date | null;
  returned_at: Date | null;
  cancelled_at: Date | null;
  failed_at: Date | null;
  version: number;
}

/** A transfer row joined with display data for the owner (never other users' PII). */
export interface TransferViewRow extends TransferRow {
  payee_name: string | null;
  payee_last4: string | null;
  to_account_number: string | null;
  recipient_full_name: string | null;
}

export type ScheduleFrequency = 'once' | 'weekly' | 'monthly';
export type ScheduleStatus = 'active' | 'paused' | 'completed' | 'cancelled' | 'failed';

export interface ScheduledTransferRow {
  id: string;
  owner_id: string;
  kind: TransferKind;
  from_account_id: string;
  to_account_id: string | null;
  recipient_user_id: string | null;
  payee_id: string | null;
  amount_minor: string;
  currency: Currency;
  memo: string | null;
  frequency: ScheduleFrequency;
  anchor_day: number;
  start_date: string;
  end_date: string | null;
  max_occurrences: number | null;
  occurrences_run: number;
  next_run_at: Date | null;
  status: ScheduleStatus;
  consecutive_failures: number;
  last_run_at: Date | null;
  last_transfer_id: string | null;
  last_error_code: string | null;
  created_at: Date;
  updated_at: Date;
  cancelled_at: Date | null;
}

export interface ScheduledTransferViewRow extends ScheduledTransferRow {
  payee_name: string | null;
  payee_last4: string | null;
  to_account_number: string | null;
  recipient_full_name: string | null;
}

/** Customer account as seen by the payments module (subset of core `accounts`). */
export interface AccountRow {
  id: string;
  owner_id: string | null;
  type: 'checking' | 'savings' | 'internal';
  status: 'active' | 'frozen' | 'closed';
  currency: Currency;
  account_number: string;
  balance_minor: string;
  overdraft_limit_minor: string;
}

/** Who is performing an operation. Customers act through the API; the system through jobs. */
export interface Actor {
  userId: string;
  role: string;
  sessionId: string | null;
  ip: string | null;
  /** True when the actor's session holds a currently valid step-up grant. */
  stepUpValid: boolean;
  /** 'customer' for API requests, 'system' for background jobs acting on a customer's behalf. */
  channel: 'customer' | 'system';
}

/** Fully validated transfer instruction ready for execution. */
export interface TransferInstruction {
  kind: TransferKind;
  fromAccountId: string;
  toAccountId: string | null;
  recipientUserId: string | null;
  payeeId: string | null;
  amountMinor: bigint;
  currency: Currency;
  memo: string | null;
  scheduledTransferId?: string | null;
  scheduledOccurrence?: Date | null;
}
