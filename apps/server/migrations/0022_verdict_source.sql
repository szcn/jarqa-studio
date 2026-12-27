-- K-330 (skill kipi, STUDIO_GUARDS=off): where a result came from. `agent` = the agent's own
-- verdict (run.case / run.finish), `engine` = derived by the server from deterministic
-- assertions (K-265). NULL on older rows (= engine). The agent's run verdict (incl. `partial`),
-- notes and evidence references as JSON. Only adds columns.
ALTER TABLE test_runs ADD COLUMN verdict_source TEXT;
ALTER TABLE test_runs ADD COLUMN agent_verdict_json TEXT;
ALTER TABLE test_cases ADD COLUMN verdict_source TEXT;
