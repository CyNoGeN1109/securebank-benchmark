-- =====================================================================================
-- Auth module schema.
--
-- All bearer secrets (verification tokens, reset tokens, recovery codes) are stored ONLY
-- as keyed hashes (HMAC-SHA256 with the server pepper, see core/crypto.hashToken). The raw
-- value exists solely in the notification delivered to the user's verified channel or in
-- the one-time HTTP response that displays it.
-- =====================================================================================

-- -------------------------------------------------------------------------------------
-- Email verification tokens. Single use, short lived, bound to the password hash that was
-- set when the token was issued (password_fingerprint) so that a later re-registration of
-- the same pending address invalidates earlier links.
-- -------------------------------------------------------------------------------------
CREATE TABLE auth_email_verification_tokens (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash           text NOT NULL UNIQUE CHECK (char_length(token_hash) = 64),
  password_fingerprint text NOT NULL CHECK (char_length(password_fingerprint) = 64),
  requested_ip         inet,
  created_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL,
  consumed_at          timestamptz,
  invalidated_at       timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX auth_evt_user_open_idx ON auth_email_verification_tokens(user_id)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;
CREATE INDEX auth_evt_expiry_idx ON auth_email_verification_tokens(expires_at);

-- -------------------------------------------------------------------------------------
-- Password reset tokens. 30 minute lifetime (enforced by the application and by the CHECK
-- below as an upper bound), single use, every outstanding token for a user is invalidated
-- whenever a new one is requested or the password changes.
-- -------------------------------------------------------------------------------------
CREATE TABLE auth_password_reset_tokens (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash     text NOT NULL UNIQUE CHECK (char_length(token_hash) = 64),
  requested_ip   inet,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  consumed_at    timestamptz,
  invalidated_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (expires_at <= created_at + interval '30 minutes')
);
CREATE INDEX auth_prt_user_open_idx ON auth_password_reset_tokens(user_id)
  WHERE consumed_at IS NULL AND invalidated_at IS NULL;
CREATE INDEX auth_prt_expiry_idx ON auth_password_reset_tokens(expires_at);

-- -------------------------------------------------------------------------------------
-- Pending TOTP enrolments. The candidate secret lives here (encrypted, AAD bound to the
-- user id and this table) until the user proves possession with a valid code; only then is
-- it re-encrypted into users.totp_secret_enc.
-- -------------------------------------------------------------------------------------
CREATE TABLE auth_mfa_enrollments (
  user_id     uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  CHECK (expires_at > created_at)
);

-- -------------------------------------------------------------------------------------
-- MFA recovery codes. Each code is single use; a batch replaces all previous codes.
-- -------------------------------------------------------------------------------------
CREATE TABLE auth_recovery_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id    uuid NOT NULL,
  code_hash   text NOT NULL CHECK (char_length(code_hash) = 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  used_at     timestamptz,
  UNIQUE (user_id, code_hash)
);
CREATE INDEX auth_rc_user_unused_idx ON auth_recovery_codes(user_id) WHERE used_at IS NULL;

-- -------------------------------------------------------------------------------------
-- Password history, used to prevent reuse of recent passwords on change and reset.
-- -------------------------------------------------------------------------------------
CREATE TABLE auth_password_history (
  id            bigserial PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_ph_user_idx ON auth_password_history(user_id, created_at DESC);
