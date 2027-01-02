-- The door for other applications (K-456, K-457).
-- `agent_key_id`: the external system's key that took a fix request; its id, never the key. While
-- that key works no other one reads or writes the request. NULL: nobody has taken it.
-- `runs_json`: the runs whose findings the request carries, the one it was sent for first; a
-- request to test may open several runs. Empty: that one run only.
-- `signed_in_at`: when a person last signed in themselves; an application or a device that only
-- names a person does not count, and `last_seen_at` does not tell the two apart. So everybody
-- known so far signs in once. NULL: not known to have.

ALTER TABLE fix_requests ADD COLUMN agent_key_id TEXT;
ALTER TABLE fix_requests ADD COLUMN runs_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN signed_in_at TEXT;
