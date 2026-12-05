CREATE TABLE IF NOT EXISTS payment_attempts (
  id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL,
  application_id UUID,
  exam_cycle_id UUID NOT NULL,
  purpose TEXT NOT NULL, -- 'EXAM_FEE' | 'OBJECTION_FEE'
  merchant_order_id TEXT NOT NULL UNIQUE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  status TEXT NOT NULL, -- 'CREATED' | 'PENDING' | 'SUCCESS' | 'FAILED' | 'EXPIRED'
  gateway_order_id TEXT,
  gateway_txn_id TEXT,
  mismatch_recorded BOOLEAN NOT NULL DEFAULT FALSE,
  mismatch_detail TEXT,
  settled_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

-- D-01 / PAY-03: Only one non-terminal payment attempt per (applicant, exam_cycle, purpose)
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_payment_attempt
  ON payment_attempts (applicant_id, exam_cycle_id, purpose)
  WHERE status IN ('CREATED', 'PENDING');

-- PAY-07: At most one successful EXAM_FEE settlement per applicant & exam cycle
CREATE UNIQUE INDEX IF NOT EXISTS uq_settled_exam_fee
  ON payment_attempts (applicant_id, exam_cycle_id, purpose)
  WHERE purpose = 'EXAM_FEE' AND status = 'SUCCESS';

CREATE TABLE IF NOT EXISTS gateway_events (
  id UUID PRIMARY KEY,
  gateway_event_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  merchant_order_id TEXT NOT NULL,
  raw_payload JSONB NOT NULL,
  processed BOOLEAN NOT NULL DEFAULT FALSE,
  received_at TIMESTAMPTZ NOT NULL,
  UNIQUE (gateway_event_id, payload_hash)
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id UUID NOT NULL UNIQUE,
  txn_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  account TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS refunds (
  id UUID PRIMARY KEY,
  payment_attempt_id UUID NOT NULL REFERENCES payment_attempts(id),
  objection_fee_line_id UUID UNIQUE,
  refund_reference TEXT NOT NULL UNIQUE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  status TEXT NOT NULL, -- 'REFUND_PENDING' | 'REFUNDED'
  gateway_refund_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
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
