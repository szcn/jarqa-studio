/**
 * K-333, the owner's rule "aynı hesapta iki işlem aynı anda yapılmaz": the lock of one account
 * (its definition, test host and user name). It must hold across Studio processes - two Studio
 * servers of the same user (other data directories) may acquire on the same test site - so it
 * is a lock FILE created exclusively (`O_EXCL`) in one directory per machine user, not a
 * SQLite row of one data directory. The file name is a digest (never the user name); the file
 * holds only the owner's pid and start time. A lock whose process is gone, or that is older than
 * the longest possible operation, is stale and taken over.
 */
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Longer than any acquisition (two queries and four requests with their timeouts). */
export const LOCK_STALE_MS = 10 * 60_000;

export const defaultLockDir = (): string => path.join(tmpdir(), 'jarqa-studio-account-locks');

/** The digest that names an account (case-insensitive user name), for locks and records. */
export function accountKey(definitionId: string, host: string, username: string): string {
  return createHash('sha256')
    .update(`${definitionId}\n${host.toLowerCase()}\n${username.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 32);
}

export interface AccountLock {
  /** Releases the lock (once; later calls do nothing). */
  release(): void;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stale(file: string, now: number): boolean {
  try {
    const held = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; at?: unknown };
    const pid = typeof held.pid === 'number' ? held.pid : 0;
    const at = typeof held.at === 'number' ? held.at : 0;
    return pid <= 0 || !alive(pid) || now - at > LOCK_STALE_MS;
  } catch {
    // Unreadable (being written right now, or broken): only an old one is taken over.
    return false;
  }
}

export class AccountLocks {
  readonly #dir: string;

  constructor(dir: string = defaultLockDir()) {
    this.#dir = dir;
  }

  /** The lock of `key`, or null when another operation holds it. */
  tryAcquire(key: string, now: () => number = Date.now): AccountLock | null {
    if (!/^[0-9a-f]{16,64}$/.test(key)) throw new Error('invalid account key');
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.#dir, `${key}.lock`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let fd: number;
      try {
        fd = openSync(file, 'wx', 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (attempt === 0 && stale(file, now())) {
          rmSync(file, { force: true });
          continue;
        }
        return null;
      }
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: now() }));
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          rmSync(file, { force: true });
        },
      };
    }
    return null;
  }
}
