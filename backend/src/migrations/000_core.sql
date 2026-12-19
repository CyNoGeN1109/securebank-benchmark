-- Core schema shared by all modules.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE user_role AS ENUM ('customer', 'support', 'compliance', 'admin');
CREATE TYPE user_status AS ENUM ('pending_verification', 'active', 'locked', 'closed');

CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email            citext NOT NULL UNIQUE,
  password_hash    text NOT NULL,
  full_name        text NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 200),
  phone            text,
  role             user_role NOT NULL DEFAULT 'customer',
  status           user_status NOT NULL DEFAULT 'pending_verification',
  email_verified_at timestamptz,
  totp_secret_enc  text,             -- AES-GCM encrypted, aad = 'users.totp:' || id
  totp_enabled     boolean NOT NULL DEFAULT false,
  totp_last_step   bigint,           -- replay protection for TOTP codes
  failed_logins    integer NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash      text NOT NULL UNIQUE,   -- HMAC(pepper, token); raw token only in cookie
  csrf_token_hash text NOT NULL,
  mfa_verified    boolean NOT NULL DEFAULT false,
  step_up_until   timestamptz,            -- recent re-authentication window for sensitive ops
  ip              inet,
  user_agent      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz
);
CREATE INDEX sessions_user_idx ON sessions(user_id) WHERE revoked_at IS NULL;

-- Append-only, hash-chained audit log.
CREATE TABLE audit_log (
  seq          bigserial PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid,
  actor_role   user_role,
  action       text NOT NULL,
  target_type  text,
  target_id    text,
  ip           inet,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  prev_hash    text NOT NULL,
  hash         text NOT NULL
);
CREATE INDEX audit_actor_idx ON audit_log(actor_id, occurred_at DESC);
CREATE INDEX audit_target_idx ON audit_log(target_type, target_id);

CREATE OR REPLACE FUNCTION audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_immutable();

-- Fixed-window rate limiting shared across instances.
CREATE TABLE rate_limits (
  bucket       text NOT NULL,
  window_start timestamptz NOT NULL,
  hits         integer NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);

-- Idempotency for state-changing money operations.
CREATE TABLE idempotency_keys (
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key          text NOT NULL CHECK (char_length(key) BETWEEN 8 AND 128),
  request_hash text NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
