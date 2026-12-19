import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { authApi } from '../../api/auth';
import { isApiError } from '../../api/errors';
import { TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { Alert } from '../../components/Alert';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { paths } from '../../lib/routes';
import { isEmail } from '../../lib/validation';
import { consumeUrlToken } from './tokenFromUrl';

type State = 'form' | 'ok' | 'missing';

const INVALID_MESSAGE = 'The link is invalid or expired, or the password is incorrect.';

/**
 * Email verification. The server requires the account password together with the one-time token
 * (POST /api/auth/verify-email {token, password}), so the page never auto-submits: it strips the
 * token from the URL/history on load, keeps it in memory only and asks for the password.
 */
export function VerifyEmailPage() {
  useDocumentTitle('Verify email');
  const token = useRef<string | null | undefined>(undefined);
  const [state, setState] = useState<State>('form');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (token.current === undefined) token.current = consumeUrlToken();
    if (!token.current) setState('missing');
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending || !token.current) return;
    if (password.length === 0) return setError('Enter your password.');
    setError(null);
    setPending(true);
    try {
      await authApi.verifyEmail(token.current, password);
      token.current = null;
      setPassword('');
      setState('ok');
    } catch (err) {
      setPassword('');
      if (isApiError(err) && (err.kind === 'rate_limited' || err.kind === 'network')) setError(err.message);
      else if (isApiError(err) && err.kind === 'validation') setError(INVALID_MESSAGE);
      else setError('We could not verify your email right now. Please try again later.');
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="auth-card">
      <h1>Email verification</h1>
      {state === 'form' && (
        <form onSubmit={submit} noValidate>
          <p className="muted">To confirm this is your account, enter the password you chose when you registered.</p>
          {error && <Alert tone="error">{error}</Alert>}
          <TextField label="Password" type="password" autoComplete="current-password" value={password} onValue={setPassword} maxLength={256} required autoFocus />
          <Button type="submit" loading={pending} className="btn-block">
            Verify email
          </Button>
        </form>
      )}
      {state === 'ok' && (
        <>
          <Alert tone="success" title="Your email is verified." />
          <Link to={paths.login} className="btn btn-primary btn-block">
            Sign in
          </Link>
        </>
      )}
      {state === 'missing' && (
        <>
          <Alert tone="error" title="This link is invalid or has expired.">
            Verification links can only be used once and expire after 24 hours.
          </Alert>
          <ResendVerification />
        </>
      )}
    </div>
  );
}

/** Requests a new verification email. The server answers uniformly (202) whether or not the address exists. */
export function ResendVerification() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    const em = email.trim();
    if (!isEmail(em)) return setError('Enter your email address.');
    setError(null);
    setPending(true);
    try {
      await authApi.resendVerification(em);
      setSent(true);
    } catch (err) {
      setError(isApiError(err) ? err.message : 'Please try again later.');
    } finally {
      setPending(false);
    }
  };
  if (sent) return <Alert tone="info">If that address belongs to an unverified account, we've sent a new link.</Alert>;
  return (
    <form onSubmit={submit} noValidate>
      {error && <Alert tone="error">{error}</Alert>}
      <TextField label="Email" type="email" autoComplete="username" value={email} onValue={setEmail} maxLength={254} />
      <Button type="submit" variant="secondary" loading={pending} className="btn-block">
        Send a new link
      </Button>
    </form>
  );
}
