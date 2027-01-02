-- K-438 (Slack): which thread a conversation answers in, what was already posted there, and which
-- events were taken. No message text, no token and no e-mail address is kept here.

CREATE TABLE slack_threads (
  conversation_id TEXT PRIMARY KEY NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  team_id         TEXT NOT NULL,
  channel_id      TEXT NOT NULL,
  -- The thread's root message. In a direct message: the message that opened the conversation
  -- (nothing is threaded there; the newest row of the channel is the one a new message continues).
  thread_ts       TEXT NOT NULL,
  -- `channel`: started by a mention, answered in the thread. `im`: a direct message to the bot.
  kind            TEXT NOT NULL DEFAULT 'channel' CHECK (kind IN ('channel', 'im')),
  -- The Slack member who started it: only they write into the conversation from Slack.
  slack_user_id   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (channel_id, thread_ts)
);

CREATE INDEX slack_threads_channel ON slack_threads (channel_id, created_at);

-- One row per thing said in a thread (`status`, `question:<id>`, `result:<runId>`,
-- `answer:<messageId>`), written BEFORE it is sent: after a restart nothing is posted twice.
-- `message_ts`: Slack's id of the message, to edit it; NULL while unknown.
CREATE TABLE slack_posts (
  conversation_id TEXT NOT NULL REFERENCES slack_threads (conversation_id) ON DELETE CASCADE,
  key             TEXT NOT NULL,
  message_ts      TEXT,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, key)
);

-- Slack sends an event again when the first delivery was not acknowledged in time.
CREATE TABLE slack_events (
  event_id    TEXT PRIMARY KEY NOT NULL,
  received_at TEXT NOT NULL
);
CREATE INDEX slack_events_received ON slack_events (received_at);
