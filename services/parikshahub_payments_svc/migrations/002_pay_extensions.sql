-- PAY-01..PAY-21 schema extensions: payables, objection fee lines, alerts, finance audit,
-- waiver memos, PG-backed idempotency, and SQL double-entry ledger balance check trigger.

CREATE TABLE IF NOT EXISTS payables (
  id UUID PRIMARY KEY,
  applicant_id UUID NOT NULL,
  application_id UUID,
  exam_cycle_id UUID NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('EXAM_FEE', 'OBJECTION_FEE')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'SETTLED', 'WAIVED', 'REFUNDED')),
  payment_attempt_id UUID REFERENCES payment_attempts(id),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_exam_fee_payable
  ON payables (applicant_id, exam_cycle_id)
  WHERE purpose = 'EXAM_FEE';

CREATE TABLE IF NOT EXISTS objection_fee_lines (
  id UUID PRIMARY KEY,
  payment_attempt_id UUID NOT NULL REFERENCES payment_attempts(id) ON DELETE CASCADE,
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  question_no INTEGER NOT NULL CHECK (question_no BETWEEN 1 AND 150),
  claimed_answer TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise = 10000),
  created_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE refunds
  ADD COLUMN IF NOT EXISTS applicant_id UUID,
  ADD COLUMN IF NOT EXISTS exam_cycle_id UUID,
  ADD COLUMN IF NOT EXISTS purpose TEXT,
  ADD COLUMN IF NOT EXISTS reason TEXT,
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS payment_alerts (
  id UUID PRIMARY KEY,
  alert_type TEXT NOT NULL,
  payment_attempt_id UUID REFERENCES payment_attempts(id),
  merchant_order_id TEXT,
  gateway_txn_id TEXT,
  detail TEXT NOT NULL,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS finance_audit_log (
  id UUID PRIMARY KEY,
  staff_id UUID NOT NULL,
  action TEXT NOT NULL,
  payment_attempt_id UUID REFERENCES payment_attempts(id),
  detail TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS waiver_memos (
  id UUID PRIMARY KEY,
  payment_attempt_id UUID NOT NULL REFERENCES payment_attempts(id),
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  waived_value_paise INTEGER NOT NULL CHECK (waived_value_paise > 0),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('IN_PROGRESS', 'COMPLETED')),
  status_code INTEGER,
  response_body JSONB,
  expires_at_ms BIGINT NOT NULL
);

-- PAY-09: Enforce debits == credits per ledger txn_id at transaction commit time
CREATE OR REPLACE FUNCTION verify_ledger_txn_balanced()
RETURNS TRIGGER AS $$
DECLARE
  net_delta BIGINT;
BEGIN
  SELECT COALESCE(
    SUM(CASE WHEN direction = 'DEBIT' THEN amount_paise ELSE -amount_paise END),
    0
  )
  INTO net_delta
  FROM ledger_entries
  WHERE txn_id = NEW.txn_id;

  IF net_delta <> 0 THEN
    RAISE EXCEPTION 'Unbalanced ledger transaction %: net_delta=% paise', NEW.txn_id, net_delta;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_ledger_entries_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER trg_ledger_entries_balanced
  AFTER INSERT OR UPDATE ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION verify_ledger_txn_balanced();
