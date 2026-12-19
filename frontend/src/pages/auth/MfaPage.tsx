import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { authApi } from '../../api/auth';
import { isApiError } from '../../api/errors';
import { useSession } from '../../components/SessionProvider';
import { TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { Alert } from '../../components/Alert';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { paths, safeInternalPath } from '../../lib/routes';
import { isRecoveryCode, isTotpCode } from '../../lib/validation';

export function MfaPage() {
  useDocumentTitle('Two-step verification');
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { refresh } = useSession();
  const [useRecovery, setUseRecovery] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const next = safeInternalPath(params.get('next'), paths.dashboard);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    setError(null);
    const c = code.trim();
    if (useRecovery ? !isRecoveryCode(c) : !isTotpCode(c)) {
      setError(useRecovery ? 'Enter one of your recovery codes.' : 'Enter the 6-digit code from your authenticator app.');
      return;
    }
    setPending(true);
    try {
      await authApi.verifyMfa(c);
      setCode('');
      const me = await refresh();
      navigate(me ? next : paths.login, { replace: true });
    } catch (err) {
      setCode('');
      // No pending login session at all (expired or never started): start over.
      if (isApiError(err) && err.kind === 'unauthorized' && err.code === 'UNAUTHORIZED') {
        navigate(`${paths.login}?reason=expired`, { replace: true });
        return;
      }
      if (isApiError(err) && err.kind === 'rate_limited') setError(err.message);
      else setError('That code did not work. Check your authenticator app and try again.');
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="auth-card">
      <h1>Two-step verification</h1>
      <p className="muted">
        {useRecovery
          ? 'Enter one of the recovery codes you saved when you set up two-step verification. Each code works once.'
          : 'Open your authenticator app and enter the 6-digit code for SecureBank.'}
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      <form onSubmit={submit} noValidate autoComplete="off">
        {useRecovery ? (
          <TextField label="Recovery code" value={code} onValue={(v) => setCode(v.slice(0, 24))} autoFocus maxLength={24} spellCheck={false} />
        ) : (
          <TextField
            label="Authentication code"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onValue={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
            maxLength={6}
            autoFocus
          />
        )}
        <Button type="submit" loading={pending} className="btn-block">
          Verify
        </Button>
      </form>
      <p className="auth-alt">
        <button
          type="button"
          className="btn-inline-link"
          onClick={() => {
            setUseRecovery((v) => !v);
            setCode('');
            setError(null);
          }}
        >
          {useRecovery ? 'Use authenticator app instead' : 'Use a recovery code'}
        </button>
        {' \u00b7 '}
        <Link to={paths.login}>Cancel</Link>
      </p>
    </div>
  );
}
