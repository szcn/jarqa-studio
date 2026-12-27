-- FAZ 7.2 (K-180, #190): a Jira question answer whose carrying user message was replaced
-- (edit and resend, K-144) no longer answers the question. The row stays as history with
-- `superseded_at`; the question may be answered again. One CURRENT answer per question is
-- kept by a partial unique index instead of the primary key, so the table is rebuilt: the key
-- becomes the carrying message (one message answers at most one question).
CREATE TABLE jira_question_answers_next (
  conversation_id   TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  connection_id     TEXT NOT NULL,
  issue_key         TEXT NOT NULL,
  question_id       TEXT NOT NULL,
  answer            TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  user_message_id   TEXT NOT NULL,
  answered_at       TEXT NOT NULL,
  superseded_at     TEXT,
  PRIMARY KEY (conversation_id, user_message_id)
);

-- Answers already carried by a replaced message are superseded from that moment on.
INSERT INTO jira_question_answers_next (conversation_id, connection_id, issue_key, question_id,
    answer, client_request_id, user_message_id, answered_at, superseded_at)
  SELECT a.conversation_id, a.connection_id, a.issue_key, a.question_id, a.answer,
         a.client_request_id, a.user_message_id, a.answered_at,
         (SELECT m.superseded_at FROM messages m
           WHERE m.id = a.user_message_id AND m.conversation_id = a.conversation_id)
    FROM jira_question_answers a;

DROP TABLE jira_question_answers;
ALTER TABLE jira_question_answers_next RENAME TO jira_question_answers;

CREATE UNIQUE INDEX jira_question_answers_current
  ON jira_question_answers (conversation_id, connection_id, issue_key, question_id)
  WHERE superseded_at IS NULL;
