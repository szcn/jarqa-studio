-- Mobile test builds: one row per `app.acquire` call. The row says which build of which issue went
-- to which emulator, and is what a test run's "tested app" and a busy emulator are read from. It
-- never holds an address, a token, a local path, a commit message or a person's name.
CREATE TABLE app_builds (
  id TEXT PRIMARY KEY,
  issue_key TEXT NOT NULL,
  -- interrupted: the call was stopped, or the server went away while it ran.
  state TEXT NOT NULL CHECK (state IN ('running', 'finished', 'interrupted')),
  code TEXT,
  -- `AppBuildInfo`: app, package, version, build number, branch, commit, sha256, size.
  build_json TEXT,
  source TEXT,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  -- The file in the cache, so that it is not deleted under a run that uses it. Internal.
  artifact_slug TEXT,
  -- The emulator's AVD name.
  device TEXT,
  -- The top agent run of the call (a graph task's own one): the one a test run belongs to.
  agent_run_id TEXT NOT NULL,
  conversation_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX app_builds_agent_run ON app_builds (agent_run_id);
CREATE INDEX app_builds_device ON app_builds (device, code);
CREATE INDEX app_builds_started ON app_builds (started_at);

-- The builds installed for the run (`TestRun.appBuilds`), as they were at that moment.
ALTER TABLE test_runs ADD COLUMN app_builds_json TEXT;
