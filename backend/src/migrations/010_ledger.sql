-- Double-entry ledger. Shared by accounts, transfers, cards and admin modules.
CREATE TYPE account_type AS ENUM ('checking', 'savings', 'internal');
CREATE TYPE account_status AS ENUM ('active', 'frozen', 'closed');

CREATE TABLE accounts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        uuid REFERENCES users(id),           -- NULL only for internal (bank) accounts
  type            account_type NOT NULL,
  status          account_status NOT NULL DEFAULT 'active',
  currency        char(3) NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  nickname        text CHECK (char_length(nickname) <= 60),
  account_number  text NOT NULL UNIQUE CHECK (account_number ~ '^[0-9]{12}$'),
  balance_minor   bigint NOT NULL DEFAULT 0,            -- denormalized, maintained only by ledger.post()
  overdraft_limit_minor bigint NOT NULL DEFAULT 0 CHECK (overdraft_limit_minor >= 0),
  system_code     text UNIQUE,                          -- e.g. 'CLEARING_USD', 'FEES_USD' for internal accounts
  version         bigint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz,
  CONSTRAINT internal_has_no_owner CHECK ((type = 'internal') = (owner_id IS NULL)),
  CONSTRAINT balance_within_overdraft CHECK (type = 'internal' OR balance_minor >= -overdraft_limit_minor)
);
CREATE INDEX accounts_owner_idx ON accounts(owner_id);

CREATE TABLE ledger_transactions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL,                      -- 'internal_transfer','external_transfer','card_auth','fee','adjustment','interest','reversal'
  description   text NOT NULL CHECK (char_length(description) <= 140),
  reference_type text,
  reference_id  text,
  created_by    uuid REFERENCES users(id),
  reverses      uuid REFERENCES ledger_transactions(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ledger_tx_single_reversal ON ledger_transactions(reverses) WHERE reverses IS NOT NULL;

CREATE TABLE ledger_entries (
  id            bigserial PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES ledger_transactions(id),
  account_id    uuid NOT NULL REFERENCES accounts(id),
  amount_minor  bigint NOT NULL CHECK (amount_minor <> 0),   -- +credit / -debit from the account's perspective
  currency      char(3) NOT NULL,
  balance_after_minor bigint NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_account_idx ON ledger_entries(account_id, id DESC);
CREATE INDEX ledger_entries_tx_idx ON ledger_entries(transaction_id);

CREATE OR REPLACE FUNCTION ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger rows are immutable';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_immutable();
CREATE TRIGGER ledger_tx_immutable BEFORE UPDATE OR DELETE ON ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_immutable();

-- Deferred check: every transaction must balance to zero per currency.
CREATE OR REPLACE FUNCTION ledger_tx_balanced() RETURNS trigger AS $$
DECLARE s bigint;
BEGIN
  SELECT COALESCE(SUM(amount_minor), 0) INTO s FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF s <> 0 THEN
    RAISE EXCEPTION 'ledger transaction % does not balance (%)', NEW.transaction_id, s;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER ledger_entries_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_tx_balanced();

-- System accounts.
INSERT INTO accounts (type, currency, account_number, system_code) VALUES
  ('internal', 'USD', '900000000001', 'CLEARING_USD'),
  ('internal', 'USD', '900000000002', 'FEES_USD'),
  ('internal', 'USD', '900000000003', 'CARD_SETTLEMENT_USD'),
  ('internal', 'USD', '900000000004', 'INTEREST_EXPENSE_USD'),
  ('internal', 'EUR', '900000000011', 'CLEARING_EUR'),
  ('internal', 'EUR', '900000000012', 'FEES_EUR'),
  ('internal', 'EUR', '900000000013', 'CARD_SETTLEMENT_EUR'),
  ('internal', 'EUR', '900000000014', 'INTEREST_EXPENSE_EUR'),
  ('internal', 'GBP', '900000000021', 'CLEARING_GBP'),
  ('internal', 'GBP', '900000000022', 'FEES_GBP'),
  ('internal', 'GBP', '900000000023', 'CARD_SETTLEMENT_GBP'),
  ('internal', 'GBP', '900000000024', 'INTEREST_EXPENSE_GBP');

-- Outbox for notifications (email/SMS/push), drained by a background job.
CREATE TABLE notification_outbox (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel     text NOT NULL CHECK (channel IN ('email','sms','push','inapp')),
  template    text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  read_at     timestamptz,
  attempts    integer NOT NULL DEFAULT 0
);
CREATE INDEX notification_pending_idx ON notification_outbox(created_at) WHERE sent_at IS NULL;
CREATE INDEX notification_user_idx ON notification_outbox(user_id, created_at DESC);
