-- Phase 1 foundation schema.
-- Migrations run inside a transaction: do not use PRAGMA, BEGIN, COMMIT or VACUUM here.
-- Never edit an applied migration (its checksum is verified at startup); add a new file instead.

CREATE TABLE app_metadata (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE preferences (
  scope      TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, key)
) STRICT, WITHOUT ROWID;

CREATE TABLE composer_drafts (
  id         TEXT PRIMARY KEY NOT NULL,
  text       TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
