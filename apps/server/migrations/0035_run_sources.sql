-- K-441 (sources of a test): the documents and designs behind a run (Jira attachments, Figma,
-- Zeplin, links that could not be read), as a JSON array on the run (`TestRun.sources`). NULL:
-- none was looked at (every row from before this migration). Names, kinds and states only: no
-- content, no token and no signed address. Migrations run inside a transaction: no PRAGMA, BEGIN,
-- COMMIT or VACUUM.

ALTER TABLE test_runs ADD COLUMN sources_json TEXT;
