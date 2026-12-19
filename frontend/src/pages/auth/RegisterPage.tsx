import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { authApi } from '../../api/auth';
import { isApiError } from '../../api/errors';
import { Checkbox, TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { Alert } from '../../components/Alert';
import { PasswordStrength } from '../../components/PasswordStrength';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { paths } from '../../lib/routes';
import { checkPassword, cleanLine, isEmail, isPhone, normalizePhone, type FieldErrors, hasErrors } from '../../lib/validation';

type F = 'fullName' | 'email' | 'phone' | 'password' | 'confirm' | 'terms';

export function RegisterPage() {
  useDocumentTitle('Open an account');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [terms, setTerms] = useState(false);
  const [errors, setErrors] = useState<FieldErrors<F>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  const validate = (): FieldErrors<F> => {
    const e: FieldErrors<F> = {};
    const name = fullName.trim();
    if (name.length < 2 || name.length > 200) e.fullName = 'Enter your full legal name';
    if (!isEmail(email.trim())) e.email = 'Enter a valid email address';
    if (phone.trim() && !isPhone(phone)) e.phone = 'Enter a valid phone number in international format';
    const pw = checkPassword(password, { email: email.trim(), fullName: name });
    if (!pw.ok) e.password = pw.problems[0];
    if (confirm !== password) e.confirm = 'Passwords do not match';
    if (!terms) e.terms = 'You must accept the terms to continue';
    return e;
  };

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (pending) return;
    setFormError(null);
    const e = validate();
    setErrors(e);
    if (hasErrors(e)) return;
    setPending(true);
    try {
      await authApi.register({
        email: email.trim(),
        password,
        fullName: cleanLine(fullName.trim(), 200),
        phone: phone.trim() ? normalizePhone(phone) : undefined,
      });
      setPassword('');
      setConfirm('');
      setDone(true);
    } catch (err) {
      if (isApiError(err) && err.kind === 'validation') {
        const fe = err.fieldErrors();
        setErrors({ fullName: fe.fullName, email: fe.email, phone: fe.phone, password: fe.password });
        setFormError(Object.keys(fe).length ? null : err.message);
      } else {
        setFormError(isApiError(err) ? err.message : 'Registration failed. Please try again.');
      }
    } finally {
      setPending(false);
    }
  };

  if (done) {
    return (
      <div className="auth-card">
        <h1>Check your email</h1>
        <p>
          If this email address can be used for a new account, we have sent a verification link to it. The link expires in 24 hours.
        </p>
        <p className="muted">Didn't get it? Check your spam folder, or wait a few minutes and try registering again.</p>
        <Link to={paths.login} className="btn btn-primary btn-block">
          Back to sign in
        </Link>
      </div>
    );
  }

  return (
    <div className="auth-card auth-card-wide">
      <h1>Open your SecureBank account</h1>
      <p className="muted">It takes about 3 minutes. You'll verify your identity after signing in.</p>
      {formError && <Alert tone="error">{formError}</Alert>}
      <form onSubmit={submit} noValidate>
        <TextField label="Full legal name" autoComplete="name" value={fullName} onValue={setFullName} error={errors.fullName} maxLength={200} required />
        <TextField label="Email" type="email" autoComplete="email" value={email} onValue={setEmail} error={errors.email} maxLength={254} required />
        <TextField label="Mobile phone" type="tel" autoComplete="tel" value={phone} onValue={setPhone} error={errors.phone} maxLength={20} hint="Optional. Used for security alerts." />
        <TextField label="Password" type="password" autoComplete="new-password" value={password} onValue={setPassword} error={errors.password} maxLength={128} required />
        <PasswordStrength password={password} email={email} fullName={fullName} />
        <TextField label="Confirm password" type="password" autoComplete="new-password" value={confirm} onValue={setConfirm} error={errors.confirm} maxLength={128} required />
        <Checkbox label="I agree to the Deposit Account Agreement, E-Sign Disclosure and Privacy Notice." checked={terms} onChange={setTerms} />
        {errors.terms && <div className="field-error">{errors.terms}</div>}
        <Button type="submit" loading={pending} className="btn-block">
          Create account
        </Button>
      </form>
      <p className="auth-alt">
        Already a customer? <Link to={paths.login}>Sign in</Link>
      </p>
    </div>
  );
}
