import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { setUnauthorizedHandler } from '../api/client';
import { authApi } from '../api/auth';
import { meApi } from '../api/me';
import { isApiError } from '../api/errors';
import { STAFF_ROLES, type Me } from '../api/types';
import { paths, safeInternalPath } from '../lib/routes';

type Status = 'loading' | 'anonymous' | 'authenticated';

interface SessionValue {
  status: Status;
  me: Me | null;
  isStaff: boolean;
  refresh: () => Promise<Me | null>;
  logout: (reason?: 'user' | 'idle' | 'expired') => Promise<void>;
  setMe: (m: Me) => void;
}

const SessionContext = createContext<SessionValue | null>(null);

/** Pages that never trigger a redirect to /login on 401. */
const PUBLIC_PREFIXES = [paths.login, paths.register, paths.verifyEmail, paths.forgotPassword, paths.resetPassword];

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [me, setMeState] = useState<Me | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const locRef = useRef(location.pathname);
  locRef.current = location.pathname;

  const refresh = useCallback(async () => {
    try {
      const m = await meApi.get();
      setMeState(m);
      setStatus('authenticated');
      return m;
    } catch (e) {
      if (isApiError(e) && (e.kind === 'unauthorized' || e.kind === 'forbidden')) {
        setMeState(null);
        setStatus('anonymous');
        return null;
      }
      // Network or server error: keep the user signed out of the UI but do not loop.
      setMeState(null);
      setStatus('anonymous');
      return null;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const goToLogin = useCallback(
    (reason: 'expired' | 'idle' | 'user') => {
      const here = locRef.current;
      const isPublic = PUBLIC_PREFIXES.some((p) => here === p || here.startsWith(`${p}/`));
      const next = isPublic ? null : safeInternalPath(here, '');
      const params = new URLSearchParams();
      if (reason !== 'user') params.set('reason', reason);
      if (next) params.set('next', next);
      const qs = params.toString();
      navigate(qs ? `${paths.login}?${qs}` : paths.login, { replace: true });
    },
    [navigate],
  );

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setMeState(null);
      setStatus('anonymous');
      goToLogin('expired');
    });
    return () => setUnauthorizedHandler(null);
  }, [goToLogin]);

  const logout = useCallback(
    async (reason: 'user' | 'idle' | 'expired' = 'user') => {
      try {
        await authApi.logout();
      } catch {
        // The server session may already be gone; local state is cleared regardless.
      }
      setMeState(null);
      setStatus('anonymous');
      goToLogin(reason);
    },
    [goToLogin],
  );

  const setMe = useCallback((m: Me) => {
    setMeState(m);
    setStatus('authenticated');
  }, []);

  const value = useMemo<SessionValue>(
    () => ({ status, me, isStaff: Boolean(me && STAFF_ROLES.includes(me.role)), refresh, logout, setMe }),
    [status, me, refresh, logout, setMe],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const c = useContext(SessionContext);
  if (!c) throw new Error('useSession outside SessionProvider');
  return c;
}

/** Narrowed accessor for pages rendered behind <RequireAuth>. */
export function useMe(): Me {
  const { me } = useSession();
  if (!me) throw new Error('useMe used without an authenticated session');
  return me;
}
