-- K-390: the devices a run drove, one per platform, as a JSON array on the run
-- ([{platform, name, osVersion, kind}]). NULL: no device (every row from before this migration,
-- and every run without a device). Migrations run inside a transaction: no PRAGMA, BEGIN, COMMIT
-- or VACUUM.

ALTER TABLE test_runs ADD COLUMN devices_json TEXT;
