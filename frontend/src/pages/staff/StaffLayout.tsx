import { Outlet } from 'react-router-dom';
import { AccessReasonProvider, useAccessReason } from '../../components/AccessReasonProvider';
import { Button } from '../../components/Button';
import { StaffPermissionsProvider } from './StaffPermissions';

function ReasonBanner() {
  const { current, clear } = useAccessReason();
  return (
    <div className="staff-banner" role="note">
      <span>
        <strong>Staff console.</strong> All access is recorded in the tamper-evident audit log.
      </span>
      {current && (
        <span className="staff-reason">
          Current reason: <em>{current}</em>{' '}
          <Button size="sm" variant="ghost" onClick={clear}>
            End
          </Button>
        </span>
      )}
    </div>
  );
}

export function StaffLayout() {
  return (
    <AccessReasonProvider>
      <StaffPermissionsProvider>
        <ReasonBanner />
        <Outlet />
      </StaffPermissionsProvider>
    </AccessReasonProvider>
  );
}
