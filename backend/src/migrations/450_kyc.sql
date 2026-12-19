-- KYC module schema: customer due diligence profiles, identity documents,
-- support tickets and notification delivery log.
--
-- Ownership: kyc module. The admin module may READ kyc_profiles
-- (user_id, status, submitted_at, reviewed_by, reviewed_at, review_note) for its
-- compliance queue and may record review decisions on it.

-- ---------------------------------------------------------------------------
-- KYC profiles (one row per user)
-- ---------------------------------------------------------------------------
CREATE TABLE kyc_profiles (
  user_id             uuid PRIMARY KEY REFERENCES users(id),
  status              text NOT NULL DEFAULT 'not_started'
                        CHECK (status IN ('not_started', 'submitted', 'approved', 'rejected')),
  -- PII is AES-256-GCM encrypted; AAD = 'kyc_profiles.<field>:<user_id>'.
  date_of_birth_enc   text,
  address_enc         text,
  tax_id_enc          text,
  tax_id_last4        char(4) CHECK (tax_id_last4 IS NULL OR tax_id_last4 ~ '^[0-9A-Z]{4}$'),
  -- Keyed, non-reversible fingerprint of the normalized tax ID (duplicate identity detection).
  tax_id_fingerprint  text CHECK (tax_id_fingerprint IS NULL OR tax_id_fingerprint ~ '^[0-9a-f]{64}$'),
  nationality         char(2) CHECK (nationality IS NULL OR nationality ~ '^[A-Z]{2}$'),
  residence_country   char(2) CHECK (residence_country IS NULL OR residence_country ~ '^[A-Z]{2}$'),
  risk_flags          text[] NOT NULL DEFAULT '{}',
  pii_key_version     smallint NOT NULL DEFAULT 1,
  submission_count    integer NOT NULL DEFAULT 0 CHECK (submission_count >= 0),
  submitted_at        timestamptz,
  reviewed_by         uuid REFERENCES users(id),
  reviewed_at         timestamptz,
  review_note         text CHECK (review_note IS NULL OR char_length(review_note) <= 1000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT kyc_submitted_has_pii CHECK (
    status = 'not_started'
    OR (date_of_birth_enc IS NOT NULL AND address_enc IS NOT NULL AND tax_id_enc IS NOT NULL
        AND tax_id_last4 IS NOT NULL AND nationality IS NOT NULL AND submitted_at IS NOT NULL)
  ),
  CONSTRAINT kyc_reviewer_not_subject CHECK (reviewed_by IS NULL OR reviewed_by <> user_id)
);
CREATE INDEX kyc_profiles_queue_idx ON kyc_profiles(submitted_at, user_id) WHERE status = 'submitted';
CREATE INDEX kyc_profiles_fingerprint_idx ON kyc_profiles(tax_id_fingerprint) WHERE tax_id_fingerprint IS NOT NULL;

-- Immutable history of every submission (no PII; PII lives only encrypted on the profile).
CREATE TABLE kyc_submissions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES kyc_profiles(user_id),
  sequence_no      integer NOT NULL CHECK (sequence_no >= 1),
  previous_status  text NOT NULL CHECK (previous_status IN ('not_started', 'rejected')),
  risk_flags       text[] NOT NULL DEFAULT '{}',
  document_ids     uuid[] NOT NULL DEFAULT '{}',
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, sequence_no)
);

-- ---------------------------------------------------------------------------
-- KYC documents (files live on disk under UPLOAD_DIR/<user_id>/<storage_name>)
-- ---------------------------------------------------------------------------
CREATE TABLE kyc_documents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id),
  document_type  text NOT NULL CHECK (document_type IN ('passport', 'drivers_license', 'proof_of_address')),
  mime_type      text NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'application/pdf')),
  size_bytes     integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 8388608),
  sha256         char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_name   text NOT NULL UNIQUE
                   CHECK (storage_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.bin$'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  locked_at      timestamptz,   -- set when the document becomes part of a KYC submission
  deleted_at     timestamptz,
  CONSTRAINT kyc_documents_profile_fk FOREIGN KEY (user_id) REFERENCES kyc_profiles(user_id)
);
CREATE INDEX kyc_documents_owner_idx ON kyc_documents(user_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX kyc_documents_owner_hash_uniq ON kyc_documents(user_id, sha256) WHERE deleted_at IS NULL;

-- Documents may be soft-deleted, never hard-deleted or re-pointed at another file/owner.
CREATE OR REPLACE FUNCTION kyc_documents_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'kyc_documents rows cannot be deleted';
  END IF;
  IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.storage_name <> OLD.storage_name
     OR NEW.sha256 <> OLD.sha256 OR NEW.mime_type <> OLD.mime_type OR NEW.size_bytes <> OLD.size_bytes
     OR NEW.document_type <> OLD.document_type OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'kyc_documents immutable columns cannot change';
  END IF;
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'kyc_documents deletion cannot be undone';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER kyc_documents_guard BEFORE UPDATE OR DELETE ON kyc_documents
  FOR EACH ROW EXECUTE FUNCTION kyc_documents_guard();

-- ---------------------------------------------------------------------------
-- Support tickets
-- ---------------------------------------------------------------------------
CREATE TABLE support_tickets (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference          text NOT NULL UNIQUE CHECK (reference ~ '^SB-[A-HJ-NP-Z2-9]{8}$'),
  customer_id        uuid NOT NULL REFERENCES users(id),
  subject            text NOT NULL CHECK (char_length(subject) BETWEEN 3 AND 150),
  category           text NOT NULL CHECK (category IN ('account', 'card', 'payment', 'kyc', 'security', 'other')),
  status             text NOT NULL DEFAULT 'open'
                       CHECK (status IN ('open', 'awaiting_customer', 'awaiting_support', 'closed')),
  assigned_to        uuid REFERENCES users(id),
  message_count      integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  closed_at          timestamptz,
  CONSTRAINT support_closed_consistency CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
CREATE INDEX support_tickets_customer_idx ON support_tickets(customer_id, created_at DESC, id DESC);
CREATE INDEX support_tickets_queue_idx ON support_tickets(status, created_at, id);

CREATE TABLE support_ticket_messages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id    uuid NOT NULL REFERENCES support_tickets(id),
  author_id    uuid NOT NULL REFERENCES users(id),
  author_kind  text NOT NULL CHECK (author_kind IN ('customer', 'staff')),
  internal     boolean NOT NULL DEFAULT false,
  body         text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Internal notes can only ever be authored by staff.
  CONSTRAINT support_internal_staff_only CHECK (NOT internal OR author_kind = 'staff')
);
CREATE INDEX support_ticket_messages_ticket_idx ON support_ticket_messages(ticket_id, created_at, id);

CREATE OR REPLACE FUNCTION support_ticket_messages_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'support_ticket_messages are append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER support_ticket_messages_no_update BEFORE UPDATE OR DELETE ON support_ticket_messages
  FOR EACH ROW EXECUTE FUNCTION support_ticket_messages_immutable();

-- ---------------------------------------------------------------------------
-- Notification delivery log (email/sms transport attempts for notification_outbox)
-- ---------------------------------------------------------------------------
CREATE TABLE notification_deliveries (
  id                  bigserial PRIMARY KEY,
  outbox_id           bigint NOT NULL REFERENCES notification_outbox(id) ON DELETE CASCADE,
  channel             text NOT NULL CHECK (channel IN ('email', 'sms')),
  provider            text NOT NULL CHECK (char_length(provider) BETWEEN 1 AND 40),
  outcome             text NOT NULL CHECK (outcome IN ('sent', 'retryable_failure', 'permanent_failure', 'suppressed')),
  provider_message_id text CHECK (provider_message_id IS NULL OR char_length(provider_message_id) <= 128),
  error_code          text CHECK (error_code IS NULL OR error_code ~ '^[A-Z_]{1,40}$'),
  attempted_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_deliveries_outbox_idx ON notification_deliveries(outbox_id, attempted_at DESC);
CREATE INDEX notification_inapp_user_idx ON notification_outbox(user_id, id DESC) WHERE channel = 'inapp';
