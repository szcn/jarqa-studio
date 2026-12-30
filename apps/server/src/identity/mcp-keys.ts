/**
 * K-371: a person's own key for Studio's MCP server, issued while signed in. The MCP server
 * keeps its personal keys in a file of DIGESTS (`[{ user, sha256, role }]`, K-358) and reads it
 * again whenever it changes; Studio writes that same file, on the disk the two share. The key is
 * returned once, at issue, and exists nowhere else: not in the file, the database or a log.
 *
 * Only entries this module wrote (`source: 'web'`) are ever replaced or removed; a key the
 * installation's owner made by hand stays. A key issued here has the ordinary-user role (K-360).
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../errors.ts';

const KEY_PREFIX = 'jsk_';

interface Entry {
  user?: unknown;
  sha256?: unknown;
  role?: unknown;
  source?: unknown;
  createdAt?: unknown;
}

export class McpKeys {
  readonly #file: string;
  readonly #now: () => Date;

  constructor(options: { file: string; now?: () => Date }) {
    this.#file = options.file;
    this.#now = options.now ?? (() => new Date());
  }

  /** The file as it is. A file that is not a list is never overwritten. */
  #read(): Entry[] {
    if (!existsSync(this.#file)) return [];
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      data = null;
    }
    if (!Array.isArray(data))
      throw new AppError(
        'conflict',
        409,
        'MCP anahtar dosyası okunamıyor; kurulum sahibi dosyayı düzeltmeli. Anahtar üretilmedi.',
      );
    return data as Entry[];
  }

  #write(entries: Entry[]): void {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.#file);
  }

  #mine(entry: Entry, identity: string): boolean {
    return entry.source === 'web' && entry.user === identity;
  }

  /** When this person's key was issued; null when they have none from here. */
  createdAt(identity: string): string | null {
    const entry = this.#read().find((candidate) => this.#mine(candidate, identity));
    return entry === undefined
      ? null
      : typeof entry.createdAt === 'string'
        ? entry.createdAt
        : null;
  }

  has(identity: string): boolean {
    return this.#read().some((candidate) => this.#mine(candidate, identity));
  }

  /**
   * K-379: whose key this is (any entry of the file that names a person), with its digest; null
   * for a key that is not on file. The file is read as it is now: a removed key stops at once.
   */
  verify(key: string): { identity: string; sha256: string } | null {
    if (!key.startsWith(KEY_PREFIX) || key.length > 200) return null;
    const digest = createHash('sha256').update(key).digest('hex');
    const entry = this.#entries().find(
      (candidate) => candidate.sha256 === digest && typeof candidate.user === 'string',
    );
    return entry === undefined ? null : { identity: entry.user as string, sha256: digest };
  }

  /** Is a key with this digest still on file? */
  holds(sha256: string): boolean {
    return this.#entries().some((candidate) => candidate.sha256 === sha256);
  }

  /** The file for reading only: unreadable or not a list = no keys (never an error). */
  #entries(): Entry[] {
    try {
      return this.#read();
    } catch {
      return [];
    }
  }

  /** A new key for this person; their earlier one from here stops working. */
  issue(identity: string): { key: string; createdAt: string } {
    const entries = this.#read();
    const key = KEY_PREFIX + randomBytes(32).toString('base64url');
    const createdAt = this.#now().toISOString();
    this.#write([
      ...entries.filter((entry) => !this.#mine(entry, identity)),
      {
        user: identity,
        sha256: createHash('sha256').update(key).digest('hex'),
        role: 'user',
        source: 'web',
        createdAt,
      },
    ]);
    return { key, createdAt };
  }

  /** False when there was nothing to remove. */
  revoke(identity: string): boolean {
    const entries = this.#read();
    const rest = entries.filter((entry) => !this.#mine(entry, identity));
    if (rest.length === entries.length) return false;
    this.#write(rest);
    return true;
  }
}
