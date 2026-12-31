import { unreachableCause } from './environment-reason.ts';
import { randomUUID } from 'node:crypto';
import { EnvironmentProxy } from '@studio/contracts';
import type { Environment, SaveEnvironmentRequest } from '@studio/contracts';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { FetchLike } from './http/transport.ts';
import { createSocksFetch } from './socks.ts';
import { ExecutionRefusal } from './engine-api.ts';
import {
  createOpenPolicy,
  createOriginPolicy,
  environmentOrigins,
  httpOriginOf,
  isLocalHostname,
} from './policy.ts';
import type { StudioOrigins } from './policy.ts';
import type { OriginPolicy } from './ports.ts';
import type { RunStore } from './store.ts';

export const PROBE_TIMEOUT_MS = 15_000;

/**
 * K-399: a probe that failed may say why, as one of `unreachableCause`'s short phrases. A plain
 * `false` (what test doubles give) is a failure without a known cause.
 */
export interface ProbeFailure {
  reachable: false;
  cause: string | null;
}

/**
 * Is the environment answering at all? Any HTTP response counts; only a failed connection does
 * not. `proxy` (K-316): the environment's network proxy; the probe goes the way the run will.
 */
export type ReachabilityProbe = (
  baseUrl: string,
  signal: AbortSignal,
  proxy?: EnvironmentProxy | null,
) => Promise<boolean | ProbeFailure>;

export const httpProbe: ReachabilityProbe = async (baseUrl, signal, proxy) => {
  const send: FetchLike = proxy ? createSocksFetch(proxy) : (url, init) => fetch(url, init);
  try {
    const response = await send(baseUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
    });
    await response.body?.cancel().catch(() => {});
    return true;
  } catch (err) {
    // A stopped run is not a site that does not answer: nothing is said about why.
    return {
      reachable: false,
      cause: signal.aborted ? null : unreachableCause(err, PROBE_TIMEOUT_MS),
    };
  }
};

/** What a save takes; `proxy` and `authOrigins` may be left out, as the request schema allows. */
export type EnvironmentInput = Omit<SaveEnvironmentRequest, 'proxy' | 'authOrigins'> & {
  proxy?: EnvironmentProxy | null | undefined;
  authOrigins?: string[] | undefined;
};

function invalid(path: string, message: string): ValidationError {
  return new ValidationError([{ path, message }], message);
}

/**
 * Test environments: the only addresses a run may touch. The user defines them (or approves
 * one when an agent asks); an agent can never add one by itself.
 */
/** An environment was saved (`environment`) or removed (null). */
export type EnvironmentListener = (environmentId: string, environment: Environment | null) => void;

export class EnvironmentService {
  readonly #store: RunStore;
  readonly #bus: EventBus;
  readonly studio: StudioOrigins;
  readonly #listeners = new Set<EnvironmentListener>();
  readonly #proxies: boolean;

  /**
   * `proxies: false` (K-397, shared installation): an environment's proxy is a tunnel on the
   * person's own computer (K-316). A server has none: a record brought along from a computer
   * would send every run into a closed port, so it is read as if it had no proxy.
   */
  constructor(options: {
    store: RunStore;
    bus: EventBus;
    studio: StudioOrigins;
    proxies?: boolean;
  }) {
    this.#proxies = options.proxies !== false;
    this.#store = options.store;
    this.#bus = options.bus;
    this.studio = options.studio;
  }

  list(): Environment[] {
    return this.#store.listEnvironments().map((environment) => this.#usable(environment));
  }

  /** C-06: the execution engine narrows or ends the live runs of a changed environment. */
  onChange(listener: EnvironmentListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(environmentId: string, environment: Environment | null): void {
    for (const listener of [...this.#listeners]) listener(environmentId, environment);
  }

  get(id: string): Environment {
    const environment = this.#store.getEnvironment(id);
    if (!environment) throw new NotFoundError('Ortam bulunamadı');
    return this.#usable(environment);
  }

  #usable(environment: Environment): Environment {
    return this.#proxies || !environment.proxy ? environment : { ...environment, proxy: null };
  }

  /** `http(s)://host[:port]` of a usable environment address; throws a 400 otherwise. */
  #origin(url: string, path: string): string {
    const origin = httpOriginOf(url);
    if (origin === null)
      throw invalid(path, 'Adres http:// ya da https:// ile başlamalı; başka şema kullanılamaz');
    const parsed = new URL(url);
    if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash)
      throw invalid(path, 'Adres yalnız şema, sunucu ve port içermeli (yol olmadan)');
    if (this.studio.includes(origin))
      throw invalid(path, "Studio'nun kendi adresi test ortamı olamaz");
    return origin;
  }

  /**
   * K-316: a SOCKS5 proxy on this machine only (the request schema says so too; checked again
   * for callers inside the server): a proxy can never send a run's traffic to another host.
   */
  #proxy(proxy: EnvironmentProxy | null | undefined): EnvironmentProxy | null {
    if (proxy === undefined || proxy === null) return null;
    if (!this.#proxies)
      throw invalid(
        'body.proxy',
        'Ortak kurulumda ağ vekili kullanılmaz; Studio ortama kendi ağından ulaşır. "Vekil yok" seçin',
      );
    const parsed = EnvironmentProxy.safeParse(proxy);
    if (!parsed.success)
      throw invalid(
        'body.proxy.host',
        'Ağ vekili yalnız bu makinede olabilir (127.0.0.1, ::1 ya da localhost; SOCKS5, port 1–65535)',
      );
    return parsed.data;
  }

  async #normalise(
    input: EnvironmentInput,
  ): Promise<Omit<Environment, 'id' | 'createdAt' | 'updatedAt'>> {
    const baseUrl = this.#origin(input.baseUrl, 'body.baseUrl');
    const extraOrigins = [
      ...new Set(
        input.extraOrigins.map((url, index) => this.#origin(url, `body.extraOrigins.${index}`)),
      ),
    ].filter((origin) => origin !== baseUrl);
    // A name that only DNS knows to be this machine (on one of Studio's ports).
    for (const [index, origin] of [baseUrl, ...extraOrigins].entries())
      if (await this.studio.resolvesToStudio(origin))
        throw invalid(
          index === 0 ? 'body.baseUrl' : `body.extraOrigins.${index - 1}`,
          "Bu adres Studio'nun kendi adresine çözülüyor; test ortamı olamaz",
        );
    // K-321: an identity-provider origin must already be reachable (base or extra origin): it
    // only lets a login through where writes are off, it never adds an address.
    const authOrigins = [
      ...new Set(
        (input.authOrigins ?? []).map((url, index) => {
          const origin = this.#origin(url, `body.authOrigins.${index}`);
          if (origin !== baseUrl && !extraOrigins.includes(origin))
            throw invalid(
              `body.authOrigins.${index}`,
              'Kimlik sağlayıcı kökeni ortamın adresi ya da ek kökenlerinden biri olmalı',
            );
          return origin;
        }),
      ),
    ];
    return {
      name: input.name.trim(),
      baseUrl,
      extraOrigins,
      kind: input.kind,
      // Production is never written to, whatever was asked.
      allowWrites: input.kind === 'production' ? false : input.allowWrites,
      proxy: this.#proxy(input.proxy),
      authOrigins,
    };
  }

  #save(environment: Environment): Environment {
    const clash = this.list().find(
      (other) => other.id !== environment.id && other.baseUrl === environment.baseUrl,
    );
    if (clash) throw new ConflictError(`Bu adres zaten "${clash.name}" ortamında kayıtlı`);
    this.#store.saveEnvironment(environment);
    const saved = this.get(environment.id);
    this.#changed(saved.id, saved);
    this.#bus.publish({ type: 'environment.changed', payload: { environmentId: environment.id } });
    return saved;
  }

  async create(input: EnvironmentInput): Promise<Environment> {
    const normalised = await this.#normalise(input);
    const now = new Date().toISOString();
    return this.#save({
      id: randomUUID(),
      ...normalised,
      createdAt: now,
      updatedAt: now,
    });
  }

  async update(id: string, input: EnvironmentInput): Promise<Environment> {
    this.get(id);
    const normalised = await this.#normalise(input);
    return this.#save({
      ...this.get(id),
      ...normalised,
      updatedAt: new Date().toISOString(),
    });
  }

  remove(id: string): void {
    if (!this.#store.deleteEnvironment(id)) throw new NotFoundError('Ortam bulunamadı');
    this.#changed(id, null);
    this.#bus.publish({ type: 'environment.changed', payload: { environmentId: id } });
  }

  /** The environment an address belongs to (by origin), if any. */
  find(url: string): Environment | undefined {
    const origin = httpOriginOf(url);
    if (origin === null) return undefined;
    const all = this.list();
    return (
      all.find((environment) => environment.baseUrl === origin) ??
      all.find((environment) => environmentOrigins(environment).includes(origin))
    );
  }

  /**
   * Can this address be a test environment at all (whether or not it is registered)? Returns
   * its origin; refuses with `environment_forbidden` an address that can never be one: not
   * http(s), or Studio's own (by name, by address or by what the name resolves to). Asked
   * before an approval question is put to the user: nobody is asked to approve what the
   * approval would refuse.
   */
  async assertApprovable(url: string): Promise<string> {
    const origin = httpOriginOf(url);
    if (origin === null)
      throw new ExecutionRefusal(
        'environment_forbidden',
        'Yalnız http:// ve https:// adresleri test edilebilir.',
      );
    if (this.studio.includes(origin))
      throw new ExecutionRefusal(
        'environment_forbidden',
        "Bu adres Studio'nun kendisine ait; test ortamı olamaz.",
        { baseUrl: origin },
      );
    if (await this.studio.resolvesToStudio(origin))
      throw new ExecutionRefusal(
        'environment_forbidden',
        "Bu adres Studio'nun kendi adresine çözülüyor; test ortamı olamaz.",
        { baseUrl: origin },
      );
    return origin;
  }

  /**
   * The environment a run may start against. Refuses (for the agent to explain or to ask):
   * `environment_forbidden` for an address that can never be tested, `environment_unknown`
   * for one the user has not registered or approved.
   */
  async resolveForRun(url: string): Promise<Environment> {
    const origin = await this.assertApprovable(url);
    const environment = this.find(origin);
    // Checked at every start: what a name resolves to can change after it was registered.
    for (const candidate of environment ? environmentOrigins(environment) : [origin])
      if (await this.studio.resolvesToStudio(candidate))
        throw new ExecutionRefusal(
          'environment_forbidden',
          "Bu adres Studio'nun kendi adresine çözülüyor; test ortamı olamaz.",
          { baseUrl: candidate },
        );
    if (!environment)
      throw new ExecutionRefusal(
        'environment_unknown',
        `${origin} kayıtlı bir test ortamı değil. user.ask ile "environment" türünde onay isteyin; kullanıcı onaylarsa koşuyu yeniden başlatın.`,
        { baseUrl: origin },
      );
    return environment;
  }

  policyFor(environment: Environment): OriginPolicy {
    return createOriginPolicy(environment, this.studio);
  }

  /** K-330: the skill-mode policy (`STUDIO_GUARDS=off`, `createOpenPolicy`). */
  openPolicyFor(environment: Environment): OriginPolicy {
    return createOpenPolicy(environment, this.studio);
  }

  /**
   * The user answered an agent's environment question. `allow` also grants writes,
   * `allow_read_only` registers the address without them. An origin that already belongs to an
   * environment (as its base address or as an extra origin) never becomes a second one: that
   * environment is the answer, its kind stays as it is, and a `production` environment never
   * gains writes this way. Returns null when the address cannot be an environment.
   */
  async approve(baseUrl: string, allowWrites: boolean): Promise<Environment | null> {
    const origin = httpOriginOf(baseUrl);
    if (origin === null || (await this.studio.resolvesToStudio(origin))) return null;
    const now = new Date().toISOString();
    const existing = this.find(origin);
    if (existing) {
      if (existing.kind === 'production' || existing.allowWrites || !allowWrites) return existing;
      return this.#save({ ...existing, allowWrites: true, updatedAt: now });
    }
    return this.#save({
      id: randomUUID(),
      name: new URL(origin).host.slice(0, 80),
      baseUrl: origin,
      extraOrigins: [],
      kind: isLocalHostname(new URL(origin).hostname) ? 'local' : 'test',
      allowWrites,
      // An approval never sets a proxy: only the user does, on the environment form.
      proxy: null,
      authOrigins: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  /** Takes an approval back (the answer that carried it could not be delivered). */
  revert(before: Environment | undefined, approved: Environment): void {
    const current = this.#store.getEnvironment(approved.id);
    if (!current) return;
    if (!before) this.remove(approved.id);
    else if (current.allowWrites !== before.allowWrites && current.updatedAt === approved.updatedAt)
      this.#save({ ...current, allowWrites: before.allowWrites });
  }
}
