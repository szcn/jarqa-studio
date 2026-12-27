-- FAZ 8 paket C (K-247, K-248, K-253, K-254): skill bileşimi ve birlikte skill yazımı.

-- §7 bileşim kaydı (`ComposedSkill`). Aranan alanlar sütun; kaydın tamamı `data_json`'da (sözleşme
-- şemasıyla okunur). Konuşma silinince bileşimleri de silinir.
CREATE TABLE skill_compositions (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  status          TEXT NOT NULL,
  revision        INTEGER NOT NULL,
  draft_id        TEXT,
  agent_run_id    TEXT,
  data_json       TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
) STRICT;
CREATE INDEX skill_compositions_conversation ON skill_compositions (conversation_id, created_at);

-- §8: taslağın son yazanı ve onu üreten bileşim; sürümün yazanı. FAZ 8 öncesi satırlarda NULL.
ALTER TABLE workspace_drafts ADD COLUMN last_editor TEXT;
ALTER TABLE workspace_drafts ADD COLUMN composition_id TEXT;
ALTER TABLE workspace_draft_revisions ADD COLUMN author TEXT;

-- §8 ajan önerisi (`DraftProposal`): kullanıcının düzenlediği taslağı ezmek yerine hunk bazında
-- kabul / ret bekleyen değişiklik. Kaydın tamamı `data_json`'da.
CREATE TABLE workspace_draft_proposals (
  id              TEXT PRIMARY KEY,
  draft_id        TEXT NOT NULL REFERENCES workspace_drafts(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  status          TEXT NOT NULL,
  -- The text the proposal's hunks were computed on (the iteration the agent saw); the draft's
  -- revision history may drop it, the three-way merge still needs it.
  base_content    TEXT NOT NULL,
  data_json       TEXT NOT NULL,
  created_at      TEXT NOT NULL
) STRICT;
CREATE INDEX workspace_draft_proposals_draft ON workspace_draft_proposals (draft_id, created_at);

-- §7 "çalışan koşumun skill sürümünü sabitle": sabitlenen taslak sürümünün DEĞİŞMEZ kopyası.
-- Taslak sürüm geçmişi en yeni 20 sürümü tutar; sabitlenen metin buradan okunur, düşmez.
CREATE TABLE skill_pins (
  draft_id   TEXT NOT NULL REFERENCES workspace_drafts(id) ON DELETE CASCADE,
  iteration  INTEGER NOT NULL,
  name       TEXT NOT NULL,
  content    TEXT NOT NULL,
  sha256     TEXT NOT NULL,
  pinned_at  TEXT NOT NULL,
  PRIMARY KEY (draft_id, iteration)
) STRICT;

CREATE TRIGGER skill_pins_immutable
BEFORE UPDATE ON skill_pins
BEGIN
  SELECT RAISE(ABORT, 'skill_pins are immutable');
END;
