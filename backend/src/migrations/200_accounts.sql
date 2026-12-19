-- Accounts module schema: holds, monthly statements, savings interest (rates, daily accruals,
-- monthly postings). Balances themselves live in core `accounts` and change ONLY via ledger.post().

-- ---------------------------------------------------------------------------------------------
-- Holds: funds earmarked against an account (e.g. pending authorizations or pending outgoing
-- transfers). Active holds reduce the available balance and block account closure.
-- ---------------------------------------------------------------------------------------------
CREATE TYPE account_hold_status AS ENUM ('active', 'released', 'captured', 'expired');

CREATE TABLE account_holds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES accounts(id),
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  currency      char(3) NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  reason        text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 140),
  reference_type text CHECK (reference_type IS NULL OR char_length(reference_type) <= 40),
  reference_id  text CHECK (reference_id IS NULL OR char_length(reference_id) <= 80),
  status        account_hold_status NOT NULL DEFAULT 'active',
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  CONSTRAINT account_holds_resolution CHECK ((status = 'active') = (resolved_at IS NULL)),
  CONSTRAINT account_holds_expiry_after_creation CHECK (expires_at > created_at)
);
CREATE INDEX account_holds_active_idx ON account_holds(account_id) WHERE status = 'active';

-- ---------------------------------------------------------------------------------------------
-- Monthly statements. One row per account per calendar month (UTC). Line items are re-derived
-- from the immutable ledger at download time; `content_sha256` pins the exact content so any
-- divergence (which would indicate ledger tampering) is detected before a file is served.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE account_statements (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES accounts(id),
  period_start          date NOT NULL,
  period_end            date NOT NULL,             -- exclusive
  currency              char(3) NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  opening_balance_minor bigint NOT NULL,
  closing_balance_minor bigint NOT NULL,
  total_credits_minor   bigint NOT NULL CHECK (total_credits_minor >= 0),
  total_debits_minor    bigint NOT NULL CHECK (total_debits_minor >= 0),
  entry_count           integer NOT NULL CHECK (entry_count >= 0),
  last_entry_id         bigint NOT NULL,           -- ledger high-water mark (max entry id considered)
  content_sha256        text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  generated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_statements_period CHECK (
    period_end > period_start
    AND date_trunc('month', period_start) = period_start
    AND period_end = (period_start + interval '1 month')::date
  ),
  CONSTRAINT account_statements_balance_math CHECK (
    closing_balance_minor = opening_balance_minor + total_credits_minor - total_debits_minor
  ),
  CONSTRAINT account_statements_unique_period UNIQUE (account_id, period_start)
);
CREATE INDEX account_statements_account_idx ON account_statements(account_id, period_start DESC);

CREATE OR REPLACE FUNCTION account_statements_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'account statements are immutable once issued';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER account_statements_no_update BEFORE UPDATE OR DELETE ON account_statements
  FOR EACH ROW EXECUTE FUNCTION account_statements_immutable();

-- ---------------------------------------------------------------------------------------------
-- Savings interest.
-- Rates are expressed in basis points (1 bp = 0.01% APR). Daily accruals are stored in
-- micro-minor units (1e-6 of a cent) to avoid compounding rounding error; the monthly posting
-- rounds the month's total with banker's rounding to whole minor units.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE interest_rates (
  id              bigserial PRIMARY KEY,
  account_type    account_type NOT NULL CHECK (account_type = 'savings'),
  currency        char(3) NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  annual_rate_bps integer NOT NULL CHECK (annual_rate_bps BETWEEN 0 AND 2000),
  effective_from  date NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT interest_rates_unique UNIQUE (account_type, currency, effective_from)
);

INSERT INTO interest_rates (account_type, currency, annual_rate_bps, effective_from) VALUES
  ('savings', 'USD', 425, DATE '2020-01-01'),
  ('savings', 'EUR', 300, DATE '2020-01-01'),
  ('savings', 'GBP', 400, DATE '2020-01-01');

CREATE TABLE interest_accruals (
  account_id          uuid NOT NULL REFERENCES accounts(id),
  accrual_date        date NOT NULL,
  balance_minor       bigint NOT NULL,       -- end-of-day ledger balance used for the accrual
  annual_rate_bps     integer NOT NULL CHECK (annual_rate_bps >= 0),
  accrued_micro_minor bigint NOT NULL CHECK (accrued_micro_minor >= 0),
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, accrual_date)
);

CREATE TYPE interest_posting_status AS ENUM ('posted', 'zero', 'forfeited');

CREATE TABLE interest_postings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id),
  period_month        date NOT NULL CHECK (date_trunc('month', period_month) = period_month),
  accrued_micro_minor bigint NOT NULL CHECK (accrued_micro_minor >= 0),
  amount_minor        bigint NOT NULL CHECK (amount_minor >= 0),
  status              interest_posting_status NOT NULL,
  ledger_tx_id        uuid REFERENCES ledger_transactions(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT interest_postings_once UNIQUE (account_id, period_month),
  CONSTRAINT interest_postings_tx CHECK ((status = 'posted') = (ledger_tx_id IS NOT NULL)),
  CONSTRAINT interest_postings_amount CHECK (status = 'posted' OR amount_minor = 0)
);

CREATE OR REPLACE FUNCTION interest_rows_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'interest records are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER interest_accruals_no_update BEFORE UPDATE OR DELETE ON interest_accruals
  FOR EACH ROW EXECUTE FUNCTION interest_rows_immutable();
CREATE TRIGGER interest_postings_no_update BEFORE UPDATE OR DELETE ON interest_postings
  FOR EACH ROW EXECUTE FUNCTION interest_rows_immutable();

-- Supports the transaction history filters (date range keyset and amount keyset) and search.
CREATE INDEX ledger_entries_account_created_idx ON ledger_entries(account_id, created_at, id);
CREATE INDEX ledger_entries_account_amount_idx ON ledger_entries(account_id, amount_minor, id);
