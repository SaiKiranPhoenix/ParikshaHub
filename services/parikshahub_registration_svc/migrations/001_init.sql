CREATE SEQUENCE IF NOT EXISTS application_submitted_seq START 1;

CREATE TABLE IF NOT EXISTS applications (
  id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  full_name TEXT NOT NULL,
  dob DATE NOT NULL,
  email TEXT NOT NULL,
  mobile TEXT NOT NULL,
  district_preferences JSONB NOT NULL,
  post_preferences JSONB NOT NULL,
  needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  waiver_claimed BOOLEAN NOT NULL DEFAULT FALSE,
  waiver_approved BOOLEAN,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  roll_no TEXT UNIQUE,
  submitted_seq BIGINT,
  submitted_at TIMESTAMPTZ,
  photo_version INTEGER NOT NULL DEFAULT 0,
  photo_object_key TEXT,
  photo_sha256 TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (applicant_id, exam_cycle_id)
);

CREATE TABLE IF NOT EXISTS outbox_events (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id UUID NOT NULL UNIQUE,
  type TEXT NOT NULL,
  version INTEGER NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  producer TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_id TEXT,
  traceparent TEXT,
  payload JSONB NOT NULL,
  published_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id UUID NOT NULL,
  consumer TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (event_id, consumer)
);
