-- FAZ 8 §12: bağımsız QA incelemesi (K-248, K-257; packages/contracts/src/review.ts).
-- Bir satır bir inceleme raporudur (`ReviewReport`). Rapor gövdesi report_json'dadır; sorgulanan
-- alanlar ayrı sütundur. Motorun test sonucu (test_cases.result) burada TUTULMAZ ve incelemeyle
-- değişmez: rapor yalnız kendi görünümünü (`reviewedResult`) taşır.
CREATE TABLE review_reports (
  id                    TEXT PRIMARY KEY,
  test_run_id           TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  conversation_id       TEXT,
  graph_id              TEXT,
  graph_task_id         TEXT,
  reviewer_agent_id     TEXT NOT NULL,
  -- İnceleyici ajan çalıştırması; araçlar raporu bu kimlikle bulur.
  reviewer_agent_run_id TEXT,
  round                 INTEGER NOT NULL CHECK (round >= 1),
  status                TEXT NOT NULL CHECK (status IN ('running', 'submitted', 'failed', 'cancelled')),
  verdict               TEXT,
  -- `POST /api/test-runs/:id/reviews` yinelenirse aynı rapor döner.
  client_request_id     TEXT,
  report_json           TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  submitted_at          TEXT,
  updated_at            TEXT NOT NULL
);

CREATE INDEX review_reports_run ON review_reports (test_run_id, created_at);
CREATE INDEX review_reports_agent_run ON review_reports (reviewer_agent_run_id);
CREATE UNIQUE INDEX review_reports_client_request
  ON review_reports (test_run_id, client_request_id) WHERE client_request_id IS NOT NULL;
