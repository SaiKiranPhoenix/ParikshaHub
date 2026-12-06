-- Extension schema for REG-08..REG-14:
-- encrypted PII columns, blind duplicate indexes, documents, accessibility & waiver audits, allocation lock

ALTER TABLE applications
  ALTER COLUMN dob DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS email_enc TEXT,
  ADD COLUMN IF NOT EXISTS mobile_enc TEXT,
  ADD COLUMN IF NOT EXISTS dob_enc TEXT,
  ADD COLUMN IF NOT EXISTS mobile_hmac TEXT,
  ADD COLUMN IF NOT EXISTS dob_hmac TEXT,
  ADD COLUMN IF NOT EXISTS allocation_locked BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS waiver_decision_reason TEXT,
  ADD COLUMN IF NOT EXISTS waiver_decided_by UUID,
  ADD COLUMN IF NOT EXISTS waiver_decided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS accessibility_status TEXT NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS accessibility_decision_reason TEXT,
  ADD COLUMN IF NOT EXISTS accessibility_decided_by UUID,
  ADD COLUMN IF NOT EXISTS accessibility_decided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS active_fee_settled BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_applications_dup_hmac
  ON applications (exam_cycle_id, mobile_hmac, dob_hmac);

CREATE TABLE IF NOT EXISTS application_documents (
  id UUID PRIMARY KEY,
  application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  applicant_id UUID NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('PHOTO', 'WAIVER_PROOF', 'ACCESSIBILITY_EVIDENCE')),
  version INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS duplicate_reviews (
  id UUID PRIMARY KEY,
  application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  matched_application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  exam_cycle_id UUID NOT NULL,
  name_similarity NUMERIC(5,4) NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CONFIRMED_DUPLICATE', 'DISMISSED')),
  reviewed_by UUID,
  resolution_note TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (application_id, matched_application_id)
);
