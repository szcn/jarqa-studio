import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** apps/server */
export const SERVER_ROOT = path.resolve(here, '..');
/** Repository root; relative config paths resolve against this, never against cwd. */
export const REPO_ROOT = path.resolve(SERVER_ROOT, '..', '..');
export const MIGRATIONS_DIR = path.join(SERVER_ROOT, 'migrations');

function readVersion(): string {
  const raw: unknown = JSON.parse(readFileSync(path.join(SERVER_ROOT, 'package.json'), 'utf8'));
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'version' in raw &&
    typeof raw.version === 'string'
  ) {
    return raw.version;
  }
  return '0.0.0';
}

export const SERVER_VERSION = readVersion();

/**
 * Data at rest (database, logs) is readable by the owning user only. Modes are enforced on
 * every start, also for directories and files that already exist. No-op on Windows, where
 * POSIX modes do not apply.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

export function restrictFile(file: string): void {
  if (process.platform !== 'win32') chmodSync(file, 0o600);
}
