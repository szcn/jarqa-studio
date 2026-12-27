-- Phase 2: persistent event log, conversations, messages, send idempotency, provider state.
-- Migrations run inside a transaction: do not use PRAGMA, BEGIN, COMMIT or VACUUM here.

-- Append-only. `sequence` is assigned by the event bus and never reused, so a client can
-- resume across server restarts.
CREATE TABLE events (
  sequence   INTEGER PRIMARY KEY NOT NULL,
  id         TEXT NOT NULL UNIQUE,
  type       TEXT NOT NULL,
  session_id TEXT,
  timestamp  TEXT NOT NULL,
  event_json TEXT NOT NULL CHECK (json_valid(event_json))
) STRICT;

CREATE INDEX events_session ON events (session_id, sequence);

CREATE TABLE conversations (
  id                  TEXT PRIMARY KEY NOT NULL,
  title               TEXT NOT NULL,
  title_source        TEXT NOT NULL CHECK (title_source IN ('auto', 'user')),
  provider_kind       TEXT NOT NULL,
  model               TEXT,
  -- Assistant message being generated; non-null means the conversation is busy.
  active_message_id   TEXT,
  -- The provider's own session (Claude Code session id); null until the first turn reports it.
  provider_session_id TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  archived_at         TEXT
) STRICT, WITHOUT ROWID;

CREATE INDEX conversations_updated ON conversations (updated_at DESC, id DESC);

CREATE TABLE messages (
  id                  TEXT PRIMARY KEY NOT NULL,
  conversation_id     TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  ordinal             INTEGER NOT NULL,
  role                TEXT NOT NULL,
  status              TEXT NOT NULL,
  parts_json          TEXT NOT NULL CHECK (json_valid(parts_json)),
  reply_to            TEXT,
  model               TEXT,
  error_json          TEXT CHECK (error_json IS NULL OR json_valid(error_json)),
  stop_reason         TEXT,
  usage_json          TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
  -- Provider-side id of this assistant message; the point a later retry/edit rewinds to.
  provider_message_id TEXT,
  superseded_at       TEXT,
  created_at          TEXT NOT NULL,
  completed_at        TEXT,
  UNIQUE (conversation_id, ordinal)
) STRICT, WITHOUT ROWID;

-- One row per accepted send/retry/edit. A repeated clientRequestId returns the first result
-- instead of starting a second model call.
CREATE TABLE client_requests (
  client_request_id    TEXT PRIMARY KEY NOT NULL,
  conversation_id      TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  user_message_id      TEXT NOT NULL,
  assistant_message_id TEXT NOT NULL,
  created_at           TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE provider_state (
  kind              TEXT PRIMARY KEY NOT NULL,
  last_connected_at TEXT,
  updated_at        TEXT NOT NULL
) STRICT, WITHOUT ROWID;
