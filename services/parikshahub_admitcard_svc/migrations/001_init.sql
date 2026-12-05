CREATE TABLE IF NOT EXISTS generation_runs (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  status TEXT NOT NULL, -- 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED'
  total_expected INTEGER NOT NULL,
  issued_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS run_partitions (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES generation_runs(id),
  partition_index INTEGER NOT NULL,
  status TEXT NOT NULL, -- 'PENDING' | 'LEASED' | 'DONE'
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  processed_count INTEGER NOT NULL DEFAULT 0,
  total_count INTEGER NOT NULL,
  UNIQUE (run_id, partition_index)
);

CREATE TABLE IF NOT EXISTS cards (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL, -- 'PENDING' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN'
  inputs_hash TEXT NOT NULL,
  object_key TEXT NOT NULL,
  qr_token TEXT NOT NULL,
  issued_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (applicant_id, inputs_hash)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_single_issued_card
  ON cards (applicant_id, exam_cycle_id)
  WHERE status = 'ISSUED';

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
