import {
  CancelResponse,
  Conversation,
  ConversationDetail,
  ConversationListResponse,
  Draft,
  ErrorCode,
  HealthResponse,
  Message,
  MessageListResponse,
  MetaResponse,
  PreferenceResponse,
  PreferencesResponse,
  ReadinessResponse,
  SendAccepted,
  WorkspaceLayoutsReset,
  WorkspaceLayoutsSummary,
  type ConversationListStatus,
  type CreateConversationRequest,
  type EditMessageRequest,
  type Json,
  type PreferenceScope,
  type RetryMessageRequest,
  type SendMessageRequest,
  type UpdateConversationRequest,
} from '@studio/contracts';
import { z } from 'zod';
import { t } from '../i18n';

/**
 * Why a request failed:
 * - network: no response at all (server down, refused, DNS)
 * - timeout: aborted by our own deadline
 * - api: the server answered with a contract `ApiError` body
 * - http: a non-2xx answer without a contract body (for example the dev proxy's 502)
 * - invalid_response: 2xx, but the body does not match the contract schema
 */
export type ApiFailureKind = 'network' | 'timeout' | 'api' | 'http' | 'invalid_response';

/**
 * The error envelope as this client reads it. `code` is deliberately an open string: a newer
 * server may send a code this build does not know, and that must still surface as a typed
 * error with its message and request id rather than as an unreadable response.
 */
const ErrorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: z.string(),
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});

export class ApiClientError extends Error {
  readonly kind: ApiFailureKind;
  readonly status: number | undefined;
  /** Contract error code; 'unknown' when the server sent a code this client does not know. */
  readonly code: ErrorCode | 'unknown' | undefined;
  /** The code exactly as the server sent it. */
  readonly serverCode: string | undefined;
  readonly requestId: string | undefined;
  readonly details: { path: string; message: string }[] | undefined;

  constructor(
    kind: ApiFailureKind,
    message: string,
    extra: {
      status?: number;
      code?: ErrorCode | 'unknown';
      serverCode?: string;
      requestId?: string;
      details?: { path: string; message: string }[];
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: extra.cause });
    this.name = 'ApiClientError';
    this.kind = kind;
    this.status = extra.status;
    this.code = extra.code;
    this.serverCode = extra.serverCode;
    this.requestId = extra.requestId;
    this.details = extra.details;
  }

  /** True when the server could not be reached, as opposed to it rejecting the request. */
  get isUnreachable(): boolean {
    return (
      this.kind === 'network' ||
      this.kind === 'timeout' ||
      (this.kind === 'http' && (this.status ?? 0) >= 500)
    );
  }

  /** 409 `conversation_busy`: the conversation already has a reply in progress. */
  get isConversationBusy(): boolean {
    return this.kind === 'api' && this.code === 'conversation_busy';
  }

  /** K-429, 403 `role_forbidden`: the person's role does not do this (an administrator does). */
  get isRoleForbidden(): boolean {
    return this.kind === 'api' && this.serverCode === 'role_forbidden';
  }

  /** 503 `provider_unavailable`: no connected provider; `message` carries the real reason. */
  get isProviderUnavailable(): boolean {
    return this.kind === 'api' && this.code === 'provider_unavailable';
  }
}

export interface ApiClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  /**
   * Deadline for requests that start a model call (create, send, edit, retry). They answer 202
   * as soon as the message is stored, but must not be cut off by the short read deadline.
   */
  sendTimeoutMs?: number;
}

/**
 * `RequestInit` plus a per-request deadline that replaces the client's default. A `signal`
 * (a cancelled query) ends the request as well; the deadline still applies.
 */
export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
}

/** For reads a caller may give up on (`useQuery` hands its `signal` to the query function). */
export interface ReadOptions {
  signal?: AbortSignal;
}

/**
 * Where a REST answer sits on the event stream: the server's last event sequence and process id
 * when it answered (`x-studio-sequence`, `x-studio-boot-id`). Null when the header is absent.
 */
export interface Watermark {
  sequence: number | null;
  bootId: string | null;
}

export interface Stamped<T> {
  data: T;
  watermark: Watermark;
}

export const SEQUENCE_HEADER = 'x-studio-sequence';
export const BOOT_ID_HEADER = 'x-studio-boot-id';
export const DEFAULT_SEND_TIMEOUT_MS = 30_000;

export function readWatermark(headers: Headers): Watermark {
  const raw = headers.get(SEQUENCE_HEADER);
  const sequence = raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw) : null;
  const bootId = headers.get(BOOT_ID_HEADER);
  return {
    sequence: sequence !== null && Number.isSafeInteger(sequence) ? sequence : null,
    bootId: bootId !== null && bootId !== '' ? bootId : null,
  };
}

/** Options of the calls that start a model request. */
export interface SendOptions {
  timeoutMs?: number;
}

export interface WriteOptions {
  /** Lets the request outlive the page (tab hidden or closing). */
  keepalive?: boolean;
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient(options: ApiClientOptions = {}) {
  const baseUrl = options.baseUrl ?? '';
  const defaultTimeoutMs = options.timeoutMs ?? 5000;
  const sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const doFetch: typeof fetch = (input, init) => (options.fetch ?? globalThis.fetch)(input, init);

  async function send(path: string, options: RequestOptions = {}): Promise<Response> {
    const { timeoutMs = defaultTimeoutMs, signal: given, ...init } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const giveUp = () => controller.abort();
    if (given?.aborted) {
      clearTimeout(timer);
      throw new ApiClientError('network', `Request cancelled: ${path}`);
    }
    given?.addEventListener('abort', giveUp, { once: true });
    try {
      return await doFetch(baseUrl + path, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          ...(init.body !== null && init.body !== undefined
            ? { 'content-type': 'application/json' }
            : {}),
          ...init.headers,
        },
      });
    } catch (cause) {
      // Given up by the caller: nobody waits for this answer, and it is not a timeout.
      if (given?.aborted)
        throw new ApiClientError('network', `Request cancelled: ${path}`, { cause });
      if (controller.signal.aborted) {
        throw new ApiClientError('timeout', `Request timed out after ${timeoutMs}ms: ${path}`, {
          cause,
        });
      }
      throw new ApiClientError('network', `Server unreachable: ${path}`, { cause });
    } finally {
      clearTimeout(timer);
      given?.removeEventListener('abort', giveUp);
    }
  }

  async function readJson(response: Response): Promise<unknown> {
    const text = await response.text().catch(() => '');
    if (text === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }

  async function failure(response: Response, body: unknown): Promise<ApiClientError> {
    const parsed = ErrorEnvelope.safeParse(body);
    if (parsed.success) {
      const { code, message, requestId, details } = parsed.data.error;
      const known = ErrorCode.safeParse(code);
      // K-429: a role's refusal reads the same wherever it surfaces. Keyed on the CODE: the
      // server's sentence may carry a hint after it, and every surface shows `message`.
      const text = code === 'role_forbidden' ? t('roles.forbidden') : message;
      return new ApiClientError('api', text, {
        status: response.status,
        code: known.success ? known.data : 'unknown',
        serverCode: code,
        requestId,
        details,
      });
    }
    return new ApiClientError('http', `HTTP ${response.status}`, { status: response.status });
  }

  function parse<T>(schema: z.ZodType<T>, body: unknown, path: string, status: number): T {
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ApiClientError(
        'invalid_response',
        `Response does not match the contract: ${path}`,
        {
          status,
          cause: parsed.error,
        },
      );
    }
    return parsed.data;
  }

  /** Like `request`, and also returns the answer's event-stream watermark. */
  async function requestStamped<T>(
    schema: z.ZodType<T>,
    path: string,
    init?: RequestOptions,
  ): Promise<Stamped<T>> {
    const response = await send(path, init);
    const body = await readJson(response);
    if (!response.ok) throw await failure(response, body);
    return {
      data: parse(schema, body, path, response.status),
      watermark: readWatermark(response.headers),
    };
  }

  async function request<T>(schema: z.ZodType<T>, path: string, init?: RequestOptions): Promise<T> {
    return (await requestStamped(schema, path, init)).data;
  }

  /**
   * For answers that are not JSON (an image, a file): the `Response` of a 2xx answer, body
   * unread. The deadline covers the wait for the answer's headers, not reading the body.
   */
  async function requestRaw(path: string, init?: RequestOptions): Promise<Response> {
    const response = await send(path, init);
    if (!response.ok) throw await failure(response, await readJson(response));
    return response;
  }

  /**
   * For an answer that comes line by line (one JSON value per line): `onLine` gets each as it
   * arrives. The deadline covers the whole answer, not only its headers. A server that answers
   * with one JSON body instead resolves to that body; line by line it resolves to undefined.
   */
  async function requestLines(
    path: string,
    init: RequestOptions,
    onLine: (value: unknown) => void,
  ): Promise<unknown> {
    const { timeoutMs = defaultTimeoutMs, signal: given, ...rest } = init;
    const controller = new AbortController();
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      controller.abort();
    }, timeoutMs);
    const giveUp = () => controller.abort();
    if (given?.aborted) giveUp();
    given?.addEventListener('abort', giveUp, { once: true });
    // Once the headers are in, `send` no longer ends the request; ending its body does.
    let body: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const end = () => void body?.cancel().catch(() => undefined);
    controller.signal.addEventListener('abort', end, { once: true });
    try {
      const response = await requestRaw(path, { ...rest, signal: controller.signal, timeoutMs });
      if (!response.headers.get('content-type')?.includes('ndjson') || response.body === null)
        return await readJson(response);
      body = response.body.getReader();
      const decoder = new TextDecoder();
      let unread = '';
      const take = (line: string) => {
        if (line.trim() === '') return;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch (cause) {
          throw new ApiClientError('invalid_response', `Unreadable line: ${path}`, { cause });
        }
        onLine(value);
      };
      for (;;) {
        controller.signal.throwIfAborted();
        const { done, value } = await body.read();
        controller.signal.throwIfAborted();
        unread += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = unread.split('\n');
        unread = lines.pop() ?? '';
        lines.forEach(take);
        if (done) break;
      }
      take(unread);
      return undefined;
    } catch (cause) {
      if (late)
        throw new ApiClientError('timeout', `Request timed out after ${timeoutMs}ms: ${path}`, {
          cause,
        });
      if (cause instanceof ApiClientError) throw cause;
      throw new ApiClientError(
        'network',
        given?.aborted ? `Request cancelled: ${path}` : `Server unreachable: ${path}`,
        { cause },
      );
    } finally {
      clearTimeout(timer);
      given?.removeEventListener('abort', giveUp);
      end();
    }
  }

  /** For answers without a body (204). */
  async function requestEmpty(path: string, init?: RequestOptions): Promise<void> {
    const response = await send(path, init);
    if (!response.ok) throw await failure(response, await readJson(response));
  }

  const json = (value: unknown) => JSON.stringify(value);
  const seg = encodeURIComponent;
  const query = (params: Record<string, string | number | undefined>) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const text = search.toString();
    return text === '' ? '' : `?${text}`;
  };
  const conversationPath = (id: string) => `/api/conversations/${seg(id)}`;
  const post = (body: unknown, write: SendOptions = {}): RequestOptions => ({
    method: 'POST',
    body: json(body),
    timeoutMs: write.timeoutMs ?? sendTimeoutMs,
  });

  return {
    /** Contract-checked request, for API modules that live beside this one (`providers.ts`). */
    request,
    /** The same, with the answer's `x-studio-sequence` / `x-studio-boot-id` watermark. */
    requestStamped,
    /** For answers without a body (204), such as a delete. */
    requestEmpty,
    /** For answers that are not JSON (a live frame, an evidence file). */
    requestRaw,
    /** For an answer that comes line by line (`application/x-ndjson`). */
    requestLines,

    health: () => request(HealthResponse, '/api/health'),

    /** A not-ready server may answer 503 with a valid readiness body; that is data, not an error. */
    async ready(): Promise<ReadinessResponse> {
      const response = await send('/api/ready');
      const body = await readJson(response);
      const parsed = ReadinessResponse.safeParse(body);
      if (parsed.success) return parsed.data;
      if (!response.ok) throw await failure(response, body);
      return parse(ReadinessResponse, body, '/api/ready', response.status);
    },

    meta: () => request(MetaResponse, '/api/meta'),

    getPreferences: (scope: PreferenceScope) =>
      request(PreferencesResponse, `/api/preferences/${seg(scope)}`),

    putPreference: (scope: PreferenceScope, key: string, value: Json, write: WriteOptions = {}) =>
      request(PreferenceResponse, `/api/preferences/${seg(scope)}/${seg(key)}`, {
        method: 'PUT',
        body: json({ value }),
        keepalive: write.keepalive === true,
      }),

    /** B71-02: which stored workspace layouts differ from the default. */
    workspaceLayouts: () => request(WorkspaceLayoutsSummary, '/api/workspace-layouts'),

    /** B71-02: deletes the user-wide layout and every conversation's layout record. */
    resetWorkspaceLayouts: () =>
      request(WorkspaceLayoutsReset, '/api/workspace-layouts', { method: 'DELETE' }),

    /** An absent draft is not an error: it answers with empty text and `updatedAt: null`. */
    getDraft: (id: string) => request(Draft, `/api/drafts/${seg(id)}`),

    /** Writing empty text deletes the draft on the server. */
    putDraft: (id: string, text: string, write: WriteOptions = {}) =>
      request(Draft, `/api/drafts/${seg(id)}`, {
        method: 'PUT',
        body: json({ text }),
        keepalive: write.keepalive === true,
      }),

    /* ---- Conversations: every answer carries its watermark ---- */

    /** One page, newest `updatedAt` first. `nextCursor` is null on the last page. */
    listConversations: (
      params: {
        archived?: boolean;
        limit?: number;
        cursor?: string | null;
        /** K-450: search in title and Jira key (and the owner's name, for an administrator). */
        q?: string;
        scope?: 'mine' | 'all';
        status?: ConversationListStatus;
        /** K-450: adds `total` to the answer. */
        includeTotal?: boolean;
        /** K-450: adds `counts`, for which the server finds every listed conversation's result. */
        includeCounts?: boolean;
        /** K-450: adds `summary` (Jira key, platforms, last run, open question) to each row. */
        include?: 'summary';
      } = {},
    ) =>
      requestStamped(
        ConversationListResponse,
        `/api/conversations${query({
          archived: params.archived === undefined ? undefined : String(params.archived),
          limit: params.limit,
          cursor: params.cursor ?? undefined,
          q: params.q === undefined || params.q === '' ? undefined : params.q,
          scope: params.scope,
          status: params.status,
          includeTotal: params.includeTotal === true ? '1' : undefined,
          includeCounts: params.includeCounts === true ? '1' : undefined,
          include: params.include,
        })}`,
      ),

    /** Opens a conversation with its first message. Answers 202; the reply streams as events. */
    createConversation: (body: CreateConversationRequest, write?: SendOptions) =>
      requestStamped(SendAccepted, '/api/conversations', post(body, write)),

    /** Answers 202. Sending again with the same `clientRequestId` returns the first result. */
    sendMessage: (conversationId: string, body: SendMessageRequest, write?: SendOptions) =>
      requestStamped(
        SendAccepted,
        `${conversationPath(conversationId)}/messages`,
        post(body, write),
      ),

    /** The conversation and its newest messages (oldest first). */
    getConversation: (conversationId: string, params: { limit?: number } = {}) =>
      requestStamped(
        ConversationDetail,
        `${conversationPath(conversationId)}${query({ limit: params.limit })}`,
      ),

    /** Older messages, before the oldest one already loaded. */
    listMessages: (conversationId: string, params: { before?: string; limit?: number } = {}) =>
      requestStamped(
        MessageListResponse,
        `${conversationPath(conversationId)}/messages${query({
          before: params.before,
          limit: params.limit,
        })}`,
      ),

    /** One message; for a reply in progress, its text so far. */
    getMessage: (conversationId: string, messageId: string) =>
      requestStamped(Message, `${conversationPath(conversationId)}/messages/${seg(messageId)}`),

    updateConversation: (conversationId: string, patch: UpdateConversationRequest) =>
      requestStamped(Conversation, conversationPath(conversationId), {
        method: 'PATCH',
        body: json(patch),
      }),

    /** 204. The server also deletes the conversation's draft. */
    deleteConversation: (conversationId: string) =>
      requestEmpty(conversationPath(conversationId), { method: 'DELETE' }),

    /** Stops the reply in progress. Repeatable: `cancelled` is false when nothing was running. */
    cancelConversation: (conversationId: string) =>
      requestStamped(CancelResponse, `${conversationPath(conversationId)}/cancel`, {
        method: 'POST',
      }),

    /** Replaces a user message and everything after it with a new message and reply. */
    editMessage: (
      conversationId: string,
      messageId: string,
      body: EditMessageRequest,
      write?: SendOptions,
    ) =>
      requestStamped(
        SendAccepted,
        `${conversationPath(conversationId)}/messages/${seg(messageId)}/edit`,
        post(body, write),
      ),

    /** Replaces the last assistant message with a new reply; the user message is not repeated. */
    retryMessage: (
      conversationId: string,
      messageId: string,
      body: RetryMessageRequest,
      write?: SendOptions,
    ) =>
      requestStamped(
        SendAccepted,
        `${conversationPath(conversationId)}/messages/${seg(messageId)}/retry`,
        post(body, write),
      ),
  };
}

export const api = createApiClient();
