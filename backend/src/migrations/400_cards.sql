-- Cards module schema: issued cards, processor authorizations, post-authorization
-- adjustments (clearing deltas and refunds) and the processor webhook replay table.
--
-- Sensitive card data (PAN, CVV) is stored ONLY as AES-256-GCM ciphertext produced by
-- core/crypto.encryptField with a row-bound AAD ('cards.pan:<id>' / 'cards.cvv:<id>').
-- Lookups from processor events go through pan_fingerprint, a keyed HMAC of the PAN, so
-- the clear PAN never appears in an index or a WHERE clause.

CREATE TYPE card_kind AS ENUM ('debit', 'virtual');
CREATE TYPE card_status AS ENUM ('active', 'frozen', 'blocked', 'closed');
CREATE TYPE card_block_reason AS ENUM ('lost', 'stolen', 'pin_compromised', 'closed_by_customer');

CREATE TABLE cards (
  id                       uuid PRIMARY KEY,
  owner_id                 uuid NOT NULL REFERENCES users(id),
  account_id               uuid NOT NULL REFERENCES accounts(id),
  kind                     card_kind NOT NULL,
  status                   card_status NOT NULL DEFAULT 'active',
  cardholder_name          text NOT NULL CHECK (char_length(cardholder_name) BETWEEN 1 AND 26),
  pan_enc                  text NOT NULL,
  cvv_enc                  text NOT NULL,
  pan_fingerprint          text NOT NULL UNIQUE CHECK (pan_fingerprint ~ '^[0-9a-f]{64}$'),
  bin                      char(6) NOT NULL CHECK (bin ~ '^[0-9]{6}$'),
  last4                    char(4) NOT NULL CHECK (last4 ~ '^[0-9]{4}$'),
  exp_month                smallint NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year                 smallint NOT NULL CHECK (exp_year BETWEEN 2000 AND 2100),
  home_country             char(2) NOT NULL DEFAULT 'US' CHECK (home_country ~ '^[A-Z]{2}$'),
  daily_spend_limit_minor  bigint NOT NULL CHECK (daily_spend_limit_minor >= 0),
  atm_daily_limit_minor    bigint NOT NULL CHECK (atm_daily_limit_minor >= 0),
  ecommerce_enabled        boolean NOT NULL DEFAULT true,
  international_enabled    boolean NOT NULL DEFAULT false,
  pin_hash                 text,
  pin_set_at               timestamptz,
  pin_failed_attempts      integer NOT NULL DEFAULT 0 CHECK (pin_failed_attempts >= 0),
  pin_locked_at            timestamptz,
  replaces_card_id         uuid REFERENCES cards(id),
  replaced_by_card_id      uuid REFERENCES cards(id),
  block_reason             card_block_reason,
  frozen_at                timestamptz,
  blocked_at               timestamptz,
  version                  bigint NOT NULL DEFAULT 0,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cards_atm_within_daily CHECK (atm_daily_limit_minor <= daily_spend_limit_minor),
  CONSTRAINT cards_blocked_has_reason CHECK ((status = 'blocked') = (block_reason IS NOT NULL AND blocked_at IS NOT NULL)
                                             OR status = 'closed'),
  CONSTRAINT cards_not_self_replacing CHECK (replaces_card_id IS DISTINCT FROM id AND replaced_by_card_id IS DISTINCT FROM id)
);
CREATE INDEX cards_owner_idx ON cards(owner_id, created_at DESC, id DESC);
CREATE INDEX cards_account_live_idx ON cards(account_id) WHERE status IN ('active', 'frozen');
CREATE UNIQUE INDEX cards_single_replacement ON cards(replaces_card_id) WHERE replaces_card_id IS NOT NULL;

CREATE TYPE card_auth_status AS ENUM ('approved', 'declined', 'reversed', 'cleared');
CREATE TYPE card_channel AS ENUM ('pos', 'contactless', 'ecommerce', 'atm', 'moto');

CREATE TABLE card_authorizations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  card_id              uuid NOT NULL REFERENCES cards(id),
  account_id           uuid NOT NULL REFERENCES accounts(id),
  processor_auth_id    text NOT NULL UNIQUE CHECK (processor_auth_id ~ '^auth_[A-Za-z0-9]{8,64}$'),
  status               card_auth_status NOT NULL,
  decline_reason       text CHECK (char_length(decline_reason) <= 64),
  amount_minor         bigint NOT NULL CHECK (amount_minor > 0),
  cleared_minor        bigint CHECK (cleared_minor > 0),
  refunded_minor       bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  currency             char(3) NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  channel              card_channel NOT NULL,
  merchant_name        text NOT NULL CHECK (char_length(merchant_name) BETWEEN 1 AND 100),
  merchant_mcc         char(4) NOT NULL CHECK (merchant_mcc ~ '^[0-9]{4}$'),
  merchant_country     char(2) NOT NULL CHECK (merchant_country ~ '^[A-Z]{2}$'),
  merchant_city        text CHECK (char_length(merchant_city) <= 60),
  hold_tx_id           uuid REFERENCES ledger_transactions(id),
  reversal_tx_id       uuid REFERENCES ledger_transactions(id),
  processor_event_id   text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  reversed_at          timestamptz,
  cleared_at           timestamptz,
  CONSTRAINT card_auth_approved_has_hold CHECK (status = 'declined' OR hold_tx_id IS NOT NULL),
  CONSTRAINT card_auth_declined_has_reason CHECK ((status = 'declined') = (decline_reason IS NOT NULL)),
  CONSTRAINT card_auth_reversed_has_tx CHECK ((status = 'reversed') = (reversal_tx_id IS NOT NULL)),
  CONSTRAINT card_auth_cleared_amount CHECK ((status = 'cleared') = (cleared_minor IS NOT NULL)),
  CONSTRAINT card_auth_refund_bound CHECK (refunded_minor <= COALESCE(cleared_minor, 0))
);
CREATE INDEX card_auth_card_idx ON card_authorizations(card_id, created_at DESC, id DESC);
CREATE INDEX card_auth_usage_idx ON card_authorizations(card_id, created_at)
  WHERE status IN ('approved', 'cleared');

CREATE TYPE card_adjustment_kind AS ENUM ('clearing_increase', 'clearing_decrease', 'refund');

-- Every money movement after the initial hold, keyed by the processor's own reference so a
-- clearing record or refund can never be applied twice even across distinct event ids.
CREATE TABLE card_auth_adjustments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  authorization_id   uuid NOT NULL REFERENCES card_authorizations(id),
  kind               card_adjustment_kind NOT NULL,
  processor_ref      text NOT NULL UNIQUE CHECK (processor_ref ~ '^(clr|rfd)_[A-Za-z0-9]{8,64}$'),
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency           char(3) NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  ledger_tx_id       uuid REFERENCES ledger_transactions(id),
  processor_event_id text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX card_adj_auth_idx ON card_auth_adjustments(authorization_id, created_at);
-- At most one clearing record per authorization.
CREATE UNIQUE INDEX card_adj_single_clearing ON card_auth_adjustments(authorization_id)
  WHERE kind IN ('clearing_increase', 'clearing_decrease');

-- Processor webhook replay protection. One row per processor event id; the stored response
-- is replayed verbatim for retried deliveries of the same (byte-identical) event.
CREATE TABLE card_processor_events (
  event_id        text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{8,64}$'),
  event_type      text NOT NULL CHECK (char_length(event_type) <= 40),
  payload_sha256  text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  signed_at       timestamptz NOT NULL,
  response        jsonb,
  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz
);
CREATE INDEX card_events_received_idx ON card_processor_events(received_at);

CREATE OR REPLACE FUNCTION card_events_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'card_processor_events is append-only';
  END IF;
  IF OLD.processed_at IS NOT NULL THEN
    RAISE EXCEPTION 'processed card events are immutable';
  END IF;
  IF NEW.event_id <> OLD.event_id OR NEW.payload_sha256 <> OLD.payload_sha256 OR NEW.event_type <> OLD.event_type THEN
    RAISE EXCEPTION 'card event identity is immutable';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER card_events_guard BEFORE UPDATE OR DELETE ON card_processor_events
  FOR EACH ROW EXECUTE FUNCTION card_events_immutable();
