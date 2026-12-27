import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

/**
 * One Studio process per data directory (K-129). The lock is a file created exclusively
 * (`wx`) that names its owner's pid. A second process on the same directory stops with
 * `InstanceLockError` BEFORE it opens the database: no recovery, no event, no write.
 *
 * A lock whose pid is no longer alive (crash, `kill -9`) is stale and taken over. Inside one
 * process the module knows which locks it holds, so a lock file carrying this very pid that is
 * not held here (a copied data directory, an app of this process that was never closed) is
 * stale as well.
 */
export const LOCK_FILE_NAME = 'studio.lock';

export class InstanceLockError extends Error {
  override readonly name = 'InstanceLockError';
  readonly pid: number | null;
  readonly file: string;

  constructor(file: string, pid: number | null) {
    super(
      pid !== null
        ? `Bu veri dizinini başka bir JARQA Studio süreci (pid ${pid}) kullanıyor: ${path.dirname(file)}. ` +
            'Önce o süreci durdurun ya da başka bir STUDIO_DATA_DIR verin.'
        : `Veri dizininin kilidi alınamadı: ${file}. Başka bir JARQA Studio süreci açılıyor olabilir.`,
    );
    this.pid = pid;
    this.file = file;
  }
}

export interface InstanceLock {
  readonly file: string;
  /** Removes the lock file if it is still ours. Idempotent. */
  release(): void;
}

/** Lock files held by this process, with the token written into each. */
const held = new Map<string, string>();

interface LockContent {
  pid: number;
  token: string;
}

function readLock(file: string): LockContent | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'pid' in raw &&
      typeof raw.pid === 'number' &&
      Number.isInteger(raw.pid) &&
      raw.pid > 0 &&
      'token' in raw &&
      typeof raw.token === 'string'
    )
      return { pid: raw.pid, token: raw.token };
  } catch {
    // Unreadable or half written: judged below.
  }
  return null;
}

/** `kill(pid, 0)` checks existence without sending a signal; EPERM means alive, not ours. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isLive(file: string, content: LockContent): boolean {
  if (content.pid === process.pid) return held.get(file) === content.token;
  return isPidAlive(content.pid);
}

/** An unreadable lock file younger than this is being written by a starting process. */
const FRESH_LOCK_MS = 5000;

/** Modification time in ms; 0 when the file is gone (then it is not fresh either). */
function fileAge(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function tryCreate(file: string, token: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }));
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Takes the data directory's lock or throws `InstanceLockError`. The directory must exist. */
export function acquireInstanceLock(dataDir: string): InstanceLock {
  const file = path.join(dataDir, LOCK_FILE_NAME);
  const token = randomUUID();
  // Two attempts: the second after a stale lock was removed. Losing that race to another
  // starting process is reported like any live lock.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (tryCreate(file, token)) {
      held.set(file, token);
      const onExit = (): void => release();
      const release = (): void => {
        process.off('exit', onExit);
        if (held.get(file) !== token) return;
        held.delete(file);
        // Only our own file: a lock taken over after we were judged dead is someone else's.
        if (readLock(file)?.token === token) unlinkSync(file);
      };
      // A forced `process.exit` skips app.close(); the file goes anyway.
      process.on('exit', onExit);
      return { file, release };
    }
    const content = readLock(file);
    if (content === null) {
      // A lock being written right now reads as garbage for a moment: a fresh unreadable file
      // belongs to a process that is starting; an old one is debris.
      if (Date.now() - fileAge(file) < FRESH_LOCK_MS) throw new InstanceLockError(file, null);
    } else if (isLive(file, content)) throw new InstanceLockError(file, content.pid);
    try {
      unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  throw new InstanceLockError(file, readLock(file)?.pid ?? null);
}
