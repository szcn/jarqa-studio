-- FAZ 3: agents in conversations, agent runs, workspace drafts, agent questions, selections.
-- Agent and skill DEFINITIONS are files on disk (AGENT.md / SKILL.md); nothing here stores them.
ALTER TABLE conversations ADD COLUMN agent_id TEXT;
ALTER TABLE messages ADD COLUMN agent_id TEXT;
ALTER TABLE messages ADD COLUMN agent_run_id TEXT;

CREATE TABLE agent_runs (
  id                TEXT PRIMARY KEY,
  agent_id          TEXT NOT NULL,
  agent_name        TEXT NOT NULL,
  agent_revision    INTEGER NOT NULL,
  conversation_id   TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  message_id        TEXT,
  parent_run_id     TEXT,
  task_type         TEXT NOT NULL,
  input             TEXT NOT NULL,
  status            TEXT NOT NULL,
  skills_json       TEXT NOT NULL DEFAULT '[]',
  skipped_skills_json TEXT NOT NULL DEFAULT '[]',
  tools_json        TEXT NOT NULL DEFAULT '[]',
  provider_kind     TEXT NOT NULL,
  model             TEXT,
  output            TEXT,
  structured_json   TEXT,
  error_json        TEXT,
  tool_calls_json   TEXT NOT NULL DEFAULT '[]',
  usage_json        TEXT,
  started_at        TEXT NOT NULL,
  finished_at       TEXT
) STRICT;
CREATE INDEX agent_runs_agent ON agent_runs (agent_id, started_at DESC);
CREATE INDEX agent_runs_conversation ON agent_runs (conversation_id, started_at);

CREATE TABLE workspace_drafts (
  id                TEXT PRIMARY KEY,
  conversation_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind              TEXT NOT NULL,
  name              TEXT,
  title             TEXT NOT NULL,
  content           TEXT NOT NULL,
  previous_content  TEXT,
  base_revision     INTEGER,
  issues_json       TEXT NOT NULL DEFAULT '[]',
  valid             INTEGER NOT NULL,
  status            TEXT NOT NULL,
  iteration         INTEGER NOT NULL,
  saved_revision    INTEGER,
  -- The assistant message whose tool call last wrote the draft; NULL for selections and REST.
  message_id        TEXT,
  updated_at        TEXT NOT NULL
) STRICT;
CREATE INDEX workspace_drafts_conversation ON workspace_drafts (conversation_id, updated_at);

CREATE TABLE agent_questions (
  id                TEXT PRIMARY KEY,
  conversation_id   TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id        TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  questions_json    TEXT NOT NULL,
  status            TEXT NOT NULL,
  answer_message_id TEXT,
  created_at        TEXT NOT NULL
) STRICT;
CREATE INDEX agent_questions_conversation ON agent_questions (conversation_id, created_at);
