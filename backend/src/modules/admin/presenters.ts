import { formatMinor } from '../../core/money.js';
import { maskAccountNumber, maskEmail, maskIp, maskName, maskPhone } from './masking.js';
import type { UserRow } from './repo/users.repo.js';
import type { AccountRow, EntryRow, StatusEventRow } from './repo/accounts.repo.js';
import type { AdjustmentRow } from './repo/adjustments.repo.js';
import type { AuditRow } from './repo/auditLog.repo.js';
import type { KycQueueRow } from './repo/kyc.repo.js';

/**
 * Response DTOs. Presenters are the ONLY place rows become API output, which gives a single
 * reviewable choke point for masking: no handler serialises a raw database row. Secrets
 * (password hashes, TOTP secrets, session tokens) are never selected by the repos in the
 * first place.
 */

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

export interface UserSummaryDto {
  id: string;
  emailMasked: string | null;
  fullNameMasked: string | null;
  role: string;
  status: string;
  mfaEnabled: boolean;
  createdAt: string | null;
}

export function presentUserSummary(u: UserRow): UserSummaryDto {
  return {
    id: u.id,
    emailMasked: u.email,
    fullNameMasked: maskName(u.full_name),
    role: u.role,
    status: u.status,
    mfaEnabled: u.totp_enabled,
    createdAt: iso(u.created_at),
  };
}

export interface AccountDto {
  id: string;
  type: string;
  status: string;
  currency: string;
  nickname: string | null;
  accountNumberMasked: string | null;
  balance: string;
  overdraftLimit: string;
  createdAt: string | null;
  closedAt: string | null;
}

export function presentAccount(a: AccountRow): AccountDto {
  return {
    id: a.id,
    type: a.type,
    status: a.status,
    currency: a.currency,
    nickname: a.nickname,
    accountNumberMasked: maskAccountNumber(a.account_number),
    balance: formatMinor(a.balance_minor),
    overdraftLimit: formatMinor(a.overdraft_limit_minor),
    createdAt: iso(a.created_at),
    closedAt: iso(a.closed_at),
  };
}

export interface UserDetailDto extends UserSummaryDto {
  phoneMasked: string | null;
  emailVerified: boolean;
  failedLogins: number;
  loginThrottledUntil: string | null;
  activeSessions: number;
  lastSessionAt: string | null;
  updatedAt: string | null;
  accounts: AccountDto[];
}

export function presentUserDetail(
  u: UserRow,
  accounts: AccountRow[],
  activeSessions: number,
  lastSessionAt: Date | null,
): UserDetailDto {
  return {
    ...presentUserSummary(u),
    phoneMasked: maskPhone(u.phone),
    emailVerified: u.email_verified_at !== null,
    failedLogins: u.failed_logins,
    loginThrottledUntil: iso(u.locked_until),
    activeSessions,
    lastSessionAt: iso(lastSessionAt),
    updatedAt: iso(u.updated_at),
    accounts: accounts.map(presentAccount),
  };
}

export function presentEntry(e: EntryRow) {
  return {
    id: e.id,
    transactionId: e.transaction_id,
    kind: e.kind,
    description: e.description,
    amount: formatMinor(e.amount_minor),
    currency: e.currency,
    balanceAfter: formatMinor(e.balance_after_minor),
    createdAt: iso(e.created_at),
  };
}

export function presentStatusEvent(e: StatusEventRow) {
  return {
    id: e.id,
    action: e.action,
    fromStatus: e.from_status,
    toStatus: e.to_status,
    actorId: e.actor_id,
    actorRole: e.actor_role,
    reason: e.reason,
    createdAt: iso(e.created_at),
  };
}

export interface AdjustmentDto {
  id: string;
  accountId: string;
  amount: string;
  currency: string;
  direction: string;
  reason: string;
  status: string;
  requiredApprovals: number;
  approvals: number;
  approverIds: string[];
  makerId: string;
  makerRole: string;
  createdAt: string | null;
  expiresAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  ledgerTransactionId: string | null;
}

export function presentAdjustment(r: AdjustmentRow): AdjustmentDto {
  return {
    id: r.id,
    accountId: r.account_id,
    amount: formatMinor(r.amount_minor),
    currency: r.currency,
    direction: r.direction,
    reason: r.reason,
    status: r.effective_status,
    requiredApprovals: r.required_approvals,
    approvals: r.approval_count,
    approverIds: r.approver_ids,
    makerId: r.maker_id,
    makerRole: r.maker_role,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
    decidedAt: iso(r.decided_at),
    decidedBy: r.decided_by,
    decisionNote: r.decision_note,
    ledgerTransactionId: r.ledger_transaction_id,
  };
}

/** `maskIp` reduces addresses to their network for staff scoped to customer records (support). */
export function presentAuditRow(r: AuditRow, opts: { maskIp?: boolean } = {}) {
  return {
    seq: r.seq,
    occurredAt: iso(r.occurred_at),
    actorId: r.actor_id,
    actorRole: r.actor_role,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    ip: opts.maskIp ? maskIp(r.ip) : r.ip,
    metadata: r.metadata,
    hash: r.hash,
  };
}

export function presentKycQueueItem(r: KycQueueRow) {
  return {
    userId: r.user_id,
    status: r.status,
    submittedAt: iso(r.submitted_at),
    reviewedBy: r.reviewed_by,
    reviewedAt: iso(r.reviewed_at),
    reviewNote: r.review_note,
    customerMessage: r.customer_message,
    emailMasked: maskEmail(r.email),
    fullNameMasked: maskName(r.full_name),
    userRole: r.role,
    userStatus: r.user_status,
  };
}
