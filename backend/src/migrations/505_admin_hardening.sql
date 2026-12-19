-- Admin hardening: allow a pending adjustment's approval requirement to be ESCALATED (1 -> 2)
-- when the aggregate of recent adjustments for the same owner and currency reaches the
-- dual-approval threshold (anti-splitting control, re-evaluated at approval time). Every other
-- term stays immutable, and the requirement can never be lowered.
CREATE OR REPLACE FUNCTION admin_adjustment_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'admin_adjustment_requests rows cannot be deleted';
  END IF;
  IF NEW.id <> OLD.id OR NEW.account_id <> OLD.account_id OR NEW.currency <> OLD.currency
     OR NEW.amount_minor <> OLD.amount_minor OR NEW.direction <> OLD.direction OR NEW.reason <> OLD.reason
     OR NEW.maker_id <> OLD.maker_id OR NEW.maker_role <> OLD.maker_role
     OR NEW.created_at <> OLD.created_at OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'admin adjustment terms are immutable';
  END IF;
  IF NEW.required_approvals < OLD.required_approvals THEN
    RAISE EXCEPTION 'admin adjustment approval requirement cannot be lowered';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'admin adjustment % is already final (%)', OLD.id, OLD.status;
  END IF;
  IF NEW.required_approvals <> OLD.required_approvals AND NEW.status <> 'pending' THEN
    RAISE EXCEPTION 'admin adjustment approval requirement can only change while pending';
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

-- Aggregation lookups for the anti-splitting control.
CREATE INDEX admin_adj_account_recent_idx ON admin_adjustment_requests(account_id, status, created_at DESC);
