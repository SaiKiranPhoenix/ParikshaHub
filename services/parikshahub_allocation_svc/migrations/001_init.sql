CREATE TABLE IF NOT EXISTS centres (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  centre_code TEXT NOT NULL,
  district_code TEXT NOT NULL,
  name TEXT NOT NULL,
  cancelled BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (exam_cycle_id, centre_code)
);

CREATE TABLE IF NOT EXISTS centre_shift_capacity (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL REFERENCES centres(id),
  shift_id TEXT NOT NULL,
  total_seats INTEGER NOT NULL CHECK (total_seats >= 0),
  ground_seats INTEGER NOT NULL CHECK (ground_seats >= 0),
  scribe_slots INTEGER NOT NULL CHECK (scribe_slots >= 0),
  UNIQUE (centre_id, shift_id)
);

CREATE TABLE IF NOT EXISTS seats (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL REFERENCES centres(id),
  shift_id TEXT NOT NULL,
  seat_no TEXT NOT NULL,
  seat_class TEXT NOT NULL, -- 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE_ADJACENT'
  UNIQUE (centre_id, shift_id, seat_no)
);

CREATE TABLE IF NOT EXISTS applicant_inputs_replica (
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  application_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  submitted_seq BIGINT NOT NULL,
  district_preferences JSONB NOT NULL,
  needs_ground_floor BOOLEAN NOT NULL DEFAULT FALSE,
  needs_scribe BOOLEAN NOT NULL DEFAULT FALSE,
  fee_settled BOOLEAN NOT NULL DEFAULT FALSE,
  waiver_approved BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (applicant_id, exam_cycle_id)
);

CREATE TABLE IF NOT EXISTS allocation_runs (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  input_fingerprint TEXT NOT NULL,
  output_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  assigned_count INTEGER NOT NULL,
  overflow_count INTEGER NOT NULL,
  unallocated_count INTEGER NOT NULL,
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (exam_cycle_id, input_fingerprint)
);

CREATE TABLE IF NOT EXISTS assignments_staging (
  run_id UUID NOT NULL REFERENCES allocation_runs(id),
  exam_cycle_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  application_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  seat_id UUID NOT NULL,
  seat_no TEXT NOT NULL,
  seat_class TEXT NOT NULL,
  overflow BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (run_id, applicant_id)
);

-- INV-02 & INV-03 DB-enforced uniqueness
CREATE TABLE IF NOT EXISTS assignments (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES allocation_runs(id),
  exam_cycle_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  application_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  seat_id UUID NOT NULL UNIQUE,
  seat_no TEXT NOT NULL,
  seat_class TEXT NOT NULL,
  overflow BOOLEAN NOT NULL DEFAULT FALSE,
  assigned_at TIMESTAMPTZ NOT NULL,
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
