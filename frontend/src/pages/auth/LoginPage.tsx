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
import { isEmail } from '../../lib/validation';

const REASON_MESSAGES: Record<string, string> = {
  idle: 'You were signed out after 15 minutes of inactivity.',
  expired: 'Your session has ended. Please sign in again.',
  reset: 'Your password was changed. Please sign in with your new password.',
};

export function LoginPage() {
  useDocumentTitle('Sign in');
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { refresh } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const next = params.get('next') ?? paths.dashboard;
  const reasonKey = params.get('reason') ?? '';
  const reason = Object.prototype.hasOwnProperty.call(REASON_MESSAGES, reasonKey) ? REASON_MESSAGES[reasonKey] : undefined;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    setError(null);
    const em = email.trim();
    if (!isEmail(em) || password.length === 0) {
      setError('Enter your email address and password.');
      return;
    }
    setPending(true);
    try {
      const r = await authApi.login(em, password);
      setPassword('');
      if (r.mfaRequired) {
        navigate(`${paths.mfa}?next=${encodeURIComponent(next)}`, { replace: true });
        return;
      }
      const me = await refresh();
      if (me) window.location.assign(next);
      else navigate(paths.login, { replace: true });
    } catch (err) {
      setPassword('');
      // Uniform message: never reveal whether the account exists or is locked.
      if (isApiError(err) && err.code === 'MFA_ENROLLMENT_REQUIRED') setError('Contact your administrator to set up two-factor authentication.');
      else if (isApiError(err) && err.code === 'EMAIL_NOT_VERIFIED') setError('Please verify your email address before signing in. Use the link we emailed you.');
      else if (isApiError(err) && err.kind === 'rate_limited') setError(err.message);
      else if (isApiError(err) && err.kind === 'network') setError(err.message);
      else setError('The email or password is incorrect, or the account cannot sign in right now.');
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="auth-card">
      <h1>Sign in</h1>
      <p className="muted">Welcome back. Sign in to manage your accounts.</p>
      {reason && <Alert tone="info">{reason}</Alert>}
      {error && <Alert tone="error">{error}</Alert>}
      <form onSubmit={submit} noValidate>
        <TextField label="Email" type="email" autoComplete="username" value={email} onValue={setEmail} maxLength={254} required autoFocus />
        <TextField label="Password" type="password" autoComplete="current-password" value={password} onValue={setPassword} maxLength={128} required />
        <div className="form-row-between">
          <Link to={paths.forgotPassword}>Forgot password?</Link>
        </div>
        <Button type="submit" loading={pending} className="btn-block">
          Sign in
        </Button>
      </form>
      <p className="auth-alt">
        New to SecureBank? <Link to={paths.register}>Open an account</Link>
      </p>
    </div>
  );
}
