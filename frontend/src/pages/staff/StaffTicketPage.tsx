import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { staffSupportApi } from '../../api/support';
import { TICKET_STATUSES, type TicketStatus } from '../../api/types';
import { useAsync } from '../../hooks/useAsync';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Checkbox, SelectField, TextAreaField } from '../../components/Field';
import { StatusBadge, Badge } from '../../components/Badge';
import { PageLoader } from '../../components/Spinner';
import { useMe } from '../../components/SessionProvider';
import { useToast } from '../../components/Toast';
import { paths } from '../../lib/routes';
import { formatDateTime, humanize } from '../../lib/format';
import { cleanText, isUuid } from '../../lib/validation';
import { BODY_MAX, sensitiveContentWarning } from '../support/SupportPage';

/** Staff view of one ticket, including internal notes (GET /api/support-tickets/staff/:id, audited). */
export function StaffTicketPage() {
  const { ticketId = '' } = useParams();
  const valid = isUuid(ticketId);
  const me = useMe();
  const toast = useToast();
  const ticket = useAsync((s) => (valid ? staffSupportApi.get(ticketId, s) : Promise.reject(new Error('invalid'))), [ticketId]);
  const [body, setBody] = useState('');
  const [internal, setInternal] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [nextStatus, setNextStatus] = useState<TicketStatus | ''>('');
  useDocumentTitle(ticket.data ? `Ticket ${ticket.data.ticket.reference}` : 'Ticket');

  const reply = useMutation(async (text: string, isInternal: boolean) => {
    await staffSupportApi.reply(ticketId, text, isInternal);
    setBody('');
    setInternal(false);
    ticket.reload();
  });
  const assign = useMutation(async () => {
    const t = await staffSupportApi.assignSelf(ticketId);
    ticket.setData((prev) => (prev ? { ...prev, ticket: t } : prev));
    toast('Assigned to you');
  });
  const setStatus = useMutation(async (s: TicketStatus) => {
    const t = await staffSupportApi.setStatus(ticketId, s);
    ticket.setData((prev) => (prev ? { ...prev, ticket: t } : prev));
    setNextStatus('');
    toast('Status updated');
  });

  if (!valid) return <Alert tone="error">Ticket not found.</Alert>;
  if (ticket.loading && !ticket.data) return <PageLoader />;
  if (!ticket.data) return <ErrorAlert error={ticket.error} onRetry={ticket.reload} />;
  const t = ticket.data.ticket;
  const own = t.customerId === me.id;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = cleanText(body.trim(), BODY_MAX);
    if (text.length < 2) return setErr('Write a message');
    const warn = internal ? null : sensitiveContentWarning(text);
    if (warn) return setErr(warn);
    setErr(null);
    void reply.run(text, internal);
  };

  return (
    <>
      <PageHeader
        back={<Link to={paths.staffSupport}>{'\u2190'} Support queue</Link>}
        title={t.subject}
        subtitle={`${humanize(t.category)} \u00b7 Ref ${t.reference}`}
        actions={<StatusBadge status={t.status} />}
      />
      {own && <Alert tone="warning">This is your own ticket. Staff cannot act on their own tickets.</Alert>}
      <div className="grid-2">
        <Panel title="Ticket">
          <DefinitionList
            items={[
              ['Customer', <Link key="c" to={paths.staffUser(t.customerId)}>{t.customerId}</Link>],
              ['Assigned', t.assignedTo ? (t.assignedTo === me.id ? 'You' : t.assignedTo) : 'Unassigned'],
              ['Opened', formatDateTime(t.createdAt)],
              ['Last update', formatDateTime(t.updatedAt)],
              ...(t.closedAt ? ([['Closed', formatDateTime(t.closedAt)]] as Array<[string, string]>) : []),
            ]}
          />
        </Panel>
        <Panel title="Actions">
          <div className="btn-stack">
            {t.assignedTo !== me.id && (
              <Button variant="secondary" disabled={own} loading={assign.pending} onClick={() => void assign.run()}>
                Assign to me
              </Button>
            )}
            <SelectField
              label="Change status"
              value={nextStatus}
              onValue={(v) => setNextStatus((TICKET_STATUSES as readonly string[]).includes(v) ? (v as TicketStatus) : '')}
              placeholder="Select a status"
              options={TICKET_STATUSES.filter((s) => s !== t.status).map((s) => ({ value: s, label: humanize(s) }))}
              disabled={own}
            />
            <Button size="sm" variant="secondary" disabled={!nextStatus || own} loading={setStatus.pending} onClick={() => nextStatus && void setStatus.run(nextStatus)}>
              Apply status
            </Button>
          </div>
          <ErrorAlert error={assign.error ?? setStatus.error} />
        </Panel>
      </div>
      <Panel>
        <ol className="thread">
          {ticket.data.messages.map((m) => (
            <li key={m.id} className={`msg msg-${m.author === 'staff' ? 'staff' : 'customer'}`}>
              <div className="msg-meta">
                <strong>{m.author === 'staff' ? (m.authorId === me.id ? 'You' : 'Staff') : 'Customer'}</strong>{' '}
                {m.internal && <Badge tone="warning">Internal note</Badge>}
                <span className="muted small">{formatDateTime(m.createdAt)}</span>
              </div>
              <div className="msg-body" dangerouslySetInnerHTML={{ __html: m.body }} />
            </li>
          ))}
        </ol>
      </Panel>
      {t.status !== 'closed' && !own && (
        <Panel title="Reply">
          <form onSubmit={submit}>
            <TextAreaField label="Message" value={body} onValue={setBody} maxLength={BODY_MAX} rows={5} required />
            <Checkbox label="Internal note (not visible to the customer)" checked={internal} onChange={setInternal} />
            {err && <Alert tone="error">{err}</Alert>}
            <ErrorAlert error={reply.error} />
            <div className="form-actions">
              <Button type="submit" loading={reply.pending}>
                {internal ? 'Add note' : 'Send reply'}
              </Button>
            </div>
          </form>
        </Panel>
      )}
    </>
  );
}
