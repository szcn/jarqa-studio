/**
 * K-375: an administrator's key for the narrow doors outside the sign-in (`/api/admin/vault`
 * writes a vault; K-398 `/api/admin/read` reads test runs) and, K-436, for an external system that
 * starts tests for people through the MCP server (K-456: the development agent's key also reads and
 * answers fix requests). A person of `STUDIO_ADMINS` issues it on the web; it is returned once, at
 * issue, and exists nowhere else: this file keeps its DIGEST, whose it is, what it may do (one
 * scope), until when, and the last things done with it (names only, never a value). A key always
 * has an end.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AdminKeyScope } from '@studio/contracts';
import type { AdminKey, AdminKeyAction, AdminKeyVaultAction } from '@studio/contracts';
import { AppError, ConflictError } from '../errors.ts';

export const ADMIN_KEY_PREFIX = 'jsa_';
/** Most keys one person holds at a time. */
export const ADMIN_KEYS_MAX = 3;
const RECENT_MAX = 20;
const DAY_MS = 86_400_000;
/** How long an ended key (revoked or past its date) and its trail are kept. */
const KEEP_ENDED_MS = 90 * DAY_MS;
/** A reading key asks many times for one run: its use is noted at most this often. */
const READ_NOTE_MS = 60_000;

interface Entry {
  id: string;
  user: string;
  sha256: string;
  scope: AdminKeyScope;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  /** Set when its owner revoked it: the entry stays, with what the key did, and never works. */
  revokedAt: string | null;
  recent: AdminKeyAction[];
}

const isEntry = (value: unknown): value is Entry => {
  const entry = value as Partial<Entry> | null;
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.id === 'string' &&
    typeof entry.user === 'string' &&
    typeof entry.sha256 === 'string' &&
    AdminKeyScope.safeParse(entry.scope).success &&
    typeof entry.createdAt === 'string' &&
    typeof entry.expiresAt === 'string'
  );
};

const digest = (key: string): Buffer => createHash('sha256').update(key).digest();

export class AdminKeys {
  readonly #file: string;
  readonly #now: () => Date;

  constructor(options: { file: string; now?: () => Date }) {
    this.#file = options.file;
    this.#now = options.now ?? (() => new Date());
  }

  /** Null: the file is there and is not a list (it is never overwritten). */
  #read(): Entry[] | null {
    if (!existsSync(this.#file)) return [];
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      return null;
    }
    if (!Array.isArray(data)) return null;
    return data.filter(isEntry).map((entry) => ({
      ...entry,
      lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null,
      revokedAt: typeof entry.revokedAt === 'string' ? entry.revokedAt : null,
      recent: Array.isArray(entry.recent) ? entry.recent : [],
    }));
  }

  #readForChange(): Entry[] {
    const entries = this.#read();
    if (entries === null)
      throw new AppError(
        'conflict',
        409,
        'Yönetici anahtarı dosyası okunamıyor; kurulum sahibi dosyayı düzeltmeli.',
      );
    return entries;
  }

  #write(entries: Entry[]): void {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = this.#file + '.' + String(process.pid) + '.tmp';
    writeFileSync(temporary, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.#file);
  }

  #live(entry: Entry): boolean {
    return entry.revokedAt === null && Date.parse(entry.expiresAt) > this.#now().getTime();
  }

  /** An ended key stays for a while: what it did must outlive it (a leak is looked into later). */
  #kept(entry: Entry): boolean {
    const ended = Math.min(
      Date.parse(entry.expiresAt),
      entry.revokedAt === null ? Infinity : Date.parse(entry.revokedAt),
    );
    return this.#now().getTime() - ended < KEEP_ENDED_MS;
  }

  /** This person's keys, working and recently ended, newest first. Never the key. */
  list(identity: string): AdminKey[] {
    return (this.#read() ?? [])
      .filter((entry) => entry.user === identity && this.#kept(entry))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 10)
      .map(({ id, scope, createdAt, expiresAt, lastUsedAt, revokedAt, recent }) => ({
        id,
        scope,
        createdAt,
        expiresAt,
        lastUsedAt,
        revokedAt,
        active: revokedAt === null && Date.parse(expiresAt) > this.#now().getTime(),
        recent,
      }));
  }

  issue(identity: string, scope: AdminKeyScope, days: number): AdminKey & { key: string } {
    // Long-ended keys are dropped whenever a key is issued.
    const entries = this.#readForChange().filter((entry) => this.#kept(entry));
    if (
      entries.filter((entry) => entry.user === identity && this.#live(entry)).length >=
      ADMIN_KEYS_MAX
    )
      throw new ConflictError(
        'En çok ' + String(ADMIN_KEYS_MAX) + ' yönetici anahtarın olabilir; önce birini iptal et.',
      );
    const key = ADMIN_KEY_PREFIX + randomBytes(32).toString('base64url');
    const now = this.#now();
    const entry: Entry = {
      id: randomBytes(6).toString('hex'),
      user: identity,
      sha256: digest(key).toString('hex'),
      scope,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + days * DAY_MS).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      recent: [],
    };
    this.#write([...entries, entry]);
    const { user: _user, sha256: _sha256, ...shown } = entry;
    return { ...shown, active: true, key };
  }

  /** The key stops working at once; its entry and trail stay. False: no such working key. */
  revoke(identity: string, id: string): boolean {
    const entries = this.#readForChange();
    const entry = entries.find(
      (candidate) => candidate.user === identity && candidate.id === id && this.#live(candidate),
    );
    if (!entry) return false;
    entry.revokedAt = this.#now().toISOString();
    this.#write(entries);
    return true;
  }

  /** Whose key this is and what it may do; null for anything that is not a working key. */
  verify(key: string): { id: string; identity: string; scope: AdminKeyScope } | null {
    if (!key.startsWith(ADMIN_KEY_PREFIX) || key.length > 200) return null;
    const given = digest(key);
    let found: Entry | null = null;
    // Every entry is compared, each in constant time.
    for (const entry of this.#read() ?? []) {
      const kept = Buffer.from(entry.sha256, 'hex');
      if (kept.length === given.length && timingSafeEqual(kept, given)) found = entry;
    }
    if (found === null || !this.#live(found)) return null;
    return { id: found.id, identity: found.user, scope: found.scope };
  }

  /**
   * K-456: does the key of this id still open a door that takes the keys of `admins`? While the
   * keys cannot be read it is taken to: what a key holds is not given to another by mistake.
   */
  works(id: string, admins: ReadonlySet<string>): boolean {
    const entries = this.#read();
    return (
      entries === null ||
      entries.some((entry) => entry.id === id && this.#live(entry) && admins.has(entry.user))
    );
  }

  /** Notes a use of the key; `action`: what it changed (a name, never a value). */
  record(id: string, action?: Omit<AdminKeyVaultAction, 'at'>): void {
    const entries = this.#read();
    const entry = entries?.find((candidate) => candidate.id === id && this.#live(candidate));
    if (!entries || !entry) return;
    const at = this.#now().toISOString();
    entry.lastUsedAt = at;
    if (action) entry.recent = [{ at, ...action }, ...entry.recent].slice(0, RECENT_MAX);
    this.#write(entries);
  }

  /** K-436: notes for whom an external system acted: one line per person, with the last time. */
  recordPerson(id: string, name: string): void {
    const entries = this.#read();
    const entry = entries?.find((candidate) => candidate.id === id && this.#live(candidate));
    if (!entries || !entry) return;
    const now = this.#now();
    const ofPerson = (action: AdminKeyAction): boolean =>
      action.action === 'act' && action.name === name;
    const noted = entry.recent.find(ofPerson)?.at ?? null;
    if (noted !== null && now.getTime() - Date.parse(noted) < READ_NOTE_MS) return;
    const at = now.toISOString();
    entry.lastUsedAt = at;
    entry.recent = [
      { at, action: 'act' as const, name },
      ...entry.recent.filter((action) => !ofPerson(action)),
    ].slice(0, RECENT_MAX);
    this.#write(entries);
  }

  /** K-398: notes what a reading key looked at: one line per run, with the last time. */
  recordRead(id: string, run?: { runId: string; name: string }): void {
    const entries = this.#read();
    const entry = entries?.find((candidate) => candidate.id === id && this.#live(candidate));
    if (!entries || !entry) return;
    const now = this.#now();
    const ofRun = (action: AdminKeyAction): boolean =>
      run !== undefined && action.action === 'read' && action.runId === run.runId;
    const noted = run === undefined ? entry.lastUsedAt : (entry.recent.find(ofRun)?.at ?? null);
    if (noted !== null && now.getTime() - Date.parse(noted) < READ_NOTE_MS) return;
    const at = now.toISOString();
    entry.lastUsedAt = at;
    if (run)
      entry.recent = [
        { at, action: 'read' as const, runId: run.runId, name: run.name.slice(0, 200) },
        ...entry.recent.filter((action) => !ofRun(action)),
      ].slice(0, RECENT_MAX);
    this.#write(entries);
  }
}
