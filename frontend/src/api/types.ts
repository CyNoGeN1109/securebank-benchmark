/**
 * Wire types shared across API modules. These mirror the backend presenters/DTOs exactly
 * (backend/src/modules/*). Money fields are decimal strings; timestamps are ISO-8601 strings.
 */
import type { Currency } from '../lib/money';

export type Role = 'customer' | 'support' | 'compliance' | 'admin';
export const STAFF_ROLES: readonly Role[] = ['support', 'compliance', 'admin'];

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface PageQuery {
  limit?: number;
  cursor?: string | null;
}

// ---- auth / me (modules/auth/presenters.ts) ----
export interface Me {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  role: Role;
  mfaEnabled: boolean;
  emailVerified: boolean;
  passwordChangedAt: string;
  createdAt: string;
}

export interface LoginResult {
  mfaRequired: boolean;
}

/** GET /api/auth/session */
export interface SessionState {
  authenticated: boolean;
  mfaPending: boolean;
  stepUpActive: boolean;
}

export interface MfaSetup {
  otpauthUri: string;
  secret: string;
  expiresAt: string;
}

export interface MfaStatus {
  enabled: boolean;
  recoveryCodesRemaining: number;
}

export interface SessionInfo {
  id: string;
  current: boolean;
  mfaVerified: boolean;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
}

export interface SecurityEvent {
  id: string;
  type: string;
  description: string;
  occurredAt: string;
  ip: string | null;
  details: Record<string, string | number | boolean | string[]>;
}

// ---- accounts (modules/accounts/presenters.ts, types.ts) ----
export type AccountType = 'checking' | 'savings';
export type AccountStatus = 'active' | 'frozen' | 'closed';

export interface Account {
  id: string;
  type: AccountType;
  status: AccountStatus;
  currency: Currency;
  nickname: string | null;
  accountNumberMasked: string;
  balance: string;
  available: string;
  createdAt: string;
}

/** GET /api/accounts/:id (single-account view). */
export interface AccountView extends Account {
  overdraftLimit: string;
  held: string;
  closedAt: string | null;
}

/** GET /api/accounts/:id/details (step-up). */
export interface AccountDetails {
  id: string;
  type: AccountType;
  status: AccountStatus;
  currency: Currency;
  accountHolderName: string;
  accountNumber: string;
  accountNumberFormatted: string;
  routingNumber: string;
  swiftBic: string;
  iban: string | null;
  bankName: string;
  bankAddress: string;
}

export const ACCOUNT_CLOSE_REASONS = ['no_longer_needed', 'switching_banks', 'consolidating', 'fees', 'other'] as const;
export type AccountCloseReason = (typeof ACCOUNT_CLOSE_REASONS)[number];

export type TxDirection = 'credit' | 'debit';
export const TX_KINDS = [
  'internal_transfer',
  'p2p_transfer',
  'external_transfer',
  'card_auth',
  'card_clearing',
  'fee',
  'adjustment',
  'interest',
  'reversal',
] as const;
export type TxKind = (typeof TX_KINDS)[number];

export interface Transaction {
  id: string;
  entryId: string;
  kind: string;
  description: string;
  direction: TxDirection;
  /** Unsigned; see `direction`. */
  amount: string;
  balanceAfter: string;
  currency: Currency;
  createdAt: string;
  reversed: boolean;
}

export type CounterpartyLeg =
  | { kind: 'bank'; amount: string }
  | { kind: 'own_account'; accountId: string; accountNumberMasked: string; amount: string }
  | { kind: 'customer'; amount: string };

export interface TransactionDetail {
  id: string;
  accountId: string;
  kind: string;
  description: string;
  direction: TxDirection;
  amount: string;
  balanceAfter: string;
  currency: Currency;
  createdAt: string;
  reverses: string | null;
  reversedBy: string | null;
  counterparties: CounterpartyLeg[];
}

export type TransactionSort = 'date_desc' | 'date_asc' | 'amount_desc' | 'amount_asc';

export interface TransactionQuery extends PageQuery {
  from?: string;
  to?: string;
  minAmount?: string;
  maxAmount?: string;
  q?: string;
  sort?: TransactionSort;
  direction?: TxDirection;
  kind?: TxKind;
}

export interface Statement {
  id: string;
  accountId: string;
  /** YYYY-MM */
  period: string;
  periodStart: string;
  /** Inclusive last day of the period. */
  periodEnd: string;
  currency: Currency;
  openingBalance: string;
  closingBalance: string;
  totalCredits: string;
  totalDebits: string;
  entryCount: number;
  generatedAt: string;
  formats: ReadonlyArray<'csv' | 'pdf'>;
}

// ---- payments (modules/payments/dto.ts) ----
export interface Payee {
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

export type TransferKind = 'internal' | 'p2p' | 'external';
export const TRANSFER_STATUSES = ['pending', 'submitted', 'settled', 'returned', 'cancelled', 'failed'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export interface Counterparty {
  type: 'own_account' | 'customer' | 'payee';
  accountId?: string;
  payeeId?: string;
  displayName: string;
  accountNumberMasked: string | null;
}

export interface TransferHistoryEntry {
  from: string | null;
  to: string;
  by: string;
  at: string;
  reason: string | null;
}

export interface Transfer {
  id: string;
  kind: TransferKind;
  status: TransferStatus;
  fromAccountId: string;
  counterparty: Counterparty;
  amount: string;
  fee: string;
  total: string;
  currency: Currency;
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
  /** Present on GET /api/transfers/:id and cancel responses. */
  history?: TransferHistoryEntry[];
}

interface LimitWindow {
  limit: string;
  used: string;
  remaining: string;
  resetsAt: string;
}

export interface TransferLimits {
  currency: Currency;
  perTransfer: { internal: string; p2p: string; external: string; newPayee: string };
  stepUpThreshold: string;
  daily: LimitWindow;
  monthly: LimitWindow;
  newPayeeCoolingOffHours: number;
}

export type ScheduleFrequency = 'once' | 'weekly' | 'monthly';
export const SCHEDULE_STATUSES = ['active', 'paused', 'completed', 'cancelled', 'failed'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export interface ScheduledTransfer {
  id: string;
  kind: TransferKind;
  status: ScheduleStatus;
  fromAccountId: string;
  counterparty: Counterparty;
  amount: string;
  currency: Currency;
  memo: string | null;
  frequency: ScheduleFrequency;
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

// ---- cards (modules/cards/serializers.ts, types.ts) ----
export type CardKind = 'debit' | 'virtual';
export type CardStatus = 'active' | 'frozen' | 'blocked' | 'closed';
export type CardBlockReason = 'lost' | 'stolen' | 'pin_compromised' | 'closed_by_customer';

export interface CardLimits {
  dailySpend: string;
  atmDaily: string;
  ecommerceEnabled: boolean;
  internationalEnabled: boolean;
  currency: Currency;
}

export type CardLimitsPatch = Partial<Pick<CardLimits, 'dailySpend' | 'atmDaily' | 'ecommerceEnabled' | 'internationalEnabled'>>;

/** GET /api/cards/:id/limits */
export interface CardLimitsUsage extends CardLimits {
  usedToday: string;
  atmUsedToday: string;
  remainingToday: string;
  atmRemainingToday: string;
  windowStartsAt: string;
}

export interface Card {
  id: string;
  accountId: string;
  kind: CardKind;
  status: CardStatus;
  cardholderName: string;
  panMasked: string;
  last4: string;
  expMonth: number;
  expYear: number;
  expired: boolean;
  limits: CardLimits;
  pinSet: boolean;
  pinLocked: boolean;
  blockReason: CardBlockReason | null;
  replacesCardId: string | null;
  replacedByCardId: string | null;
  frozenAt: string | null;
  blockedAt: string | null;
  createdAt: string;
}

export interface RevealedCard {
  id: string;
  pan: string;
  cvv: string;
  expMonth: number;
  expYear: number;
  cardholderName: string;
}

export interface ReportLostResult {
  card: Card;
  replacement: Card | null;
}

export type CardAuthorizationStatus = 'approved' | 'declined' | 'reversed' | 'cleared';
export type CardChannel = 'pos' | 'contactless' | 'ecommerce' | 'atm' | 'moto';

export interface CardAuthorization {
  id: string;
  cardId: string;
  status: CardAuthorizationStatus;
  declineReason: string | null;
  amount: string;
  clearedAmount: string | null;
  refundedAmount: string;
  currency: Currency;
  channel: CardChannel;
  merchant: { name: string; mcc: string; country: string; city: string | null };
  createdAt: string;
  clearedAt: string | null;
  reversedAt: string | null;
}

// ---- kyc / documents (modules/kyc) ----
export type KycStatus = 'not_started' | 'submitted' | 'approved' | 'rejected';

export interface KycState {
  status: KycStatus;
  submittedAt: string | null;
  reviewedAt: string | null;
  /** Message written by our team for the customer (after a decision), if any. */
  customerMessage: string | null;
  canSubmit: boolean;
  submissionCount: number;
  requirements: { identityDocument: boolean; proofOfAddress: boolean };
}

export interface StoredAddress {
  line1: string;
  line2: string | null;
  city: string;
  region: string | null;
  postalCode: string;
  country: string;
}

export interface KycProfile {
  status: KycStatus;
  dateOfBirth: string | null;
  address: StoredAddress | null;
  nationality: string | null;
  taxIdMasked: string | null;
  submittedAt: string | null;
}

export interface KycHistoryItem {
  sequence: number;
  submittedAt: string;
  documentCount: number;
  resubmission: boolean;
}

export interface Address {
  line1: string;
  line2?: string;
  city: string;
  /** Required (2-letter state code) for US addresses. */
  region?: string;
  postalCode: string;
  country: string;
}

export interface KycSubmission {
  dateOfBirth: string;
  address: Address;
  taxId: string;
  nationality: string;
}

export type DocumentType = 'passport' | 'drivers_license' | 'proof_of_address';
export const DOCUMENT_TYPES: readonly DocumentType[] = ['passport', 'drivers_license', 'proof_of_address'];
export type DocumentMime = 'image/png' | 'image/jpeg' | 'application/pdf';
export const DOCUMENT_MIMES: readonly DocumentMime[] = ['image/png', 'image/jpeg', 'application/pdf'];

export interface UploadedDocument {
  id: string;
  documentType: DocumentType;
  contentType: DocumentMime;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  /** Locked once attached to a KYC submission; locked documents cannot be deleted. */
  locked: boolean;
}

// ---- notifications ----
export type NotificationData = Record<string, string | number | boolean | null>;

export interface Notification {
  /** Decimal string (bigserial). */
  id: string;
  template: string;
  data: NotificationData;
  createdAt: string;
  readAt: string | null;
  read: boolean;
}

export interface NotificationPage extends Page<Notification> {
  unreadCount: number;
}

// ---- support ----
export const TICKET_STATUSES = ['open', 'awaiting_customer', 'awaiting_support', 'closed'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const TICKET_CATEGORIES = ['account', 'card', 'payment', 'kyc', 'security', 'other'] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export interface SupportTicket {
  id: string;
  reference: string;
  subject: string;
  category: TicketCategory;
  status: TicketStatus;
  createdAt: string;
  closedAt: string | null;
}

export interface TicketMessage {
  id: string;
  author: 'customer' | 'staff';
  body: string;
  createdAt: string;
}

export interface SupportTicketDetail {
  ticket: SupportTicket;
  messages: TicketMessage[];
}

export interface StaffTicket extends SupportTicket {
  customerId: string;
  assignedTo: string | null;
  messageCount: number;
  updatedAt: string;
}

export interface StaffTicketMessage extends TicketMessage {
  authorId: string;
  internal: boolean;
}

export interface StaffTicketDetail {
  ticket: StaffTicket;
  messages: StaffTicketMessage[];
}

// ---- admin (modules/admin/presenters.ts) ----
export type StaffPermission =
  | 'staff:self'
  | 'users:read'
  | 'users:lock'
  | 'users:sessions:revoke'
  | 'users:role'
  | 'accounts:read'
  | 'accounts:freeze'
  | 'audit:read:customer'
  | 'audit:read:all'
  | 'audit:verify'
  | 'adjustments:read'
  | 'adjustments:create'
  | 'adjustments:approve'
  | 'kyc:read'
  | 'kyc:decide'
  | 'reports:ledger';

export interface StaffSelf {
  id: string;
  role: Role;
  permissions: StaffPermission[];
}

export type UserStatus = 'pending_verification' | 'active' | 'locked' | 'closed';

export interface StaffUserSummary {
  id: string;
  emailMasked: string | null;
  fullNameMasked: string | null;
  role: Role;
  status: UserStatus;
  mfaEnabled: boolean;
  createdAt: string | null;
}

export interface StaffAccount {
  id: string;
  type: AccountType;
  status: AccountStatus;
  currency: Currency;
  nickname: string | null;
  accountNumberMasked: string | null;
  balance: string;
  overdraftLimit: string;
  createdAt: string | null;
  closedAt: string | null;
}

export interface StaffUserDetail extends StaffUserSummary {
  phoneMasked: string | null;
  emailVerified: boolean;
  failedLogins: number;
  loginThrottledUntil: string | null;
  activeSessions: number;
  lastSessionAt: string | null;
  updatedAt: string | null;
  accounts: StaffAccount[];
}

export interface StaffLedgerEntry {
  id: string;
  transactionId: string;
  kind: string;
  description: string;
  amount: string;
  currency: Currency;
  balanceAfter: string;
  createdAt: string | null;
}

export interface StaffAccountStatusEvent {
  id: string;
  action: string;
  fromStatus: string | null;
  toStatus: string;
  actorId: string | null;
  actorRole: string | null;
  reason: string | null;
  createdAt: string | null;
}

export interface StaffAccountDetail {
  account: StaffAccount & { ownerId: string };
  recentEntries: StaffLedgerEntry[];
  statusHistory: StaffAccountStatusEvent[];
}

export const APPROVAL_STATUSES = ['pending', 'executed', 'rejected', 'cancelled', 'expired'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export interface Approval {
  id: string;
  accountId: string;
  amount: string;
  currency: Currency;
  direction: 'credit' | 'debit';
  reason: string;
  status: ApprovalStatus;
  requiredApprovals: number;
  approvals: number;
  approverIds: string[];
  makerId: string;
  makerRole: Role;
  createdAt: string | null;
  expiresAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  ledgerTransactionId: string | null;
}

export interface AuditEntry {
  seq: string;
  occurredAt: string | null;
  actorId: string | null;
  actorRole: Role | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  metadata: unknown;
  hash: string;
}

export interface AuditVerifyResult {
  valid: boolean;
  complete: boolean;
  checked: number;
  firstSeq: string | null;
  lastSeq: string | null;
  lastHash: string | null;
  anchoredAtGenesis: boolean;
  failure: { seq: string; reason: 'PREV_HASH_MISMATCH' | 'HASH_MISMATCH'; expectedPrevHash?: string; storedPrevHash?: string } | null;
  nextFromSeq: string | null;
}

interface CheckBlock<T> {
  total: number;
  items: T[];
}

export interface LedgerIntegrityReport {
  ok: boolean;
  generatedAt: string;
  currencies: Array<{
    currency: string;
    entriesSum: string;
    balancesSum: string;
    entryCount: number;
    accountCount: number;
    ok: boolean;
  }>;
  checks: {
    balanceMismatches: CheckBlock<{ accountId: string; currency: string; balance: string; entriesSum: string }>;
    unbalancedTransactions: CheckBlock<{ transactionId: string; entriesSum: string; entryCount: number; currencies: string[] }>;
    entryCurrencyMismatches: CheckBlock<{ entryId: string; accountId: string; entryCurrency: string; accountCurrency: string }>;
    runningBalanceBreaks: CheckBlock<{ entryId: string; accountId: string; expectedBalanceAfter: string; recordedBalanceAfter: string }>;
    overdraftBreaches: CheckBlock<{ accountId: string; balance: string; overdraftLimit: string }>;
  };
}

export interface KycQueueItem {
  userId: string;
  status: KycStatus;
  submittedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  /** Internal reviewer note (staff only). */
  reviewNote: string | null;
  /** Message shown to the customer. */
  customerMessage: string | null;
  emailMasked: string | null;
  fullNameMasked: string | null;
  userRole: Role;
  userStatus: UserStatus;
}

export interface KycDecisionResult {
  userId: string;
  status: 'approved' | 'rejected';
  reviewedBy: string;
  reviewedAt: string;
  reviewNote: string;
  customerMessage: string | null;
}

/** GET /api/kyc/review/:userId (compliance, admin). */
export interface KycReviewCase {
  subject: { id: string; fullName: string; email: string; status: string; createdAt: string };
  kyc: {
    status: KycStatus;
    submittedAt: string | null;
    submissionCount: number;
    reviewedBy: string | null;
    reviewedAt: string | null;
    /** Internal reviewer note. */
    reviewNote: string | null;
    /** Message shown to the customer. */
    customerMessage: string | null;
    riskFlags: string[];
    nationality: string | null;
    residenceCountry: string | null;
    dateOfBirth: string | null;
    address: StoredAddress | null;
    taxIdMasked: string | null;
  };
  documents: UploadedDocument[];
  history: KycHistoryItem[];
}
