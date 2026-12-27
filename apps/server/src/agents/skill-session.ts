/**
 * K-351: a stored browser session for skill mode (`STUDIO_SKILL_STORAGE_STATE=1`, default OFF).
 *
 * The owner's case: an admin panel behind SSO with a one-time code. One run logs in (the code is
 * given once); the browser's storage state (cookies, local storage) is kept in ONE file per
 * environment, and the next runs against that environment start already logged in.
 *
 * - **Read:** the run's Playwright MCP server starts with `--storage-state <file>` (an empty state
 *   when nothing is stored yet, so a restart inside the run returns with what it saved). An expired session is not an error: the site sends the browser to its login page
 *   and the run logs in as it would have.
 * - **Write:** by a `--init-page` script that runs INSIDE the browser server's process and saves
 *   the context's storage state to the same file a moment after network activity (atomic rename).
 *   No tool is involved: the values never pass through the model, a tool result, a log or the
 *   run's evidence. (Playwright MCP's own `browser_storage_state` tool needs the `storage`
 *   capability, which also gives the model the cookie-reading tools; it stays off.)
 * - **Where:** `<dataDir>/skill-sessions/s<16 hex>.json`, directory 0700, file 0600, outside the
 *   repository and outside every run's workspace. The name is a hash of the environment's origin,
 *   so the directory says nothing about which site a file belongs to.
 * - **Limit, stated:** the file holds cookies in clear text (Playwright reads a plain file). It is
 *   as readable as the account's other files: a skill-mode run executes commands as the same
 *   user. Hence default off, per environment, and a delete path (`remove`).
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

/** The environment variable the init-page script reads its target file from. */
export const SESSION_FILE_ENV = 'STUDIO_SKILL_SESSION_FILE';
const FILE = /^s[0-9a-f]{16}\.json$/;
const EMPTY_STATE = '{"cookies":[],"origins":[]}';
/** A storage state larger than this is not loaded (a broken or foreign file). */
const MAX_BYTES = 8 * 1024 * 1024;

/** What a run's browser server is started with. */
export interface SkillSessionPlan {
  /** The environment's file: read at start when `load`, written while the browser works. */
  file: string;
  /** A stored session exists (the file holds cookies or local storage), for the run's prompt. */
  load: boolean;
  /** The `--init-page` script that saves the state. */
  initPage: string;
}

export interface StoredSession {
  key: string;
  updatedAt: string;
  cookies: number;
  origins: number;
}

/** `s` + the first 16 hex digits of sha256 of the lower-cased origin; null for a non-http address. */
export function sessionKey(baseUrl: string): string | null {
  let origin: string;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    origin = url.origin.toLowerCase();
  } catch {
    return null;
  }
  return `s${createHash('sha256').update(origin).digest('hex').slice(0, 16)}`;
}

/**
 * The key of the shared session: used when a run's environment is not known as its browser starts
 * (the request names none, or several). Not an origin's hash, so no environment can have it.
 */
export const SHARED_SESSION_KEY = `s${createHash('sha256').update('studio:shared-session').digest('hex').slice(0, 16)}`;

/** Counts of a storage state text, or null when it is not one. Never returns a value. */
export function sessionCounts(text: string): { cookies: number; origins: number } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { cookies, origins } = parsed as { cookies?: unknown; origins?: unknown };
  if (!Array.isArray(cookies)) return null;
  if (origins !== undefined && !Array.isArray(origins)) return null;
  return { cookies: cookies.length, origins: Array.isArray(origins) ? origins.length : 0 };
}

/**
 * The init-page script (CommonJS; Playwright MCP `require`s it and calls its default export with
 * the page of every new tab). It writes nothing but the state file and prints nothing.
 */
export const SESSION_INIT_PAGE = `'use strict';
// JARQA Studio (K-351): saves the browser context's storage state for the next run.
const fs = require('node:fs');
const target = process.env.${SESSION_FILE_ENV};
const seen = new WeakSet();
module.exports.default = async ({ page }) => {
  if (!target) return;
  const context = page.context();
  if (seen.has(context)) return;
  seen.add(context);
  let timer = null;
  let first = 0;
  let busy = false;
  let again = false;
  const save = async () => {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      const state = await context.storageState();
      const cookies = state && Array.isArray(state.cookies) ? state.cookies.length : 0;
      const origins = state && Array.isArray(state.origins) ? state.origins.length : 0;
      // Nothing to keep (a fresh, logged-out browser) never replaces a stored session.
      if (cookies + origins > 0) {
        const tmp = target + '.' + process.pid + '.tmp';
        fs.rmSync(tmp, { force: true });
        fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
        fs.renameSync(tmp, target);
      }
    } catch {
      // The context is closing or the file cannot be written: the earlier state stays.
    } finally {
      busy = false;
      if (again) {
        again = false;
        schedule();
      }
    }
  };
  // A second after the last response, at most five seconds after the first one.
  function schedule() {
    const now = Date.now();
    if (timer === null) first = now;
    else clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = null;
        void save();
      },
      Math.max(0, Math.min(1000, first + 5000 - now)),
    );
    if (typeof timer.unref === 'function') timer.unref();
  }
  context.on('response', schedule);
  context.on('page', (opened) => opened.on('close', () => void save()));
  page.on('close', () => void save());
};
`;

export class SkillSessions {
  readonly #dir: string;

  /** `dir`: `<dataDir>/skill-sessions`. Created (0700) on first use. */
  constructor(dir: string) {
    this.#dir = dir;
  }

  /** The directory of the stored sessions: a skill-mode run may never read it (K-331 guard). */
  get dir(): string {
    return this.#dir;
  }

  #ensure(): void {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    chmodSync(this.#dir, 0o700);
  }

  #initPage(): string {
    this.#ensure();
    const file = path.join(this.#dir, 'save-session.cjs');
    const current = ((): string | null => {
      try {
        return readFileSync(file, 'utf8');
      } catch {
        return null;
      }
    })();
    if (current !== SESSION_INIT_PAGE) writeFileSync(file, SESSION_INIT_PAGE, { mode: 0o600 });
    chmodSync(file, 0o600);
    return file;
  }

  /** The stored state of a file when it is usable: a regular file of this user's, 0600, valid. */
  #read(file: string): { cookies: number; origins: number; updatedAt: string } | null {
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BYTES) return null;
      // Never load a file others can read or write: tighten it, and if that fails, leave it.
      if ((stat.mode & 0o077) !== 0) chmodSync(file, 0o600);
      const counts = sessionCounts(readFileSync(file, 'utf8'));
      return counts === null ? null : { ...counts, updatedAt: stat.mtime.toISOString() };
    } catch {
      return null;
    }
  }

  /**
   * The plan for a run against this environment; null for an address that is not http(s). A file
   * that is not a storage state (cut short, hand-edited) is removed and the run starts logged out.
   */
  forEnvironment(baseUrl: string): SkillSessionPlan | null {
    const key = sessionKey(baseUrl);
    if (key === null) return null;
    const plan = this.#plan(key);
    if (plan.load) return plan;
    // Nothing stored for this environment yet: start from the shared session when there is one
    // (a company login made in a run whose environment was not known is not asked for again).
    const shared = path.join(this.#dir, `${SHARED_SESSION_KEY}.json`);
    const state = existsSync(shared) ? this.#read(shared) : null;
    if (state === null || state.cookies + state.origins === 0) return plan;
    try {
      copyFileSync(shared, plan.file);
      chmodSync(plan.file, 0o600);
      return { ...plan, load: true };
    } catch {
      return plan;
    }
  }

  /** The plan for a run whose environment is not known as its browser starts. */
  shared(): SkillSessionPlan {
    return this.#plan(SHARED_SESSION_KEY);
  }

  #plan(key: string): SkillSessionPlan {
    const initPage = this.#initPage();
    const file = path.join(this.#dir, `${key}.json`);
    const stored = existsSync(file) ? this.#read(file) : null;
    // The server always starts with `--storage-state <file>`, so a restart inside the run (#509,
    // after `run.start`) comes back with what the run has saved so far: no file = an empty state.
    if (stored === null) {
      rmSync(file, { force: true });
      writeFileSync(file, EMPTY_STATE, { mode: 0o600 });
    }
    return { file, load: stored !== null && stored.cookies + stored.origins > 0, initPage };
  }

  /** Every stored session, counts only, newest first. */
  list(): StoredSession[] {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return [];
    }
    const out: StoredSession[] = [];
    for (const name of names) {
      if (!FILE.test(name)) continue;
      const stored = this.#read(path.join(this.#dir, name));
      // An empty state (written for a run that has not logged in yet) is not a session.
      if (stored !== null && stored.cookies + stored.origins > 0)
        out.push({ key: name.slice(0, -'.json'.length), ...stored });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Deletes one session (by key) or all of them, with any half-written temporary file. */
  remove(key?: string): number {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return 0;
    }
    let deleted = 0;
    for (const name of names) {
      const stored = FILE.test(name);
      const temporary = /^s[0-9a-f]{16}\.json\.\d+\.tmp$/.test(name);
      if (!stored && !temporary) continue;
      if (key !== undefined && !name.startsWith(`${key}.json`)) continue;
      const full = path.join(this.#dir, name);
      const kept = stored ? this.#read(full) : null;
      rmSync(full, { force: true });
      if (kept !== null && kept.cookies + kept.origins > 0) deleted += 1;
    }
    return deleted;
  }
}
