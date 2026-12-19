import { useState } from 'react';
import { adminApi } from '../../api/admin';
import type { LedgerIntegrityReport } from '../../api/types';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { useAccessReason } from '../../components/AccessReasonProvider';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { DataTable } from '../../components/DataTable';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { StatusBadge } from '../../components/Badge';
import { formatDateTime, humanize } from '../../lib/format';
import { renderMetadata } from './AuditLogPage';

type CurrencyRow = LedgerIntegrityReport['currencies'][number];
type CheckName = keyof LedgerIntegrityReport['checks'];

const CHECK_LABELS: Record<CheckName, string> = {
  balanceMismatches: 'Account balance differs from the sum of its entries',
  unbalancedTransactions: 'Transactions whose entries do not sum to zero',
  entryCurrencyMismatches: 'Entries in a different currency from their account',
  runningBalanceBreaks: 'Breaks in running balances',
  overdraftBreaches: 'Balances below the overdraft limit',
};

export function ReportsPage() {
  useDocumentTitle('Integrity reports \u00b7 Staff');
  const { ensureReason } = useAccessReason();
  const [report, setReport] = useState<LedgerIntegrityReport | null>(null);
  const run = useMutation(async () => {
    const reason = await ensureReason();
    setReport(await adminApi.ledgerIntegrity(reason));
  });
  const checks = report ? (Object.keys(CHECK_LABELS) as CheckName[]) : [];
  return (
    <>
      <PageHeader
        title="Ledger integrity"
        subtitle="Checks that all ledger entries sum to zero and every balance equals the sum of its entries."
        actions={
          <Button onClick={() => void run.run()} loading={run.pending}>
            Run check
          </Button>
        }
      />
      <ErrorAlert error={run.error} />
      {report && (
        <>
          <Panel>
            <Alert tone={report.ok ? 'success' : 'error'} title={report.ok ? 'Ledger is consistent' : 'Ledger inconsistency detected'} />
            <DefinitionList
              items={[
                ['Generated at', formatDateTime(report.generatedAt)],
                ...checks.map((c) => [CHECK_LABELS[c], String(report.checks[c].total)] as [string, string]),
              ]}
            />
            <DataTable<CurrencyRow>
              caption="Per currency"
              rows={report.currencies}
              rowKey={(r) => r.currency}
              columns={[
                { key: 'ccy', header: 'Currency', render: (r) => r.currency },
                { key: 'ok', header: 'Status', render: (r) => <StatusBadge status={r.ok ? 'verified' : 'failed'} /> },
                { key: 'entries', header: 'Entries', align: 'right', render: (r) => String(r.entryCount) },
                { key: 'accts', header: 'Accounts', align: 'right', render: (r) => String(r.accountCount) },
                { key: 'esum', header: 'Sum of entries', align: 'right', render: (r) => <span className="mono">{r.entriesSum}</span> },
                { key: 'bsum', header: 'Sum of balances', align: 'right', render: (r) => <span className="mono">{r.balancesSum}</span> },
              ]}
            />
          </Panel>
          {checks
            .filter((c) => report.checks[c].total > 0)
            .map((c) => (
              <Panel key={c} title={`${CHECK_LABELS[c]} (${report.checks[c].total})`}>
                {/* Rendered as escaped text only. */}
                <pre className="code-block">{renderMetadata(report.checks[c].items)}</pre>
                {report.checks[c].items.length < report.checks[c].total && (
                  <p className="small muted">Showing the first {report.checks[c].items.length} of {report.checks[c].total} ({humanize(c)}).</p>
                )}
              </Panel>
            ))}
        </>
      )}
    </>
  );
}
