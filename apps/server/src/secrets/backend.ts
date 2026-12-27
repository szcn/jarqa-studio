/**
 * K-342 (FAZ 10): where Studio keeps secret values. Locally that is the macOS login keychain
 * (K-028); in a container there is none, so `STUDIO_SECRET_STORE=file` keeps them in one file
 * under the data directory, each value sealed with AES-256-GCM under a key that only arrives in
 * the environment (`STUDIO_SECRET_KEY`, a cluster secret) and is never written anywhere.
 *
 * Both give the same per-account entry (`RawKeychainEntry`), so everything above it (Jira,
 * environment vaults, MCP connections, the knowledge API key, Claude account tokens) is unchanged.
 * Nothing here logs a value.
 */
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RawKeychainEntry } from '../jira/credentials.ts';
import { MacKeychainStore } from '../providers/keychain.ts';

export type SecretStoreKind = 'keychain' | 'file';

export interface SecretBackend {
  readonly kind: SecretStoreKind;
  readonly available: boolean;
  /** The entry of one account name (`[A-Za-z0-9._-]+`). */
  entry(account: string): RawKeychainEntry;
}

const SERVICE = 'jarqa-studio';

export function keychainBackend(): SecretBackend {
  return {
    kind: 'keychain',
    available: new MacKeychainStore(SERVICE, 'probe').available,
    entry: (account) => new MacKeychainStore(SERVICE, account),
  };
}

export class SecretKeyError extends Error {
  override name = 'SecretKeyError';
}

/**
 * The 32-byte key from `STUDIO_SECRET_KEY` (64 hex characters, or base64 / base64url of 32
 * bytes). The variable is removed from `env` once read, so no child process inherits it.
 */
export function takeSecretKey(env: NodeJS.ProcessEnv): Buffer {
  const raw = env.STUDIO_SECRET_KEY?.trim();
  delete env.STUDIO_SECRET_KEY;
  if (raw === undefined || raw === '')
    throw new SecretKeyError(
      'STUDIO_SECRET_STORE=file needs STUDIO_SECRET_KEY: 32 random bytes as 64 hex characters ' +
        'or base64 (for example `openssl rand -hex 32`), given as a cluster secret.',
    );
  const key = /^[0-9a-fA-F]{64}$/.test(raw)
    ? Buffer.from(raw, 'hex')
    : /^[A-Za-z0-9+/_-]{43}=?$/.test(raw)
      ? Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
      : null;
  if (key === null || key.length !== 32)
    throw new SecretKeyError(
      'STUDIO_SECRET_KEY must be exactly 32 bytes (64 hex characters or base64).',
    );
  return key;
}

const ACCOUNT = /^[A-Za-z0-9._-]{1,200}$/;
const CHECK_ACCOUNT = '.key-check';
const CHECK_VALUE = 'jarqa-studio-secret-store';

interface FileShape {
  version: 1;
  entries: Record<string, string>;
}

/**
 * One JSON file: `{ version, entries: { <account>: "<iv>.<tag>.<ciphertext>" } }` (base64url).
 * The account name is authenticated with the value, so an entry cannot be moved under another
 * name. Writes replace the file atomically; the file and its directory are owner-only.
 */
export class EncryptedFileBackend implements SecretBackend {
  readonly kind = 'file';
  readonly available = true;
  readonly #file: string;
  readonly #key: Buffer;
  #entries: Map<string, string>;

  constructor(options: { file: string; key: Buffer }) {
    if (options.key.length !== 32) throw new SecretKeyError('secret key must be 32 bytes');
    this.#file = options.file;
    this.#key = options.key;
    this.#entries = this.#read();
    const check = this.#entries.get(CHECK_ACCOUNT);
    if (check === undefined) {
      if (this.#entries.size > 0)
        throw new SecretKeyError(`Secret store ${this.#file} has no key check entry; not trusted.`);
      this.#entries.set(CHECK_ACCOUNT, this.#seal(CHECK_ACCOUNT, CHECK_VALUE));
      this.#write();
    } else {
      const opened = this.#open(CHECK_ACCOUNT, check);
      if (
        opened === null ||
        !timingSafeEqual(Buffer.from(opened), Buffer.from(CHECK_VALUE.padEnd(opened.length)))
      )
        throw new SecretKeyError(
          `STUDIO_SECRET_KEY does not open the secret store at ${this.#file}: the key changed. ` +
            'Start with the original key, or remove the file and enter the secrets again.',
        );
    }
  }

  #read(): Map<string, string> {
    if (!existsSync(this.#file)) return new Map();
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      throw new SecretKeyError(`Secret store ${this.#file} is not readable JSON.`);
    }
    const entries = (parsed as Partial<FileShape> | null)?.entries;
    if (typeof entries !== 'object' || entries === null)
      throw new SecretKeyError(`Secret store ${this.#file} has an unexpected shape.`);
    return new Map(
      Object.entries(entries).filter(
        (pair): pair is [string, string] => typeof pair[1] === 'string',
      ),
    );
  }

  #write(): void {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const body: FileShape = { version: 1, entries: Object.fromEntries(this.#entries) };
    const temporary = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(body), { mode: 0o600 });
    renameSync(temporary, this.#file);
  }

  #seal(account: string, value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(Buffer.from(account, 'utf8'));
    const sealed = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), sealed].map((b) => b.toString('base64url')).join('.');
  }

  #open(account: string, stored: string): string | null {
    const parts = stored.split('.');
    if (parts.length !== 3) return null;
    try {
      const [iv, tag, sealed] = parts.map((p) => Buffer.from(p, 'base64url'));
      const decipher = createDecipheriv('aes-256-gcm', this.#key, iv!);
      decipher.setAAD(Buffer.from(account, 'utf8'));
      decipher.setAuthTag(tag!);
      return Buffer.concat([decipher.update(sealed!), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  entry(account: string): RawKeychainEntry {
    if (!ACCOUNT.test(account) || account === CHECK_ACCOUNT)
      throw new Error('invalid secret account name');
    return {
      available: true,
      get: async () => {
        const stored = this.#entries.get(account);
        return stored === undefined ? null : this.#open(account, stored);
      },
      has: async () => this.#entries.has(account),
      set: async (secret) => {
        if (secret === '') throw new Error('empty secret');
        this.#entries.set(account, this.#seal(account, secret));
        this.#write();
      },
      delete: async () => {
        if (this.#entries.delete(account)) this.#write();
      },
    };
  }
}

/** The data-directory file of the encrypted store. */
export const secretStoreFile = (dataDir: string): string =>
  path.join(dataDir, 'secrets', 'store.json');
