ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS stored_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS deduped_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS conflict_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE upload_sessions
  ADD COLUMN IF NOT EXISTS hub_id TEXT NOT NULL DEFAULT 'HUB_01';

ALTER TABLE upload_sessions
  ADD COLUMN IF NOT EXISTS shift_id TEXT NOT NULL DEFAULT 'SHIFT_1';

ALTER TABLE upload_sessions
  ADD COLUMN IF NOT EXISTS exam_cycle_id UUID;

ALTER TABLE upload_sessions
  ADD COLUMN IF NOT EXISTS staged_bytes BYTEA NOT NULL DEFAULT ''::bytea;

ALTER TABLE sheets
  ADD COLUMN IF NOT EXISTS answers_version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE sheets
  ADD COLUMN IF NOT EXISTS answers JSONB;

ALTER TABLE sheets
  ADD COLUMN IF NOT EXISTS sheet_confidence DOUBLE PRECISION;

ALTER TABLE sheets
  ADD COLUMN IF NOT EXISTS sse_algorithm TEXT NOT NULL DEFAULT 'AES256';

ALTER TABLE sheets
  ADD COLUMN IF NOT EXISTS retention_until TIMESTAMPTZ;

ALTER TABLE sheets
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS centre_id UUID;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 100;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS object_key TEXT;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS reviewer1_id TEXT;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS reviewer1_answers JSONB;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS reviewer2_id TEXT;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS reviewer2_answers JSONB;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS dispute_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS double_entry_required BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE review_tasks
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS centre_shift_reconciliations (
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  attendance_present_count INTEGER NOT NULL DEFAULT 0,
  attendance_closed BOOLEAN NOT NULL DEFAULT FALSE,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  discrepancy_note TEXT,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (exam_cycle_id, centre_id, shift_id)
);

CREATE TABLE IF NOT EXISTS omr_dlq (
  id UUID PRIMARY KEY,
  sheet_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  reason TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  payload JSONB NOT NULL,
  replayed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_alerts (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  hub_id TEXT NOT NULL,
  sheet_id UUID,
  alert_type TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sheets_sha256 ON sheets (sha256);
CREATE INDEX IF NOT EXISTS idx_sheets_applicant_cycle ON sheets (applicant_id, exam_cycle_id);
CREATE INDEX IF NOT EXISTS idx_sheets_centre_shift ON sheets (exam_cycle_id, centre_id, shift_id);
CREATE INDEX IF NOT EXISTS idx_review_tasks_priority ON review_tasks (status, priority, created_at);
