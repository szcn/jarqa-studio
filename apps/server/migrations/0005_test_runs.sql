-- FAZ 4: test environments, test runs, cases, steps, assertions, evidence metadata, instructions.
-- Evidence FILES live on disk (`<dataDir>/runs/<run>/…`); only their metadata is stored here.
CREATE TABLE environments (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  base_url           TEXT NOT NULL UNIQUE,
  extra_origins_json TEXT NOT NULL DEFAULT '[]',
  kind               TEXT NOT NULL,
  allow_writes       INTEGER NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
) STRICT;

CREATE TABLE test_runs (
  id                TEXT PRIMARY KEY,
  conversation_id   TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  agent_run_id      TEXT,
  title             TEXT NOT NULL,
  task              TEXT NOT NULL,
  mode              TEXT NOT NULL,
  rerun_of          TEXT,
  state             TEXT NOT NULL,
  pause_pending     INTEGER NOT NULL DEFAULT 0,
  state_reason      TEXT,
  result            TEXT,
  agents_json       TEXT NOT NULL DEFAULT '[]',
  skills_json       TEXT NOT NULL DEFAULT '[]',
  environment_json  TEXT NOT NULL,
  browser_json      TEXT NOT NULL,
  limits_json       TEXT NOT NULL,
  current_agent_id  TEXT,
  current_case_id   TEXT,
  current_step      TEXT,
  summary           TEXT,
  question_id       TEXT,
  created_at        TEXT NOT NULL,
  started_at        TEXT,
  finished_at       TEXT
) STRICT;
CREATE INDEX test_runs_conversation ON test_runs (conversation_id, created_at);
CREATE INDEX test_runs_created ON test_runs (created_at);

CREATE TABLE test_cases (
  id                TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  idx               INTEGER NOT NULL,
  title             TEXT NOT NULL,
  kind              TEXT NOT NULL,
  technique         TEXT NOT NULL,
  requirement       TEXT,
  expected          TEXT NOT NULL,
  state             TEXT NOT NULL,
  result            TEXT,
  result_reason     TEXT,
  agent_id          TEXT,
  has_side_effects  INTEGER NOT NULL DEFAULT 0,
  verification_json TEXT,
  defect_json       TEXT,
  -- Page the browser was on when the case began (replay starts there when no goto is recorded).
  start_url         TEXT,
  -- Replay run: the case whose recorded actions are executed.
  source_case_id    TEXT,
  started_at        TEXT,
  finished_at       TEXT,
  UNIQUE (run_id, idx)
) STRICT;

CREATE TABLE run_steps (
  id          TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  case_id     TEXT,
  idx         INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  tool        TEXT NOT NULL,
  title       TEXT NOT NULL,
  agent_id    TEXT,
  action_json TEXT,
  -- What a model-free replay needs beyond the recorded action (comparison spec, masked value flag).
  replay_json TEXT,
  status      TEXT NOT NULL,
  error       TEXT,
  brittle     INTEGER NOT NULL DEFAULT 0,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  UNIQUE (run_id, idx)
) STRICT;
CREATE INDEX run_steps_case ON run_steps (case_id, idx);

CREATE TABLE assertions (
  id                TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  case_id           TEXT NOT NULL,
  step_id           TEXT NOT NULL,
  -- Position among the assertions of its step.
  ordinal           INTEGER NOT NULL,
  type              TEXT NOT NULL,
  description       TEXT NOT NULL,
  expected_json     TEXT NOT NULL,
  actual_json       TEXT NOT NULL,
  status            TEXT NOT NULL,
  source            TEXT NOT NULL,
  failure_reason    TEXT,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL
) STRICT;
CREATE INDEX assertions_run ON assertions (run_id, case_id);

CREATE TABLE evidence (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  case_id       TEXT,
  step_id       TEXT,
  agent_id      TEXT,
  type          TEXT NOT NULL,
  title         TEXT NOT NULL,
  media_type    TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  missing       INTEGER NOT NULL DEFAULT 0,
  sensitive     INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
) STRICT;
CREATE INDEX evidence_run ON evidence (run_id, created_at);
CREATE INDEX evidence_step ON evidence (step_id);

CREATE TABLE run_instructions (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  text         TEXT NOT NULL,
  status       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  delivered_at TEXT
) STRICT;
CREATE INDEX run_instructions_run ON run_instructions (run_id, created_at);

-- The test run that asked the question (`AgentQuestion.testRunId`).
ALTER TABLE agent_questions ADD COLUMN test_run_id TEXT;
