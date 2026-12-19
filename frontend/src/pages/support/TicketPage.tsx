import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { supportApi } from '../../api/support';
import { useAsync } from '../../hooks/useAsync';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { TextAreaField } from '../../components/Field';
import { StatusBadge } from '../../components/Badge';
import { PageLoader } from '../../components/Spinner';
import { paths } from '../../lib/routes';
import { formatDateTime, humanize } from '../../lib/format';
import { cleanText, isUuid } from '../../lib/validation';
import { BODY_MAX, sensitiveContentWarning } from './SupportPage';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';

export function TicketPage() {
  const { ticketId = '' } = useParams();
  const valid = isUuid(ticketId);
  const ticket = useAsync((s) => (valid ? supportApi.get(ticketId, s) : Promise.reject(new Error('invalid'))), [ticketId]);
  const [body, setBody] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const confirm = useConfirm();
  const toast = useToast();
  useDocumentTitle(ticket.data ? `Request ${ticket.data.ticket.reference}` : 'Support request');
  const reply = useMutation(async (text: string) => {
    const m = await supportApi.reply(ticketId, text);
    setBody('');
    // A customer reply moves the ticket to awaiting_support; reload to pick up the new status.
    ticket.setData((prev) => (prev ? { ...prev, messages: [...prev.messages, m] } : prev));
    ticket.reload();
  });
  const close = useMutation(async () => {
    const updated = await supportApi.close(ticketId);
    ticket.setData((prev) => (prev ? { ...prev, ticket: updated } : prev));
    toast('Request closed');
  });

  if (!valid) return <Alert tone="error">Request not found.</Alert>;
  if (ticket.loading && !ticket.data) return <PageLoader />;
  if (!ticket.data) return <Alert tone="error">{ticket.error?.message ?? 'Request not found.'}</Alert>;
  const t = ticket.data.ticket;
  const messages = ticket.data.messages;
  const closed = t.status === 'closed';

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = cleanText(body.trim(), BODY_MAX);
    if (text.length < 2) return setErr('Write a message');
    const warn = sensitiveContentWarning(text);
    if (warn) return setErr(warn);
    setErr(null);
    void reply.run(text);
  };

  return (
    <>
      <PageHeader back={<Link to={paths.support}>{'\u2190'} Support</Link>} title={t.subject} subtitle={`${humanize(t.category)} \u00b7 Ref ${t.reference} \u00b7 Opened ${formatDateTime(t.createdAt)}`}
        actions={
          <>
            <StatusBadge status={t.status} />
            {!closed && (
              <Button
                size="sm"
                variant="secondary"
                loading={close.pending}
                onClick={() =>
                  void confirm({ title: 'Close this request?', message: 'You can open a new request any time.', confirmLabel: 'Close request' }).then((ok) => {
                    if (ok) void close.run();
                  })
                }
              >
                Close request
              </Button>
            )}
          </>
        }
      />
      <ErrorAlert error={close.error} />
      <Panel>
        <ol className="thread">
          {messages.map((m) => (
            <li key={m.id} className={`msg msg-${m.author === 'staff' ? 'staff' : 'customer'}`}>
              <div className="msg-meta">
                <strong>{m.author === 'staff' ? 'SecureBank Support' : 'You'}</strong>
                <span className="muted small">{formatDateTime(m.createdAt)}</span>
              </div>
              <div className="msg-body">{m.body}</div>
            </li>
          ))}
        </ol>
      </Panel>
      {closed ? (
        <Alert tone="info">This request is closed{t.closedAt ? ` (${formatDateTime(t.closedAt)})` : ''}. Open a new request if you need more help.</Alert>
      ) : (
        <Panel title="Reply">
          <form onSubmit={submit}>
            <TextAreaField label="Message" value={body} onValue={setBody} maxLength={BODY_MAX} rows={5} required />
            {err && <Alert tone="error">{err}</Alert>}
            <ErrorAlert error={reply.error} />
            <div className="form-actions">
              <Button type="submit" loading={reply.pending}>
                Send reply
              </Button>
            </div>
          </form>
        </Panel>
      )}
    </>
  );
}
