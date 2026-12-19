import { Navigate, Route, Routes } from 'react-router-dom';
import { Layout, PublicLayout } from './components/Layout';
import { RedirectIfAuthenticated, RequireAuth, RequireRole } from './components/Guards';
import { StepUpProvider } from './components/StepUpProvider';
import { STAFF_ROLES } from './api/types';
import { LoginPage } from './pages/auth/LoginPage';
import { MfaPage } from './pages/auth/MfaPage';
import { RegisterPage } from './pages/auth/RegisterPage';
import { VerifyEmailPage } from './pages/auth/VerifyEmailPage';
import { ForgotPasswordPage } from './pages/auth/ForgotPasswordPage';
import { ResetPasswordPage } from './pages/auth/ResetPasswordPage';
import { DashboardPage } from './pages/DashboardPage';
import { AccountsPage } from './pages/accounts/AccountsPage';
import { OpenAccountPage } from './pages/accounts/OpenAccountPage';
import { AccountDetailPage } from './pages/accounts/AccountDetailPage';
import { StatementsPage } from './pages/accounts/StatementsPage';
import { NewTransferPage } from './pages/transfers/NewTransferPage';
import { TransferHistoryPage } from './pages/transfers/TransferHistoryPage';
import { TransferDetailPage } from './pages/transfers/TransferDetailPage';
import { PayeesPage } from './pages/transfers/PayeesPage';
import { ScheduledTransfersPage } from './pages/transfers/ScheduledTransfersPage';
import { CardsPage } from './pages/cards/CardsPage';
import { CardDetailPage } from './pages/cards/CardDetailPage';
import { KycPage } from './pages/kyc/KycPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { SupportPage } from './pages/support/SupportPage';
import { TicketPage } from './pages/support/TicketPage';
import { SecurityPage } from './pages/security/SecurityPage';
import { ProfilePage } from './pages/ProfilePage';
import { NotFoundPage } from './pages/NotFoundPage';
import { StaffLayout } from './pages/staff/StaffLayout';
import { StaffHomePage } from './pages/staff/StaffHomePage';
import { UsersPage } from './pages/staff/UsersPage';
import { UserDetailPage } from './pages/staff/UserDetailPage';
import { AccountControlsPage } from './pages/staff/AccountControlsPage';
import { AdjustmentsPage } from './pages/staff/AdjustmentsPage';
import { ApprovalsPage } from './pages/staff/ApprovalsPage';
import { AuditLogPage } from './pages/staff/AuditLogPage';
import { KycQueuePage } from './pages/staff/KycQueuePage';
import { ReportsPage } from './pages/staff/ReportsPage';
import { StaffSupportPage } from './pages/staff/StaffSupportPage';
import { StaffTicketPage } from './pages/staff/StaffTicketPage';
import { RequirePermission } from './pages/staff/StaffPermissions';


export function App() {
  return (
    <Routes>
      <Route element={<PublicLayout />}>
        <Route path="/login" element={<RedirectIfAuthenticated><LoginPage /></RedirectIfAuthenticated>} />
        <Route path="/login/mfa" element={<MfaPage />} />
        <Route path="/register" element={<RedirectIfAuthenticated><RegisterPage /></RedirectIfAuthenticated>} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/forgot-password" element={<RedirectIfAuthenticated><ForgotPasswordPage /></RedirectIfAuthenticated>} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
      </Route>

      <Route
        element={
          <RequireAuth>
            <StepUpProvider>
              <Layout />
            </StepUpProvider>
          </RequireAuth>
        }
      >
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/accounts" element={<AccountsPage />} />
        <Route path="/accounts/open" element={<OpenAccountPage />} />
        <Route path="/accounts/:accountId" element={<AccountDetailPage />} />
        <Route path="/accounts/:accountId/statements" element={<StatementsPage />} />
        <Route path="/transfers" element={<TransferHistoryPage />} />
        <Route path="/transfers/new" element={<NewTransferPage />} />
        <Route path="/transfers/:transferId" element={<TransferDetailPage />} />
        <Route path="/payees" element={<PayeesPage />} />
        <Route path="/scheduled-transfers" element={<ScheduledTransfersPage />} />
        <Route path="/cards" element={<CardsPage />} />
        <Route path="/cards/:cardId" element={<CardDetailPage />} />
        <Route path="/kyc" element={<KycPage />} />
        <Route path="/notifications" element={<NotificationsPage />} />
        <Route path="/support" element={<SupportPage />} />
        <Route path="/support/:ticketId" element={<TicketPage />} />
        <Route path="/security" element={<SecurityPage />} />
        <Route path="/profile" element={<ProfilePage />} />

        <Route path="/staff" element={<RequireRole roles={STAFF_ROLES}><StaffLayout /></RequireRole>}>
          <Route index element={<StaffHomePage />} />
          <Route path="users" element={<RequirePermission anyOf={['users:read']}><UsersPage /></RequirePermission>} />
          <Route path="users/:userId" element={<RequirePermission anyOf={['users:read']}><UserDetailPage /></RequirePermission>} />
          <Route path="accounts" element={<RequirePermission anyOf={['accounts:read']}><AccountControlsPage /></RequirePermission>} />
          <Route path="adjustments" element={<RequirePermission anyOf={['adjustments:create']}><AdjustmentsPage /></RequirePermission>} />
          <Route path="approvals" element={<RequirePermission anyOf={['adjustments:read']}><ApprovalsPage /></RequirePermission>} />
          <Route path="audit" element={<RequirePermission anyOf={['audit:read:all', 'audit:read:customer']}><AuditLogPage /></RequirePermission>} />
          <Route path="kyc" element={<RequirePermission anyOf={['kyc:read']}><KycQueuePage /></RequirePermission>} />
          <Route path="reports" element={<RequirePermission anyOf={['reports:ledger']}><ReportsPage /></RequirePermission>} />
          <Route path="support" element={<StaffSupportPage />} />
          <Route path="support/:ticketId" element={<StaffTicketPage />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
