-- FAZ 8 package G (K-258, K-259): a test run per graph task, its data scope, and the reverify
-- rounds of the independent review.
-- Numbered 0019 at the FAZ 8 integration merge (provisional 0016 on the faz8-g branch; 0016 is
-- package A's). It only adds nullable columns and indexes, independent of the other FAZ 8 ones.
ALTER TABLE test_runs ADD COLUMN graph_id TEXT;
ALTER TABLE test_runs ADD COLUMN graph_task_id TEXT;
-- RunDataScope as JSON ({environmentId, account, access}); null outside a graph task.
ALTER TABLE test_runs ADD COLUMN data_scope_json TEXT;
-- A replay started by `review.reverify`: the round of its source run (1..REVIEW_MAX_ROUNDS).
ALTER TABLE test_runs ADD COLUMN reverify_round INTEGER;
CREATE INDEX test_runs_graph ON test_runs (graph_id, graph_task_id) WHERE graph_id IS NOT NULL;
CREATE INDEX test_runs_reverify ON test_runs (rerun_of, reverify_round)
  WHERE reverify_round IS NOT NULL;
