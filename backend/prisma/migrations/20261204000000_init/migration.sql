CREATE TABLE IF NOT EXISTS documents (
  id text PRIMARY KEY,
  type text NOT NULL CHECK (type IN ('invoice','lease','market_report')),
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id text NOT NULL REFERENCES documents(id),
  version integer NOT NULL CHECK (version > 0),
  pdf bytea NOT NULL,
  parsed_text text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','extracting','extracted','failed')),
  generation integer NOT NULL DEFAULT 1,
  run_token uuid,
  lease_until timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(document_id, version)
);
CREATE INDEX IF NOT EXISTS work_status ON document_versions(status, lease_until);
CREATE TABLE IF NOT EXISTS extraction_runs (
  id uuid PRIMARY KEY,
  version_id uuid NOT NULL REFERENCES document_versions(id),
  generation integer NOT NULL,
  prompt text,
  raw_response text,
  outcome text NOT NULL CHECK (outcome IN ('extracting','extracted','failed','abandoned')),
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE TABLE IF NOT EXISTS extracted_values (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL REFERENCES document_versions(id),
  field text NOT NULL,
  field_type text NOT NULL,
  extracted_value text,
  evidence text,
  gap_reason text,
  previous_value_id uuid REFERENCES extracted_values(id),
  UNIQUE(version_id, field),
  CHECK ((extracted_value IS NULL AND evidence IS NULL AND gap_reason IS NOT NULL) OR
         (extracted_value IS NOT NULL AND evidence IS NOT NULL AND gap_reason IS NULL))
);
CREATE TABLE IF NOT EXISTS reviews (
  value_id uuid PRIMARY KEY REFERENCES extracted_values(id),
  status text NOT NULL CHECK (status IN ('approved','corrected')),
  reviewed_value text NOT NULL,
  note text,
  carried_from uuid REFERENCES extracted_values(id),
  revision integer NOT NULL DEFAULT 1,
  reviewed_at timestamptz NOT NULL DEFAULT now()
);
