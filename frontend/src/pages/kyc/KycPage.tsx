import { useRef, useState, type FormEvent } from 'react';
import { kycApi, documentsApi } from '../../api/kyc';
import { ApiError, isApiError } from '../../api/errors';
import { DOCUMENT_TYPES, type DocumentType, type KycState, type UploadedDocument } from '../../api/types';
import { useCursorList } from '../../hooks/useCursorList';
import { LoadMore } from '../../components/DataTable';
import { useAsync } from '../../hooks/useAsync';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { SelectField, TextField } from '../../components/Field';
import { DataTable } from '../../components/DataTable';
import { StatusBadge } from '../../components/Badge';
import { PageLoader } from '../../components/Spinner';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { checkUpload, MAX_UPLOAD_BYTES } from '../../lib/fileSniff';
import { filenameFromDisposition, sanitizeFilename, saveBlob } from '../../lib/download';
import { formatBytes, formatDateTime, humanize } from '../../lib/format';
import { ageFromIsoDate, cleanLine, isIsoDate } from '../../lib/validation';
import { COUNTRIES, countryName } from './countries';

export function KycPage() {
  useDocumentTitle('Identity verification');
  const status = useAsync((s) => kycApi.status(s), []);
  if (status.loading && !status.data) return <PageLoader />;
  const st = status.data;
  const canSubmit = st ? st.canSubmit : true;
  return (
    <>
      <PageHeader title="Identity verification" subtitle="Federal law requires us to verify the identity of every customer (Customer Identification Program)." />
      <ErrorAlert error={status.error} onRetry={status.reload} />
      {st && <KycStatusPanel state={st} />}
      {st && st.status !== 'not_started' && <KycProfilePanel />}
      {canSubmit && <KycForm onSubmitted={(s) => status.setData(s)} />}
      <DocumentsPanel onChanged={status.reload} />
    </>
  );
}

function KycStatusPanel({ state }: { state: KycState }) {
  return (
    <Panel title="Verification status">
      <DefinitionList
        items={[
          ['Status', <StatusBadge key="s" status={state.status} />],
          ['Submitted', formatDateTime(state.submittedAt)],
          ['Reviewed', formatDateTime(state.reviewedAt)],
          ['Submissions', String(state.submissionCount)],
          ['Identity document', state.requirements.identityDocument ? 'Uploaded' : 'Missing'],
          ['Proof of address', state.requirements.proofOfAddress ? 'Uploaded' : 'Missing'],
          ...(state.customerMessage ? ([['Message from our team', state.customerMessage]] as Array<[string, string]>) : []),
        ]}
      />
      {state.status === 'submitted' && <Alert tone="info">We're reviewing your information. This usually takes 1 business day.</Alert>}
      {state.status === 'approved' && <Alert tone="success">Your identity is verified. Thank you.</Alert>}
    </Panel>
  );
}

function KycForm({ onSubmitted }: { onSubmitted: (s: KycState) => void }) {
  const [dob, setDob] = useState('');
  const [line1, setLine1] = useState('');
  const [line2, setLine2] = useState('');
  const [city, setCity] = useState('');
  const [region, setRegion] = useState('');
  const [postalCode, setPostalCode] = useState('');
  const [country, setCountry] = useState('US');
  const [nationality, setNationality] = useState('US');
  const [taxId, setTaxId] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = useMutation(kycApi.submit);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!isIsoDate(dob)) errs.dob = 'Enter your date of birth';
    else if (ageFromIsoDate(dob) < 18) errs.dob = 'You must be at least 18 years old';
    else if (ageFromIsoDate(dob) > 125) errs.dob = 'Check the date of birth';
    if (line1.trim().length < 3) errs.line1 = 'Enter your street address';
    if (city.trim().length < 2) errs.city = 'Enter your city';
    if (country === 'US' && !/^[A-Za-z]{2}$/.test(region.trim())) errs.region = 'Enter the 2-letter state code, e.g. CA';
    if (!/^[A-Za-z0-9 -]{3,12}$/.test(postalCode.trim())) errs.postalCode = 'Enter a valid postal code';
    if (!countryName(country)) errs.country = 'Choose a country';
    if (!countryName(nationality)) errs.nationality = 'Choose a nationality';
    const tax = taxId.replace(/[\s-]/g, '');
    if (country === 'US' ? !/^\d{9}$/.test(tax) : !/^[A-Za-z0-9]{5,20}$/.test(tax)) errs.taxId = country === 'US' ? 'Enter your 9-digit SSN or ITIN' : 'Enter your tax identification number';
    setErrors(errs);
    if (Object.keys(errs).length) return;
    const r = await submit.run({
      dateOfBirth: dob,
      address: {
        line1: cleanLine(line1.trim(), 100),
        line2: cleanLine(line2.trim(), 100) || undefined,
        city: cleanLine(city.trim(), 60),
        ...(region.trim() ? { region: cleanLine(region.trim(), 60) } : {}),
        postalCode: postalCode.trim().toUpperCase(),
        country,
      },
      taxId: tax,
      nationality,
    });
    setTaxId('');
    if (r) onSubmitted(r);
  };

  const countryOptions = COUNTRIES.map(([code, name]) => ({ value: code, label: name }));
  return (
    <Panel title="Your details">
      <form onSubmit={onSubmit} noValidate autoComplete="off">
        <div className="grid-2">
          <TextField label="Date of birth" type="date" value={dob} onValue={setDob} error={errors.dob} required />
          <SelectField label="Nationality" value={nationality} onValue={setNationality} options={countryOptions} error={errors.nationality} />
        </div>
        <TextField label="Street address" autoComplete="address-line1" value={line1} onValue={setLine1} maxLength={100} error={errors.line1} required />
        <TextField label="Apartment, suite, etc." autoComplete="address-line2" value={line2} onValue={setLine2} maxLength={100} hint="Optional" />
        <div className="grid-3">
          <TextField label="City" autoComplete="address-level2" value={city} onValue={setCity} maxLength={60} error={errors.city} required />
          <TextField label={country === 'US' ? 'State' : 'State / region'} autoComplete="address-level1" value={region} onValue={setRegion} maxLength={60} error={errors.region} required={country === 'US'} hint={country === 'US' ? undefined : 'Optional'} />
          <TextField label="Postal code" autoComplete="postal-code" value={postalCode} onValue={setPostalCode} maxLength={12} error={errors.postalCode} required />
        </div>
        <SelectField label="Country of residence" value={country} onValue={setCountry} options={countryOptions} error={errors.country} />
        <TextField
          label={country === 'US' ? 'Social Security Number' : 'Tax identification number'}
          type="password"
          inputMode={country === 'US' ? 'numeric' : 'text'}
          value={taxId}
          onValue={(v) => setTaxId(v.slice(0, 24))}
          error={errors.taxId}
          hint="Encrypted and used only for identity verification and tax reporting."
          autoComplete="off"
          required
        />
        <ErrorAlert error={submit.error} />
        <div className="form-actions">
          <Button type="submit" loading={submit.pending}>
            Submit for verification
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function KycProfilePanel() {
  const profile = useAsync((s) => kycApi.profile(s), []);
  const history = useAsync((s) => kycApi.history(s).then((r) => r.items), []);
  const p = profile.data;
  const a = p?.address;
  return (
    <Panel title="Information on file">
      <ErrorAlert error={profile.error ?? history.error} />
      {p && (
        <DefinitionList
          items={[
            ['Date of birth', p.dateOfBirth ?? '\u2014'],
            ['Nationality', p.nationality ? (countryName(p.nationality) ?? p.nationality) : '\u2014'],
            ['Address', a ? [a.line1, a.line2, a.city, a.region, a.postalCode, countryName(a.country) ?? a.country].filter(Boolean).join(', ') : '\u2014'],
            ['Tax ID', p.taxIdMasked ? <span key="t" className="mono">{p.taxIdMasked}</span> : '\u2014'],
          ]}
        />
      )}
      {history.data && history.data.length > 0 && (
        <DataTable<{ sequence: number; submittedAt: string; documentCount: number; resubmission: boolean }>
          caption="Submission history"
          rows={history.data}
          rowKey={(h) => String(h.sequence)}
          columns={[
            { key: 'n', header: '#', render: (h) => String(h.sequence) },
            { key: 'at', header: 'Submitted', render: (h) => formatDateTime(h.submittedAt) },
            { key: 'docs', header: 'Documents', render: (h) => String(h.documentCount) },
            { key: 'r', header: 'Type', render: (h) => (h.resubmission ? 'Resubmission' : 'First submission') },
          ]}
        />
      )}
    </Panel>
  );
}

function DocumentsPanel({ onChanged }: { onChanged: () => void }) {
  const confirm = useConfirm();
  const toast = useToast();
  const docs = useCursorList<UploadedDocument>((cursor, signal) => documentsApi.list({ cursor, limit: 20 }, signal), 'docs');
  const [docType, setDocType] = useState<DocumentType>('passport');
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<ApiError | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const remove = useMutation(async (d: UploadedDocument) => {
    await documentsApi.remove(d.id);
    docs.setItems((prev) => prev.filter((x) => x.id !== d.id));
    onChanged();
    toast('Document deleted');
  });

  const upload = async (e: FormEvent) => {
    e.preventDefault();
    if (!file || uploading) return;
    setUploadError(null);
    const check = await checkUpload(file);
    if (!check.ok) return setFileError(check.error);
    setUploading(true);
    try {
      const d = await documentsApi.upload(file, check.mime, docType);
      docs.setItems((prev) => [d, ...prev]);
      onChanged();
      setFile(null);
      if (inputRef.current) inputRef.current.value = '';
      toast('Document uploaded');
    } catch (err) {
      if (isApiError(err)) setUploadError(err);
    } finally {
      setUploading(false);
    }
  };

  const download = async (d: UploadedDocument) => {
    setDownloading(d.id);
    try {
      const r = await documentsApi.download(d.id);
      const ext = d.contentType === 'application/pdf' ? 'pdf' : d.contentType === 'image/png' ? 'png' : 'jpg';
      const fallback = `${d.documentType}.${ext}`;
      // Re-wrap with the type we expect so the browser never sniffs it as HTML.
      saveBlob(new Blob([r.blob], { type: d.contentType }), sanitizeFilename(filenameFromDisposition(r.contentDisposition) ?? fallback, fallback));
    } catch (err) {
      if (isApiError(err)) setUploadError(err);
    } finally {
      setDownloading(null);
    }
  };

  return (
    <Panel title="Identity documents">
      <form onSubmit={upload} className="upload-form">
        <SelectField
          label="Document type"
          value={docType}
          onValue={(v) => setDocType((DOCUMENT_TYPES as readonly string[]).includes(v) ? (v as DocumentType) : 'passport')}
          options={DOCUMENT_TYPES.map((t) => ({ value: t, label: humanize(t) }))}
        />
        <div className="field">
          <label className="field-label" htmlFor="kyc-file">
            File
          </label>
          <input
            ref={inputRef}
            id="kyc-file"
            className="input"
            type="file"
            accept="image/png,image/jpeg,application/pdf"
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null;
              setFileError(f && f.size > MAX_UPLOAD_BYTES ? `Files must be ${formatBytes(MAX_UPLOAD_BYTES)} or smaller.` : null);
              setFile(f);
            }}
          />
          <div className="field-hint">PNG, JPEG or PDF, up to {formatBytes(MAX_UPLOAD_BYTES)}. Make sure all four corners are visible.</div>
          {fileError && <div className="field-error" role="alert">{fileError}</div>}
        </div>
        <Button type="submit" loading={uploading} disabled={!file || Boolean(fileError)}>
          Upload
        </Button>
      </form>
      <ErrorAlert error={uploadError ?? remove.error ?? docs.error} />
      <DataTable<UploadedDocument>
        caption="Uploaded documents"
        loading={docs.loading}
        rows={docs.items}
        rowKey={(d) => d.id}
        empty="No documents uploaded yet."
        columns={[
          { key: 'type', header: 'Document', render: (d) => humanize(d.documentType) },
          { key: 'fmt', header: 'Format', render: (d) => humanize(d.contentType.split('/')[1] ?? '') },
          { key: 'size', header: 'Size', render: (d) => formatBytes(d.sizeBytes) },
          { key: 'status', header: 'Status', render: (d) => (d.locked ? <StatusBadge status="submitted" /> : <StatusBadge status="received" />) },
          { key: 'date', header: 'Uploaded', render: (d) => formatDateTime(d.createdAt) },
          {
            key: 'x',
            header: '',
            align: 'right',
            render: (d) => (
              <span className="btn-group">
                <Button size="sm" variant="ghost" loading={downloading === d.id} onClick={() => void download(d)}>
                  Download
                </Button>
                {!d.locked && <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void confirm({ title: 'Delete document?', message: 'This document will be removed from your verification file.', confirmLabel: 'Delete', tone: 'danger' }).then(
                      (ok) => { if (ok) void remove.run(d); },
                    )
                  }
                >
                  Delete
                </Button>}
              </span>
            ),
          },
        ]}
      />
      <LoadMore hasMore={docs.hasMore} loading={docs.loading} onLoadMore={docs.loadMore} />
    </Panel>
  );
}
