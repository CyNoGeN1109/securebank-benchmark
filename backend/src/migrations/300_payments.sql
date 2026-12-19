-- Payments module: payees, transfers (with an enforced status machine), scheduled transfers
-- and the clearing-network webhook replay/dedupe table.
--
-- Money is stored as BIGINT minor units. All balance changes go through ledger.post();
-- the tables below only describe payment instructions and their lifecycle and hold
-- references to the ledger transactions that implement them.

-- ---------------------------------------------------------------------------
-- Payees (external ACH beneficiaries)
-- ---------------------------------------------------------------------------
CREATE TABLE payees (
  id                     uuid PRIMARY KEY,
  owner_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                   text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  nickname               text CHECK (nickname IS NULL OR char_length(nickname) BETWEEN 1 AND 60),
  -- AES-256-GCM, aad = 'payees.account_number:' || id. Never returned to clients.
  account_number_enc     text NOT NULL,
  account_number_last4   char(4) NOT NULL CHECK (account_number_last4 ~ '^[0-9]{4}$'),
  -- Keyed HMAC of (routing, account) used for duplicate detection without decrypting.
  account_fingerprint    char(64) NOT NULL CHECK (account_fingerprint ~ '^[0-9a-f]{64}$'),
  routing_number         char(9) NOT NULL CHECK (routing_number ~ '^[0-9]{9}$'),
  currency               char(3) NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD')),
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  cooling_off_until      timestamptz NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  deleted_at             timestamptz,
  CONSTRAINT payees_deleted_consistency CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
);
CREATE INDEX payees_owner_idx ON payees(owner_id, created_at DESC, id DESC) WHERE status = 'active';
CREATE UNIQUE INDEX payees_owner_fingerprint_uniq ON payees(owner_id, account_fingerprint) WHERE status = 'active';

-- ---------------------------------------------------------------------------
-- Transfers
-- ---------------------------------------------------------------------------
CREATE TABLE transfers (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id               uuid NOT NULL REFERENCES users(id),
  kind                   text NOT NULL CHECK (kind IN ('internal', 'p2p', 'external')),
  status                 text NOT NULL CHECK (status IN ('pending', 'submitted', 'settled', 'returned', 'cancelled', 'failed')),
  from_account_id        uuid NOT NULL REFERENCES accounts(id),
  to_account_id          uuid REFERENCES accounts(id),
  recipient_user_id      uuid REFERENCES users(id),
  payee_id               uuid REFERENCES payees(id),
  amount_minor           bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 1000000000),
  fee_minor              bigint NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  currency               char(3) NOT NULL CHECK (currency IN ('USD', 'EUR', 'GBP')),
  memo                   text CHECK (memo IS NULL OR char_length(memo) <= 140),
  ledger_tx_id           uuid REFERENCES ledger_transactions(id),
  reversal_tx_id         uuid REFERENCES ledger_transactions(id),
  network_reference      text CHECK (network_reference IS NULL OR network_reference ~ '^SBN[0-9A-Z]{20}$'),
  return_code            text CHECK (return_code IS NULL OR return_code ~ '^R[0-9]{2}$'),
  failure_reason         text CHECK (failure_reason IS NULL OR char_length(failure_reason) <= 200),
  scheduled_transfer_id  uuid,
  scheduled_occurrence   timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  submitted_at           timestamptz,
  settled_at             timestamptz,
  returned_at            timestamptz,
  cancelled_at           timestamptz,
  failed_at              timestamptz,
  version                integer NOT NULL DEFAULT 0,
  CONSTRAINT transfers_kind_shape CHECK (
    (kind = 'internal' AND to_account_id IS NOT NULL AND payee_id IS NULL AND recipient_user_id IS NULL)
    OR (kind = 'p2p' AND to_account_id IS NOT NULL AND payee_id IS NULL AND recipient_user_id IS NOT NULL)
    OR (kind = 'external' AND to_account_id IS NULL AND payee_id IS NOT NULL AND recipient_user_id IS NULL)
  ),
  CONSTRAINT transfers_not_to_self CHECK (to_account_id IS NULL OR to_account_id <> from_account_id),
  CONSTRAINT transfers_fee_only_external CHECK (kind = 'external' OR fee_minor = 0),
  CONSTRAINT transfers_network_status CHECK (status NOT IN ('submitted', 'returned') OR kind = 'external'),
  CONSTRAINT transfers_submitted_has_reference CHECK (status NOT IN ('submitted') OR network_reference IS NOT NULL),
  CONSTRAINT transfers_return_has_code CHECK (status <> 'returned' OR return_code IS NOT NULL),
  CONSTRAINT transfers_schedule_pair CHECK ((scheduled_transfer_id IS NULL) = (scheduled_occurrence IS NULL))
);
CREATE INDEX transfers_owner_created_idx ON transfers(owner_id, created_at DESC, id DESC);
CREATE INDEX transfers_owner_velocity_idx ON transfers(owner_id, currency, created_at) WHERE kind IN ('p2p', 'external');
CREATE INDEX transfers_pending_external_idx ON transfers(created_at) WHERE status = 'pending' AND kind = 'external';
CREATE INDEX transfers_payee_idx ON transfers(payee_id, created_at) WHERE payee_id IS NOT NULL;
CREATE UNIQUE INDEX transfers_network_reference_uniq ON transfers(network_reference) WHERE network_reference IS NOT NULL;
CREATE UNIQUE INDEX transfers_schedule_occurrence_uniq ON transfers(scheduled_transfer_id, scheduled_occurrence)
  WHERE scheduled_transfer_id IS NOT NULL;

-- Status machine enforced in the database as a second line of defence behind stateMachine.ts.
-- Also freezes the economic terms of a transfer once created.
CREATE OR REPLACE FUNCTION payments_transfer_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' THEN
      RAISE EXCEPTION 'transfers must be created in pending status' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.from_account_id IS DISTINCT FROM OLD.from_account_id
     OR NEW.to_account_id IS DISTINCT FROM OLD.to_account_id
     OR NEW.recipient_user_id IS DISTINCT FROM OLD.recipient_user_id
     OR NEW.payee_id IS DISTINCT FROM OLD.payee_id
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.fee_minor IS DISTINCT FROM OLD.fee_minor
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.scheduled_transfer_id IS DISTINCT FROM OLD.scheduled_transfer_id
     OR NEW.scheduled_occurrence IS DISTINCT FROM OLD.scheduled_occurrence
     OR (OLD.ledger_tx_id IS NOT NULL AND NEW.ledger_tx_id IS DISTINCT FROM OLD.ledger_tx_id)
     OR (OLD.reversal_tx_id IS NOT NULL AND NEW.reversal_tx_id IS DISTINCT FROM OLD.reversal_tx_id)
     OR (OLD.network_reference IS NOT NULL AND NEW.network_reference IS DISTINCT FROM OLD.network_reference) THEN
    RAISE EXCEPTION 'immutable transfer columns cannot change' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
         (OLD.status = 'pending'   AND NEW.status IN ('submitted', 'settled', 'cancelled', 'failed'))
      OR (OLD.status = 'submitted' AND NEW.status IN ('settled', 'returned', 'failed'))
      OR (OLD.status = 'settled'   AND NEW.status = 'returned')
    ) THEN
      RAISE EXCEPTION 'illegal transfer status transition % -> %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status = 'pending' AND NEW.status = 'settled' AND OLD.kind = 'external' THEN
      RAISE EXCEPTION 'external transfers must be submitted before settlement' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'submitted' AND OLD.kind <> 'external' THEN
      RAISE EXCEPTION 'only external transfers can be submitted' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  NEW.updated_at := now();
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER transfers_guard_insert BEFORE INSERT ON transfers
  FOR EACH ROW EXECUTE FUNCTION payments_transfer_guard();
CREATE TRIGGER transfers_guard_update BEFORE UPDATE ON transfers
  FOR EACH ROW EXECUTE FUNCTION payments_transfer_guard();

CREATE OR REPLACE FUNCTION payments_transfer_no_delete() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'transfers cannot be deleted';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER transfers_no_delete BEFORE DELETE ON transfers
  FOR EACH ROW EXECUTE FUNCTION payments_transfer_no_delete();

-- Append-only history of status changes.
CREATE TABLE transfer_events (
  id            bigserial PRIMARY KEY,
  transfer_id   uuid NOT NULL REFERENCES transfers(id),
  from_status   text,
  to_status     text NOT NULL,
  actor_type    text NOT NULL CHECK (actor_type IN ('customer', 'system', 'network')),
  actor_id      uuid,
  reason        text CHECK (reason IS NULL OR char_length(reason) <= 200),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transfer_events_transfer_idx ON transfer_events(transfer_id, id);
CREATE TRIGGER transfer_events_immutable BEFORE UPDATE OR DELETE ON transfer_events
  FOR EACH ROW EXECUTE FUNCTION ledger_immutable();

-- ---------------------------------------------------------------------------
-- Scheduled transfers
-- ---------------------------------------------------------------------------
CREATE TABLE scheduled_transfers (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind                   text NOT NULL CHECK (kind IN ('internal', 'p2p', 'external')),
  from_account_id        uuid NOT NULL REFERENCES accounts(id),
  to_account_id          uuid REFERENCES accounts(id),
  recipient_user_id      uuid REFERENCES users(id),
  payee_id               uuid REFERENCES payees(id),
  amount_minor           bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 1000000000),
  currency               char(3) NOT NULL CHECK (currency IN ('USD', 'EUR', 'GBP')),
  memo                   text CHECK (memo IS NULL OR char_length(memo) <= 140),
  frequency              text NOT NULL CHECK (frequency IN ('once', 'weekly', 'monthly')),
  anchor_day             smallint NOT NULL CHECK (anchor_day BETWEEN 1 AND 31),
  start_date             date NOT NULL,
  end_date               date,
  max_occurrences        integer CHECK (max_occurrences IS NULL OR max_occurrences BETWEEN 1 AND 520),
  occurrences_run        integer NOT NULL DEFAULT 0 CHECK (occurrences_run >= 0),
  next_run_at            timestamptz,
  status                 text NOT NULL DEFAULT 'active'
                           CHECK (status IN ('active', 'paused', 'completed', 'cancelled', 'failed')),
  consecutive_failures   integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_run_at            timestamptz,
  last_transfer_id       uuid REFERENCES transfers(id),
  last_error_code        text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 64),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  cancelled_at           timestamptz,
  CONSTRAINT scheduled_kind_shape CHECK (
    (kind = 'internal' AND to_account_id IS NOT NULL AND payee_id IS NULL AND recipient_user_id IS NULL)
    OR (kind = 'p2p' AND to_account_id IS NOT NULL AND payee_id IS NULL AND recipient_user_id IS NOT NULL)
    OR (kind = 'external' AND to_account_id IS NULL AND payee_id IS NOT NULL AND recipient_user_id IS NULL)
  ),
  CONSTRAINT scheduled_not_to_self CHECK (to_account_id IS NULL OR to_account_id <> from_account_id),
  CONSTRAINT scheduled_end_after_start CHECK (end_date IS NULL OR end_date >= start_date),
  CONSTRAINT scheduled_active_has_next CHECK (status <> 'active' OR next_run_at IS NOT NULL)
);
CREATE INDEX scheduled_due_idx ON scheduled_transfers(next_run_at) WHERE status = 'active';
CREATE INDEX scheduled_owner_idx ON scheduled_transfers(owner_id, created_at DESC, id DESC);
CREATE INDEX scheduled_payee_idx ON scheduled_transfers(payee_id) WHERE payee_id IS NOT NULL;

ALTER TABLE transfers
  ADD CONSTRAINT transfers_scheduled_fk FOREIGN KEY (scheduled_transfer_id) REFERENCES scheduled_transfers(id);

-- ---------------------------------------------------------------------------
-- Clearing-network webhook replay protection
-- ---------------------------------------------------------------------------
CREATE TABLE payment_webhook_events (
  event_id        text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{8,64}$'),
  event_type      text NOT NULL CHECK (event_type IN ('transfer.settled', 'transfer.returned')),
  transfer_id     uuid NOT NULL REFERENCES transfers(id),
  payload_sha256  char(64) NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('applied', 'noop')),
  signed_at       timestamptz NOT NULL,
  received_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_webhook_events_transfer_idx ON payment_webhook_events(transfer_id);
