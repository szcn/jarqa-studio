-- K-359: the knowledge settings a run started with (banks, privacy mode …), as JSON
-- (`RunKnowledge`). Null when company knowledge is off, on a run without a conversation and on
-- older records.
ALTER TABLE test_runs ADD COLUMN knowledge_json TEXT;
