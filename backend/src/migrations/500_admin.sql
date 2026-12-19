-- Admin module schema: maker-checker balance adjustments and account status history.
--
-- Defense in depth: the application enforces every rule below, but the database refuses
-- invalid state transitions too, so a bug (or a compromised code path) in the service layer
-- cannot execute an adjustment twice, let a maker approve their own request, or rewrite the
-- economic terms of a request after it was created.

CREATE TYPE admin_adjustment_direction AS ENUM ('credit', 'debit');
CREATE TYPE admin_adjustment_status AS ENUM ('pending', 'executed', 'rejected', 'cancelled', 'expired');

CREATE TABLE admin_adjustment_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id            uuid NOT NULL REFERENCES accounts(id),
  currency              char(3) NOT NULL CHECK (currency IN ('USD','EUR','GBP')),
  amount_minor          bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 1000000000),
  direction             admin_adjustment_direction NOT NULL,
  reason                text NOT NULL CHECK (char_length(reason) BETWEEN 10 AND 500),
  status                admin_adjustment_status NOT NULL DEFAULT 'pending',
  required_approvals    smallint NOT NULL CHECK (required_approvals BETWEEN 1 AND 2),
  maker_id              uuid NOT NULL REFERENCES users(id),
  maker_role            user_role NOT NULL CHECK (maker_role <> 'customer'),
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  decided_at            timestamptz,
  decided_by            uuid REFERENCES users(id),
  decision_note         text CHECK (decision_note IS NULL OR char_length(decision_note) <= 500),
  ledger_transaction_id uuid UNIQUE REFERENCES ledger_transactions(id),
  CONSTRAINT adj_expiry_window CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CONSTRAINT adj_executed_has_tx CHECK ((status = 'executed') = (ledger_transaction_id IS NOT NULL)),
  CONSTRAINT adj_decided_consistency CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX admin_adj_status_created_idx ON admin_adjustment_requests(status, created_at DESC, id DESC);
CREATE INDEX admin_adj_account_idx ON admin_adjustment_requests(account_id, created_at DESC);
CREATE INDEX admin_adj_maker_idx ON admin_adjustment_requests(maker_id, created_at DESC);
CREATE INDEX admin_adj_pending_expiry_idx ON admin_adjustment_requests(expires_at) WHERE status = 'pending';

CREATE TABLE admin_adjustment_approvals (
  request_id    uuid NOT NULL REFERENCES admin_adjustment_requests(id),
  approver_id   uuid NOT NULL REFERENCES users(id),
  approver_role user_role NOT NULL CHECK (approver_role IN ('compliance', 'admin')),
  approved_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, approver_id)
);

-- Request rows: economic terms and maker are immutable; status only leaves 'pending' once.
CREATE OR REPLACE FUNCTION admin_adjustment_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'admin_adjustment_requests rows cannot be deleted';
  END IF;
  IF NEW.id <> OLD.id OR NEW.account_id <> OLD.account_id OR NEW.currency <> OLD.currency
     OR NEW.amount_minor <> OLD.amount_minor OR NEW.direction <> OLD.direction OR NEW.reason <> OLD.reason
     OR NEW.maker_id <> OLD.maker_id OR NEW.maker_role <> OLD.maker_role
     OR NEW.required_approvals <> OLD.required_approvals
     OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'admin adjustment terms are immutable';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'admin adjustment % is already final (%)', OLD.id, OLD.status;
  END IF;
  IF NEW.status = 'executed' THEN
    IF (SELECT count(*) FROM admin_adjustment_approvals WHERE request_id = NEW.id) < NEW.required_approvals THEN
      RAISE EXCEPTION 'admin adjustment % lacks required approvals', NEW.id;
    END IF;
  END IF;
  IF NEW.decided_by IS NOT NULL AND NEW.decided_by = NEW.maker_id AND NEW.status IN ('executed', 'rejected') THEN
    RAISE EXCEPTION 'maker cannot decide their own adjustment';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER admin_adjustment_requests_guard BEFORE UPDATE OR DELETE ON admin_adjustment_requests
  FOR EACH ROW EXECUTE FUNCTION admin_adjustment_guard();

-- Approvals: append-only, never by the maker, never on a final request.
CREATE OR REPLACE FUNCTION admin_adjustment_approval_guard() RETURNS trigger AS $$
DECLARE r admin_adjustment_requests%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'admin_adjustment_approvals is append-only';
  END IF;
  SELECT * INTO r FROM admin_adjustment_requests WHERE id = NEW.request_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'adjustment request % not found', NEW.request_id;
  END IF;
  IF r.maker_id = NEW.approver_id THEN
    RAISE EXCEPTION 'maker cannot approve their own adjustment';
  END IF;
  IF r.status <> 'pending' OR r.expires_at <= now() THEN
    RAISE EXCEPTION 'adjustment % is not open for approval', NEW.request_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER admin_adjustment_approvals_guard BEFORE INSERT OR UPDATE OR DELETE ON admin_adjustment_approvals
  FOR EACH ROW EXECUTE FUNCTION admin_adjustment_approval_guard();

-- History of staff-initiated account status changes (freeze / unfreeze).
CREATE TABLE admin_account_status_events (
  id          bigserial PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts(id),
  action      text NOT NULL CHECK (action IN ('freeze', 'unfreeze')),
  from_status account_status NOT NULL,
  to_status   account_status NOT NULL,
  actor_id    uuid NOT NULL REFERENCES users(id),
  actor_role  user_role NOT NULL CHECK (actor_role IN ('compliance', 'admin')),
  reason      text NOT NULL CHECK (char_length(reason) BETWEEN 10 AND 256),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_account_status_events_account_idx ON admin_account_status_events(account_id, id DESC);

CREATE OR REPLACE FUNCTION admin_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER admin_account_status_events_append_only BEFORE UPDATE OR DELETE ON admin_account_status_events
  FOR EACH ROW EXECUTE FUNCTION admin_append_only();
