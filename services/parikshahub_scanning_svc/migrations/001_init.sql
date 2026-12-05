CREATE TABLE IF NOT EXISTS hubs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  district_code TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS batches (
  id UUID PRIMARY KEY,
  hub_id TEXT NOT NULL,
  batch_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  item_count INTEGER NOT NULL,
  status TEXT NOT NULL, -- 'OPEN' | 'COMMITTED'
  committed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (hub_id, batch_id)
);

CREATE TABLE IF NOT EXISTS batch_items (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL,
  sheet_serial TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  centre_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  expected_size_bytes INTEGER NOT NULL,
  UNIQUE (batch_id, sheet_serial)
);

CREATE TABLE IF NOT EXISTS upload_sessions (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL,
  sheet_serial TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  expected_size_bytes INTEGER NOT NULL,
  received_offset INTEGER NOT NULL DEFAULT 0,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  object_key TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (batch_id, sheet_serial)
);

-- D-18: Unique sheet_serial guarantees no silent overwrite or duplicate sheet
CREATE TABLE IF NOT EXISTS sheets (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL,
  hub_id TEXT NOT NULL,
  exam_cycle_id UUID NOT NULL,
  sheet_serial TEXT NOT NULL UNIQUE,
  shift_id TEXT NOT NULL,
  centre_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  object_key TEXT NOT NULL,
  status TEXT NOT NULL, -- 'STORED' | 'READ' | 'NEEDS_REVIEW' | 'QUARANTINED'
  stored_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS review_tasks (
  id UUID PRIMARY KEY,
  sheet_id UUID NOT NULL REFERENCES sheets(id),
  exam_cycle_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL, -- 'OPEN' | 'CLAIMED' | 'COMPLETED'
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  machine_guess JSONB,
  corrected_answers JSONB,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS quarantine (
  id UUID PRIMARY KEY,
  sheet_id UUID NOT NULL REFERENCES sheets(id),
  batch_id UUID NOT NULL,
  hub_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  quarantined_at TIMESTAMPTZ NOT NULL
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
