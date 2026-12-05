CREATE TABLE IF NOT EXISTS keyset_replicas (
  key_set_id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  papers JSONB NOT NULL,
  UNIQUE (exam_cycle_id, version)
);

CREATE TABLE IF NOT EXISTS sheet_answers (
  sheet_id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  sheet_sha256 TEXT NOT NULL,
  answers_version INTEGER NOT NULL,
  answers JSONB NOT NULL,
  withheld_reason TEXT
);

-- INV-04 / SCR-01: Unique score per (sheet, key_set_version, answers_version)
CREATE TABLE IF NOT EXISTS scores (
  id UUID PRIMARY KEY,
  sheet_id UUID NOT NULL REFERENCES sheet_answers(sheet_id),
  exam_cycle_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  key_set_id UUID NOT NULL,
  key_set_version INTEGER NOT NULL,
  key_set_hash TEXT NOT NULL,
  answers_version INTEGER NOT NULL,
  scoring_version TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  raw_quarter_marks INTEGER NOT NULL,
  correct_count INTEGER NOT NULL,
  wrong_count INTEGER NOT NULL,
  blank_count INTEGER NOT NULL,
  dropped_credit_count INTEGER NOT NULL,
  outcomes JSONB NOT NULL,
  scored_at TIMESTAMPTZ NOT NULL,
  UNIQUE (sheet_id, key_set_version, answers_version)
);

CREATE TABLE IF NOT EXISTS rescore_runs (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  key_set_version INTEGER NOT NULL,
  status TEXT NOT NULL, -- 'RUNNING' | 'COMPLETED'
  total_sheets INTEGER NOT NULL,
  changed_sheets_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS rescore_chunks (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES rescore_runs(id),
  chunk_index INTEGER NOT NULL,
  sheet_ids JSONB NOT NULL,
  status TEXT NOT NULL, -- 'PENDING' | 'LEASED' | 'DONE'
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  UNIQUE (run_id, chunk_index)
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
