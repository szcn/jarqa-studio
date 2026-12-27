-- FAZ 7 güncel istem (docs/DECISIONS.md K-114, K-115). 0009 ve 0010 değişmez.
--
-- Okumalar (read_json), koşu kopyaları (snapshot_json) ve hata taslakları (draft_json) JSON
-- olarak saklanır; yeni alanlar (issueId, sourceId, project, resolution, parent, customFields,
-- descriptionMarkdown, accessScope, revision, preconditions) o JSON'un içindedir ve sözleşmede
-- varsayılanlıdır: eski satırlar olduğu gibi okunur. Bu yüzden taslağa ayrı bir preconditions
-- sütunu EKLENMEDİ (iki doğruluk kaynağı olurdu).

-- Jira içeriğinin gidebileceği yer (K-115). Varsayılan external_model_allowed (içerik Claude'a
-- gidebilir); local_only seçilirse ajan yalnız içeriksiz zarfı görür.
ALTER TABLE jira_connections ADD COLUMN content_policy TEXT NOT NULL
  DEFAULT 'external_model_allowed'
  CHECK (content_policy IN ('external_model_allowed', 'local_only'));

-- Okumada ayrıca getirilecek özel alan kimlikleri (JSON dizi, en çok 20; sözleşme denetler).
ALTER TABLE jira_connections ADD COLUMN extra_fields_json TEXT NOT NULL DEFAULT '[]';

-- Kararlı kimlikler: anahtar proje taşımasında değişir, issue_id / source_id değişmez.
-- Eski okumalarda NULL (Jira'dan yeniden okunmadan bilinemez).
ALTER TABLE jira_issue_reads ADD COLUMN issue_id TEXT;
ALTER TABLE jira_issue_reads ADD COLUMN source_id TEXT;
CREATE INDEX jira_issue_reads_source ON jira_issue_reads (source_id, read_at)
  WHERE source_id IS NOT NULL;
