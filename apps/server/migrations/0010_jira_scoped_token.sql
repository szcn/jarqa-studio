-- FAZ 7: Atlassian Cloud kapsamlı (scoped) API belirteci (docs/JIRA.md §1, K-112).
-- 0009'daki auth_method CHECK kısıtı yeni değeri kabul etmez; SQLite CHECK değiştiremediği için
-- tablo aynı sütunlarla yeniden kurulur ve cloud_id eklenir. jira_connections'a başvuran yabancı
-- anahtar yoktur. cloud_id sır DEĞİLDİR (sitenin Atlassian kimliği); belirteç ve e-posta yine
-- yalnız anahtar zincirindedir.

CREATE TABLE jira_connections_v10 (
  id                  TEXT PRIMARY KEY NOT NULL,
  base_url            TEXT NOT NULL UNIQUE,
  origin              TEXT NOT NULL,
  deployment          TEXT NOT NULL CHECK (deployment IN ('cloud', 'data_center')),
  auth_method         TEXT NOT NULL CHECK (auth_method IN ('api_token', 'pat', 'scoped_api_token')),
  -- Yalnız scoped_api_token: istekler https://api.atlassian.com/ex/jira/<cloud_id> altına gider.
  cloud_id            TEXT CHECK (cloud_id IS NULL OR length(cloud_id) = 36),
  account_label       TEXT NOT NULL,
  credential_stored   INTEGER NOT NULL DEFAULT 0 CHECK (credential_stored IN (0, 1)),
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
  updated_at          TEXT NOT NULL,
  CHECK ((auth_method = 'scoped_api_token') = (cloud_id IS NOT NULL)),
  CHECK (auth_method <> 'scoped_api_token' OR deployment = 'cloud')
);

INSERT INTO jira_connections_v10 (id, base_url, origin, deployment, auth_method, cloud_id,
  account_label, credential_stored, writes_enabled, criteria_fields_json, state, state_detail,
  http_status, retry_after_sec, checked_at, last_connected_at, remote_display_name, created_at,
  updated_at)
SELECT id, base_url, origin, deployment, auth_method, NULL, account_label, credential_stored,
  writes_enabled, criteria_fields_json, state, state_detail, http_status, retry_after_sec,
  checked_at, last_connected_at, remote_display_name, created_at, updated_at
FROM jira_connections;

DROP TABLE jira_connections;
ALTER TABLE jira_connections_v10 RENAME TO jira_connections;
