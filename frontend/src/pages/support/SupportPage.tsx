import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { supportApi } from '../../api/support';
import type { SupportTicket, SupportTicketDetail, TicketCategory } from '../../api/types';
import { useCursorList } from '../../hooks/useCursorList';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { SelectField, TextAreaField, TextField } from '../../components/Field';
import { StatusBadge } from '../../components/Badge';
import { paths } from '../../lib/routes';
import { formatDateTime, humanize } from '../../lib/format';
import { cleanLine, cleanText } from '../../lib/validation';

export const CATEGORIES: ReadonlyArray<{ value: TicketCategory; label: string }> = [
  { value: 'account', label: 'Accounts & statements' },
  { value: 'payment', label: 'Transfers & payments' },
  { value: 'card', label: 'Cards' },
  { value: 'kyc', label: 'Identity verification' },
  { value: 'security', label: 'Security' },
  { value: 'other', label: 'Something else' },
];

/** Server bounds (modules/kyc/shared/limits.ts support.*). */
export const SUBJECT_MAX = 150;
export const BODY_MAX = 5000;

export function SupportPage() {
  useDocumentTitle('Support');
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const list = useCursorList<SupportTicket>((cursor, signal) => supportApi.list({ cursor, limit: 20 }, signal), 'all');
  return (
    <>
      <PageHeader title="Support" subtitle="Message our support team securely." actions={<Button onClick={() => setOpen(true)}>New request</Button>} />
      <Alert tone="warning" title="Suspect fraud?">
        Freeze your card from the Cards page right away, then open a request in the "Security" category. Never share passwords, PINs or codes in a message.
      </Alert>
      <Panel>
        <ErrorAlert error={list.error} onRetry={list.refresh} />
        <DataTable<SupportTicket>
          caption="Support requests"
          loading={list.loading}
          rows={list.items}
          rowKey={(t) => t.id}
          onRowClick={(t) => navigate(paths.ticket(t.id))}
          empty="You have no support requests."
          columns={[
            { key: 'ref', header: 'Ref', render: (t) => <span className="mono">{t.reference}</span> },
            { key: 'subject', header: 'Subject', render: (t) => <strong>{t.subject}</strong> },
            { key: 'cat', header: 'Category', render: (t) => humanize(t.category) },
            { key: 'status', header: 'Status', render: (t) => <StatusBadge status={t.status} /> },
            { key: 'opened', header: 'Opened', render: (t) => formatDateTime(t.createdAt) },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
      <NewTicketModal open={open} onClose={() => setOpen(false)} onCreated={(t) => navigate(paths.ticket(t.ticket.id))} />
    </>
  );
}

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:\d[ -]?){13,19}\b/, 'It looks like you included a card number. Please remove it.'],
  [/\b\d{3}-?\d{2}-?\d{4}\b/, 'It looks like you included a Social Security number. Please remove it.'],
  [/\bpass(word)?\s*[:=]/i, 'Never share your password with anyone, including SecureBank staff.'],
];

export function sensitiveContentWarning(text: string): string | null {
  for (const [re, msg] of SECRET_PATTERNS) if (re.test(text)) return msg;
  return null;
}

function NewTicketModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (t: SupportTicketDetail) => void }) {
  const [subject, setSubject] = useState('');
  const [category, setCategory] = useState<TicketCategory>('account');
  const [body, setBody] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const create = useMutation(supportApi.create);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const s = cleanLine(subject.trim(), SUBJECT_MAX);
    const b = cleanText(body.trim(), BODY_MAX);
    if (s.length < 3) return setErr('Enter a subject');
    if (b.length < 10) return setErr('Describe your request in at least 10 characters');
    const warn = sensitiveContentWarning(`${s}\n${b}`);
    if (warn) return setErr(warn);
    setErr(null);
    const t = await create.run({ subject: s, category, body: b });
    if (t) {
      setSubject('');
      setBody('');
      onCreated(t);
    }
  };
  return (
    <Modal open={open} title="New support request" size="lg" onClose={onClose}>
      <form onSubmit={submit} noValidate>
        <SelectField label="Category" value={category} onValue={(v) => setCategory(CATEGORIES.find((c) => c.value === v)?.value ?? 'other')} options={CATEGORIES} />
        <TextField label="Subject" value={subject} onValue={setSubject} maxLength={SUBJECT_MAX} required data-autofocus />
        <TextAreaField label="Message" value={body} onValue={setBody} maxLength={BODY_MAX} rows={7} required />
        {err && <Alert tone="error">{err}</Alert>}
        <ErrorAlert error={create.error} />
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={create.pending}>
            Send
          </Button>
        </div>
      </form>
    </Modal>
  );
}
