/**
 * K-332: the secret values of external MCP connections (database passwords, tokens). Values live
 * ONLY in the secret store (the OS keychain in the shipped server: `KeychainJiraSecrets`, K-028 /
 * K-320, chunked past one entry, #496) and, once read, in this process's memory. One entry per
 * value: `mcp-<connectionId>-s-<name>`. The NAMES are part of the connection record
 * (`secretEnv`), so no index entry is needed. Nothing here logs, publishes or returns a value
 * outside the launch of the connection's server.
 */
import { ValidationError } from '../errors.ts';
import type { SecretStore } from '../execution/environment-secrets.ts';

const account = (connectionId: string, name: string): string => `mcp-${connectionId}-s-${name}`;

export class McpSecrets {
  readonly #store: SecretStore;
  /** Values read or written in this process, per connection. */
  readonly #values = new Map<string, Map<string, string>>();
  /** Which names have a value in the store (checked without reading values when possible). */
  readonly #present = new Map<string, Set<string>>();
  /** Names whose presence was asked of the store in this process. */
  readonly #checked = new Map<string, Set<string>>();

  constructor(store: SecretStore) {
    this.#store = store;
  }

  get available(): boolean {
    return this.#store.available;
  }

  async set(connectionId: string, name: string, value: string): Promise<void> {
    if (!this.#store.available)
      throw new ValidationError(
        [{ path: 'body.value', message: 'Güvenli kasa yok' }],
        'Bu makinede güvenli kasa (anahtar zinciri) yok; gizli girdi saklanamaz',
      );
    await this.#store.set(account(connectionId, name), value);
    const values = this.#values.get(connectionId) ?? new Map<string, string>();
    values.set(name, value);
    this.#values.set(connectionId, values);
    this.#presentSet(connectionId).add(name);
  }

  /** False when there was no such value. */
  async delete(connectionId: string, name: string): Promise<boolean> {
    const had = await this.has(connectionId, name);
    await this.#store.delete(account(connectionId, name));
    this.#values.get(connectionId)?.delete(name);
    this.#presentSet(connectionId).delete(name);
    return had;
  }

  /** Every value of a removed connection (or of names it no longer lists). */
  async removeAll(connectionId: string, names: readonly string[]): Promise<void> {
    for (const name of names) await this.delete(connectionId, name);
  }

  /** Forgets a removed connection's in-memory state (after `removeAll`). */
  forget(connectionId: string): void {
    this.#values.delete(connectionId);
    this.#present.delete(connectionId);
    this.#checked.delete(connectionId);
  }

  #presentSet(connectionId: string): Set<string> {
    let set = this.#present.get(connectionId);
    if (!set) {
      set = new Set();
      this.#present.set(connectionId, set);
    }
    return set;
  }

  async has(connectionId: string, name: string): Promise<boolean> {
    if (this.#values.get(connectionId)?.has(name)) return true;
    const key = account(connectionId, name);
    const found = this.#store.has
      ? await this.#store.has(key)
      : (await this.#store.get(key)) !== null;
    if (found) this.#presentSet(connectionId).add(name);
    else this.#presentSet(connectionId).delete(name);
    return found;
  }

  /** The names of `names` that have a value (for the API's `secretsSet`). Cached per process. */
  async present(connectionId: string, names: readonly string[]): Promise<string[]> {
    const checked = this.#checked.get(connectionId) ?? new Set<string>();
    for (const name of names) {
      if (checked.has(name)) continue;
      await this.has(connectionId, name);
      checked.add(name);
    }
    this.#checked.set(connectionId, checked);
    const set = this.#presentSet(connectionId);
    return names.filter((name) => set.has(name));
  }

  /**
   * The values a launch needs, read from the store at launch (a value removed outside Studio is
   * not used from memory). A missing entry is left out; the caller names it.
   */
  async values(connectionId: string, names: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const cached = this.#values.get(connectionId) ?? new Map<string, string>();
    for (const name of names) {
      let value: string | null;
      try {
        value = await this.#store.get(account(connectionId, name));
      } catch {
        value = cached.get(name) ?? null;
      }
      if (value !== null && value !== '') {
        out.set(name, value);
        cached.set(name, value);
        this.#presentSet(connectionId).add(name);
      } else {
        cached.delete(name);
        this.#presentSet(connectionId).delete(name);
      }
    }
    this.#values.set(connectionId, cached);
    return out;
  }

  /** Every value known in this process (for masking what Studio records). */
  knownValues(connectionId: string): string[] {
    return [...(this.#values.get(connectionId)?.values() ?? [])];
  }
}
