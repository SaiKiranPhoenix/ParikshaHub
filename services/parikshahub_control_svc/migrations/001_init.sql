CREATE TABLE IF NOT EXISTS exam_configs (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  fee_paise INTEGER NOT NULL,
  objection_fee_paise INTEGER NOT NULL,
  windows JSONB NOT NULL,
  published_at TIMESTAMPTZ NOT NULL,
  UNIQUE (exam_cycle_id, version)
);

CREATE TABLE IF NOT EXISTS seed_runs (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  seed INTEGER NOT NULL,
  scale TEXT NOT NULL,
  applicant_count INTEGER NOT NULL,
  centre_count INTEGER NOT NULL,
  dataset_hash TEXT NOT NULL,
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
