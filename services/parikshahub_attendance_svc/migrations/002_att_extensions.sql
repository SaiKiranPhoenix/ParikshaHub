ALTER TABLE attendance_events
  ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE attendance_events
  ADD COLUMN IF NOT EXISTS override_reason TEXT;

ALTER TABLE attendance_events
  ADD COLUMN IF NOT EXISTS actor_id TEXT;

ALTER TABLE centre_shift_closures
  ADD COLUMN IF NOT EXISTS waived BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE centre_shift_closures
  ADD COLUMN IF NOT EXISTS waiver_reason TEXT;

ALTER TABLE centre_shift_closures
  ADD COLUMN IF NOT EXISTS waived_by TEXT;

CREATE TABLE IF NOT EXISTS allocated_roster_replica (
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (applicant_id, exam_cycle_id)
);

CREATE TABLE IF NOT EXISTS attendance_anomalies (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  applicant_id UUID NOT NULL,
  sheet_id UUID,
  anomaly_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ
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

CREATE INDEX IF NOT EXISTS idx_attendance_anomalies_open
  ON attendance_anomalies (exam_cycle_id, applicant_id, status);
