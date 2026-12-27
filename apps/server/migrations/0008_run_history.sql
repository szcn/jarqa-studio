-- FAZ 6: koşum geçmişi, anlık görüntü, sonuç geçmişi, anlatım ve liste sorguları.
-- Eski koşular korunur: anlık görüntüsü olmayan koşu raporda "anlık görüntü yok (FAZ 6 öncesi
-- koşu)" diye gösterilir; tanımları güncel tanımdan okunur ve öyle etiketlenir.

-- Jira anahtarı için ayrılmış sütun; FAZ 7'ye dek hep NULL.
ALTER TABLE test_runs ADD COLUMN jira_key TEXT;

-- Testin plan senaryosu ve doğrudan karşıladığı gereksinimler (`run.case` `begin`).
ALTER TABLE test_cases ADD COLUMN scenario_id TEXT;
ALTER TABLE test_cases ADD COLUMN requirement_ids_json TEXT NOT NULL DEFAULT '[]';

-- Tanım içerikleri (SKILL.md, AGENT.md, destek dosyaları), içerik özetine göre tekil.
CREATE TABLE definition_blobs (
  sha256     TEXT PRIMARY KEY NOT NULL,
  content    TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

-- Koşu başında alınan değişmez kayıt. Satır yoksa koşu FAZ 6 öncesidir.
CREATE TABLE run_snapshots (
  run_id           TEXT PRIMARY KEY NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  captured_at      TEXT NOT NULL,
  task             TEXT NOT NULL,
  title            TEXT NOT NULL,
  environment_json TEXT NOT NULL,
  browser_json     TEXT NOT NULL,
  limits_json      TEXT NOT NULL,
  provider_kind    TEXT,
  model            TEXT,
  plan_draft_id    TEXT,
  plan_iteration   INTEGER,
  plan_json        TEXT,
  plan_captured_at TEXT,
  plan_phase       TEXT,
  -- Yeniden koşu: tanım kayıtlarının alındığı kaynak koşu.
  inherited_from   TEXT,
  -- Koşu bitince dolar; sonrasında satır değişmez (aşağıdaki tetikleyici).
  finalized_at     TEXT
) STRICT, WITHOUT ROWID;

-- Koşuda kullanılan ajan ve skill sürümleri. `recorded = 1`: içerik koşu anında saklandı
-- (`sha256` → definition_blobs). `recorded = 0`: içerik saklanmamıştı (eski koşu ya da tanım
-- o an okunamadı). `agent_id`: skill'i taşıyan ajan ('' = koşuya özel ya da ajan kaydı).
CREATE TABLE run_definitions (
  run_id      TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  name        TEXT NOT NULL,
  agent_id    TEXT NOT NULL DEFAULT '',
  title       TEXT,
  version     TEXT,
  revision    INTEGER,
  sha256      TEXT,
  size_bytes  INTEGER,
  -- Destek dosyaları: [{ path, sha256, sizeBytes }]; içerikleri definition_blobs içinde.
  files_json  TEXT NOT NULL DEFAULT '[]',
  recorded    INTEGER NOT NULL,
  captured_at TEXT,
  PRIMARY KEY (run_id, kind, name, agent_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX run_definitions_name ON run_definitions (kind, name, run_id);

-- Eski koşular: koşu kaydındaki ajan/skill listesi ve adım yürütmüş ajanlar, içeriksiz.
INSERT OR IGNORE INTO run_definitions (run_id, kind, name, agent_id, title, version, revision, recorded)
SELECT r.id, 'agent', json_extract(a.value, '$.id'), '', json_extract(a.value, '$.name'),
       json_extract(a.value, '$.version'), NULL, 0
  FROM test_runs r, json_each(r.agents_json) a
 WHERE json_extract(a.value, '$.id') IS NOT NULL;
INSERT OR IGNORE INTO run_definitions (run_id, kind, name, agent_id, title, version, revision, recorded)
SELECT r.id, 'skill', json_extract(s.value, '$.name'), COALESCE(json_extract(s.value, '$.agentId'), ''),
       NULL, json_extract(s.value, '$.version'), json_extract(s.value, '$.revision'), 0
  FROM test_runs r, json_each(r.skills_json) s
 WHERE json_extract(s.value, '$.name') IS NOT NULL;
INSERT OR IGNORE INTO run_definitions (run_id, kind, name, agent_id, title, version, revision, recorded)
SELECT DISTINCT s.run_id, 'agent', s.agent_id, '', s.agent_id, NULL, NULL, 0
  FROM run_steps s
 WHERE s.agent_id IS NOT NULL AND s.agent_id <> '';

-- Test sonucunun her değişikliği (kapanış, yeniden doğrulama, geri çekme, hata kaydı).
-- Tetikleyici yazar: motorun hangi yolu kullandığından bağımsızdır ve atlanamaz.
CREATE TABLE case_result_history (
  id                     INTEGER PRIMARY KEY,
  case_id                TEXT NOT NULL,
  run_id                 TEXT NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  at                     TEXT NOT NULL,
  cause                  TEXT NOT NULL,
  from_result            TEXT,
  to_result              TEXT,
  from_reason            TEXT,
  to_reason              TEXT,
  from_verification_json TEXT,
  to_verification_json   TEXT,
  from_defect_json       TEXT,
  to_defect_json         TEXT
) STRICT;
CREATE INDEX case_result_history_case ON case_result_history (case_id, id);
CREATE INDEX case_result_history_run ON case_result_history (run_id, id);

CREATE TRIGGER test_cases_result_history
AFTER UPDATE OF result, result_reason, verification_json, defect_json ON test_cases
WHEN OLD.result IS NOT NEW.result
  OR OLD.result_reason IS NOT NEW.result_reason
  OR OLD.verification_json IS NOT NEW.verification_json
  OR OLD.defect_json IS NOT NEW.defect_json
BEGIN
  INSERT INTO case_result_history (case_id, run_id, at, cause, from_result, to_result, from_reason,
    to_reason, from_verification_json, to_verification_json, from_defect_json, to_defect_json)
  VALUES (
    NEW.id, NEW.run_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    CASE
      WHEN OLD.result IS NULL THEN 'closed'
      WHEN json_extract(NEW.verification_json, '$.classification') = 'test_error'
       AND COALESCE(json_extract(OLD.verification_json, '$.classification'), '') <> 'test_error'
        THEN 'retracted'
      WHEN OLD.verification_json IS NOT NEW.verification_json THEN 'verified'
      WHEN OLD.defect_json IS NOT NEW.defect_json AND NEW.defect_json IS NOT NULL THEN 'defect_reported'
      ELSE 'updated'
    END,
    OLD.result, NEW.result, OLD.result_reason, NEW.result_reason,
    OLD.verification_json, NEW.verification_json, OLD.defect_json, NEW.defect_json
  );
END;

-- Geçmiş kayıtları sessizce değiştirilemez.
CREATE TRIGGER case_result_history_immutable
BEFORE UPDATE ON case_result_history
BEGIN
  SELECT RAISE(ABORT, 'case_result_history is append-only');
END;

-- Doğrulama kaydı bir kez yazılır; sonradan değişmez.
CREATE TRIGGER assertions_immutable
BEFORE UPDATE ON assertions
BEGIN
  SELECT RAISE(ABORT, 'assertions are immutable');
END;

-- Kanıt kaydında yalnız `missing` değişebilir (saklama süresi dosyayı sildiğinde).
CREATE TRIGGER evidence_immutable
BEFORE UPDATE ON evidence
WHEN OLD.id IS NOT NEW.id OR OLD.run_id IS NOT NEW.run_id OR OLD.case_id IS NOT NEW.case_id
  OR OLD.step_id IS NOT NEW.step_id OR OLD.agent_id IS NOT NEW.agent_id OR OLD.type IS NOT NEW.type
  OR OLD.title IS NOT NEW.title OR OLD.media_type IS NOT NEW.media_type
  OR OLD.size_bytes IS NOT NEW.size_bytes OR OLD.sha256 IS NOT NEW.sha256
  OR OLD.relative_path IS NOT NEW.relative_path OR OLD.sensitive IS NOT NEW.sensitive
  OR OLD.metadata_json IS NOT NEW.metadata_json OR OLD.created_at IS NOT NEW.created_at
BEGIN
  SELECT RAISE(ABORT, 'evidence records are immutable (only "missing" may change)');
END;

CREATE TRIGGER definition_blobs_immutable
BEFORE UPDATE ON definition_blobs
BEGIN
  SELECT RAISE(ABORT, 'definition_blobs are immutable');
END;

CREATE TRIGGER run_definitions_immutable
BEFORE UPDATE ON run_definitions
BEGIN
  SELECT RAISE(ABORT, 'run_definitions are immutable');
END;

-- Anlık görüntü koşu bitene dek yalnız model ve plan alanlarıyla tamamlanır; sonra kilitlenir.
CREATE TRIGGER run_snapshots_immutable
BEFORE UPDATE ON run_snapshots
WHEN OLD.finalized_at IS NOT NULL
  OR OLD.captured_at IS NOT NEW.captured_at OR OLD.task IS NOT NEW.task OR OLD.title IS NOT NEW.title
  OR OLD.environment_json IS NOT NEW.environment_json OR OLD.browser_json IS NOT NEW.browser_json
  OR OLD.limits_json IS NOT NEW.limits_json OR OLD.inherited_from IS NOT NEW.inherited_from
BEGIN
  SELECT RAISE(ABORT, 'run_snapshots are immutable');
END;

-- Claude anlatımı: rapordan ayrı saklanır; temel rapor buna hiç bağlı değildir.
CREATE TABLE run_narratives (
  run_id             TEXT PRIMARY KEY NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  status             TEXT NOT NULL,
  provider_kind      TEXT,
  model              TEXT,
  content_json       TEXT,
  dropped_statements INTEGER NOT NULL DEFAULT 0,
  -- Modelin gördüğü sonuçların özeti; rapor sonradan değişirse anlatım "eski" sayılır.
  basis_hash         TEXT,
  error              TEXT,
  started_at         TEXT NOT NULL,
  finished_at        TEXT
) STRICT, WITHOUT ROWID;

-- Koşu listesi araması: koşu adı + görev + test adları, Türkçe harfler katlanmış hâlde
-- (İ/I/ı/i → i, ç/ğ/ö/ş/ü → aksansız). SQLite'ın LIKE'ı yalnız ASCII'de harf duyarsızdır; katlama
-- uygulamada yapılır. Satırı sunucu yazar: koşu açılınca, test eklenince ve açılışta eksikler için.
CREATE TABLE run_search (
  run_id     TEXT PRIMARY KEY NOT NULL REFERENCES test_runs(id) ON DELETE CASCADE,
  folded     TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

-- Koşu listesi süzgeçleri.
CREATE INDEX test_runs_started ON test_runs (COALESCE(started_at, created_at));
CREATE INDEX test_runs_state ON test_runs (state, created_at);
CREATE INDEX test_runs_result ON test_runs (result, created_at);
CREATE INDEX test_runs_environment ON test_runs (json_extract(environment_json, '$.id'), created_at);
CREATE INDEX test_runs_jira ON test_runs (jira_key) WHERE jira_key IS NOT NULL;
CREATE INDEX test_runs_rerun_of ON test_runs (rerun_of) WHERE rerun_of IS NOT NULL;
CREATE INDEX test_cases_source ON test_cases (source_case_id) WHERE source_case_id IS NOT NULL;
