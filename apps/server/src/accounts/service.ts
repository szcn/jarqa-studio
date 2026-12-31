/**
 * K-333: test-site account acquisition. One call acquires at most one account:
 *
 * 1. The environment's definition: its host is the definition's TEST host, never a live host,
 *    never a `production` environment (`tanimsiz`, `test_sitesi_degil`).
 * 2. The reader of the test database (`mcp_yok`) and room in the vault (`kasa_yazilamadi`) are
 *    checked BEFORE anything is reset: a password changed on the site but not sealed is lost.
 * 3. Candidates from the role's READ query (`sorgu_basarisiz`), filtered: numeric user id, the
 *    address's domain on the allow list (the default list + the definition's), not excluded, not in
 *    the environment's vault already. The first ones (at most 5) are tried in order.
 * 4. The candidate is LOCKED (a lock file per account, across processes); a held one is skipped
 *    (`baska_islem_ediniyor` when every candidate was held).
 * 5. The use's counter (`sinir_doldu`) is checked and the reset is counted in one synchronous
 *    step: a reset that was ASKED FOR counts, whether it worked or not.
 * 6. The site's reset request; the token by the candidate's numeric id only (GUID, memory only);
 *    a new 16-character password; the site's set-password request; the vault (`<ad>`,
 *    `<ad>_user`). Any failure ends this call with its code - one reset per call.
 *
 * "Use" (kullanım): the conversation the call is made in (every agent of it, delegated experts
 * and graph tasks included); an agent run outside a conversation is its own use (its root run);
 * a direct API call is one use per server process (`manual:<boot id>`).
 *
 * The password and the token never leave this module but into the vault (and the live runs'
 * in-memory vaults, which mask them): no log line, event, record, tool result or reply has them.
 */
import { randomInt, randomUUID } from 'node:crypto';
import {
  ACCOUNT_ACQUIRE_MAX_PER_USE,
  ACCOUNT_ACQUIRE_TEXT,
  EnvironmentSecretName,
} from '@studio/contracts';
import type {
  AccountAcquireCode,
  AccountAcquireRequest,
  AccountAcquireResult,
  AccountAcquisitionDefinition,
  AccountAcquisitionListResponse,
  AccountAcquisitionRecord,
  Environment,
  ExecutionEventInput,
} from '@studio/contracts';
import { ACQUIRED_ENTRY_PREFIX } from '../execution/environment-secrets.ts';
import type { Roles } from '../identity/roles.ts';
import type { Logger } from '../logger.ts';
import { allowedDomains, DEFAULT_EMAIL_DOMAINS, domainAllowed } from './domains.ts';
import { hostOf, resolveTarget } from './definitions.ts';
import type { TargetMatch } from './definitions.ts';
import { accountKey } from './lock.ts';
import type { AccountLocks } from './lock.ts';
import type { TestDbReader, ReaderProblem } from './reader.ts';
import type { ResetPoster } from './reset-http.ts';
import { candidateQuery, tokenQuery } from './sql.ts';
import type { AccountAcquisitionStore } from './store.ts';

export const PASSWORD_CHARS = 16;
/** Candidates one call tries past the filters (JARQA `CANDIDATES_TRIED_MAX`). */
export const CANDIDATES_TRIED_MAX = 5;
export const TOKEN_PATTERN =
  /^[0-9A-Fa-f]{8}-?[0-9A-Fa-f]{4}-?[0-9A-Fa-f]{4}-?[0-9A-Fa-f]{4}-?[0-9A-Fa-f]{12}$/;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A password the server makes: both cases and a digit (the test site's rule). */
export function newPassword(): string {
  for (;;) {
    let made = '';
    for (let i = 0; i < PASSWORD_CHARS; i += 1) made += ALPHABET[randomInt(ALPHABET.length)];
    if (/\d/.test(made) && /[a-z]/.test(made) && /[A-Z]/.test(made)) return made;
  }
}

/** The vault entry of an acquired account: stable per environment and user (digest, no name). */
export function vaultEntryName(role: string, key: string): string {
  const name = `${ACQUIRED_ENTRY_PREFIX}${role}_${key.slice(0, 8)}`;
  if (!EnvironmentSecretName.safeParse(`${name}_user`).success) throw new Error('vault name');
  return name;
}

/** The environment vault as the service needs it (K-320's `EnvironmentSecrets`). */
export interface AcquisitionVault {
  readonly available: boolean;
  names(environmentId: string): Promise<string[]>;
  publicValues(environmentId: string): Promise<Map<string, string>>;
  set(environmentId: string, name: string, value: string): Promise<void>;
  delete(environmentId: string, name: string): Promise<boolean>;
}

/** K-429: where an account that is not sealed is kept: the runs of the work that acquired it. */
export interface WorkVault {
  holds(work: AcquisitionWork, environmentId: string): boolean;
  adopt(work: AcquisitionWork, environmentId: string, values: ReadonlyMap<string, string>): boolean;
}
export interface AcquisitionWork {
  conversationId: string | null;
  agentRunIds: readonly string[];
}

export const VAULT_ENTRIES_MAX = 50;

export interface AcquisitionCaller {
  useKey: string;
  agentRunId: string | null;
  /** K-429: the root of the calling agent chain (the run that opened the test run), if another. */
  rootRunId?: string | null | undefined;
  conversationId: string | null;
  signal?: AbortSignal | undefined;
}

export interface AccountAcquisitionOptions {
  definitions: readonly AccountAcquisitionDefinition[];
  /**
   * `STUDIO_ACCOUNT_REQUIRE_ENV_MATCH`: sıkı kip — ortamın `baseUrl` host'u tanımın `testHost`'una
   * eşit olmalı. Varsayılan (verilmez/false) gevşek: hedef tanımın `testHost`'undan türetilir.
   */
  requireEnvMatch?: boolean;
  environment(id: string): Environment | null;
  /** Every registered environment, for a call that names its environment by name or address. */
  environments?(): Environment[];
  vault: AcquisitionVault | null;
  reader(connection: string): Promise<{ reader: TestDbReader } | { problem: ReaderProblem }>;
  poster: ResetPoster;
  locks: AccountLocks;
  store: AccountAcquisitionStore;
  publish(event: ExecutionEventInput): void;
  logger: Logger;
  /** The sealed entries reach the live runs against the environment (their in-memory vaults). */
  onSealed?: (environmentId: string, values: ReadonlyMap<string, string>) => void;
  /**
   * K-429: the installation's roles; absent = none. The account a Test mühendisi's work acquires
   * is NOT sealed in the environment's vault: it goes to that work's own run (`workVault`).
   */
  roles?: Pick<Roles, 'limitsWork'> | undefined;
  /** K-429: the in-memory vaults of one work's runs (`ExecutionEngine.adoptWorkSecrets`). */
  workVault?: WorkVault | undefined;
  password?: () => string;
  now?: () => Date;
}

type Attempt =
  | { code: 'edinildi'; username: string; vaultEntry: string; userEntry: string }
  | { code: Exclude<AccountAcquireCode, 'edinildi'> };

export class AccountAcquisitionService {
  readonly #o: AccountAcquisitionOptions;

  constructor(options: AccountAcquisitionOptions) {
    this.#o = options;
    const left = options.store.interruptLeftovers(this.#now());
    if (left.length > 0)
      options.logger.warn({ count: left.length }, 'account acquisitions interrupted by a restart');
  }

  /** Some definition is loaded: the tool can be offered. */
  available(): boolean {
    return this.#o.definitions.length > 0;
  }

  #now(): string {
    return (this.#o.now?.() ?? new Date()).toISOString();
  }

  list(filter: Parameters<AccountAcquisitionStore['list']>[0]): AccountAcquisitionListResponse {
    return {
      items: this.#o.store.list(filter),
      definitions: this.#o.definitions.map((definition) => ({
        id: definition.id,
        title: definition.title,
        testHost: definition.testHost,
        roles: Object.entries(definition.roles.defined).map(([name, role]) => ({
          name,
          label: role.label,
        })),
        conditions: Object.entries(definition.roles.conditions).map(([name, condition]) => ({
          name,
          label: condition.label,
        })),
        maxPerUse: definition.maxPerUse,
      })),
    };
  }

  get(id: string): AccountAcquisitionRecord | undefined {
    return this.#o.store.get(id);
  }

  /**
   * K-429: is this call's account kept out of the vault (a Test mühendisi's work)? Then it lives
   * in that work's runs only, and the tool says so.
   */
  runOnly(caller: AcquisitionCaller): boolean {
    return (
      this.#o.roles?.limitsWork({
        conversationId: caller.conversationId,
        agentRunId: caller.rootRunId ?? caller.agentRunId,
      }) === true
    );
  }

  #workOf(caller: AcquisitionCaller): AcquisitionWork {
    return {
      conversationId: caller.conversationId,
      agentRunIds: [caller.rootRunId, caller.agentRunId].filter(
        (id): id is string => typeof id === 'string',
      ),
    };
  }

  /** The roles and conditions the environment's definition offers (for the tool's text). */
  /**
   * The environment an agent's call means: by id, by name (case and surrounding space ignored),
   * by base address (same host), else - when nothing is named - the only registered environment
   * that is not production. Never a guess between two: `ambiguous` lists them.
   */
  resolveEnvironment(input: {
    environmentId?: string | undefined;
    environment?: string | undefined;
  }):
    | { environment: Environment }
    | { problem: 'not_found' | 'ambiguous' | 'none_registered'; candidates: Environment[] } {
    const all = this.#o.environments?.() ?? [];
    const usable = all.filter((item) => item.kind !== 'production');
    if (input.environmentId !== undefined) {
      const byId = this.#o.environment(input.environmentId);
      if (byId) return { environment: byId };
      if (input.environment === undefined) return { problem: 'not_found', candidates: usable };
    }
    const named = input.environment?.trim();
    if (named === undefined || named === '') {
      if (usable.length === 1) return { environment: usable[0]! };
      return {
        problem: usable.length === 0 ? 'none_registered' : 'ambiguous',
        candidates: usable,
      };
    }
    const byId = this.#o.environment(named);
    if (byId) return { environment: byId };
    const fold = (text: string): string => text.trim().toLocaleLowerCase('tr');
    let matches = all.filter((item) => fold(item.name) === fold(named));
    if (matches.length === 0) {
      let host = '';
      try {
        host = hostOf(/^[a-z][a-z0-9+.-]*:\/\//i.test(named) ? named : `https://${named}`);
      } catch {
        host = '';
      }
      if (host !== '') matches = all.filter((item) => hostOf(item.baseUrl) === host);
    }
    if (matches.length === 1) return { environment: matches[0]! };
    return {
      problem: matches.length === 0 ? 'not_found' : 'ambiguous',
      candidates: matches.length === 0 ? usable : matches,
    };
  }

  rolesFor(environmentId: string): { roles: string[]; conditions: string[] } | null {
    const environment = this.#o.environment(environmentId);
    if (!environment) return null;
    const match = resolveTarget(this.#o.definitions, environment, {
      requireEnvMatch: this.#o.requireEnvMatch === true,
    });
    if (match.kind !== 'match') return null;
    return {
      roles: Object.keys(match.definition.roles.defined),
      conditions: Object.keys(match.definition.roles.conditions),
    };
  }

  async acquire(
    request: AccountAcquireRequest,
    caller: AcquisitionCaller,
  ): Promise<AccountAcquireResult> {
    const environment = this.#o.environment(request.environmentId);
    const match = environment
      ? resolveTarget(this.#o.definitions, environment, {
          requireEnvMatch: this.#o.requireEnvMatch === true,
          definitionId: request.definitionId,
        })
      : null;
    const definition = match && match.kind === 'match' ? match.definition : null;
    const max = definition?.maxPerUse ?? ACCOUNT_ACQUIRE_MAX_PER_USE;
    const id = randomUUID();
    const result = (attempt: Attempt, acquisitionId: string | null): AccountAcquireResult => ({
      code: attempt.code,
      acquisitionId,
      username: attempt.code === 'edinildi' ? attempt.username : null,
      vaultEntry: attempt.code === 'edinildi' ? attempt.vaultEntry : null,
      userEntry: attempt.code === 'edinildi' ? attempt.userEntry : null,
      resetsUsed: this.#o.store.resetsOf(caller.useKey),
      resetsMax: max,
      useKey: caller.useKey,
    });
    // An unknown environment is no environment at all: nothing is recorded.
    if (!environment) return result({ code: 'tanimsiz' }, null);

    this.#o.store.insert({
      id,
      useKey: caller.useKey,
      environmentId: environment.id,
      definitionId: match?.kind === 'match' || match?.kind === 'live' ? match.definition.id : null,
      role: request.role,
      agentRunId: caller.agentRunId,
      conversationId: caller.conversationId,
      startedAt: this.#now(),
    });
    this.#event(id, environment.id, caller, 'running', null);
    let attempt: Attempt;
    try {
      attempt = await this.#attempt(id, request, caller, environment, match!, max);
    } catch (err) {
      // Never a value in a log: only the error's class.
      this.#o.logger.warn(
        { acquisitionId: id, errorName: err instanceof Error ? err.name : typeof err },
        'account acquisition failed unexpectedly',
      );
      attempt = { code: 'sorgu_basarisiz' };
    }
    this.#o.store.finish(
      id,
      {
        code: attempt.code,
        username: attempt.code === 'edinildi' ? attempt.username : null,
        vaultEntry: attempt.code === 'edinildi' ? attempt.vaultEntry : null,
      },
      this.#now(),
    );
    this.#event(id, environment.id, caller, 'finished', attempt.code);
    const done = result(attempt, id);
    this.#o.logger.info(
      {
        acquisitionId: id,
        environmentId: environment.id,
        definitionId: definition?.id ?? null,
        code: done.code,
        resetsUsed: done.resetsUsed,
        resetsMax: done.resetsMax,
      },
      'account acquisition finished',
    );
    return done;
  }

  #event(
    acquisitionId: string,
    environmentId: string,
    caller: AcquisitionCaller,
    state: 'running' | 'finished',
    code: AccountAcquireCode | null,
  ): void {
    try {
      this.#o.publish({
        type: 'account.acquisition.changed',
        payload: {
          acquisitionId,
          environmentId,
          agentRunId: caller.agentRunId,
          conversationId: caller.conversationId,
          state,
          code,
        },
      });
    } catch {
      // an event that cannot be published never stops the acquisition
    }
  }

  async #attempt(
    id: string,
    request: AccountAcquireRequest,
    caller: AcquisitionCaller,
    environment: Environment,
    match: TargetMatch,
    max: number,
  ): Promise<Attempt> {
    if (match.kind === 'live' || match.kind === 'production') return { code: 'test_sitesi_degil' };
    if (match.kind !== 'match') return { code: 'tanimsiz' };
    const { definition, host, baseUrl } = match;
    const conditions = [...new Set(request.conditions ?? [])];
    if (
      !Object.hasOwn(definition.roles.defined, request.role) ||
      conditions.some((name) => !Object.hasOwn(definition.roles.conditions, name))
    )
      return { code: 'tanimsiz' };
    if (this.#o.store.resetsOf(caller.useKey) >= max) return { code: 'sinir_doldu' };

    const resolved = await this.#o.reader(definition.database.connection);
    if ('problem' in resolved) {
      this.#o.logger.warn(
        { acquisitionId: id, problem: resolved.problem },
        'test DB reader unavailable',
      );
      return { code: 'mcp_yok' };
    }
    const { reader } = resolved;
    const vault = this.#o.vault;
    if (!vault || !vault.available) return { code: 'kasa_yazilamadi' };
    // K-429: an account that is not sealed needs a run (or a conversation) to live in. Checked
    // before anything is reset, like the vault: a password changed and kept nowhere is lost.
    if (
      this.runOnly(caller) &&
      this.#o.workVault?.holds(this.#workOf(caller), environment.id) !== true
    )
      return { code: 'kasa_yazilamadi' };
    const names = await vault.names(environment.id);
    const known = new Set(
      [...(await vault.publicValues(environment.id)).values()].map((name) =>
        name.trim().toLowerCase(),
      ),
    );

    const domains = allowedDomains(DEFAULT_EMAIL_DOMAINS, definition.emailDomains);
    const query = candidateQuery(definition, request.role, conditions, domains);
    if (query === null) return { code: 'tanimsiz' };
    const rows = await reader.read(query.sql, definition.database.database, caller.signal);
    if (rows === null) return { code: 'sorgu_basarisiz' };

    const unfit = new Set((request.exclude ?? []).map((name) => name.trim().toLowerCase()));
    let weighed = 0;
    let lockedOut = false;
    for (const row of rows) {
      const username = typeof row.username === 'string' ? row.username.trim() : '';
      const userId = String(row.user_id ?? '').trim();
      const folded = username.toLowerCase();
      if (
        username === '' ||
        username.length > 200 ||
        !/^\d{1,18}$/.test(userId) ||
        !domainAllowed(username, domains) ||
        unfit.has(folded) ||
        known.has(folded)
      )
        continue;
      if (weighed >= CANDIDATES_TRIED_MAX) break;
      weighed += 1;
      const key = accountKey(definition.id, host, username);
      const entry = vaultEntryName(request.role, key);
      const fresh = [entry, `${entry}_user`].filter((name) => !names.includes(name)).length;
      if (names.length + fresh > VAULT_ENTRIES_MAX) return { code: 'kasa_yazilamadi' };
      const lock = this.#o.locks.tryAcquire(key);
      if (lock === null) {
        lockedOut = true;
        continue;
      }
      try {
        // Checked and counted in one synchronous step: two calls of one use cannot both pass.
        if (this.#o.store.resetsOf(caller.useKey) >= max) return { code: 'sinir_doldu' };
        this.#o.store.markResetStarted(id, key);
        return await this.#reset(
          baseUrl,
          environment,
          definition,
          reader,
          username,
          userId,
          entry,
          caller,
        );
      } finally {
        lock.release();
      }
    }
    return { code: lockedOut ? 'baska_islem_ediniyor' : 'aday_yok' };
  }

  async #reset(
    baseUrl: string,
    environment: Environment,
    definition: AccountAcquisitionDefinition,
    reader: TestDbReader,
    username: string,
    userId: string,
    entry: string,
    caller: AcquisitionCaller,
  ): Promise<Attempt> {
    const target = {
      baseUrl,
      proxy: environment.proxy ?? null,
      ...(caller.signal ? { signal: caller.signal } : {}),
    };
    const asked = await this.#o.poster({
      ...target,
      request: definition.requestReset,
      fields: { username },
    });
    if (asked !== 'ok') return { code: 'sifre_yenileme_basarisiz' };
    const query = tokenQuery(definition, userId);
    if (query === null) return { code: 'belirtec_yok' };
    const rows = await reader.read(query.sql, definition.database.database, caller.signal);
    const raw = rows?.[0]?.token;
    const token = typeof raw === 'string' ? raw.trim() : '';
    if (!TOKEN_PATTERN.test(token)) return { code: 'belirtec_yok' };
    const password = (this.#o.password ?? newPassword)();
    const finished = await this.#o.poster({
      ...target,
      request: definition.finishReset,
      fields: { username, password, token },
    });
    if (finished !== 'ok') return { code: 'sifre_yenileme_basarisiz' };
    const userEntry = `${entry}_user`;
    // K-429: a Test mühendisi writes to no vault. The account goes to the runs of the work that
    // asked for it (memory only, masked there) and ends with them.
    if (this.runOnly(caller)) {
      const kept = this.#o.workVault?.adopt(
        this.#workOf(caller),
        environment.id,
        new Map([
          [entry, password],
          [userEntry, username],
        ]),
      );
      return kept === true
        ? { code: 'edinildi', username, vaultEntry: entry, userEntry }
        : { code: 'kasa_yazilamadi' };
    }
    const vault = this.#o.vault!;
    try {
      await vault.set(environment.id, entry, password);
    } catch (err) {
      this.#o.logger.warn(
        { errorName: err instanceof Error ? err.name : typeof err },
        'acquired password not sealed',
      );
      return { code: 'kasa_yazilamadi' };
    }
    try {
      await vault.set(environment.id, userEntry, username);
    } catch (err) {
      this.#o.logger.warn(
        { errorName: err instanceof Error ? err.name : typeof err },
        'acquired user name not sealed',
      );
      await vault.delete(environment.id, entry).catch(() => false);
      return { code: 'kasa_yazilamadi' };
    }
    try {
      this.#o.onSealed?.(
        environment.id,
        new Map([
          [entry, password],
          [userEntry, username],
        ]),
      );
    } catch {
      // the vault holds them; a live run that misses them gets them at its next start
    }
    return { code: 'edinildi', username, vaultEntry: entry, userEntry };
  }
}

/** The model's text of a result (no value but the user name, K-327). */
export function resultText(result: AccountAcquireResult, runOnly = false): string {
  const used = `Bu kullanımda başlatılan sıfırlama: ${result.resetsUsed}/${result.resetsMax}.`;
  // K-429: nothing was written to the vault; the references work in this work's run only.
  if (result.code === 'edinildi' && runOnly)
    return [
      `Hesap edinildi (edinildi; kayıt ${result.acquisitionId}).`,
      `Kullanıcı adı: ${result.username} (bu koşuda \`${result.userEntry}\`).`,
      `Parola ortamın kasasına YAZILMADI (kasaya yalnız yönetici yazar): yalnız bu işin koşusunda, \`{{secret:${result.vaultEntry}}}\` başvurusuyla kullanılır ve koşuyla birlikte biter. Değeri hiçbir yere yazma.`,
      used,
    ].join('\n');
  if (result.code === 'edinildi')
    return [
      `Hesap edinildi (edinildi; kayıt ${result.acquisitionId}).`,
      `Kullanıcı adı: ${result.username} (kasa girdisi \`${result.userEntry}\`).`,
      `Parola kasada: \`{{secret:${result.vaultEntry}}}\` başvurusuyla kullan; değeri hiçbir yere yazma.`,
      used,
    ].join('\n');
  return `Hesap edinilemedi [${result.code}]: ${ACCOUNT_ACQUIRE_TEXT[result.code]}. ${used}`;
}
