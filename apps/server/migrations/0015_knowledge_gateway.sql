-- FAZ 7.4: knowledge gateway (docs/KNOWLEDGE.md "Bilgi geçidi", K-220 – K-234).
-- Settings (global default lives in knowledge_settings), stable source labels per conversation,
-- the usage log (ids, modes and counts only; never knowledge text), the task flow's stages and
-- the plan scenario ↔ document links.

-- A conversation's own choices (only the fields it set), JSON of a partial KnowledgeSettings.
CREATE TABLE knowledge_conversation_settings (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  overrides_json  TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

-- A skill's privacy mode choice (K-222); null = the skill chooses none.
CREATE TABLE knowledge_skill_settings (
  skill        TEXT PRIMARY KEY,
  privacy_mode TEXT,
  updated_at   TEXT NOT NULL
);

-- Stable labels: [K<n>] within a scope (a conversation, or `run:<root agent run>` outside one).
-- info_json: KnowledgeDocumentInfo as resolved when the label was given (title, kind, policy …).
CREATE TABLE knowledge_labels (
  scope_key   TEXT NOT NULL,
  label       INTEGER NOT NULL,
  bank        TEXT NOT NULL,
  document_id TEXT NOT NULL,
  info_json   TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (scope_key, label),
  UNIQUE (scope_key, bank, document_id)
);

-- What entered a model's context: one row per document per agent run and route (context/tool).
CREATE TABLE knowledge_usage (
  id              INTEGER PRIMARY KEY,
  scope_key       TEXT NOT NULL,
  conversation_id TEXT,
  agent_run_id    TEXT NOT NULL,
  root_run_id     TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  label           INTEGER NOT NULL,
  bank            TEXT NOT NULL,
  document_id     TEXT NOT NULL,
  content_policy  TEXT NOT NULL,
  privacy_mode    TEXT NOT NULL,
  via             TEXT NOT NULL,
  at              TEXT NOT NULL
);
CREATE INDEX knowledge_usage_conversation ON knowledge_usage (conversation_id, at);
CREATE INDEX knowledge_usage_run ON knowledge_usage (agent_run_id);
CREATE INDEX knowledge_usage_root ON knowledge_usage (root_run_id);
CREATE INDEX knowledge_usage_document ON knowledge_usage (document_id);

-- The task flow's stages (KnowledgeActivity JSON: ids, stage, code, counts; no text).
CREATE TABLE knowledge_activity (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT,
  agent_run_id    TEXT,
  activity_json   TEXT NOT NULL,
  at              TEXT NOT NULL
);
CREATE INDEX knowledge_activity_conversation ON knowledge_activity (conversation_id, at);

-- Plan scenario ↔ document links, written by plan.submit (one row per scenario and label).
CREATE TABLE knowledge_scenario_links (
  draft_id        TEXT NOT NULL,
  iteration       INTEGER NOT NULL,
  conversation_id TEXT NOT NULL,
  scenario_id     TEXT NOT NULL,
  scenario_title  TEXT NOT NULL,
  label           INTEGER NOT NULL,
  bank            TEXT NOT NULL,
  document_id     TEXT NOT NULL,
  basis           TEXT NOT NULL,
  linked_at       TEXT NOT NULL,
  PRIMARY KEY (draft_id, iteration, scenario_id, label)
);
CREATE INDEX knowledge_scenario_links_document ON knowledge_scenario_links (document_id);
