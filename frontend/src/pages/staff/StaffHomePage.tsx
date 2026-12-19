import { Link } from 'react-router-dom';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { paths } from '../../lib/routes';
import type { StaffPermission } from '../../api/types';
import { useStaffPermissions } from './StaffPermissions';

const TILES: ReadonlyArray<{ to: string; title: string; text: string; anyOf: readonly StaffPermission[] }> = [
  { to: paths.staffUsers, title: 'Users', text: 'Search customers, review profiles, lock or unlock access.', anyOf: ['users:read'] },
  { to: paths.staffSupport, title: 'Support queue', text: 'Answer customer support requests.', anyOf: ['staff:self'] },
  { to: paths.staffAccounts, title: 'Account controls', text: 'Look up accounts; freeze or unfreeze accounts under investigation.', anyOf: ['accounts:read'] },
  { to: paths.staffAdjustments, title: 'Adjustments', text: 'Request ledger credits or debits (maker-checker).', anyOf: ['adjustments:create'] },
  { to: paths.staffApprovals, title: 'Approvals', text: 'Review adjustment requests created by other staff.', anyOf: ['adjustments:read'] },
  { to: paths.staffKyc, title: 'KYC queue', text: 'Approve or reject identity verification submissions.', anyOf: ['kyc:read'] },
  { to: paths.staffAudit, title: 'Audit log', text: 'Search the audit trail and verify its hash chain.', anyOf: ['audit:read:all', 'audit:read:customer'] },
  { to: paths.staffReports, title: 'Integrity reports', text: 'Run ledger integrity checks.', anyOf: ['reports:ledger'] },
];

export function StaffHomePage() {
  useDocumentTitle('Staff console');
  const { has, permissions, fromServer } = useStaffPermissions();
  return (
    <>
      <PageHeader title="Staff console" subtitle="Access is limited to what your role requires. Every action needs a business justification." />
      <div className="tile-grid">
        {TILES.filter((t) => t.anyOf.some(has)).map((t) => (
          <Link key={t.to} to={t.to} className="tile">
            <h3>{t.title}</h3>
            <p>{t.text}</p>
          </Link>
        ))}
      </div>
      <Panel title="Your responsibilities">
        <ul className="bullets">
          <li>Access customer data only when needed for an open case.</li>
          <li>Never ask customers for passwords, PINs, full card numbers or one-time codes.</li>
          <li>You cannot approve adjustments you created; a second staff member must review them.</li>
        </ul>
        {fromServer && (
          <p className="small muted">
            Your permissions: <span className="mono">{[...permissions].sort().join(', ')}</span>
          </p>
        )}
      </Panel>
    </>
  );
}
