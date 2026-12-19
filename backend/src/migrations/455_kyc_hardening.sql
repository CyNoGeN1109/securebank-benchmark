-- KYC hardening: separate the reviewer's internal note from the message shown to the customer.
--
-- review_note is INTERNAL (compliance reasoning, e.g. screening hits) and must never reach the
-- customer: disclosing it could tip off the subject of a suspicion. customer_message is the only
-- decision text the customer-facing API returns. It exists only on a decided profile and is
-- cleared on resubmission together with the other review fields.
ALTER TABLE kyc_profiles
  ADD COLUMN customer_message text
    CHECK (customer_message IS NULL OR char_length(customer_message) BETWEEN 1 AND 1000);

ALTER TABLE kyc_profiles
  ADD CONSTRAINT kyc_customer_message_decided_only
    CHECK (customer_message IS NULL OR status IN ('approved', 'rejected'));
