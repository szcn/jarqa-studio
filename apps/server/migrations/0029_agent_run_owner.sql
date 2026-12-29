-- K-373 (shared installation): everybody sees only their own work. A conversation already says
-- whose it is (conversations.created_by); an agent run started outside any conversation (a
-- trial from the Agents page) did not. NULL: nobody's (every run from before this migration that
-- has no conversation). Migrations run inside a transaction: no PRAGMA, BEGIN, COMMIT or VACUUM.

ALTER TABLE agent_runs ADD COLUMN created_by TEXT;
