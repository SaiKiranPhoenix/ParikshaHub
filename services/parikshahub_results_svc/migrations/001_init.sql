CREATE TABLE IF NOT EXISTS result_revisions (
  id UUID PRIMARY KEY,
  exam_cycle_id UUID NOT NULL,
  revision_number INTEGER NOT NULL,
  parent_revision_id UUID REFERENCES result_revisions(id),
  reason TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  previous_hash TEXT NOT NULL,
  status TEXT NOT NULL, -- 'STAGED' | 'PUBLISHED'
  publish_at TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (exam_cycle_id, revision_number)
);

CREATE TABLE IF NOT EXISTS result_items (
  revision_id UUID NOT NULL REFERENCES result_revisions(id),
  applicant_id UUID NOT NULL,
  roll_no TEXT NOT NULL,
  dob_hash TEXT NOT NULL,
  raw_marks TEXT NOT NULL,
  normalised_marks TEXT NOT NULL,
  rank_position INTEGER NOT NULL,
  selected_post TEXT,
  PRIMARY KEY (revision_id, applicant_id)
);

CREATE TABLE IF NOT EXISTS release_pointer (
  exam_cycle_id UUID PRIMARY KEY,
  revision_id UUID NOT NULL REFERENCES result_revisions(id),
  revision_number INTEGER NOT NULL,
  publish_at TIMESTAMPTZ NOT NULL,
  flipped_at TIMESTAMPTZ NOT NULL
);

-- INV-07: Prevent silent mutation/deletion of published revisions
CREATE OR REPLACE FUNCTION deny_published_revision_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = 'PUBLISHED' THEN
    RAISE EXCEPTION 'Published result revisions are immutable (INV-07)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_immutable_published_revisions ON result_revisions;
CREATE TRIGGER trg_immutable_published_revisions
  BEFORE UPDATE OR DELETE ON result_revisions
  FOR EACH ROW
  EXECUTE FUNCTION deny_published_revision_mutation();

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
