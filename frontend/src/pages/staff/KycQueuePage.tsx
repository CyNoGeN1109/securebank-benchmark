import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { adminApi } from '../../api/admin';
import { kycReviewApi } from '../../api/kyc';
import { isApiError } from '../../api/errors';
import type { KycQueueItem, KycStatus, UploadedDocument } from '../../api/types';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { SelectField, TextAreaField } from '../../components/Field';
import { StatusBadge, Badge } from '../../components/Badge';
import { Tabs } from '../../components/Tabs';
import { useAccessReason } from '../../components/AccessReasonProvider';
import { useToast } from '../../components/Toast';
import { useStaffAsync, useStaffCursorList } from './useStaffData';
import { ReasonGate } from './ReasonGate';
import { PermissionGate } from './StaffPermissions';
import { paths } from '../../lib/routes';
import { formatBytes, formatDateTime, humanize } from '../../lib/format';
import { filenameFromDisposition, sanitizeFilename, saveBlob } from '../../lib/download';
import { cleanText } from '../../lib/validation';

/** Server bounds for decision texts (modules/admin/constants.ts KYC_NOTE_MIN/MAX). */
const NOTE_MIN = 3;
const NOTE_MAX = 1000;

export function KycQueuePage() {
  useDocumentTitle('KYC queue \u00b7 Staff');
  const toast = useToast();
  const { askReason } = useAccessReason();
  const [status, setStatus] = useState<KycStatus>('submitted');
  const list = useStaffCursorList<KycQueueItem>((reason, cursor, signal) => adminApi.kycQueue(reason, { cursor, limit: 25, status }, signal), status);
  const [item, setItem] = useState<KycQueueItem | null>(null);
  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [note, setNote] = useState('');
  const [customerMessage, setCustomerMessage] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const decide = useMutation(async (it: KycQueueItem, d: 'approve' | 'reject', n: string, msg: string) => {
    const reason = await askReason(d === 'approve' ? 'Approve KYC' : 'Reject KYC');
    if (!reason) return false;
    await adminApi.kycDecision(it.userId, { decision: d, note: n, ...(msg ? { customerMessage: msg } : {}) }, reason);
    list.setItems((items) => items.filter((x) => x.userId !== it.userId));
    toast(d === 'approve' ? 'Customer verified' : 'Submission rejected');
    setItem(null);
    return true;
  });

  const open = (k: KycQueueItem) => {
    setItem(k);
    setDecision('approve');
    setNote('');
    setCustomerMessage('');
    setErr(null);
    decide.reset();
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!item) return;
    const n = cleanText(note.trim(), NOTE_MAX);
    const m = cleanText(customerMessage.trim(), NOTE_MAX);
    if (n.length < NOTE_MIN) return setErr('Write an internal note for the audit record (at least 3 characters).');
    if (m && m.length < NOTE_MIN) return setErr('The message to the customer must be at least 3 characters, or left empty.');
    if (decision === 'reject' && m.length < 10) return setErr('Tell the customer what to fix (message to customer, at least 10 characters).');
    setErr(null);
    void decide.run(item, decision, n, m);
  };

  return (
    <>
      <PageHeader title="KYC queue" subtitle="Identity verification submissions, oldest first." />
      <Panel>
        <Tabs
          label="Status"
          value={status}
          onChange={setStatus}
          tabs={[
            { key: 'submitted', label: 'Waiting for review' },
            { key: 'approved', label: 'Approved' },
            { key: 'rejected', label: 'Rejected' },
          ]}
        />
        {list.error?.code === 'ACCESS_REASON_REQUIRED' ? <ReasonGate onRetry={list.refresh} /> : <ErrorAlert error={list.error} onRetry={list.refresh} />}
        <DataTable<KycQueueItem>
          caption="KYC queue"
          loading={list.loading}
          rows={list.items}
          rowKey={(k) => k.userId}
          empty="The queue is empty."
          columns={[
            { key: 'name', header: 'Customer', render: (k) => <Link to={paths.staffUser(k.userId)}>{k.fullNameMasked ?? k.userId}</Link> },
            { key: 'email', header: 'Email', render: (k) => k.emailMasked ?? '\u2014' },
            { key: 'status', header: 'Status', render: (k) => <StatusBadge status={k.status} /> },
            { key: 'sub', header: 'Submitted', render: (k) => formatDateTime(k.submittedAt) },
            { key: 'rev', header: 'Reviewed', render: (k) => formatDateTime(k.reviewedAt) },
            {
              key: 'x',
              header: '',
              align: 'right',
              render: (k) => (
                <Button size="sm" onClick={() => open(k)}>
                  {k.status === 'submitted' ? 'Review' : 'View'}
                </Button>
              ),
            },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
      <Modal open={item !== null} title="KYC review" size="lg" onClose={() => setItem(null)}>
        {item && <ReviewCase userId={item.userId} />}
        {item && item.status !== 'submitted' && (
          <DefinitionList
            items={[
              ['Internal note', item.reviewNote ?? '\u2014'],
              ['Message to customer', item.customerMessage ?? '\u2014'],
            ]}
          />
        )}
        {item?.status === 'submitted' && (
          <PermissionGate permission="kyc:decide">
            <form onSubmit={submit}>
              <SelectField
                label="Decision"
                value={decision}
                onValue={(v) => setDecision(v === 'reject' ? 'reject' : 'approve')}
                options={[
                  { value: 'approve', label: 'Approve' },
                  { value: 'reject', label: 'Reject' },
                ]}
              />
              <TextAreaField
                label="Internal note (staff only)"
                value={note}
                onValue={setNote}
                maxLength={NOTE_MAX}
                rows={3}
                hint="Recorded for compliance. Never shown to the customer."
                required
              />
              <TextAreaField
                label="Message to customer"
                value={customerMessage}
                onValue={setCustomerMessage}
                maxLength={NOTE_MAX}
                rows={3}
                hint={decision === 'reject' ? 'Required: shown to the customer on their verification page.' : 'Optional: shown to the customer on their verification page.'}
              />
              {err && <div className="field-error">{err}</div>}
              {decide.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={decide.error} />}
              <div className="form-actions">
                <Button variant="secondary" onClick={() => setItem(null)}>
                  Cancel
                </Button>
                <Button type="submit" variant={decision === 'reject' ? 'danger' : 'primary'} loading={decide.pending}>
                  {decision === 'approve' ? 'Approve' : 'Reject'}
                </Button>
              </div>
            </form>
          </PermissionGate>
        )}
      </Modal>
    </>
  );
}

/** Review case with decrypted PII (GET /api/kyc/review/:userId; audited, needs an access reason). */
function ReviewCase({ userId }: { userId: string }) {
  const { ensureReason } = useAccessReason();
  const kase = useStaffAsync((reason, signal) => kycReviewApi.getCase(userId, reason, signal), [userId]);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const download = async (d: UploadedDocument) => {
    setDownloadError(null);
    try {
      const reason = await ensureReason();
      const r = await kycReviewApi.downloadDocument(userId, d.id, reason);
      const ext = d.contentType === 'application/pdf' ? 'pdf' : d.contentType === 'image/png' ? 'png' : 'jpg';
      const fallback = `${d.documentType}.${ext}`;
      // Re-wrap with the type we expect so the browser never sniffs it as HTML.
      saveBlob(new Blob([r.blob], { type: d.contentType }), sanitizeFilename(filenameFromDisposition(r.contentDisposition) ?? fallback, fallback));
    } catch (e) {
      setDownloadError(isApiError(e) ? e.message : 'Download failed.');
    }
  };

  if (kase.needsReason) return <ReasonGate onRetry={kase.retry} />;
  if (!kase.data) return <ErrorAlert error={kase.error} onRetry={kase.reload} />;
  const { subject, kyc, documents, history } = kase.data;
  const a = kyc.address;
  return (
    <>
      <DefinitionList
        items={[
          ['Customer', `${subject.fullName} (${subject.email})`],
          ['Status', <StatusBadge key="s" status={kyc.status} />],
          ['Submissions', String(kyc.submissionCount)],
          ['Date of birth', kyc.dateOfBirth ?? '\u2014'],
          ['Nationality', kyc.nationality ?? '\u2014'],
          ['Residence', kyc.residenceCountry ?? '\u2014'],
          ['Address', a ? [a.line1, a.line2, a.city, a.region, a.postalCode, a.country].filter(Boolean).join(', ') : '\u2014'],
          ['Tax ID', kyc.taxIdMasked ? <span key="t" className="mono">{kyc.taxIdMasked}</span> : '\u2014'],
          [
            'Risk flags',
            kyc.riskFlags.length ? (
              <span key="r" className="btn-group">
                {kyc.riskFlags.map((f) => (
                  <Badge key={f} tone="warning">
                    {humanize(f)}
                  </Badge>
                ))}
              </span>
            ) : (
              'None'
            ),
          ],
          ['Previous submissions', String(history.length)],
        ]}
      />
      {downloadError && <Alert tone="error">{downloadError}</Alert>}
      <DataTable<UploadedDocument>
        caption="Documents"
        rows={documents}
        rowKey={(d) => d.id}
        empty="No documents uploaded."
        columns={[
          { key: 't', header: 'Document', render: (d) => humanize(d.documentType) },
          { key: 's', header: 'Size', render: (d) => formatBytes(d.sizeBytes) },
          { key: 'u', header: 'Uploaded', render: (d) => formatDateTime(d.createdAt) },
          {
            key: 'x',
            header: '',
            align: 'right',
            render: (d) => (
              <Button size="sm" variant="ghost" onClick={() => void download(d)}>
                Download
              </Button>
            ),
          },
        ]}
      />
    </>
  );
}
