import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { authApi } from '../../api/auth';
import { isApiError } from '../../api/errors';
import { TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { Alert } from '../../components/Alert';
import { PasswordStrength } from '../../components/PasswordStrength';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { paths } from '../../lib/routes';
import { checkPassword } from '../../lib/validation';
import { consumeUrlToken } from './tokenFromUrl';

export function ResetPasswordPage() {
  useDocumentTitle('Choose a new password');
  const navigate = useNavigate();
  const token = useRef<string | null | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (token.current === undefined) token.current = consumeUrlToken();
    setReady(true);
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending || !token.current) return;
    const pw = checkPassword(password);
    if (!pw.ok) return setError(pw.problems[0] ?? 'Choose a stronger password.');
    if (password !== confirm) return setError('Passwords do not match.');
    setError(null);
    setPending(true);
    try {
      await authApi.resetPassword(token.current, password);
      token.current = null;
      setPassword('');
      setConfirm('');
      navigate(`${paths.login}?reason=reset`, { replace: true });
    } catch (err) {
      if (isApiError(err) && err.kind === 'rate_limited') setError(err.message);
      else if (isApiError(err) && err.kind === 'validation' && Object.keys(err.fieldErrors()).includes('newPassword'))
        setError(err.fieldErrors().newPassword ?? 'Choose a stronger password.');
      else setError('This reset link is invalid or has expired. Request a new one.');
    } finally {
      setPending(false);
    }
  };

  if (!ready) return null;
  if (!token.current) {
    return (
      <div className="auth-card">
        <h1>Reset link invalid</h1>
        <Alert tone="error">This password reset link is invalid or has already been used.</Alert>
        <Link to={paths.forgotPassword} className="btn btn-primary btn-block">
          Request a new link
        </Link>
      </div>
    );
  }

  return (
    <div className="auth-card">
      <h1>Choose a new password</h1>
      <p className="muted">After resetting, you'll be signed out on all devices.</p>
      {error && <Alert tone="error">{error}</Alert>}
      <form onSubmit={submit} noValidate>
        <TextField label="New password" type="password" autoComplete="new-password" value={password} onValue={setPassword} maxLength={128} required autoFocus />
        <PasswordStrength password={password} />
        <TextField label="Confirm new password" type="password" autoComplete="new-password" value={confirm} onValue={setConfirm} maxLength={128} required />
        <Button type="submit" loading={pending} className="btn-block">
          Reset password
        </Button>
      </form>
    </div>
  );
}
