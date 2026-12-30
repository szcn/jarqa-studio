-- K-385: what the report shows of a test beyond its result: the surface it ran on, the kind of
-- test, the agent's one-sentence summary, what actually happened, what was done (JSON array of
-- sentences) and the question for the product owner. test_runs.app_versions_json: versions of the
-- tested app, one per platform ([{platform, version, source}]). NULL: not known (every row from
-- before this migration). Migrations run inside a transaction: no PRAGMA, BEGIN, COMMIT or VACUUM.

ALTER TABLE test_cases ADD COLUMN platform TEXT;
ALTER TABLE test_cases ADD COLUMN test_type TEXT;
ALTER TABLE test_cases ADD COLUMN summary TEXT;
ALTER TABLE test_cases ADD COLUMN actual TEXT;
ALTER TABLE test_cases ADD COLUMN steps_json TEXT;
ALTER TABLE test_cases ADD COLUMN product_question TEXT;
ALTER TABLE test_runs ADD COLUMN app_versions_json TEXT;
