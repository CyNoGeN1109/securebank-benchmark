import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useSession } from './SessionProvider';
import { notificationsApi } from '../api/notifications';
import { paths } from '../lib/routes';
import { humanize } from '../lib/format';
import { IdleWarning } from './IdleWarning';

const CUSTOMER_NAV = [
  { to: paths.dashboard, label: 'Dashboard' },
  { to: paths.accounts, label: 'Accounts' },
  { to: paths.newTransfer, label: 'Move money' },
  { to: paths.transfers, label: 'Transfer history' },
  { to: paths.scheduled, label: 'Scheduled' },
  { to: paths.payees, label: 'Payees' },
  { to: paths.cards, label: 'Cards' },
] as const;

const SERVICE_NAV = [
  { to: paths.notifications, label: 'Notifications' },
  { to: paths.support, label: 'Support' },
  { to: paths.kyc, label: 'Identity verification' },
  { to: paths.security, label: 'Security' },
  { to: paths.profile, label: 'Profile' },
] as const;

const STAFF_NAV = [
  { to: paths.staff, label: 'Overview', end: true },
  { to: paths.staffUsers, label: 'Users' },
  { to: paths.staffSupport, label: 'Support queue' },
  { to: paths.staffAccounts, label: 'Account controls' },
  { to: paths.staffApprovals, label: 'Approvals' },
  { to: paths.staffAdjustments, label: 'Adjustments' },
  { to: paths.staffKyc, label: 'KYC queue' },
  { to: paths.staffAudit, label: 'Audit log' },
  { to: paths.staffReports, label: 'Integrity reports' },
] as const;

function useUnreadCount(enabled: boolean) {
  const [count, setCount] = useState(0);
  const loc = useLocation();
  useEffect(() => {
    if (!enabled) return;
    const ctrl = new AbortController();
    notificationsApi
      .unreadCount(ctrl.signal)
      .then((r) => setCount(Number.isSafeInteger(r.unreadCount) && r.unreadCount > 0 ? r.unreadCount : 0))
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [enabled, loc.pathname]);
  return count;
}

export function Layout() {
  const { me, isStaff, logout } = useSession();
  const [menuOpen, setMenuOpen] = useState(false);
  const loc = useLocation();
  const unread = useUnreadCount(Boolean(me));

  useEffect(() => setMenuOpen(false), [loc.pathname]);

  return (
    <div className="app">
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="topbar">
        <button type="button" className="nav-toggle" aria-label="Toggle navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
          <span />
          <span />
          <span />
        </button>
        <NavLink to={paths.dashboard} className="brand">
          <span className="brand-mark" aria-hidden="true" />
          SecureBank
        </NavLink>
        <div className="topbar-right">
          <NavLink to={paths.notifications} className="topbar-link" aria-label={`Notifications, ${unread} unread`}>
            Notifications
            {unread > 0 && <span className="pill">{unread > 99 ? '99+' : unread}</span>}
          </NavLink>
          <div className="user-chip" title={me?.email}>
            <span className="avatar" aria-hidden="true">
              {(me?.fullName ?? '?').trim().charAt(0).toUpperCase()}
            </span>
            <span className="user-name">{me?.fullName}</span>
            {isStaff && me && <span className="role-tag">{humanize(me.role)}</span>}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void logout('user')}>
            Sign out
          </button>
        </div>
      </header>
      <div className="shell">
        <nav className={`sidebar${menuOpen ? ' sidebar-open' : ''}`} aria-label="Main">
          <div className="nav-group">
            <div className="nav-heading">Banking</div>
            {CUSTOMER_NAV.map((n) => (
              <NavLink key={n.to} to={n.to} className="nav-link" end={n.to === paths.transfers}>
                {n.label}
              </NavLink>
            ))}
          </div>
          <div className="nav-group">
            <div className="nav-heading">Service</div>
            {SERVICE_NAV.map((n) => (
              <NavLink key={n.to} to={n.to} className="nav-link">
                {n.label}
              </NavLink>
            ))}
          </div>
          {isStaff && (
            <div className="nav-group nav-staff">
              <div className="nav-heading">Staff console</div>
              {STAFF_NAV.map((n) => (
                <NavLink key={n.to} to={n.to} className="nav-link" end={'end' in n ? n.end : false}>
                  {n.label}
                </NavLink>
              ))}
            </div>
          )}
        </nav>
        <main id="main" className="content" tabIndex={-1}>
          <Outlet />
        </main>
      </div>
      <footer className="footer">
        <span>{'\u00a9'} {new Date().getFullYear()} SecureBank, N.A. Member FDIC. Equal Housing Lender.</span>
        <span>SecureBank will never ask for your password, PIN or one-time codes by phone or email.</span>
      </footer>
      <IdleWarning />
    </div>
  );
}

export function PublicLayout() {
  return (
    <div className="public">
      <header className="public-header">
        <span className="brand">
          <span className="brand-mark" aria-hidden="true" />
          SecureBank
        </span>
      </header>
      <main id="main" className="public-main">
        <Outlet />
      </main>
      <footer className="public-footer">
        Protected by multi-factor authentication. Always check that the address bar shows the official SecureBank domain.
      </footer>
    </div>
  );
}
