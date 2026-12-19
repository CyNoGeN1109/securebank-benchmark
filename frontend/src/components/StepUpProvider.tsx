import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { setStepUpHandler } from '../api/client';
import { authApi } from '../api/auth';
import { ApiError, isApiError } from '../api/errors';
import { Modal } from './Modal';
import { Button } from './Button';
import { TextField } from './Field';
import { Alert } from './Alert';
import { Tabs } from './Tabs';
import { useSession } from './SessionProvider';
import { isTotpCode } from '../lib/validation';

type Method = 'password' | 'code';

/**
 * Handles 403 STEP_UP_REQUIRED from any API call: shows a re-authentication dialog and
 * resolves true once /api/auth/step-up succeeds. Concurrent requests share one prompt.
 * Entered secrets live only in component state and are wiped when the dialog closes.
 */
export function StepUpProvider({ children }: { children: ReactNode }) {
  const { me } = useSession();
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState<Method>('password');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingPromise = useRef<Promise<boolean> | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const finish = useCallback((ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    pendingPromise.current = null;
    setOpen(false);
    setPassword('');
    setCode('');
    setError(null);
  }, []);

  useEffect(() => {
    setStepUpHandler(() => {
      if (pendingPromise.current) return pendingPromise.current;
      pendingPromise.current = new Promise<boolean>((resolve) => {
        resolver.current = resolve;
      });
      setMethod(me?.mfaEnabled ? 'code' : 'password');
      setOpen(true);
      return pendingPromise.current;
    });
    return () => setStepUpHandler(null);
  }, [me?.mfaEnabled]);

  // Never leave a dangling promise if the provider unmounts (e.g. logout).
  useEffect(() => () => resolver.current?.(false), []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    setError(null);
    if (method === 'password' && password.length === 0) return setError('Enter your password');
    if (method === 'code' && !isTotpCode(code)) return setError('Enter the 6-digit code from your authenticator app');
    setPending(true);
    try {
      await authApi.stepUp(method === 'password' ? { password } : { code });
      finish(true);
    } catch (err) {
      setPassword('');
      setCode('');
      if (isApiError(err) && err.kind === 'rate_limited') setError(err.message);
      else if (isApiError(err) && err.kind === 'unauthorized') finish(false);
      else setError(err instanceof ApiError && err.kind === 'validation' ? 'Verification failed. Try again.' : 'Verification failed. Try again.');
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      {children}
      <Modal open={open} title="Confirm it's you" size="sm" onClose={() => finish(false)}>
        <form onSubmit={submit} autoComplete="off">
          <p className="muted">For your security, please re-verify before continuing. This unlocks sensitive actions for 5 minutes.</p>
          {me?.mfaEnabled && (
            <Tabs
              label="Verification method"
              value={method}
              onChange={(m) => {
                setMethod(m);
                setError(null);
              }}
              tabs={[
                { key: 'code', label: 'Authenticator code' },
                { key: 'password', label: 'Password' },
              ]}
            />
          )}
          {method === 'password' ? (
            <TextField label="Password" type="password" autoComplete="current-password" value={password} onValue={setPassword} data-autofocus maxLength={128} required />
          ) : (
            <TextField
              label="6-digit code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              value={code}
              onValue={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
              data-autofocus
              required
            />
          )}
          {error && <Alert tone="error">{error}</Alert>}
          <div className="form-actions">
            <Button variant="secondary" onClick={() => finish(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={pending}>
              Verify
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}
