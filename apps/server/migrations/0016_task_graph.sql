-- FAZ 8 §3 §4 §11 (paket A, K-245, K-246, K-250): görev grafiği ve görevleri.
-- Grafik `graph.submit` aracıyla oluşur; zamanlayıcı görevleri alt ajan çalıştırması olarak
-- yürütür. Her değişiklik `revision`'ı bir artırır. Görevin model girdisi ve yürütme durumu
-- `state_json`'da (GraphTask), sorgulanan alanlar ayrı sütunda durur.

CREATE TABLE task_graphs (
  id                   TEXT PRIMARY KEY,
  conversation_id      TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  -- Grafiği yazan orkestratör çalıştırması ve onun iletisi (sorular bu iletiye bağlanır).
  root_agent_run_id    TEXT,
  message_id           TEXT,
  selection_id         TEXT,
  title                TEXT NOT NULL,
  goal                 TEXT NOT NULL,
  status               TEXT NOT NULL,
  reason_code          TEXT,
  issues_json          TEXT NOT NULL DEFAULT '[]',
  policy_json          TEXT NOT NULL,
  edges_json           TEXT NOT NULL DEFAULT '[]',
  knowledge_json       TEXT,
  -- Görev çalıştırmalarının sağlayıcısı, modeli ve bilgi gizlilik zinciri (K-235); içerik yok.
  provider_kind        TEXT NOT NULL,
  model                TEXT,
  knowledge_skills_json TEXT NOT NULL DEFAULT '[]',
  revision             INTEGER NOT NULL,
  created_at           TEXT NOT NULL,
  started_at           TEXT,
  finished_at          TEXT
) STRICT;
CREATE INDEX task_graphs_conversation ON task_graphs (conversation_id, created_at);
CREATE INDEX task_graphs_status ON task_graphs (status);
CREATE INDEX task_graphs_root_run ON task_graphs (root_agent_run_id);

CREATE TABLE graph_tasks (
  graph_id    TEXT NOT NULL REFERENCES task_graphs(id) ON DELETE CASCADE,
  task_id     TEXT NOT NULL,
  position    INTEGER NOT NULL,
  status      TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  question_id TEXT,
  state_json  TEXT NOT NULL,
  PRIMARY KEY (graph_id, task_id)
) STRICT;
CREATE INDEX graph_tasks_question ON graph_tasks (question_id) WHERE question_id IS NOT NULL;

-- AgentRun.graphId / graphTaskId (eklemeli).
ALTER TABLE agent_runs ADD COLUMN graph_id TEXT;
ALTER TABLE agent_runs ADD COLUMN graph_task_id TEXT;
CREATE INDEX agent_runs_graph ON agent_runs (graph_id) WHERE graph_id IS NOT NULL;

-- AgentQuestion.graphId / graphTaskId / askedByAgentRunId (`task.needs_input`, K-246).
ALTER TABLE agent_questions ADD COLUMN graph_id TEXT;
ALTER TABLE agent_questions ADD COLUMN graph_task_id TEXT;
ALTER TABLE agent_questions ADD COLUMN asked_by_agent_run_id TEXT;
