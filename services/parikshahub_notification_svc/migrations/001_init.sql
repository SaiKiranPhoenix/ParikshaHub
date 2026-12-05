CREATE TABLE IF NOT EXISTS contacts (
  applicant_id UUID PRIMARY KEY,
  email TEXT NOT NULL,
  mobile TEXT NOT NULL,
  whatsapp_opted_in BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_requests (
  id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  notification_type TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'OPEN',
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id UUID PRIMARY KEY,
  request_id UUID NOT NULL REFERENCES notification_requests(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  client_ref TEXT NOT NULL UNIQUE,
  vendor_ref TEXT,
  ack_deadline_ms BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (request_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_deliveries_state_deadline
  ON deliveries (state, ack_deadline_ms);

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
