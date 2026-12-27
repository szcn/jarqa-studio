-- FAZ 7: Jira (docs/JIRA.md).
-- Belirteç (API token / PAT) ve hesap e-postası HİÇBİR tabloda yoktur; yalnız işletim sistemi
-- anahtar zincirindedir. Saklanan kayıt metinleri temizlenmiş (maskeli) kopyalardır.

CREATE TABLE jira_connections (
  id                  TEXT PRIMARY KEY NOT NULL,
  -- Kök + varsa bağlam yolu (Data Center: https://jira.ornek.com/jira); sondaki / yok.
  base_url            TEXT NOT NULL UNIQUE,
  origin              TEXT NOT NULL,
  deployment          TEXT NOT NULL CHECK (deployment IN ('cloud', 'data_center')),
  auth_method         TEXT NOT NULL CHECK (auth_method IN ('api_token', 'pat')),
  account_label       TEXT NOT NULL,
  credential_stored   INTEGER NOT NULL DEFAULT 0 CHECK (credential_stored IN (0, 1)),
  -- Varsayılan kapalı. Açık olması yazma yapmaz: her yazma ayrıca onay ister.
  writes_enabled      INTEGER NOT NULL DEFAULT 0 CHECK (writes_enabled IN (0, 1)),
  criteria_fields_json TEXT NOT NULL DEFAULT '[]',
  state               TEXT NOT NULL DEFAULT 'not_checked',
  state_detail        TEXT,
  http_status         INTEGER,
  retry_after_sec     INTEGER,
  checked_at          TEXT,
  last_connected_at   TEXT,
  remote_display_name TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

-- Her okuma değişmez bir kayıttır (zaman damgalı, temizlenmiş kopya). Bağlantı silinse de kalır:
-- eski koşuların kopyası ayrıca jira_run_links içindedir.
CREATE TABLE jira_issue_reads (
  id               TEXT PRIMARY KEY NOT NULL,
  connection_id    TEXT NOT NULL,
  issue_key        TEXT NOT NULL,
  conversation_id  TEXT REFERENCES conversations (id) ON DELETE SET NULL,
  read_at          TEXT NOT NULL,
  jira_updated     TEXT NOT NULL,
  content_hash     TEXT NOT NULL,
  previous_read_id TEXT,
  read_json        TEXT NOT NULL
);
CREATE INDEX jira_issue_reads_issue ON jira_issue_reads (connection_id, issue_key, read_at);
CREATE INDEX jira_issue_reads_conversation ON jira_issue_reads (conversation_id)
  WHERE conversation_id IS NOT NULL;

-- Konuşmanın odak kaydı: o konuşmada açılan sonraki koşu buna bağlanır.
CREATE TABLE jira_conversation_focus (
  conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  connection_id   TEXT NOT NULL,
  issue_key       TEXT NOT NULL,
  read_id         TEXT NOT NULL,
  set_at          TEXT NOT NULL
);

-- Ajanın önerileri, varsayımları, soruları ve yorum çelişkileri: açık kriterlerden AYRI.
CREATE TABLE jira_proposals (
  conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  id              TEXT NOT NULL,
  connection_id   TEXT NOT NULL,
  issue_key       TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('ai_suggested', 'assumption', 'question')),
  item_json       TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, id)
);

-- Koşunun bağlı kaydı: koşu anındaki okumanın TAM kopyası (sonradan değişmez).
CREATE TABLE jira_run_links (
  run_id        TEXT PRIMARY KEY NOT NULL REFERENCES test_runs (id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL,
  issue_key     TEXT NOT NULL,
  read_id       TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  criteria_json TEXT NOT NULL,
  linked_at     TEXT NOT NULL
);
CREATE INDEX jira_run_links_issue ON jira_run_links (connection_id, issue_key);

-- Yerel hata taslağı. Dış sisteme yalnız onaylı yazmayla gider.
CREATE TABLE jira_defect_drafts (
  id             TEXT PRIMARY KEY NOT NULL,
  run_id         TEXT NOT NULL REFERENCES test_runs (id) ON DELETE CASCADE,
  case_id        TEXT NOT NULL,
  connection_id  TEXT,
  issue_key      TEXT,
  status         TEXT NOT NULL CHECK (status IN ('draft', 'cancelled', 'published')),
  content_hash   TEXT NOT NULL,
  draft_json     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX jira_defect_drafts_run ON jira_defect_drafts (run_id);

-- Tek bir dış yazmanın onayı: kesin hedef + içerik özeti. İçerik değişirse geçersizleşir.
CREATE TABLE jira_write_approvals (
  id              TEXT PRIMARY KEY NOT NULL,
  draft_id        TEXT NOT NULL REFERENCES jira_defect_drafts (id) ON DELETE CASCADE,
  connection_id   TEXT NOT NULL,
  site_origin     TEXT NOT NULL,
  operation       TEXT NOT NULL CHECK (operation IN ('comment', 'create_issue')),
  issue_key       TEXT,
  project_key     TEXT,
  issue_type      TEXT,
  content_hash    TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN
                    ('approved', 'executing', 'ambiguous', 'consumed', 'invalidated', 'failed')),
  remote_id       TEXT,
  remote_key      TEXT,
  detail          TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX jira_write_approvals_draft ON jira_write_approvals (draft_id);
CREATE INDEX jira_write_approvals_idem ON jira_write_approvals (idempotency_key);
