import { useState, type FormEvent } from 'react';
import { meApi } from '../../api/me';
import { isApiError } from '../../api/errors';
import { useMutation } from '../../hooks/useMutation';
import { Panel } from '../../components/Panel';
import { TextField } from '../../components/Field';
import { Button } from '../../components/Button';
import { ErrorAlert, Alert } from '../../components/Alert';
import { PasswordStrength } from '../../components/PasswordStrength';
import { useMe } from '../../components/SessionProvider';
import { useToast } from '../../components/Toast';
import { checkPassword } from '../../lib/validation';

export function ChangePasswordPanel() {
  const me = useMe();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const change = useMutation(async () => {
    await meApi.changePassword(current, next);
    return true;
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const pw = checkPassword(next, { email: me.email, fullName: me.fullName });
    if (!current) return setErr('Enter your current password');
    if (!pw.ok) return setErr(pw.problems[0] ?? 'Choose a stronger password');
    if (next === current) return setErr('The new password must be different');
    if (next !== confirm) return setErr('Passwords do not match');
    setErr(null);
    const ok = await change.run();
    setCurrent('');
    if (ok) {
      setNext('');
      setConfirm('');
      toast('Password changed. Other sessions have been signed out.');
    }
  };

  const fieldError = change.error && isApiError(change.error) && change.error.kind === 'validation' ? 'The current password is incorrect or the new password is not allowed.' : null;

  return (
    <Panel title="Password">
      <form onSubmit={submit} className="form-narrow" noValidate>
        <input type="text" name="username" autoComplete="username" value={me.email} readOnly hidden />
        <TextField label="Current password" type="password" autoComplete="current-password" value={current} onValue={setCurrent} maxLength={128} required />
        <TextField label="New password" type="password" autoComplete="new-password" value={next} onValue={setNext} maxLength={128} required />
        <PasswordStrength password={next} email={me.email} fullName={me.fullName} />
        <TextField label="Confirm new password" type="password" autoComplete="new-password" value={confirm} onValue={setConfirm} maxLength={128} required />
        {err && <Alert tone="error">{err}</Alert>}
        {fieldError ? <Alert tone="error">{fieldError}</Alert> : change.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={change.error} />}
        <div className="form-actions">
          <Button type="submit" loading={change.pending}>
            Change password
          </Button>
        </div>
      </form>
    </Panel>
  );
}
