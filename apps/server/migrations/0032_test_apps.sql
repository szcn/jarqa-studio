-- K-391: test apps. A test build of the mobile app, uploaded once and installed on a person's
-- device by the device bridge. The list is the installation's (shared by everybody). The file
-- itself is `<dataDir>/test-apps/<id>.bin`; `file_name` is for display only. `uploaded_by` is the
-- user's id and `uploaded_by_name` the display name at upload time; both NULL where nobody is
-- signed in (a local installation). Migrations run inside a transaction: no PRAGMA, BEGIN,
-- COMMIT or VACUUM.

CREATE TABLE test_apps (
  id               TEXT PRIMARY KEY,
  platform         TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  file_name        TEXT NOT NULL,
  name             TEXT NOT NULL,
  package          TEXT NOT NULL,
  version          TEXT NOT NULL,
  build            TEXT NOT NULL,
  size_bytes       INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256           TEXT NOT NULL,
  uploaded_by      TEXT,
  uploaded_by_name TEXT,
  uploaded_at      TEXT NOT NULL
);

CREATE INDEX test_apps_package ON test_apps (platform, package, uploaded_at);
