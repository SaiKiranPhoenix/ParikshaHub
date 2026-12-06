CREATE TABLE IF NOT EXISTS unallocated_candidates (
  run_id UUID NOT NULL REFERENCES allocation_runs(id),
  exam_cycle_id UUID NOT NULL,
  applicant_id UUID NOT NULL,
  application_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  reason TEXT NOT NULL,
  resolved BOOLEAN NOT NULL DEFAULT FALSE,
  resolved_note TEXT,
  resolved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (run_id, applicant_id)
);

CREATE TABLE IF NOT EXISTS district_distances (
  exam_cycle_id UUID NOT NULL,
  source_district TEXT NOT NULL,
  target_district TEXT NOT NULL,
  distance_rank INTEGER NOT NULL CHECK (distance_rank >= 0),
  PRIMARY KEY (exam_cycle_id, source_district, target_district)
);

CREATE TABLE IF NOT EXISTS allocation_freeze (
  exam_cycle_id UUID PRIMARY KEY,
  frozen BOOLEAN NOT NULL DEFAULT FALSE,
  frozen_at TIMESTAMPTZ,
  reason TEXT,
  frozen_by TEXT
);

CREATE TABLE IF NOT EXISTS allocation_change_requests (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  request_type TEXT NOT NULL,
  centre_id UUID,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  requested_by TEXT NOT NULL,
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS centre_cancellations (
  exam_cycle_id UUID NOT NULL,
  centre_id UUID NOT NULL,
  run_id UUID NOT NULL REFERENCES allocation_runs(id),
  reason TEXT NOT NULL,
  moved_count INTEGER NOT NULL DEFAULT 0,
  unallocated_count INTEGER NOT NULL DEFAULT 0,
  kept_count INTEGER NOT NULL DEFAULT 0,
  cancelled_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (exam_cycle_id, centre_id)
);

ALTER TABLE applicant_inputs_replica
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;

ALTER TABLE assignments_staging
  ADD COLUMN IF NOT EXISTS preference_matched INTEGER NOT NULL DEFAULT 0;

ALTER TABLE assignments
  ADD COLUMN IF NOT EXISTS preference_matched INTEGER NOT NULL DEFAULT 0;

ALTER TABLE assignments
  ADD COLUMN IF NOT EXISTS supersedes_assignment_id UUID;

CREATE INDEX IF NOT EXISTS idx_seats_centre_shift
  ON seats (centre_id, shift_id, seat_class, seat_no);

CREATE INDEX IF NOT EXISTS idx_assignments_run_id
  ON assignments (run_id);

CREATE INDEX IF NOT EXISTS idx_assignments_staging_run_id
  ON assignments_staging (run_id);
