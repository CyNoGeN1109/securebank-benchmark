import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { adminApi } from '../../api/admin';
import type { Role, StaffPermission } from '../../api/types';
import { useAccessReason } from '../../components/AccessReasonProvider';
import { useSession } from '../../components/SessionProvider';
import { paths } from '../../lib/routes';

/**
 * Display-only fallback mirroring the server's RBAC matrix (modules/admin/rbac.ts), used until
 * GET /api/admin/me has answered. It only hides/shows UI: every /api/admin route is
 * independently permission-checked on the server.
 */
const SUPPORT: readonly StaffPermission[] = [
  'staff:self', 'users:read', 'users:lock', 'users:sessions:revoke', 'accounts:read', 'audit:read:customer', 'adjustments:read', 'adjustments:create',
];
const COMPLIANCE: readonly StaffPermission[] = [
  ...SUPPORT, 'accounts:freeze', 'audit:read:all', 'audit:verify', 'adjustments:approve', 'kyc:read', 'kyc:decide', 'reports:ledger',
];
const FALLBACK: Readonly<Record<Role, readonly StaffPermission[]>> = {
  customer: [],
  support: SUPPORT,
  compliance: COMPLIANCE,
  admin: [...COMPLIANCE, 'users:role'],
};

interface Ctx {
  permissions: ReadonlySet<StaffPermission>;
  /** True once the server's answer replaced the fallback. */
  fromServer: boolean;
  has: (p: StaffPermission) => boolean;
}

const StaffPermissionsContext = createContext<Ctx | null>(null);

export function StaffPermissionsProvider({ children }: { children: ReactNode }) {
  const { me } = useSession();
  const { current } = useAccessReason();
  const [server, setServer] = useState<ReadonlySet<StaffPermission> | null>(null);

  // Ask the server once an access reason exists (every /api/admin call needs one); we never
  // prompt just for this lookup.
  useEffect(() => {
    if (!current || server) return;
    const ctrl = new AbortController();
    adminApi
      .me(current, ctrl.signal)
      .then((r) => {
        if (me && r.id === me.id && Array.isArray(r.permissions)) setServer(new Set(r.permissions));
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [current, server, me]);

  const permissions = server ?? new Set<StaffPermission>(me ? FALLBACK[me.role] ?? [] : []);
  const value: Ctx = { permissions, fromServer: server !== null, has: (p) => permissions.has(p) };
  return <StaffPermissionsContext.Provider value={value}>{children}</StaffPermissionsContext.Provider>;
}

export function useStaffPermissions(): Ctx {
  const c = useContext(StaffPermissionsContext);
  if (!c) throw new Error('useStaffPermissions outside StaffPermissionsProvider');
  return c;
}

/** Route guard (UX only). */
export function RequirePermission({ anyOf, children }: { anyOf: readonly StaffPermission[]; children: ReactNode }) {
  const { has } = useStaffPermissions();
  if (!anyOf.some(has)) return <Navigate to={paths.staff} replace />;
  return <>{children}</>;
}

/** Renders children only when the caller holds the permission (for hiding buttons). */
export function PermissionGate({ permission, children }: { permission: StaffPermission; children: ReactNode }) {
  const { has } = useStaffPermissions();
  return has(permission) ? <>{children}</> : null;
}
