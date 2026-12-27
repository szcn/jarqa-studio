/**
 * Jira credentials live ONLY in the OS keychain (K-028's mechanism: `providers/keychain.ts`).
 * One entry per value: `jira-<connectionId>-token` and, for Cloud, `jira-<connectionId>-email`.
 * Values are base64url-encoded on the way in (the keychain command reads them over stdin and
 * accepts only `[A-Za-z0-9_-]`), so any printable token is storable. Nothing here logs.
 */
import { MacKeychainStore } from '../providers/keychain.ts';
import type { JiraAuth } from './client.ts';

/** A small secret store keyed by account name. Tests inject an in-memory one. */
export interface JiraSecretStore {
  readonly available: boolean;
  get(account: string): Promise<string | null>;
  /**
   * Whether an entry exists, without reading its value (the keychain reads attributes only).
   * Optional: without it, presence is `get(account) !== null` (the value stays in this module).
   */
  has?(account: string): Promise<boolean>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

const PREFIX = 'jarqa-studio-v1-';
const SERVICE = 'jarqa-studio';

/** One keychain entry: what `KeychainJiraSecrets` needs from `MacKeychainStore` (tests fake it). */
export interface RawKeychainEntry {
  readonly available: boolean;
  get(): Promise<string | null>;
  has(): Promise<boolean>;
  set(secret: string): Promise<void>;
  delete(): Promise<void>;
}

/**
 * Longest stored string per keychain entry (`API_KEY_PATTERN` allows 500). #496: a longer
 * encoded value (the environment vault's name index past ~16 names, or a value near the
 * contract's 500 characters) is split over `<account>.p1`, `<account>.p2`, … entries; the first
 * entry says how many with the `v2-<n>-` header. Single-entry values keep the v1 form.
 */
const CHUNK = 480;
const PREFIX_V2 = 'jarqa-studio-v2-';
const MAX_PARTS = 16;
const part = (account: string, index: number): string => `${account}.p${index}`;

export class KeychainJiraSecrets implements JiraSecretStore {
  readonly #entry: (account: string) => RawKeychainEntry;
  readonly available: boolean;

  constructor(
    entry: (account: string) => RawKeychainEntry = (a) => new MacKeychainStore(SERVICE, a),
  ) {
    this.#entry = entry;
    this.available = entry('jira-probe').available;
  }

  async get(account: string): Promise<string | null> {
    const raw = await this.#entry(account).get();
    if (raw === null) return null;
    let encoded: string;
    if (raw.startsWith(PREFIX)) encoded = raw.slice(PREFIX.length);
    else {
      const header = /^jarqa-studio-v2-(\d+)-/.exec(raw);
      if (!header) return null;
      const count = Number(header[1]);
      if (count < 2 || count > MAX_PARTS) return null;
      encoded = raw.slice(header[0].length);
      for (let i = 1; i < count; i += 1) {
        const piece = await this.#entry(part(account, i)).get();
        if (piece === null) return null;
        encoded += piece;
      }
    }
    try {
      return Buffer.from(encoded, 'base64url').toString('utf8');
    } catch {
      return null;
    }
  }

  has(account: string): Promise<boolean> {
    return this.#entry(account).has();
  }

  async set(account: string, value: string): Promise<void> {
    const encoded = Buffer.from(value, 'utf8').toString('base64url');
    if (PREFIX.length + encoded.length <= CHUNK) {
      await this.#entry(account).set(`${PREFIX}${encoded}`);
      await this.#deleteParts(account, 1);
      return;
    }
    // Even slices (each well over the pattern's 20-character minimum); the first entry also
    // carries the header, so the slice leaves room for the longest one.
    const room = CHUNK - (PREFIX_V2.length + 3);
    const count = Math.ceil(encoded.length / room);
    const size = Math.ceil(encoded.length / count);
    const pieces: string[] = [];
    for (let k = 0; k < encoded.length; k += size) pieces.push(encoded.slice(k, k + size));
    if (pieces.length > MAX_PARTS) throw new Error('secret too long for the keychain');
    for (let i = 1; i < pieces.length; i += 1) await this.#entry(part(account, i)).set(pieces[i]!);
    await this.#entry(account).set(`${PREFIX_V2}${pieces.length}-${pieces[0]}`);
    await this.#deleteParts(account, pieces.length);
  }

  async delete(account: string): Promise<void> {
    await this.#entry(account).delete();
    await this.#deleteParts(account, 1);
  }

  /** Removes `<account>.p<from>` and later parts (a shorter rewrite leaves none behind). */
  async #deleteParts(account: string, from: number): Promise<void> {
    for (let i = from; i < MAX_PARTS; i += 1) {
      const entry = this.#entry(part(account, i));
      if (!(await entry.has())) return;
      await entry.delete();
    }
  }
}

const tokenAccount = (connectionId: string): string => `jira-${connectionId}-token`;
const emailAccount = (connectionId: string): string => `jira-${connectionId}-email`;

/**
 * Credential access for one process: reads are cached in memory (the keychain call spawns a
 * process), writes and deletes go through and drop the cache.
 */
export class JiraCredentials {
  readonly #store: JiraSecretStore;
  readonly #cache = new Map<string, JiraAuth | null>();
  readonly #checks = new Map<string, Promise<boolean>>();

  constructor(store: JiraSecretStore) {
    this.#store = store;
  }

  get available(): boolean {
    return this.#store.available;
  }

  async save(connectionId: string, auth: JiraAuth): Promise<void> {
    this.#cache.delete(connectionId);
    await this.#store.set(tokenAccount(connectionId), auth.token);
    if (auth.kind === 'basic') await this.#store.set(emailAccount(connectionId), auth.email);
    else await this.#store.delete(emailAccount(connectionId));
  }

  async load(connectionId: string, kind: JiraAuth['kind']): Promise<JiraAuth | null> {
    if (this.#cache.has(connectionId)) return this.#cache.get(connectionId) ?? null;
    const token = await this.#store.get(tokenAccount(connectionId));
    let auth: JiraAuth | null = null;
    if (token !== null) {
      if (kind === 'bearer') auth = { kind: 'bearer', token };
      else {
        const email = await this.#store.get(emailAccount(connectionId));
        auth = email !== null ? { kind: 'basic', email, token } : null;
      }
    }
    this.#cache.set(connectionId, auth);
    return auth;
  }

  /**
   * Whether the store holds the connection's credential NOW (token, and e-mail for Basic),
   * checked against the store itself (it can lose an entry outside Studio: the user removes it
   * in Keychain Access). Reads no secret into memory when the store has `has`. A credential that
   * is gone also leaves the read cache, so nothing can be sent with a remembered token.
   * Concurrent checks of one connection share one lookup.
   */
  present(connectionId: string, kind: JiraAuth['kind']): Promise<boolean> {
    const key = `${connectionId}:${kind}`;
    const running = this.#checks.get(key);
    if (running) return running;
    const check = (async () => {
      const exists = async (account: string): Promise<boolean> =>
        this.#store.has ? this.#store.has(account) : (await this.#store.get(account)) !== null;
      const found =
        (await exists(tokenAccount(connectionId))) &&
        (kind === 'bearer' || (await exists(emailAccount(connectionId))));
      // A cached answer that disagrees with the store is dropped (either way).
      if (this.#cache.has(connectionId) && (this.#cache.get(connectionId) !== null) !== found)
        this.#cache.delete(connectionId);
      return found;
    })().finally(() => this.#checks.delete(key));
    this.#checks.set(key, check);
    return check;
  }

  /**
   * The stored account e-mail of a Basic (Cloud) credential, or null. Used only to keep it when
   * the user replaces the token without typing the e-mail again (#150); never sent to the page.
   */
  async storedEmail(connectionId: string): Promise<string | null> {
    return this.#store.get(emailAccount(connectionId));
  }

  async remove(connectionId: string): Promise<void> {
    this.#cache.delete(connectionId);
    await this.#store.delete(tokenAccount(connectionId));
    await this.#store.delete(emailAccount(connectionId));
  }
}
