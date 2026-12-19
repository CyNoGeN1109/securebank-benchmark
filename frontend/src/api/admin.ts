/**
 * /api/admin: staff console (backend modules/admin/routes/*). EVERY call, reads included, carries
 * an X-Access-Reason justification which the server records in the audit log. Mutations are
 * step-up protected server-side and take NO body fields beyond what the schema allows (the
 * reason travels only in the header). Money operations go through maker-checker approvals.
 */
import { api, seg } from './client';
import type {
  Approval,
  ApprovalStatus,
  AuditEntry,
  AuditVerifyResult,
  KycDecisionResult,
  KycQueueItem,
  KycStatus,
  LedgerIntegrityReport,
  Page,
  PageQuery,
  Role,
  StaffAccount,
  StaffAccountDetail,
  StaffSelf,
  StaffUserDetail,
  StaffUserSummary,
  UserStatus,
} from './types';
import type { Currency } from '../lib/money';

export interface UserSearchQuery extends PageQuery {
  /** 3..100 characters (trimmed). */
  q?: string;
  role?: Role;
  status?: UserStatus;
}

export interface AuditQuery extends PageQuery {
  /** Records where this user is the actor or the target. Required for `audit:read:customer`. */
  userId?: string;
  actorId?: string;
  targetType?: string;
  targetId?: string;
  action?: string;
  actionPrefix?: string;
  from?: string;
  to?: string;
}

export interface NewAdjustmentInput {
  accountId: string;
  amount: string;
  currency: Currency;
  direction: 'credit' | 'debit';
  /** 10..500 characters; stored on the adjustment. */
  reason: string;
}

export const adminApi = {
  /** The caller's staff role and effective permissions. */
  me: (reason: string, signal?: AbortSignal) => api.get<StaffSelf>('/api/admin/me', { signal, accessReason: reason }),

  searchUsers: (q: UserSearchQuery, reason: string, signal?: AbortSignal) =>
    api.get<Page<StaffUserSummary>>('/api/admin/users', {
      signal,
      accessReason: reason,
      query: { q: q.q, role: q.role, status: q.status, limit: q.limit, cursor: q.cursor },
    }),
  getUser: (id: string, reason: string, signal?: AbortSignal) =>
    api.get<StaffUserDetail>(`/api/admin/users/${seg(id)}`, { signal, accessReason: reason }),
  lockUser: (id: string, reason: string) =>
    api.post<StaffUserSummary>(`/api/admin/users/${seg(id)}/lock`, {}, { accessReason: reason }),
  unlockUser: (id: string, reason: string) =>
    api.post<StaffUserSummary>(`/api/admin/users/${seg(id)}/unlock`, {}, { accessReason: reason }),
  revokeUserSessions: (id: string, reason: string) =>
    api.post<{ revoked: number }>(`/api/admin/users/${seg(id)}/sessions/revoke`, {}, { accessReason: reason }),
  /** 409 MFA_REQUIRED if granting a staff role to a user without two-step verification. */
  setRole: (id: string, role: Role, reason: string) =>
    api.post<StaffUserSummary>(`/api/admin/users/${seg(id)}/role`, { role }, { accessReason: reason }),

  getAccount: (id: string, reason: string, signal?: AbortSignal) =>
    api.get<StaffAccountDetail>(`/api/admin/accounts/${seg(id)}`, { signal, accessReason: reason }),
  freezeAccount: (id: string, reason: string) =>
    api.post<StaffAccount>(`/api/admin/accounts/${seg(id)}/freeze`, {}, { accessReason: reason }),
  unfreezeAccount: (id: string, reason: string) =>
    api.post<StaffAccount>(`/api/admin/accounts/${seg(id)}/unfreeze`, {}, { accessReason: reason }),

  createAdjustment: (input: NewAdjustmentInput, reason: string, idempotencyKey: string) =>
    api.post<Approval>('/api/admin/adjustments', input, { idempotencyKey, accessReason: reason }),
  getAdjustment: (id: string, reason: string, signal?: AbortSignal) =>
    api.get<Approval>(`/api/admin/adjustments/${seg(id)}`, { signal, accessReason: reason }),
  /** Maker only, while pending. */
  cancelAdjustment: (id: string, reason: string, note?: string) =>
    api.post<Approval>(`/api/admin/adjustments/${seg(id)}/cancel`, note ? { note } : {}, { accessReason: reason }),

  approvals: (q: PageQuery & { status?: ApprovalStatus; accountId?: string }, reason: string, signal?: AbortSignal) =>
    api.get<Page<Approval>>('/api/admin/approvals', {
      signal,
      accessReason: reason,
      query: { limit: q.limit, cursor: q.cursor, status: q.status, accountId: q.accountId },
    }),
  getApproval: (id: string, reason: string, signal?: AbortSignal) =>
    api.get<Approval>(`/api/admin/approvals/${seg(id)}`, { signal, accessReason: reason }),
  /** Body must be empty. Large adjustments need two distinct approvers before they execute. */
  approve: (id: string, reason: string, idempotencyKey: string) =>
    api.post<Approval>(`/api/admin/approvals/${seg(id)}/approve`, {}, { accessReason: reason, idempotencyKey }),
  /** `note` 3..500 characters. */
  reject: (id: string, note: string, reason: string) =>
    api.post<Approval>(`/api/admin/approvals/${seg(id)}/reject`, { note }, { accessReason: reason }),

  audit: (q: AuditQuery, reason: string, signal?: AbortSignal) =>
    api.get<Page<AuditEntry>>('/api/admin/audit', {
      signal,
      accessReason: reason,
      query: {
        userId: q.userId,
        actorId: q.actorId,
        targetType: q.targetType,
        targetId: q.targetId,
        action: q.action,
        actionPrefix: q.actionPrefix,
        from: q.from,
        to: q.to,
        limit: q.limit,
        cursor: q.cursor,
      },
    }),
  verifyAudit: (reason: string, opts: { fromSeq?: string; maxRows?: number } = {}) =>
    api.get<AuditVerifyResult>('/api/admin/audit/verify', {
      accessReason: reason,
      query: { fromSeq: opts.fromSeq, maxRows: opts.maxRows },
    }),
  ledgerIntegrity: (reason: string) =>
    api.get<LedgerIntegrityReport>('/api/admin/reports/ledger-integrity', { accessReason: reason }),

  kycQueue: (reason: string, q: PageQuery & { status?: KycStatus } = {}, signal?: AbortSignal) =>
    api.get<Page<KycQueueItem>>('/api/admin/kyc-queue', {
      signal,
      accessReason: reason,
      query: { status: q.status, limit: q.limit, cursor: q.cursor },
    }),
  /**
   * `note` is INTERNAL (3..1000, required). `customerMessage` (3..1000, optional) is shown to the
   * customer on their verification page.
   */
  kycDecision: (userId: string, input: { decision: 'approve' | 'reject'; note: string; customerMessage?: string }, reason: string) =>
    api.post<KycDecisionResult>(`/api/admin/kyc/${seg(userId)}/decision`, input, { accessReason: reason }),
};
