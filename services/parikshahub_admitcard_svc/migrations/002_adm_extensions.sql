CREATE TABLE IF NOT EXISTS candidate_card_inputs (
  applicant_id UUID NOT NULL,
  exam_cycle_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  full_name TEXT NOT NULL,
  centre_code TEXT NOT NULL DEFAULT '',
  centre_name TEXT NOT NULL DEFAULT '',
  shift_id TEXT NOT NULL DEFAULT 'SHIFT_1',
  seat_no TEXT NOT NULL DEFAULT '',
  assignment_version INTEGER NOT NULL DEFAULT 0,
  photo_version INTEGER NOT NULL DEFAULT 1,
  photo_object_key TEXT,
  details_version INTEGER NOT NULL DEFAULT 1,
  template_version INTEGER NOT NULL DEFAULT 1,
  language TEXT NOT NULL DEFAULT 'en',
  seat_valid BOOLEAN NOT NULL DEFAULT FALSE,
  withdrawn BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (applicant_id, exam_cycle_id)
);

CREATE TABLE IF NOT EXISTS render_jobs (
  id UUID PRIMARY KEY,
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  run_id UUID REFERENCES generation_runs(id),
  exam_cycle_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  lane TEXT NOT NULL, -- 'URGENT' | 'BULK'
  reason TEXT NOT NULL,
  status TEXT NOT NULL, -- 'QUEUED' | 'PROCESSING' | 'DONE' | 'FAILED_DLQ' | 'COLLAPSED'
  attempts INTEGER NOT NULL DEFAULT 0,
  error_reason TEXT,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE generation_runs
  ADD COLUMN IF NOT EXISTS scheduled_start_at TIMESTAMPTZ;

ALTER TABLE generation_runs
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;

ALTER TABLE generation_runs
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE run_partitions
  ADD COLUMN IF NOT EXISTS candidates JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS roll_no TEXT;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS centre_code TEXT;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS shift_id TEXT;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS seat_no TEXT;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMPTZ;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS withdraw_reason TEXT;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS template_version INTEGER NOT NULL DEFAULT 1;

ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS language TEXT NOT NULL DEFAULT 'en';

CREATE INDEX IF NOT EXISTS idx_render_jobs_lane_status
  ON render_jobs (lane, status, seq);

CREATE INDEX IF NOT EXISTS idx_cards_candidate_cycle
  ON cards (applicant_id, exam_cycle_id, version DESC);
