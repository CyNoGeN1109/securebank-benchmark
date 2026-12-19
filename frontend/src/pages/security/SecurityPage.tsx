import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader } from '../../components/Panel';
import { ChangePasswordPanel } from './ChangePasswordPanel';
import { MfaPanel } from './MfaPanel';
import { SessionsPanel } from './SessionsPanel';
import { SecurityEventsPanel } from './SecurityEventsPanel';

export function SecurityPage() {
  useDocumentTitle('Security');
  return (
    <>
      <PageHeader title="Security" subtitle="Manage how you sign in and review recent account activity." />
      <MfaPanel />
      <ChangePasswordPanel />
      <SessionsPanel />
      <SecurityEventsPanel />
    </>
  );
}
