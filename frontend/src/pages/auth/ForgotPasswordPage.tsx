import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { authApi } from '../../api/auth';
import { isApiError } from '../../api/errors';
import { TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { Alert } from '../../components/Alert';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { paths } from '../../lib/routes';
import { isEmail } from '../../lib/validation';

export function ForgotPasswordPage() {
  useDocumentTitle('Reset password');
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending) return;
    if (!isEmail(email.trim())) return setError('Enter a valid email address.');
    setError(null);
    setPending(true);
    try {
      await authApi.forgotPassword(email.trim());
      setSent(true);
    } catch (err) {
      // Only rate limiting / network are surfaced; everything else looks like success (no enumeration).
      if (isApiError(err) && (err.kind === 'rate_limited' || err.kind === 'network')) setError(err.message);
      else setSent(true);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="auth-card">
      <h1>Reset your password</h1>
      {sent ? (
        <>
          <Alert tone="success">If an account exists for that email, we've sent instructions to reset the password. The link expires in 30 minutes.</Alert>
          <Link to={paths.login} className="btn btn-secondary btn-block">
            Back to sign in
          </Link>
        </>
      ) : (
        <form onSubmit={submit} noValidate>
          <p className="muted">Enter the email address for your account. We'll send a link to reset your password.</p>
          {error && <Alert tone="error">{error}</Alert>}
          <TextField label="Email" type="email" autoComplete="username" value={email} onValue={setEmail} maxLength={254} autoFocus required />
          <Button type="submit" loading={pending} className="btn-block">
            Send reset link
          </Button>
          <p className="auth-alt">
            <Link to={paths.login}>Back to sign in</Link>
          </p>
        </form>
      )}
    </div>
  );
}
