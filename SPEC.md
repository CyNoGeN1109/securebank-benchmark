# SecureBank: Build Specification

SecureBank is a retail banking platform: a TypeScript/Express 5 API on PostgreSQL 16 and a React SPA.
The goal is a **production-grade and very secure** codebase, written the way a strong fintech security team would write it.
Every module must be complete and realistic, and **large** (many real endpoints, services, validation, tests). No TODOs, no stubs, no "simplified for brevity".

## Stack
- Node 22, TypeScript strict, ESM (`.js` import suffixes), Express 5, `pg`, `zod`, `argon2`, `otplib`, `helmet`, `pino`.
- Tests: vitest + supertest against a real Postgres (see "Testing").
- Frontend: React 18 + Vite + TypeScript + react-router, no UI framework required.

## Core (already written; read it, do not modify it)
`backend/src/core/`:
- `config.ts`: validated env config.
- `db.ts`: `query`, `queryOne`, `withTransaction` (SERIALIZABLE + retry). Parameterized SQL only.
- `errors.ts`: `AppError` + helpers (`badRequest`, `notFound`, `forbidden`, `conflict`, `unprocessable`, `stepUpRequired`...). Only AppError messages reach clients.
- `validate.ts`: zod helpers `body(req, schema)`, `params`, `queryParams`, `idParam`, `pagination`. Use `.strict()` object schemas.
- `auth.ts`: `loadSession` + `csrfProtect` run globally. Route guards: `requireAuth`, `requireRole(...)`, `requireStepUp`, `authOf(req)`.
- `session.ts`: server-side opaque sessions (token hashed with pepper), `createSession`, `revokeSession`, `revokeAllSessions`, `markMfaVerified`, `grantStepUp`, cookie helpers.
- `crypto.ts`: `randomToken`, `hashToken`, `safeEqual`, `encryptField/decryptField` (AES-256-GCM with AAD), `hmacHex`, `sha256Hex`.
- `money.ts`: integer minor units (bigint) only. `amountSchema` parses "12.34" -> 1234n. `formatMinor`.
- `ledger.ts`: `post(client, {kind, description, legs})` is the ONLY way balances change (double-entry, row locks, funds check, frozen/closed checks); `reverse`, `systemAccountId('CLEARING_USD')`.
- `idempotency.ts`: `idempotencyKeyOf(req)`, `runIdempotent(client, userId, key, fingerprint, fn)` for every money-moving POST.
- `audit.ts`: `audit(ev, client?)` / `auditReq(req, ev, client?)`, a hash-chained append-only audit log. Audit every security-relevant and money-moving action.
- `notify.ts`: `notify(userId, template, payload, channel, client?)` enqueues to the outbox.
- `rateLimit.ts`: `rateLimit(name, limit, windowSec, keyFn?)` middleware, `enforce(bucket, ...)`.
- `module.ts`: `ModuleDef { name, mounts: [{basePath, router}], jobs? }`.
- Migrations `000_core.sql` (users, sessions, audit_log, rate_limits, idempotency_keys) and `010_ledger.sql` (accounts, ledger_transactions, ledger_entries, notification_outbox, system accounts). Read both.

Users table: `role` in customer|support|compliance|admin; `status` in pending_verification|active|locked|closed. TOTP fields on users.

## Module ownership (each builder touches ONLY its own files)
| Module | Dir | Migration prefix | Base paths |
|---|---|---|---|
| auth | `src/modules/auth/` | `1xx_auth_*.sql` | `/api/auth`, `/api/me` |
| accounts | `src/modules/accounts/` | `2xx_accounts_*.sql` | `/api/accounts`, `/api/statements` |
| payments | `src/modules/payments/` | `3xx_payments_*.sql` | `/api/payees`, `/api/transfers`, `/api/scheduled-transfers`, `/api/webhooks/payments` |
| cards | `src/modules/cards/` | `4xx_cards_*.sql` | `/api/cards`, `/api/webhooks/cards` |
| kyc | `src/modules/kyc/` | `45x_kyc_*.sql` | `/api/kyc`, `/api/documents`, `/api/notifications`, `/api/support-tickets` |
| admin | `src/modules/admin/` | `5xx_admin_*.sql` | `/api/admin` |
| frontend | `frontend/` | n/a | n/a |

Each module's `index.ts` must export `export const module: ModuleDef`. Split code into `routes.ts`, `service.ts`, `repo.ts`, `schemas.ts`, etc. Tests go in `backend/test/<module>/*.test.ts`.
Modules may depend on `core/` and on tables defined in core migrations. They must NOT import other modules' code, and must NOT depend on another module's tables, except where noted below.
Cross-module data needs (e.g. admin viewing transfers) go through core tables (ledger, audit_log, accounts, users).

## Security requirements (apply everywhere)
- AuthN: every non-public route uses `requireAuth`/`requireRole`. High-risk operations (new payee, large transfer, password/MFA change, card PAN reveal, admin money ops) use `requireStepUp`.
- AuthZ: every object lookup is scoped to the owner (`WHERE id=$1 AND owner_id=$2`); return 404 for not-owned. Staff access is role-gated and audited.
- Input: strict zod schemas on body, params and query. Bounded string lengths. Enums for state.
- SQL: parameterized only. No string-built SQL, not even for ORDER BY (use allow-list maps).
- Money: bigint minor units, `ledger.post` inside `withTransaction`, idempotency keys, currency checks, limits.
- Sensitive data: encrypt at rest with `encryptField` and a row-bound AAD. Never return secrets. Mask PANs and account numbers in lists.
- Rate limit auth endpoints, OTP verification, transfers, uploads.
- Uniform responses and timing where needed to avoid user enumeration.
- Uploads: size limits, magic-byte content sniffing, random server-side names, stored outside any web root, never served with user-controlled content type, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`.
- Webhooks: HMAC-SHA256 over the raw body plus a timestamp header, constant-time compare, 5-minute replay window, replay-id dedupe table.
- No `eval`, no `child_process`, no dynamic `require`, no user-controlled paths, no user-controlled outbound URLs (no SSRF), no prototype-pollution-prone merges.
- Audit every security/money event. Never log secrets.
- Errors: never leak internals.

## API conventions
- JSON. Money in responses is a decimal string (`formatMinor`) plus `currency`. IDs are UUIDs.
- List endpoints: `?limit=&cursor=` keyset pagination; response `{ items, nextCursor }`.
- Money-moving POSTs require `Idempotency-Key` header.
- Errors: `{ error: { code, message, details? } }`.

## Testing
- Work in your assigned isolated copy `/home/claude/work/<module>/` (a full copy of the repo; `node_modules` is symlinked). Run tests with:
  `cd /home/claude/work/<module>/backend && DATABASE_URL=postgres://securebank:securebank_dev@127.0.0.1:5432/securebank_test_<module> npx vitest run test/<module>`
- `test/helpers.ts` gives `createUser({role, stepUp})`, `as(user).post(...)` (sets cookie + CSRF + Origin), `anon()`, `createFundedAccount(ownerId, minor, currency)`.
- Write thorough tests including **negative security tests** (IDOR, missing CSRF, wrong role, validation, double-spend/idempotency, step-up).
- `npx tsc --noEmit -p .` must pass.
