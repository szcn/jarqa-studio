-- FAZ 5: scoped paging over the event log and exactly-once question answers.

-- The envelope's precise run ids, as columns, so a scope can be paged by index. `session_id`
-- (the conversation) has had its column and index since 0002.
ALTER TABLE events ADD COLUMN test_run_id TEXT;
ALTER TABLE events ADD COLUMN agent_run_id TEXT;

-- Events recorded before this migration: the same derivation the event bus applies from now on.
UPDATE events
   SET test_run_id = json_extract(event_json, '$.payload.runId')
 WHERE type IN ('run.created', 'run.state', 'run.case.updated', 'run.step.updated',
                'run.assertion.recorded', 'run.evidence.added', 'run.instruction');
UPDATE events
   SET test_run_id = json_extract(event_json, '$.payload.testRunId')
 WHERE type IN ('question.asked', 'question.answered');
UPDATE events
   SET agent_run_id = json_extract(event_json, '$.payload.runId')
 WHERE type LIKE 'agent.run.%' OR type LIKE 'tool.%';
UPDATE events
   SET agent_run_id = json_extract(event_json, '$.runId')
 WHERE type = 'question.asked';

CREATE INDEX events_test_run ON events (test_run_id, sequence) WHERE test_run_id IS NOT NULL;
CREATE INDEX events_agent_run ON events (agent_run_id, sequence) WHERE agent_run_id IS NOT NULL;

-- One row per question answered with a client idempotency key: a retried identical request gets
-- the first response back instead of a 409. `fingerprint` is a hash of the answers WITHOUT the
-- values of secret items (a secret is never stored, hashed or not).
CREATE TABLE question_answers (
  question_id          TEXT PRIMARY KEY NOT NULL REFERENCES agent_questions (id) ON DELETE CASCADE,
  client_request_id    TEXT NOT NULL,
  fingerprint          TEXT NOT NULL,
  user_message_id      TEXT NOT NULL,
  assistant_message_id TEXT,
  created_at           TEXT NOT NULL
) STRICT, WITHOUT ROWID;
