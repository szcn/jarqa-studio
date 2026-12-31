/**
 * K-320 (FAZ 8 S11): an environment's own secret vault. The user (or a loader script reading a
 * local file) puts test-account passwords here once; every run against that environment starts
 * with them in its in-memory `SecretVault`, so agents use `{{secret:NAME}}` without asking.
 *
 * Values live ONLY in the secret store (the OS keychain in the shipped server, K-028's
 * mechanism through `KeychainJiraSecrets`; tests inject an in-memory one) and in this process's
 * memory. Names are not secret: they are kept in the same store as one index entry, so no
 * migration is needed. Nothing here logs, publishes or returns a value outside the engine.
 */
import {
  ENVIRONMENT_SECRET_PUBLIC_SUFFIX,
  EnvironmentSecretName,
  isPublicEnvironmentSecret,
} from '@studio/contracts';
import { ValidationError } from '../errors.ts';
import type { JiraSecretStore } from '../jira/credentials.ts';

/** The store shape (keyed by account name); the Jira credential store has the same one. */
export type SecretStore = JiraSecretStore;

/**
 * K-327: a vault entry whose name ends with this is a test account's USER NAME, not a secret.
 * Its value is shown in clear in the agents' vault context block, so signing in never depends on
 * a knowledge recall. It still goes into the run's vault like any entry.
 * K-425 (#657): the rule itself lives in the contract, so the Environments screen reads the same.
 */
export const PUBLIC_ENTRY_SUFFIX = ENVIRONMENT_SECRET_PUBLIC_SUFFIX;

export const isPublicEntry = isPublicEnvironmentSecret;

/** Vault entries of an acquired account (K-333) start with this (the interface labels them). */
export const ACQUIRED_ENTRY_PREFIX = 'edinilen_';

/**
 * K-428: the order in which agents read the accounts, and "the first of equals" is taken: by
 * name, with the acquired ones last. An acquired account's password was reset for one run and
 * may have been changed since; an account somebody registered is the better first try.
 */
export function byAccountOrder(a: string, b: string): number {
  const acquired =
    Number(a.startsWith(ACQUIRED_ENTRY_PREFIX)) - Number(b.startsWith(ACQUIRED_ENTRY_PREFIX));
  return acquired !== 0 ? acquired : a.localeCompare(b);
}

/**
 * K-428: said beside a list that holds both kinds. The order alone was not enough: the manager
 * agent chose `edinilen_uye_…` for a member's flow by its name, and it was refused twice.
 */
export function acquiredNote(names: readonly string[]): string {
  const acquired = names.filter((name) => name.startsWith(ACQUIRED_ENTRY_PREFIX)).length;
  return acquired > 0 && acquired < names.length
    ? ` (\`${ACQUIRED_ENTRY_PREFIX}…\` hesaplarının parolası sonradan değişmiş olabilir: role uyan başka hesap varsa önce onu seç)`
    : '';
}

/** K-428: the test accounts among vault names; `x_user` (the user name) is the account `x`. */
export function accountNames(names: readonly string[]): string[] {
  return names
    .filter(isPublicEntry)
    .map((name) => name.slice(0, -PUBLIC_ENTRY_SUFFIX.length))
    .sort(byAccountOrder);
}

/** Most secrets one environment holds. */
export const ENVIRONMENT_SECRETS_MAX = 50;

const indexAccount = (environmentId: string): string => `env-${environmentId}-index`;
const valueAccount = (environmentId: string, name: string): string =>
  `env-${environmentId}-s-${name}`;

export class EnvironmentSecrets {
  readonly #store: SecretStore;
  /** Names per environment (null: not read yet). */
  readonly #names = new Map<string, string[]>();
  /** Values read in this process. */
  readonly #values = new Map<string, Map<string, string>>();
  readonly #listeners = new Set<() => void>();

  constructor(store: SecretStore) {
    this.#store = store;
  }

  /** Called after a secret was stored (names only matter to listeners; no value is passed). */
  onStored(listener: () => void): void {
    this.#listeners.add(listener);
  }

  get available(): boolean {
    return this.#store.available;
  }

  async names(environmentId: string): Promise<string[]> {
    const known = this.#names.get(environmentId);
    if (known) return [...known];
    const raw = await this.#store.get(indexAccount(environmentId));
    let names: string[] = [];
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed))
          names = parsed.filter(
            (n): n is string => typeof n === 'string' && EnvironmentSecretName.safeParse(n).success,
          );
      } catch {
        names = [];
      }
    }
    this.#names.set(environmentId, names);
    return [...names];
  }

  /** Names already known in this process, without touching the store (for prompt context). */
  knownNames(environmentId: string): string[] {
    return [...(this.#names.get(environmentId) ?? [])];
  }

  async #writeIndex(environmentId: string, names: string[]): Promise<void> {
    if (names.length === 0) await this.#store.delete(indexAccount(environmentId));
    else await this.#store.set(indexAccount(environmentId), JSON.stringify(names));
    this.#names.set(environmentId, names);
  }

  async set(environmentId: string, name: string, value: string): Promise<void> {
    if (!EnvironmentSecretName.safeParse(name).success)
      throw new ValidationError(
        [{ path: 'params.name', message: 'Geçersiz ad' }],
        'Gizli girdi adı harfle başlamalı; yalnız harf, rakam ve alt çizgi (en çok 64)',
      );
    if (!this.#store.available)
      throw new ValidationError(
        [{ path: 'body.value', message: 'Güvenli kasa yok' }],
        'Bu makinede güvenli kasa (anahtar zinciri) yok; gizli girdi saklanamaz',
      );
    const names = await this.names(environmentId);
    if (!names.includes(name) && names.length >= ENVIRONMENT_SECRETS_MAX)
      throw new ValidationError(
        [{ path: 'params.name', message: 'Sınır' }],
        `Bir ortamda en çok ${ENVIRONMENT_SECRETS_MAX} gizli girdi olabilir`,
      );
    await this.#store.set(valueAccount(environmentId, name), value);
    const values = this.#values.get(environmentId) ?? new Map<string, string>();
    values.set(name, value);
    this.#values.set(environmentId, values);
    if (!names.includes(name)) await this.#writeIndex(environmentId, [...names, name].sort());
    for (const listener of [...this.#listeners]) listener();
  }

  /** False when there was no such secret. */
  async delete(environmentId: string, name: string): Promise<boolean> {
    const names = await this.names(environmentId);
    if (!names.includes(name)) return false;
    await this.#store.delete(valueAccount(environmentId, name));
    this.#values.get(environmentId)?.delete(name);
    await this.#writeIndex(
      environmentId,
      names.filter((n) => n !== name),
    );
    return true;
  }

  /** Every secret of a removed environment. */
  async removeAll(environmentId: string): Promise<void> {
    for (const name of await this.names(environmentId))
      await this.#store.delete(valueAccount(environmentId, name));
    await this.#store.delete(indexAccount(environmentId));
    this.#names.delete(environmentId);
    this.#values.delete(environmentId);
  }

  /** K-327: only the user-name entries (`*_user`), the one kind of value an agent may read. */
  async publicValues(environmentId: string): Promise<Map<string, string>> {
    const all = await this.values(environmentId);
    return new Map([...all].filter(([name]) => isPublicEntry(name)));
  }

  /** The values a run against the environment starts with. A missing entry is skipped. */
  async values(environmentId: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const cached = this.#values.get(environmentId) ?? new Map<string, string>();
    for (const name of await this.names(environmentId)) {
      let value = cached.get(name);
      if (value === undefined) {
        value = (await this.#store.get(valueAccount(environmentId, name))) ?? undefined;
        if (value !== undefined) cached.set(name, value);
      }
      if (value !== undefined && value !== '') out.set(name, value);
    }
    this.#values.set(environmentId, cached);
    return out;
  }
}
