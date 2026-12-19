/**
 * Allow-listed internal routes. Any link derived from server data (notification targets,
 * post-login redirects, audit target links) MUST go through these helpers. We never build an
 * href from an arbitrary server string, so javascript:, data:, protocol-relative (//evil) and
 * absolute URLs can never reach an <a href> or navigate() call.
 */
import { isUuid } from './validation';

export const paths = {
  home: '/',
  login: '/login',
  mfa: '/login/mfa',
  register: '/register',
  verifyEmail: '/verify-email',
  forgotPassword: '/forgot-password',
  resetPassword: '/reset-password',
  dashboard: '/dashboard',
  accounts: '/accounts',
  openAccount: '/accounts/open',
  account: (id: string) => `/accounts/${encodeURIComponent(id)}`,
  accountStatements: (id: string) => `/accounts/${encodeURIComponent(id)}/statements`,
  transfers: '/transfers',
  newTransfer: '/transfers/new',
  transfer: (id: string) => `/transfers/${encodeURIComponent(id)}`,
  payees: '/payees',
  scheduled: '/scheduled-transfers',
  cards: '/cards',
  card: (id: string) => `/cards/${encodeURIComponent(id)}`,
  kyc: '/kyc',
  notifications: '/notifications',
  support: '/support',
  ticket: (id: string) => `/support/${encodeURIComponent(id)}`,
  security: '/security',
  profile: '/profile',
  staff: '/staff',
  staffUsers: '/staff/users',
  staffUser: (id: string) => `/staff/users/${encodeURIComponent(id)}`,
  staffApprovals: '/staff/approvals',
  staffAdjustments: '/staff/adjustments',
  staffAudit: '/staff/audit',
  staffKyc: '/staff/kyc',
  staffAccounts: '/staff/accounts',
  /** Account lookup pre-filled with an id; the page only accepts it if it is a UUID. */
  staffAccountLookup: (id: string) => `/staff/accounts?id=${encodeURIComponent(id)}`,
  staffReports: '/staff/reports',
  staffSupport: '/staff/support',
  staffTicket: (id: string) => `/staff/support/${encodeURIComponent(id)}`,
} as const;

/** Static (parameterless) internal paths that are acceptable as post-login redirect targets. */
const STATIC_ALLOWED = new Set<string>([
  paths.dashboard, paths.accounts, paths.openAccount, paths.transfers, paths.newTransfer, paths.payees,
  paths.scheduled, paths.cards, paths.kyc, paths.notifications, paths.support, paths.security, paths.profile,
  paths.staff, paths.staffUsers, paths.staffApprovals, paths.staffAdjustments, paths.staffAudit,
  paths.staffKyc, paths.staffAccounts, paths.staffReports, paths.staffSupport,
]);

/** Parameterized internal patterns: segment ":id" must be a UUID. */
const PATTERNS: ReadonlyArray<ReadonlyArray<string>> = [
  ['accounts', ':id'],
  ['accounts', ':id', 'statements'],
  ['transfers', ':id'],
  ['cards', ':id'],
  ['support', ':id'],
  ['staff', 'users', ':id'],
  ['staff', 'support', ':id'],
];

/**
 * Returns `candidate` if it is a known internal SPA path, otherwise `fallback`.
 * Only the pathname is accepted (no query, fragment, scheme, host, backslashes or encoded slashes).
 */
export function safeInternalPath(candidate: unknown, fallback: string = paths.dashboard): string {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 200) return fallback;
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return fallback;
  if (/[\\?#%\s@:]/.test(candidate)) return fallback;
  if (STATIC_ALLOWED.has(candidate)) return candidate;
  const segs = candidate.slice(1).split('/');
  for (const pattern of PATTERNS) {
    if (pattern.length !== segs.length) continue;
    const match = pattern.every((p, i) => (p === ':id' ? isUuid(segs[i]) : p === segs[i]));
    if (match) return candidate;
  }
  return fallback;
}

/**
 * Maps a server-provided notification/audit "target" to an internal link. The server never
 * supplies a URL; we derive the route from a known type + UUID pair.
 */
export type LinkTargetType = 'account' | 'transfer' | 'card' | 'support_ticket' | 'user' | 'kyc' | 'payee';

export function linkForTarget(type: string | null | undefined, id: string | null | undefined): string | null {
  switch (type) {
    case 'account':
      return isUuid(id) ? paths.account(id) : null;
    case 'transfer':
      return isUuid(id) ? paths.transfer(id) : null;
    case 'card':
      return isUuid(id) ? paths.card(id) : null;
    case 'support_ticket':
    case 'ticket':
      return isUuid(id) ? paths.ticket(id) : null;
    case 'kyc':
      return paths.kyc;
    case 'payee':
      return paths.payees;
    default:
      return null;
  }
}

export function staffLinkForTarget(type: string | null | undefined, id: string | null | undefined): string | null {
  if (type === 'user' && isUuid(id)) return paths.staffUser(id);
  return null;
}
