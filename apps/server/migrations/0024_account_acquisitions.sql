-- K-333: test-site account acquisition records (one row per `account.acquire` call or
-- `POST /api/account-acquisitions`). The row is the audit trail and the per-use counter
-- (`reset_started` rows of one `use_key`). It never holds a password or a reset token: only ids,
-- codes, the account's digest and, once acquired, the user name (K-327: not a secret) and the
-- vault entry name. The account lock itself is a lock file (cross-process), not this table.
CREATE TABLE account_acquisitions (
  id TEXT PRIMARY KEY,
  use_key TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  definition_id TEXT,
  role TEXT NOT NULL,
  agent_run_id TEXT,
  conversation_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('running', 'finished', 'interrupted')),
  code TEXT,
  account_key TEXT,
  reset_started INTEGER NOT NULL DEFAULT 0 CHECK (reset_started IN (0, 1)),
  username TEXT,
  vault_entry TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX account_acquisitions_use ON account_acquisitions (use_key, reset_started);
CREATE INDEX account_acquisitions_environment ON account_acquisitions (environment_id, started_at);
