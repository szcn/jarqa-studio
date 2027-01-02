-- K-446 (fix requests): the findings of a run handed to a development agent of the company, how far
-- it is, and the retest Studio runs when the fix is on the test environment. The findings
-- themselves stay in the run; here are only the names of the failed tests, the person's note, the
-- agent's last sentence and the addresses of its pull requests. No token and no e-mail address.

CREATE TABLE fix_requests (
  id                TEXT PRIMARY KEY NOT NULL,
  state             TEXT NOT NULL CHECK (state IN (
                      'waiting', 'taken', 'ready', 'deployed', 'retesting',
                      'passed', 'failed', 'unverified', 'declined', 'cancelled')),
  jira_key          TEXT NOT NULL,
  run_id            TEXT NOT NULL REFERENCES test_runs (id) ON DELETE CASCADE,
  -- Where the retest runs: the run's own conversation, in the name of its owner.
  conversation_id   TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  opened_by         TEXT NOT NULL CHECK (opened_by IN ('person', 'agent')),
  note              TEXT,
  failed_json       TEXT NOT NULL DEFAULT '[]',
  message           TEXT,
  pull_requests_json TEXT NOT NULL DEFAULT '[]',
  deployed_at       TEXT,
  -- When the retest's message was sent; the run and its verdict follow.
  retest_at         TEXT,
  retest_run_id     TEXT,
  retest_verdict    TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  -- Set with one of the last five states: the request is closed.
  finished_at       TEXT
);
-- One open request per Jira issue: two agents (or two people) never fix the same one at a time.
CREATE UNIQUE INDEX fix_requests_open ON fix_requests (jira_key) WHERE finished_at IS NULL;
CREATE INDEX fix_requests_run ON fix_requests (run_id, created_at);
CREATE INDEX fix_requests_state ON fix_requests (state, created_at);
