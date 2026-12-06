ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS diff_from_version INTEGER;

ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS changed_questions JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS draft_by TEXT;

ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS approved_by TEXT;

ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS scheduled_publish_at TIMESTAMPTZ;

ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS post_final_chairman_id TEXT;

ALTER TABLE key_sets
  ADD COLUMN IF NOT EXISTS post_final_reason TEXT;

ALTER TABLE key_changes
  ADD COLUMN IF NOT EXISTS rationale TEXT;

ALTER TABLE objections
  ADD COLUMN IF NOT EXISTS late_submitted BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE objections
  ADD COLUMN IF NOT EXISTS decided_by TEXT;

CREATE TABLE IF NOT EXISTS objection_windows (
  exam_cycle_id UUID PRIMARY KEY,
  open_at TIMESTAMPTZ NOT NULL,
  close_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_objections_cycle_shift_q
  ON objections (exam_cycle_id, shift_id, question_no, status);

CREATE INDEX IF NOT EXISTS idx_objections_applicant
  ON objections (applicant_id, exam_cycle_id);
