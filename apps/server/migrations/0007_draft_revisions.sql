-- FAZ 5: sohbet taslaklarının sürüm geçmişi.
-- İçeriği değiştiren her yazım bir satırdır; taslak başına en yeni 20 sürüm tutulur (eskisi
-- uygulama tarafından düşürülür). Taslak silinince (konuşmasıyla birlikte) geçmişi de silinir.
CREATE TABLE workspace_draft_revisions (
  draft_id    TEXT NOT NULL REFERENCES workspace_drafts(id) ON DELETE CASCADE,
  iteration   INTEGER NOT NULL,
  content     TEXT NOT NULL,
  valid       INTEGER NOT NULL,
  issue_count INTEGER NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (draft_id, iteration)
) STRICT;

-- Var olan taslakların bugünkü içeriği geçmişlerinin ilk kaydıdır (öncesi tutulmamıştı).
INSERT INTO workspace_draft_revisions (draft_id, iteration, content, valid, issue_count, updated_at)
SELECT id, iteration, content, valid, json_array_length(issues_json), updated_at
FROM workspace_drafts;
