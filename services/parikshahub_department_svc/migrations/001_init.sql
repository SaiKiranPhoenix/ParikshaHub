CREATE TABLE IF NOT EXISTS departments (
  department_id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  webhook_url TEXT NOT NULL,
  last_seq BIGINT NOT NULL DEFAULT 0,
  last_acked_seq BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS department_feed (
  id UUID PRIMARY KEY,
  department_id UUID NOT NULL REFERENCES departments(department_id) ON DELETE CASCADE,
  seq BIGINT NOT NULL,
  prev_seq BIGINT NOT NULL,
  revision INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  acked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (department_id, seq)
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id UUID NOT NULL,
  consumer TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (event_id, consumer)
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
