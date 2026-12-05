CREATE TABLE IF NOT EXISTS policies (
  version TEXT PRIMARY KEY,
  spec JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS norm_runs (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  key_set_version INTEGER NOT NULL,
  policy_version TEXT NOT NULL REFERENCES policies(version),
  content_hash TEXT NOT NULL,
  overall_mean_marks TEXT NOT NULL,
  overall_sd_marks TEXT NOT NULL,
  candidate_count INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS shift_stats (
  norm_run_id UUID NOT NULL REFERENCES norm_runs(id),
  shift_id TEXT NOT NULL,
  candidate_count INTEGER NOT NULL,
  mean_marks TEXT NOT NULL,
  sd_marks TEXT NOT NULL,
  PRIMARY KEY (norm_run_id, shift_id)
);

CREATE TABLE IF NOT EXISTS normalised_marks (
  norm_run_id UUID NOT NULL REFERENCES norm_runs(id),
  applicant_id UUID NOT NULL,
  shift_id TEXT NOT NULL,
  raw_quarter_marks INTEGER NOT NULL,
  normalised_marks TEXT NOT NULL,
  normalised_hundredths INTEGER NOT NULL,
  PRIMARY KEY (norm_run_id, applicant_id)
);

CREATE TABLE IF NOT EXISTS rank_lists (
  id UUID PRIMARY KEY,
  norm_run_id UUID NOT NULL REFERENCES norm_runs(id),
  exam_cycle_id UUID NOT NULL,
  content_hash TEXT NOT NULL,
  candidate_count INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS ranks (
  rank_list_id UUID NOT NULL REFERENCES rank_lists(id),
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  rank_position INTEGER NOT NULL,
  normalised_hundredths INTEGER NOT NULL,
  wrong_count INTEGER NOT NULL,
  dob DATE NOT NULL,
  PRIMARY KEY (rank_list_id, applicant_id)
);

CREATE TABLE IF NOT EXISTS selections (
  id UUID PRIMARY KEY,
  rank_list_id UUID NOT NULL REFERENCES rank_lists(id),
  applicant_id UUID NOT NULL,
  post_code TEXT NOT NULL,
  rank_position INTEGER NOT NULL,
  cutoff_tie_resolved BOOLEAN NOT NULL DEFAULT FALSE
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
