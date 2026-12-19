import { useState, type FormEvent } from 'react';
import { meApi } from '../api/me';
import { useMutation } from '../hooks/useMutation';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../components/Panel';
import { TextField } from '../components/Field';
import { Button } from '../components/Button';
import { ErrorAlert } from '../components/Alert';
import { useMe, useSession } from '../components/SessionProvider';
import { useToast } from '../components/Toast';
import { formatDate, humanize } from '../lib/format';
import { cleanLine, isPhone, normalizePhone } from '../lib/validation';

export function ProfilePage() {
  useDocumentTitle('Profile');
  const me = useMe();
  const { setMe } = useSession();
  const toast = useToast();
  const [fullName, setFullName] = useState(me.fullName);
  const [phone, setPhone] = useState(me.phone ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation(meApi.update);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    const name = cleanLine(fullName.trim(), 200);
    if (name.length < 2) errs.fullName = 'Enter your full name';
    if (phone.trim() && !isPhone(phone)) errs.phone = 'Enter a valid phone number';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const patch: { fullName?: string; phone?: string | null } = {};
    if (name !== me.fullName) patch.fullName = name;
    const p = phone.trim() ? normalizePhone(phone) : null;
    if (p !== (me.phone ?? null)) patch.phone = p;
    if (Object.keys(patch).length === 0) return toast('Nothing to update', 'info');
    const updated = await save.run(patch);
    if (updated) {
      setMe(updated);
      toast('Profile updated');
    }
  };

  return (
    <>
      <PageHeader title="Profile" />
      <Panel title="Account">
        <DefinitionList
          items={[
            ['Email', me.email],
            ['Customer since', formatDate(me.createdAt)],
            ['Role', humanize(me.role)],
          ]}
        />
        <p className="small muted">To change your email address, contact support. We'll verify your identity first.</p>
      </Panel>
      <Panel title="Personal details">
        <form onSubmit={submit} className="form-narrow" noValidate>
          <TextField label="Full name" autoComplete="name" value={fullName} onValue={setFullName} maxLength={200} error={errors.fullName} required />
          <TextField label="Mobile phone" type="tel" autoComplete="tel" value={phone} onValue={setPhone} maxLength={20} error={errors.phone} />
          <ErrorAlert error={save.error} />
          <div className="form-actions">
            <Button type="submit" loading={save.pending}>
              Save changes
            </Button>
          </div>
        </form>
      </Panel>
    </>
  );
}
