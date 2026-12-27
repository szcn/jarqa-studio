-- FAZ 7.3: şirket bilgisinin Hindsight'a içe alınması (docs/KNOWLEDGE.md, K-181 – K-190).
-- Hiçbir tabloda belge İÇERİĞİ yoktur: yalnız kimlik, özet, metadata ve durum. Hata kayıtları
-- yalnız kod ve belge kimliği taşır. Hindsight API anahtarı yalnız anahtar zincirindedir.

CREATE TABLE knowledge_sources (
  id             TEXT PRIMARY KEY NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('jira', 'confluence', 'markdown', 'git')),
  name           TEXT NOT NULL,
  location_json  TEXT NOT NULL,
  -- Markdown koleksiyonu / Git deposu; belge kimliklerinin parçası, değişmez.
  collection     TEXT,
  scope          TEXT NOT NULL,
  area           TEXT NOT NULL,
  content_policy TEXT NOT NULL CHECK (content_policy IN ('external_model_allowed', 'local_only')),
  enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  options_json   TEXT NOT NULL DEFAULT '{}',
  -- deleting: kaynak kaldırıldı, belgeleri bankalardan siliniyor (purge koşusu).
  state          TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'deleting')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE UNIQUE INDEX knowledge_sources_collection ON knowledge_sources (kind, collection)
  WHERE collection IS NOT NULL;

-- Belge başına durum: artımlı eşitlemenin hafızası. `source_hash` kaynağın ucuz özeti
-- (sayım sırasında), `content_hash` bankaya giden maskeli metnin + metadata'nın özeti.
CREATE TABLE knowledge_documents (
  source_id         TEXT NOT NULL REFERENCES knowledge_sources (id) ON DELETE CASCADE,
  document_id       TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('synced', 'failed', 'skipped', 'deleted')),
  -- Belgenin şu an durduğu banka; bankada değilse NULL.
  bank              TEXT,
  title             TEXT,
  source_url        TEXT,
  project           TEXT,
  domain            TEXT,
  version           TEXT,
  commit_sha        TEXT,
  area              TEXT,
  access_scope      TEXT,
  source_updated_at TEXT,
  source_hash       TEXT,
  content_hash      TEXT,
  skip_reason       TEXT,
  -- Kullanıcı bilgiden çıkardı: eşitleme yeniden göndermez.
  user_excluded     INTEGER NOT NULL DEFAULT 0 CHECK (user_excluded IN (0, 1)),
  error_code        TEXT,
  -- K-187: bulunan olası sır / kişisel veri sayıları (değer değil); maskeleme kaynak ayarında.
  found_secrets     INTEGER NOT NULL DEFAULT 0,
  found_personal    INTEGER NOT NULL DEFAULT 0,
  -- Bankadaki kopyada maskelenenler: 1 sır, 2 kişisel veri (bit).
  mask_applied      INTEGER NOT NULL DEFAULT 0 CHECK (mask_applied BETWEEN 0 AND 3),
  last_synced_at    TEXT,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (source_id, document_id)
);
CREATE INDEX knowledge_documents_bank ON knowledge_documents (bank, document_id)
  WHERE bank IS NOT NULL;

-- Eşitleme geçmişi. Sayımlar ve ilerleme JSON; hata listesi yalnız {code, documentId, at}.
CREATE TABLE knowledge_sync_runs (
  id              TEXT PRIMARY KEY NOT NULL,
  source_id       TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('sync', 'purge')),
  status          TEXT NOT NULL CHECK (status IN ('running', 'cancelling', 'completed', 'cancelled',
                                                  'interrupted', 'failed')),
  counts_json     TEXT NOT NULL,
  progress_json   TEXT NOT NULL,
  checkpoint      TEXT,
  errors_json     TEXT NOT NULL DEFAULT '[]',
  errors_truncated INTEGER NOT NULL DEFAULT 0,
  failure         TEXT,
  max_docs        INTEGER NOT NULL,
  attempt         INTEGER NOT NULL DEFAULT 1,
  profile         TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX knowledge_sync_runs_source ON knowledge_sync_runs (source_id, started_at);

-- Koşunun iş listesi (plan anında yazılır): her belge bitince `done`; yeniden başlatma
-- (resume) yalnız `pending` olanlarla sürer. `entry_json` bağdaştırıcının sayım kaydıdır
-- (kimlik, özet, konum belirteci); içerik değildir.
CREATE TABLE knowledge_sync_items (
  run_id      TEXT NOT NULL REFERENCES knowledge_sync_runs (id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  document_id TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('retain', 'delete')),
  entry_json  TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  error_code  TEXT,
  PRIMARY KEY (run_id, seq)
);

-- Sahibin beyan ettiği Hindsight LLM profili ve benzeri tek değerli ayarlar.
CREATE TABLE knowledge_settings (
  key        TEXT PRIMARY KEY NOT NULL,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
