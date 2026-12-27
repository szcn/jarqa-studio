import type {
  MessageError,
  ProviderKind,
  ProviderRateLimit,
  ProviderState,
  ProviderStatus,
  ProviderTestResult,
} from '@studio/contracts';
import type { ConversationStore } from '../db/conversations-store.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import { redact } from './redact.ts';
import type { AIProvider, ProviderDiscovery } from './types.ts';

const TEST_PROMPT = 'Bu bir bağlantı testidir. Yalnızca "tamam" yaz.';
const TEST_TIMEOUT_MS = 60_000;

export interface ProviderRegistryOptions {
  providers: AIProvider[];
  defaultKind: ProviderKind;
  store: ConversationStore;
  bus: EventBus;
  logger: Logger;
}

/**
 * Holds the providers and the last thing actually observed about each of them. Nothing here
 * is assumed: a status only changes after a discovery, a real call, or a real failure.
 */
const UNDATED_LIMIT_MS = 5 * 60_000;

export class ProviderRegistry {
  readonly defaultKind: ProviderKind;
  readonly #providers = new Map<ProviderKind, AIProvider>();
  readonly #status = new Map<ProviderKind, ProviderStatus>();
  readonly #failedAt = new Map<ProviderKind, number>();
  readonly #testing = new Map<ProviderKind, Promise<ProviderTestResult>>();
  readonly #checking = new Map<ProviderKind, Promise<ProviderStatus>>();
  readonly #store: ConversationStore;
  readonly #bus: EventBus;
  readonly #logger: Logger;

  constructor(options: ProviderRegistryOptions) {
    this.defaultKind = options.defaultKind;
    this.#store = options.store;
    this.#bus = options.bus;
    this.#logger = options.logger;
    for (const provider of options.providers) {
      this.#providers.set(provider.kind, provider);
      this.#status.set(provider.kind, {
        kind: provider.kind,
        state: 'disconnected',
        installed: null,
        authenticated: null,
        runtimeReachable: null,
        remedy: null,
        version: null,
        authMethod: 'unknown',
        subscriptionType: null,
        credentialStored: false,
        models: [],
        defaultModel: null,
        capabilities: provider.capabilities(),
        rateLimit: null,
        detail: 'Henüz denetlenmedi.',
        checkedAt: null,
        lastConnectedAt: this.#store.getLastConnectedAt(provider.kind),
      });
    }
  }

  kinds(): ProviderKind[] {
    return [...this.#providers.keys()];
  }

  get(kind: ProviderKind): AIProvider | undefined {
    return this.#providers.get(kind);
  }

  status(kind: ProviderKind): ProviderStatus | undefined {
    return this.#status.get(kind);
  }

  /** Current statuses; a provider that was never checked is checked first. */
  async list(): Promise<ProviderStatus[]> {
    return Promise.all(
      this.kinds().map((kind) =>
        this.#status.get(kind)!.checkedAt === null ? this.check(kind) : this.#status.get(kind)!,
      ),
    );
  }

  /**
   * The status a model call should be decided on. A state that blocks calls is not trusted for
   * long: the user may have signed in or installed Claude since, so it is looked at again
   * (at most once per `maxAgeMs`) before a request is refused.
   */
  async current(kind: ProviderKind, maxAgeMs = 5000): Promise<ProviderStatus> {
    const status = this.#status.get(kind);
    if (!status) throw new Error(`unknown provider ${kind}`);
    if (status.checkedAt === null) return this.check(kind);
    const blocking = status.state !== 'connected' && status.state !== 'rate_limited';
    // Counted from the newest evidence: a call that just failed outranks an older check.
    const since = Math.max(Date.parse(status.checkedAt), this.#failedAt.get(kind) ?? 0);
    if (blocking && Date.now() - since > maxAgeMs) return this.check(kind);
    return status;
  }

  /** Runs discovery (no model call). Concurrent callers share one run. */
  check(kind: ProviderKind): Promise<ProviderStatus> {
    const running = this.#checking.get(kind);
    if (running) return running;
    const provider = this.#providers.get(kind);
    if (!provider) return Promise.reject(new Error(`unknown provider ${kind}`));
    const promise = provider
      .discover()
      .catch((err): ProviderDiscovery => ({
        state: 'error',
        installed: null,
        authenticated: null,
        runtimeReachable: null,
        remedy: 'retry',
        version: null,
        authMethod: 'unknown',
        subscriptionType: null,
        credentialStored: false,
        models: [],
        defaultModel: null,
        detail: redact(err instanceof Error ? err.message : String(err), 500),
      }))
      .then((found) => {
        const previous = this.#status.get(kind)!;
        // A rate limit seen on a real call outlives a discovery that cannot see it.
        const limited = found.state === 'connected' && this.#isLimited(previous.rateLimit);
        return this.#apply(kind, {
          ...previous,
          ...found,
          state: limited ? 'rate_limited' : found.state,
          checkedAt: new Date().toISOString(),
        });
      })
      .finally(() => this.#checking.delete(kind));
    this.#checking.set(kind, promise);
    return promise;
  }

  #isLimited(limit: ProviderRateLimit | null): boolean {
    if (limit === null || limit.status !== 'rejected') return false;
    // Without a reset time the rejection is only believed for a while.
    if (limit.resetsAt === null)
      return Date.now() - Date.parse(limit.observedAt) < UNDATED_LIMIT_MS;
    return Date.parse(limit.resetsAt) > Date.now();
  }

  #apply(kind: ProviderKind, next: ProviderStatus): ProviderStatus {
    const previous = this.#status.get(kind)!;
    this.#status.set(kind, next);
    if (previous.state !== next.state) {
      this.#logger.info(
        { provider: kind, from: previous.state, to: next.state },
        'provider state changed',
      );
      if (next.state === 'connected') {
        this.#bus.publish({ type: 'runtime.connected', payload: { providerKind: kind } });
      } else if (next.state === 'rate_limited') {
        this.#bus.publish({
          type: 'runtime.rate_limited',
          payload: { providerKind: kind, resetsAt: next.rateLimit?.resetsAt ?? null },
        });
      } else if (previous.checkedAt !== null || previous.lastConnectedAt !== null) {
        // The first look at a provider that was never connected is not a disconnection.
        this.#bus.publish({
          type: 'runtime.disconnected',
          payload: { providerKind: kind, ...(next.detail ? { reason: next.detail } : {}) },
        });
      }
    }
    return next;
  }

  /** A model call finished successfully. */
  noteSuccess(kind: ProviderKind): void {
    const previous = this.#status.get(kind);
    if (!previous) return;
    const now = new Date().toISOString();
    this.#store.setLastConnectedAt(kind, now);
    // A call that just succeeded is the better evidence: a rejection seen before it is over.
    this.#apply(kind, {
      ...previous,
      rateLimit: previous.rateLimit?.status === 'rejected' ? null : previous.rateLimit,
      state: 'connected',
      detail: previous.state === 'connected' ? previous.detail : null,
      authenticated: true,
      runtimeReachable: true,
      remedy: null,
      lastConnectedAt: now,
    });
  }

  noteRateLimit(kind: ProviderKind, limit: Omit<ProviderRateLimit, 'observedAt'>): void {
    const previous = this.#status.get(kind);
    if (!previous) return;
    const rateLimit = { ...limit, observedAt: new Date().toISOString() };
    const state: ProviderState =
      limit.status === 'rejected'
        ? 'rate_limited'
        : previous.state === 'rate_limited'
          ? 'connected'
          : previous.state;
    this.#apply(kind, { ...previous, rateLimit, state });
  }

  /** A model call failed; only failures that say something about the connection change it. */
  noteFailure(kind: ProviderKind, error: MessageError): void {
    const previous = this.#status.get(kind);
    if (!previous) return;
    const state: ProviderState | undefined = (
      {
        provider_not_installed: 'not_installed',
        authentication_required: 'authentication_required',
        rate_limited: 'rate_limited',
        provider_unavailable: 'disconnected',
        network: 'disconnected',
      } as Partial<Record<MessageError['code'], ProviderState>>
    )[error.code];
    if (state === undefined) return;
    this.#failedAt.set(kind, Date.now());
    this.#apply(kind, {
      ...previous,
      state,
      detail: error.message,
      ...(state === 'authentication_required'
        ? {
            authenticated: false,
            remedy: kind === 'claude-local' ? ('login' as const) : ('replace_key' as const),
          }
        : state === 'not_installed'
          ? { installed: false, remedy: 'install' as const }
          : state === 'disconnected'
            ? { runtimeReachable: false, remedy: 'retry' as const }
            : {}),
    });
  }

  /**
   * Connection test with a REAL, tiny model call. Uses quota / costs tokens, so concurrent
   * requests for one provider share a single call.
   */
  test(kind: ProviderKind, model: string | null): Promise<ProviderTestResult> {
    const running = this.#testing.get(kind);
    if (running) return running;
    const promise = this.#test(kind, model).finally(() => this.#testing.delete(kind));
    this.#testing.set(kind, promise);
    return promise;
  }

  async #test(kind: ProviderKind, model: string | null): Promise<ProviderTestResult> {
    const provider = this.#providers.get(kind);
    if (!provider) throw new Error(`unknown provider ${kind}`);
    const checked = await this.check(kind);
    const chosen = model ?? checked.defaultModel;
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    let firstTokenMs: number | null = null;
    let usedModel: string | null = null;
    let failure: MessageError | null = null;
    let done = false;
    try {
      for await (const event of provider.stream({
        conversationId: 'connection-test',
        prompt: TEST_PROMPT,
        model: chosen,
        session: { id: null, resumeAt: null },
        history: [],
        ephemeral: true,
        signal: controller.signal,
      })) {
        if (event.type === 'model') usedModel = event.model;
        else if (event.type === 'text') firstTokenMs ??= Date.now() - started;
        else if (event.type === 'rate_limit')
          this.noteRateLimit(kind, {
            status: event.status,
            type: event.limitType,
            resetsAt: event.resetsAt,
          });
        else if (event.type === 'error') failure = event.error;
        else if (event.type === 'done') done = true;
      }
    } catch (err) {
      failure = {
        code: 'internal',
        message: redact(err instanceof Error ? err.message : String(err)),
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
    if (!done && failure === null)
      failure = controller.signal.aborted
        ? {
            code: 'timeout',
            message: `Model ${Math.round(TEST_TIMEOUT_MS / 1000)} saniye içinde yanıt vermedi.`,
            retryable: true,
          }
        : {
            code: 'provider_unavailable',
            message: 'Yanıt tamamlanmadan akış kesildi.',
            retryable: true,
          };
    if (failure) this.noteFailure(kind, failure);
    else this.noteSuccess(kind);
    return {
      ok: failure === null,
      kind,
      model: usedModel ?? chosen,
      firstTokenMs,
      durationMs: Date.now() - started,
      detail: failure?.message ?? null,
      status: this.#status.get(kind)!,
    };
  }

  /** A-02: waits for the providers at most `timeoutMs`. */
  async dispose(timeoutMs = 3000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.#providers.values()].map((provider) => provider.dispose())),
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }
}
