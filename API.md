# SecureBank API contract (minimum required; builders may add more)

All paths are under the API origin. Auth is a cookie session; state-changing requests send `X-CSRF-Token` (value of the `sb_csrf` cookie).

## auth (`/api/auth`, `/api/me`)
- POST /api/auth/register {email, password, fullName, phone?} -> 202 (uniform, sends a verification email via outbox)
- POST /api/auth/verify-email {token, password} -> 200 {status:'verified'}; all failures -> 400 INVALID_TOKEN (wrong password counts toward lockout)
- POST /api/auth/login {email, password} -> {mfaRequired: boolean} (session created; if MFA enabled the session is not mfaVerified yet). Staff without TOTP: 403 MFA_ENROLLMENT_REQUIRED after a correct password, no session.
- POST /api/auth/mfa/verify {code}: completes login
- POST /api/auth/logout
- POST /api/auth/password/forgot {email} -> 202 always
- POST /api/auth/password/reset {token, newPassword}
- POST /api/auth/step-up {password? , code?}: grants a step-up window
- GET  /api/me -> profile {id, email, fullName, phone, role, mfaEnabled, createdAt}
- PATCH /api/me {fullName?, phone?}
- POST /api/me/password {currentPassword, newPassword} (step-up)
- POST /api/me/mfa/setup -> {otpauthUri, secret} ; POST /api/me/mfa/enable {code} -> {recoveryCodes[]} ; POST /api/me/mfa/disable {code} (step-up; staff get 403 MFA_REQUIRED_FOR_ROLE) ; POST /api/me/mfa/recovery-codes (step-up; revokes other sessions)
- GET  /api/me/sessions ; DELETE /api/me/sessions/:id ; POST /api/me/sessions/revoke-others
- GET  /api/me/security-events (from audit_log for self)

## accounts (`/api/accounts`, `/api/statements`)
- GET /api/accounts -> {items:[{id, type, status, currency, nickname, accountNumberMasked, balance, available}]}
- POST /api/accounts {type: checking|savings, currency, nickname?} (max accounts per user)
- GET /api/accounts/:id ; PATCH /api/accounts/:id {nickname}
- POST /api/accounts/:id/close (balance must be zero, step-up)
- GET /api/accounts/:id/transactions?limit&cursor&from&to&minAmount&maxAmount&q&sort
- GET /api/accounts/:id/transactions/:txId
- GET /api/accounts/:id/statements -> monthly list ; GET /api/statements/:id/download?format=csv|pdf
- GET /api/accounts/:id/details -> full account number + routing info (step-up)

## payments (`/api/payees`, `/api/transfers`, `/api/scheduled-transfers`, `/api/webhooks/payments`)
- GET/POST /api/payees {name, accountNumber, routingNumber, nickname?} (step-up; 24h cooling-off with reduced limit) ; DELETE /api/payees/:id
- POST /api/transfers/internal {fromAccountId, toAccountId, amount, currency, memo?} (own accounts) [Idempotency-Key]
- POST /api/transfers/p2p {fromAccountId, recipientEmail|recipientAccountNumber, amount, currency, memo?} (to another SecureBank customer) [Idempotency-Key]
- POST /api/transfers/external {fromAccountId, payeeId, amount, currency, memo?} -> pending, settled by webhook [Idempotency-Key]
- GET /api/transfers?limit&cursor&status ; GET /api/transfers/:id ; POST /api/transfers/:id/cancel (only pending)
- GET /api/transfers/limits -> daily/monthly limits + used
- GET/POST /api/scheduled-transfers [POST requires Idempotency-Key] ; DELETE /api/scheduled-transfers/:id (job executes due ones)
- POST /api/webhooks/payments: HMAC-signed settlement/return events from the clearing network

## cards (`/api/cards`, `/api/webhooks/cards`)
- GET /api/cards ; POST /api/cards {accountId, kind: debit|virtual}
- GET /api/cards/:id ; POST /api/cards/:id/reveal (step-up, returns full PAN/CVV once, audited, rate limited)
- POST /api/cards/:id/freeze ; /unfreeze ; /report-lost (replaces card) ; PATCH /api/cards/:id/limits {dailySpend, atmDaily, ecommerceEnabled, internationalEnabled}
- POST /api/cards/:id/pin {pin} (step-up)
- GET /api/cards/:id/authorizations
- POST /api/webhooks/cards: HMAC-signed authorization/clearing/reversal events from the card processor (debits ledger)

## kyc (`/api/kyc`, `/api/documents`, `/api/notifications`, `/api/support-tickets`)
- GET /api/kyc/status -> {..., customerMessage} (internal review notes are never exposed) ; POST /api/kyc/submit {dateOfBirth, address{...}, taxId, nationality}
- POST /api/documents (raw body upload, `Content-Type: image/png|image/jpeg|application/pdf`, `X-Document-Type: passport|drivers_license|proof_of_address`) ; GET /api/documents ; GET /api/documents/:id/download ; DELETE /api/documents/:id
- GET /api/notifications?unread ; POST /api/notifications/:id/read ; POST /api/notifications/read-all
- GET/POST /api/support-tickets ; GET /api/support-tickets/:id ; POST /api/support-tickets/:id/messages

## admin (`/api/admin`, staff only: support|compliance|admin)
- GET /api/admin/users?q (>= 3 chars, masked results) ; GET /api/admin/users/:id (support+) ; POST /api/admin/users/:id/lock|unlock (support+) ; POST /api/admin/users/:id/role (admin; staff roles require target TOTP, else 409 MFA_REQUIRED)
- POST /api/admin/accounts/:id/freeze|unfreeze (compliance+)
- POST /api/admin/adjustments {accountId, amount, direction: credit|debit, reason}: maker-checker; creates pending request. Two approvers are required when the amount, or the owner's trailing-24h aggregate per currency (pending + executed), reaches 10,000.00; re-evaluated at approval time
- GET /api/admin/approvals ; POST /api/admin/approvals/:id/approve|reject (different staff user than maker, compliance/admin)
- GET /api/admin/audit?actorId&targetId&action ; GET /api/admin/audit/verify (verifies the hash chain)
- GET /api/admin/reports/ledger-integrity (sum of all entries = 0, balances = sum of entries)
- GET /api/admin/kyc-queue ; POST /api/admin/kyc/:userId/decision {decision: approve|reject, note (internal), customerMessage?} (compliance+). NOTE: admin may read the kyc tables `kyc_profiles` (owned by kyc module) for this queue. Columns: user_id, status ('not_started','submitted','approved','rejected'), submitted_at, reviewed_by, reviewed_at, review_note.

## Staff KYC review (`/api/kyc/review`, compliance+)
- GET /api/kyc/review/:userId ; GET /api/kyc/review/:userId/documents/:documentId/download. Require `X-Access-Reason`; subject must rank strictly below the reviewer; audited.

All `/api/admin/*` routes require `X-Access-Reason` (10-256 chars); mutating routes additionally require step-up.
