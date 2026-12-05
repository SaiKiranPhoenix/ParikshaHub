CREATE TABLE IF NOT EXISTS attendance_events (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  applicant_id UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PRESENT', 'ABSENT')),
  event_time TIMESTAMPTZ NOT NULL,
  centre_seq BIGINT NOT NULL,
  UNIQUE (centre_id, shift_id, applicant_id, centre_seq)
);

CREATE TABLE IF NOT EXISTS attendance_current (
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  applicant_id UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PRESENT', 'ABSENT')),
  event_time TIMESTAMPTZ NOT NULL,
  centre_seq BIGINT NOT NULL,
  PRIMARY KEY (exam_cycle_id, centre_id, shift_id, applicant_id)
);

CREATE TABLE IF NOT EXISTS centre_shift_closures (
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  present_count INTEGER NOT NULL,
  absent_count INTEGER NOT NULL,
  closed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (exam_cycle_id, centre_id, shift_id)
);

CREATE TABLE IF NOT EXISTS outbox (
  id UUID PRIMARY KEY,
  aggregate_id TEXT NOT NULL,
  aggregate_version BIGINT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  correlation_id TEXT NOT NULL,
  causation_id TEXT,
  traceparent TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ
);
