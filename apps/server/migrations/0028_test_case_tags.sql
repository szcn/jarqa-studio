-- K-364: a test's tags (first use: `security`), as a JSON array of lower-case names. Null when
-- the test has none and on older records.
ALTER TABLE test_cases ADD COLUMN tags_json TEXT;
