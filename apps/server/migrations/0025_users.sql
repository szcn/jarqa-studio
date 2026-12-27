-- FAZ 10 (K-342): pod deployment. People who reach Studio through the company sign-in, and each
-- person's Claude account record (the token itself lives in the secret store, never here).
-- Migrations run inside a transaction: do not use PRAGMA, BEGIN, COMMIT or VACUUM here.

CREATE TABLE users (
  id           TEXT PRIMARY KEY NOT NULL,
  -- What the sign-in proxy sent (lower case), e.g. an e-mail address. Never sent to clients.
  identity     TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE claude_accounts (
  user_id      TEXT PRIMARY KEY NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  saved_at     TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  last_used_at TEXT,
  rejected_at  TEXT
) STRICT, WITHOUT ROWID;

-- Data stays shared; these only say who started a conversation and on whose behalf (whose
-- Claude account) its next model call runs: the person who sent the latest message.
ALTER TABLE conversations ADD COLUMN created_by TEXT REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE conversations ADD COLUMN actor_user_id TEXT REFERENCES users (id) ON DELETE SET NULL;
