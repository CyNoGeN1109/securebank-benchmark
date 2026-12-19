# SecureBank

Retail banking platform: a TypeScript / Express 5 API on PostgreSQL 16 and a React SPA.

## Features
- **Identity & access:** registration with password-bound email verification, Argon2id passwords, TOTP MFA with replay protection and recovery codes, lockout with exponential backoff, server-side opaque sessions (idle and absolute expiry), session-bound CSRF tokens, step-up re-authentication for high-risk operations, mandatory MFA for staff.
- **Accounts & ledger:** double-entry ledger with immutable entries and DB-enforced balancing, checking/savings accounts, holds, transaction history with signed keyset cursors, monthly statements (CSV/PDF) with integrity hashes, savings interest accrual and posting.
- **Payments:** payees with ABA validation and a 24h cooling-off period, internal / P2P / external transfers, idempotency keys, per-transfer/daily/monthly limits, scheduled and recurring transfers, HMAC-signed clearing-network webhooks with replay protection.
- **Cards:** debit and virtual cards, encrypted PAN/CVV, reveal and PIN behind step-up verification, freeze/lost/replace, spend controls, a processor webhook for authorization, clearing, reversal and refund.
- **KYC & service:** encrypted PII, document upload with content sniffing and structural validation, compliance review, in-app notifications, support tickets with staff-only internal notes, and an outbox job that delivers email and SMS.
- **Back office:** RBAC permission matrix, mandatory access reasons, account freezes, maker-checker adjustments with an aggregate two-approver rule, a hash-chained audit log with a verification endpoint, ledger integrity reports, and a KYC queue.

## Layout
```
backend/
  src/core/        config, db (SERIALIZABLE + retry), sessions, auth guards, crypto, money, ledger, audit, rate limiting, idempotency
  src/modules/     auth, accounts, payments, cards, kyc, admin
  src/migrations/  ordered SQL migrations (checksummed)
  test/            vitest + supertest integration tests against Postgres
frontend/          Vite + React + TypeScript SPA
SPEC.md            engineering and security requirements
API.md             HTTP API contract
```

## Running locally
```bash
# Postgres 16 with a database and role
createdb securebank

cd backend
cp .env.example .env          # fill in the three 32-byte base64 keys
npm ci
npm run migrate
npm run dev                   # http://localhost:8080

cd ../frontend
npm ci
npm run dev                   # http://localhost:5173 (proxies /api)
```

Tests (need a dedicated, empty database):
```bash
cd backend
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/securebank_test npm test
```

Docker: `docker compose up --build` (see `docker-compose.yml`; provide `backend/.env` and `secrets/db_password.txt`).
