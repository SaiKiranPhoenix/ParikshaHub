CREATE TABLE IF NOT EXISTS application_status_view (
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  application_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  status TEXT NOT NULL,
  fee_settled BOOLEAN NOT NULL DEFAULT FALSE,
  centre_code TEXT,
  shift_id TEXT,
  seat_no TEXT,
  last_version INTEGER NOT NULL DEFAULT 0,
  projected_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (applicant_id, exam_cycle_id)
);

CREATE TABLE IF NOT EXISTS qr_verify_view (
  card_id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL, -- 'VALID' | 'SUPERSEDED' | 'WITHDRAWN'
  centre_code TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  seat_no TEXT NOT NULL,
  object_key TEXT NOT NULL,
  projected_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS staged_result_items (
  revision_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  applicant_id UUID NOT NULL,
  dob_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (revision_id, roll_no)
);

CREATE TABLE IF NOT EXISTS release_pointers (
  exam_cycle_id UUID PRIMARY KEY,
  revision_id UUID NOT NULL,
  revision_number INTEGER NOT NULL,
  publish_at TIMESTAMPTZ NOT NULL,
  projected_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id UUID NOT NULL,
  consumer TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (event_id, consumer)
);
