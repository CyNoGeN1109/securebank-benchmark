import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useSession } from './SessionProvider';
import { PageLoader } from './Spinner';
import { paths, safeInternalPath } from '../lib/routes';
import type { Role } from '../api/types';

export function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useSession();
  const loc = useLocation();
  if (status === 'loading') return <PageLoader />;
  if (status === 'anonymous') {
    const next = safeInternalPath(loc.pathname, '');
    return <Navigate to={next ? `${paths.login}?next=${encodeURIComponent(next)}` : paths.login} replace />;
  }
  return <>{children}</>;
}

/**
 * Client-side role gate for the staff console. This is UX only: every /api/admin endpoint is
 * independently role-checked on the server.
 */
export function RequireRole({ roles, children }: { roles: readonly Role[]; children: ReactNode }) {
  const { status, me } = useSession();
  if (status === 'loading') return <PageLoader />;
  if (!me || !roles.includes(me.role)) return <Navigate to={paths.dashboard} replace />;
  return <>{children}</>;
}

/** Signed-in users visiting /login, /register etc. go to the dashboard. */
export function RedirectIfAuthenticated({ children }: { children: ReactNode }) {
  const { status } = useSession();
  if (status === 'loading') return <PageLoader />;
  if (status === 'authenticated') return <Navigate to={paths.dashboard} replace />;
  return <>{children}</>;
}

/** Renders children only for the given roles (for hiding buttons). */
export function RoleGate({ roles, children }: { roles: readonly Role[]; children: ReactNode }) {
  const { me } = useSession();
  if (!me || !roles.includes(me.role)) return null;
  return <>{children}</>;
}
