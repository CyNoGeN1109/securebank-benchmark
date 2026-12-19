import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { accountsApi, statementsApi } from '../../api/accounts';
import type { Statement } from '../../api/types';
import { ApiError, isApiError } from '../../api/errors';
import { useAsync } from '../../hooks/useAsync';
import { useCursorList } from '../../hooks/useCursorList';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { SelectField } from '../../components/Field';
import { ErrorAlert, Alert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Money } from '../../components/Money';
import { paths } from '../../lib/routes';
import { formatDate, formatMonth } from '../../lib/format';
import { filenameFromDisposition, sanitizeFilename, saveBlob } from '../../lib/download';
import { isUuid } from '../../lib/validation';

const EXPECTED_TYPES: Record<'csv' | 'pdf', RegExp> = { csv: /^text\/csv\b/i, pdf: /^application\/pdf\b/i };

export function StatementsPage() {
  useDocumentTitle('Statements');
  const { accountId = '' } = useParams();
  const valid = isUuid(accountId);
  const account = useAsync((s) => (valid ? accountsApi.get(accountId, s) : Promise.reject(new Error('invalid'))), [accountId]);
  const [year, setYear] = useState<number | undefined>(undefined);
  const list = useCursorList<Statement>(
    (cursor, signal) =>
      valid ? accountsApi.statements(accountId, { cursor, limit: 12, year }, signal) : Promise.resolve({ items: [], nextCursor: null }),
    `${accountId}|${year ?? ''}`,
  );
  const thisYear = new Date().getUTCFullYear();
  const years = Array.from({ length: 8 }, (_, i) => thisYear - i);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);

  const download = async (st: Statement, format: 'csv' | 'pdf') => {
    if (busy) return;
    setBusy(`${st.id}:${format}`);
    setError(null);
    try {
      const r = await statementsApi.download(st.id, format);
      if (!EXPECTED_TYPES[format].test(r.contentType)) {
        throw new ApiError('protocol', 0, 'UNEXPECTED_CONTENT_TYPE', 'The statement file was not in the expected format.');
      }
      const fallback = `statement-${st.period}.${format}`;
      const name = sanitizeFilename(filenameFromDisposition(r.contentDisposition) ?? fallback, fallback);
      saveBlob(new Blob([r.blob], { type: format === 'pdf' ? 'application/pdf' : 'text/csv' }), name);
    } catch (e) {
      if (isApiError(e)) setError(e);
    } finally {
      setBusy(null);
    }
  };

  if (!valid) return <Alert tone="error">Account not found.</Alert>;
  return (
    <>
      <PageHeader
        back={<Link to={paths.account(accountId)}>{'\u2190'} Back to account</Link>}
        title="Statements"
        subtitle={account.data ? account.data.nickname || 'Account statements' : undefined}
      />
      <ErrorAlert error={list.error ?? error ?? undefined} onRetry={list.refresh} />
      <Panel>
        <div className="toolbar">
          <SelectField
            label="Year"
            value={year === undefined ? '' : String(year)}
            onValue={(v) => {
              const n = Number.parseInt(v, 10);
              setYear(years.includes(n) ? n : undefined);
            }}
            options={[{ value: '', label: 'All years' }, ...years.map((y) => ({ value: String(y), label: String(y) }))]}
          />
        </div>
        <DataTable<Statement>
          caption="Statements"
          loading={list.loading}
          rows={list.items}
          rowKey={(s) => s.id}
          empty="No statements are available yet. Statements are generated on the first business day of each month."
          columns={[
            { key: 'period', header: 'Period', render: (s) => <strong>{formatMonth(s.periodStart)}</strong> },
            { key: 'range', header: 'Dates', render: (s) => `${formatDate(s.periodStart)} \u2013 ${formatDate(s.periodEnd)}` },
            { key: 'opening', header: 'Opening balance', align: 'right', render: (s) => <Money amount={s.openingBalance} currency={s.currency} /> },
            { key: 'in', header: 'Money in', align: 'right', render: (s) => <Money amount={s.totalCredits} currency={s.currency} /> },
            { key: 'out', header: 'Money out', align: 'right', render: (s) => <Money amount={s.totalDebits} currency={s.currency} /> },
            { key: 'closing', header: 'Closing balance', align: 'right', render: (s) => <Money amount={s.closingBalance} currency={s.currency} /> },
            {
              key: 'dl',
              header: 'Download',
              align: 'right',
              render: (s) => (
                <span className="btn-group">
                  {s.formats.includes('pdf') && (
                    <Button size="sm" variant="secondary" loading={busy === `${s.id}:pdf`} onClick={() => void download(s, 'pdf')}>
                      PDF
                    </Button>
                  )}
                  {s.formats.includes('csv') && (
                    <Button size="sm" variant="secondary" loading={busy === `${s.id}:csv`} onClick={() => void download(s, 'csv')}>
                      CSV
                    </Button>
                  )}
                </span>
              ),
            },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
    </>
  );
}
