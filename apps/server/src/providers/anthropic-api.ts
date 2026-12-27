import Anthropic from '@anthropic-ai/sdk';
import type { MessageError, ProviderCapabilities, ProviderModel } from '@studio/contracts';
import { fitHistory } from './history.ts';
import { redact } from './redact.ts';
import type {
  AIProvider,
  CredentialStore,
  ProviderDiscovery,
  RuntimeEvent,
  TurnInput,
} from './types.ts';

const SYSTEM_PROMPT = [
  'JARQA Studio içinde çalışan bir yapay zekâ asistanısın. JARQA Studio, yazılım kalite güvencesi ve test otomasyonu için yerel çalışan bir üründür.',
  'Kullanıcının dilinde, açık ve doğrudan yanıt ver. Yanıtlarını Markdown ile biçimlendir; kod için dil etiketli kod blokları kullan.',
  'Bu sohbette araç kullanamazsın. Yapmadığın bir şeyi yapmış gibi anlatma.',
].join('\n');

const PREFERRED_DEFAULT = 'claude-opus-5-5';
/** Upper bound for one answer; a model's own lower limit (from the model list) wins. */
const MAX_TOKENS = 64_000;
/** For a model whose limit is not known. */
const FALLBACK_MAX_TOKENS = 16_000;
const API_BASE_URL = 'https://api.anthropic.com';

const CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  // The Messages API is stateless: the conversation is sent again from Studio's own history.
  nativeResume: false,
  cancel: true,
  modelSelection: true,
  toolUse: false,
};

function toMessageError(err: unknown): MessageError {
  const message = redact(err instanceof Error ? err.message : String(err));
  if (
    err instanceof Anthropic.AuthenticationError ||
    err instanceof Anthropic.PermissionDeniedError
  )
    return { code: 'authentication_required', message, retryable: false };
  if (err instanceof Anthropic.RateLimitError)
    return { code: 'rate_limited', message, retryable: true };
  if (err instanceof Anthropic.NotFoundError || err instanceof Anthropic.BadRequestError)
    return { code: 'unsupported', message, retryable: false };
  if (err instanceof Anthropic.APIConnectionError)
    return { code: 'network', message, retryable: true };
  if (err instanceof Anthropic.APIError)
    return { code: 'provider_unavailable', message, retryable: true };
  return { code: 'internal', message, retryable: true };
}

/**
 * Secondary provider: the user's own Anthropic API key (paid, per token). The key lives only
 * in the operating system's credential store and in this process's memory while a call runs.
 */
export class AnthropicApiProvider implements AIProvider {
  readonly kind = 'anthropic-api' as const;
  readonly #credentials: CredentialStore;
  readonly #baseURL: string | undefined;
  readonly #running = new Set<AbortController>();
  /** The default reported by the last discovery; used when a conversation names no model. */
  #defaultModel: string | null = null;
  #maxTokens = new Map<string, number>();

  constructor(options: { credentials: CredentialStore; baseURL?: string }) {
    this.#credentials = options.credentials;
    this.#baseURL = options.baseURL;
  }

  capabilities(): ProviderCapabilities {
    return CAPABILITIES;
  }

  #client(apiKey: string): Anthropic {
    // Explicit endpoint and no bearer token: the environment (ANTHROPIC_BASE_URL,
    // ANTHROPIC_AUTH_TOKEN) must not be able to send the stored key somewhere else.
    return new Anthropic({ apiKey, authToken: null, baseURL: this.#baseURL ?? API_BASE_URL });
  }

  async discover(): Promise<ProviderDiscovery> {
    const base: ProviderDiscovery = {
      state: 'not_configured',
      installed: true,
      authenticated: null,
      runtimeReachable: null,
      remedy: 'add_key',
      version: null,
      authMethod: 'none',
      subscriptionType: null,
      credentialStored: false,
      models: [],
      defaultModel: null,
      detail: 'API anahtarı kayıtlı değil.',
    };
    if (!this.#credentials.available)
      return {
        ...base,
        state: 'unsupported',
        remedy: null,
        detail: 'Bu makinede güvenli anahtar deposu yok; API anahtarı saklanamaz.',
      };
    const apiKey = await this.#credentials.get();
    if (apiKey === null) return base;
    const stored = { ...base, authMethod: 'api_key' as const, credentialStored: true };
    try {
      // Listing models is free and proves that the key works.
      const models: ProviderModel[] = [];
      const limits = new Map<string, number>();
      for await (const model of this.#client(apiKey).models.list({ limit: 100 })) {
        if (typeof model.max_tokens === 'number') limits.set(model.id, model.max_tokens);
        models.push({
          id: model.id.slice(0, 200),
          displayName: (model.display_name || model.id).slice(0, 200),
        });
      }
      this.#maxTokens = limits;
      this.#defaultModel =
        models.find((m) => m.id === PREFERRED_DEFAULT)?.id ?? models[0]?.id ?? null;
      return {
        ...stored,
        state: 'connected',
        authenticated: true,
        runtimeReachable: true,
        remedy: null,
        models,
        defaultModel: this.#defaultModel,
        detail: null,
      };
    } catch (err) {
      const error = toMessageError(err);
      const rejected = error.code === 'authentication_required';
      return {
        ...stored,
        authenticated: rejected ? false : null,
        runtimeReachable: error.code !== 'network',
        remedy: rejected ? 'replace_key' : 'retry',
        state:
          error.code === 'authentication_required'
            ? 'authentication_required'
            : error.code === 'rate_limited'
              ? 'rate_limited'
              : error.code === 'network'
                ? 'disconnected'
                : 'error',
        detail: error.message,
      };
    }
  }

  async *stream(input: TurnInput): AsyncGenerator<RuntimeEvent> {
    const apiKey = await this.#credentials.get();
    if (apiKey === null) {
      yield {
        type: 'error',
        error: {
          code: 'authentication_required',
          message: 'API anahtarı kayıtlı değil.',
          retryable: false,
        },
      };
      return;
    }
    // A conversation without a model uses the provider's default (contract: Conversation.model).
    const model = input.model ?? this.#defaultModel;
    if (model === null) {
      yield {
        type: 'error',
        error: {
          code: 'unsupported',
          message: 'Bu sağlayıcı için bir model seçilmeli.',
          retryable: false,
        },
      };
      return;
    }
    const abort = new AbortController();
    this.#running.add(abort);
    const onAbort = (): void => abort.abort();
    input.signal.addEventListener('abort', onAbort, { once: true });
    try {
      yield {
        type: 'session',
        sessionId: null,
        // Stateless API: sending the stored history IS its ordinary way of continuing.
        mode: input.history.length > 0 ? 'native' : 'new',
      };
      const history = fitHistory(input.history).items;
      // A trimmed history can begin with an answer; the API wants a user turn first.
      while (history[0]?.role === 'assistant') history.shift();
      const stream = this.#client(apiKey).messages.stream(
        {
          model,
          max_tokens: Math.min(MAX_TOKENS, this.#maxTokens.get(model) ?? FALLBACK_MAX_TOKENS),
          system: SYSTEM_PROMPT,
          messages: [
            ...history.map((item) => ({
              role: item.role,
              content: item.text,
            })),
            { role: 'user' as const, content: input.prompt },
          ],
        },
        { signal: abort.signal },
      );
      for await (const event of stream) {
        if (input.signal.aborted) return;
        if (event.type === 'message_start') yield { type: 'model', model: event.message.model };
        else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta')
          yield { type: 'text', text: event.delta.text };
      }
      const final = await stream.finalMessage();
      if (final.stop_reason === 'refusal') {
        yield {
          type: 'error',
          error: {
            code: 'refusal',
            message: 'Model bu isteği yanıtlamayı reddetti.',
            retryable: false,
          },
        };
        return;
      }
      yield {
        type: 'done',
        stopReason: final.stop_reason,
        usage: {
          inputTokens:
            final.usage.input_tokens +
            (final.usage.cache_read_input_tokens ?? 0) +
            (final.usage.cache_creation_input_tokens ?? 0),
          outputTokens: final.usage.output_tokens,
          cacheReadTokens: final.usage.cache_read_input_tokens ?? 0,
        },
      };
    } catch (err) {
      if (!input.signal.aborted) yield { type: 'error', error: toMessageError(err) };
    } finally {
      input.signal.removeEventListener('abort', onAbort);
      abort.abort();
      this.#running.delete(abort);
    }
  }

  async dispose(): Promise<void> {
    for (const abort of this.#running) abort.abort();
    this.#running.clear();
  }
}
