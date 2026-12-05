CREATE TABLE IF NOT EXISTS key_sets (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL, -- 'PROVISIONAL' | 'REVISED' | 'FINAL'
  status TEXT NOT NULL, -- 'DRAFT' | 'PUBLISHED' | 'FINALISED'
  content_hash TEXT NOT NULL,
  papers JSONB NOT NULL,
  published_at TIMESTAMPTZ,
  finalised_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (exam_cycle_id, version)
);

CREATE TABLE IF NOT EXISTS key_changes (
  id UUID PRIMARY KEY,
  key_set_id UUID NOT NULL REFERENCES key_sets(id),
  shift_id TEXT NOT NULL,
  question_no INTEGER NOT NULL,
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  previous_accepted JSONB NOT NULL,
  new_accepted JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS objections (
  id UUID PRIMARY KEY,
  objection_fee_line_id UUID NOT NULL UNIQUE,
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  question_no INTEGER NOT NULL,
  claimed_answer TEXT NOT NULL,
  status TEXT NOT NULL, -- 'OPEN' | 'UPHELD' | 'REJECTED'
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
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
