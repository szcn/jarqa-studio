/**
 * Thin HTTP client of the self-hosted Hindsight API (1.3.3, `/openapi.json`). FAZ 7.3.
 *
 * - Loopback only: the origin is checked here again, whatever the caller passes (K-163).
 * - The API key comes from a provider (the keychain in production) per call, is cached for a few
 *   minutes in memory and dropped on 401; it is never logged, returned or put in an error.
 * - Nothing here logs. Errors carry an HTTP status and a code only, never a response body
 *   (Hindsight's error detail may echo document text).
 * - Every request has a time limit; callers may also pass their own abort signal.
 */
import type { KnowledgeErrorCode } from '@studio/contracts';
import { isClusterInternalHost, isLoopbackHost } from '../config.ts';

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** What went wrong talking to Hindsight. `transient`: worth a retry with backoff. */
export class KnowledgeServiceError extends Error {
  override name = 'KnowledgeServiceError';
  readonly code: KnowledgeErrorCode;
  readonly status: number | null;
  readonly transient: boolean;

  constructor(code: KnowledgeErrorCode, status: number | null, transient: boolean) {
    super(`knowledge service: ${code}${status === null ? '' : ` (HTTP ${status})`}`);
    this.code = code;
    this.status = status;
    this.transient = transient;
  }
}

export interface HindsightClientOptions {
  /** `config.knowledge.url`: a loopback origin. */
  url: string;
  /** The API key (keychain). Null: no key stored. */
  apiKey: () => Promise<string | null>;
  /** K-376 (shared installation): the origin may be a cluster-internal name or any https one. */
  clusterInternal?: boolean | undefined;
  fetch?: FetchLike;
  /** Ordinary calls (health, list, delete, recall). Default 10 s. */
  timeoutMs?: number;
  /** Synchronous retain (LLM extraction runs inside the request). Default 10 min. */
  retainTimeoutMs?: number;
  /** Largest response body read. Default 8 MiB. */
  maxResponseBytes?: number;
}

export interface RetainItem {
  documentId: string;
  /** Markdown as it goes to the bank (masked only when the source turns masking on, K-187). */
  content: string;
  /** Short context line (kind · title); never a host name. */
  context: string;
  /** Hindsight metadata: string → string (`knowledge/metadata.ts`). */
  metadata: Record<string, string>;
  tags: string[];
  /** ISO time the content is about (source update time); null = now. */
  timestamp: string | null;
}

export interface BankSettings {
  /** False for `local_only` banks: no background LLM work after retain (K-184). */
  enableObservations: boolean;
  retainMission?: string;
  /**
   * K-218: true = the settings are written even when the bank exists (a `local_only` bank must
   * never run observations, whoever changed it). False = written only when the bank is created;
   * an existing bank's configuration (an operator turned observations off, K-218) is kept.
   */
  enforce: boolean;
}

export interface HindsightDocument {
  id: string;
  contentHash: string | null;
  updatedAt: string | null;
  metadata: Record<string, string>;
  tags: string[];
  memoryUnits: number;
}

export interface RecallHit {
  id: string;
  text: string;
  type: string | null;
  documentId: string | null;
  metadata: Record<string, string>;
  tags: string[];
  /** FAZ 7.4: Hindsight's chunk id (`<bank>_<document>_<n>`); null when absent. */
  chunkId?: string | null;
  /** FAZ 7.4: an observation's source facts (ids); empty for a world/experience fact. */
  sourceFactIds?: string[];
  /** FAZ 7.4: the final ranking score (0–1); null when absent. */
  score?: number | null;
}

/** FAZ 7.4: a recall with the source facts of its observations (`include.source_facts`). */
export interface DetailedRecall {
  hits: RecallHit[];
  /** Source facts by id (the facts observations were consolidated from). */
  sourceFacts: Map<string, RecallHit>;
}

/** FAZ 7.4: a reflect answer (`/reflect`). Text only goes to the caller, never to a log. */
export interface ReflectAnswer {
  text: string;
  abstained: boolean;
  /** Facts the answer was based on (`based_on.memories`). */
  basedOn: RecallHit[];
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETAIN_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_RESPONSE = 8 * 1024 * 1024;
const KEY_TTL_MS = 5 * 60_000;

/** Bank ids are already validated by the contract; path segments are encoded anyway. */
const seg = (value: string): string => encodeURIComponent(value);

function stringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value === null || typeof value !== 'object') return out;
  for (const [key, inner] of Object.entries(value as Record<string, unknown>))
    if (typeof inner === 'string') out[key] = inner;
  return out;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function hitOf(hit: Record<string, unknown>): RecallHit {
  const scores = hit.scores as { final?: unknown } | null | undefined;
  return {
    id: str(hit.id) ?? '',
    text: str(hit.text) ?? '',
    type: str(hit.type),
    documentId: str(hit.document_id),
    metadata: stringMap(hit.metadata),
    tags: strings(hit.tags),
    chunkId: str(hit.chunk_id),
    sourceFactIds: strings(hit.source_fact_ids),
    score: typeof scores?.final === 'number' ? scores.final : null,
  };
}

export class HindsightClient {
  readonly #origin: string;
  readonly #apiKey: () => Promise<string | null>;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #retainTimeoutMs: number;
  readonly #maxResponse: number;
  #key: { value: string; at: number } | null = null;

  constructor(options: HindsightClientOptions) {
    const url = new URL(options.url);
    // K-376: on a shared installation the service may be another workload of the cluster. Plain
    // http still never leaves the cluster; any other name or address is https.
    const ok = options.clusterInternal
      ? url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          (isLoopbackHost(url.hostname) || isClusterInternalHost(url.hostname)))
      : isLoopbackHost(url.hostname) && (url.protocol === 'http:' || url.protocol === 'https:');
    if (!ok)
      throw new Error(
        options.clusterInternal
          ? 'the knowledge service is reached over loopback, a cluster-internal name or https only'
          : 'the knowledge service is reached over loopback only',
      );
    this.#origin = url.origin;
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retainTimeoutMs = options.retainTimeoutMs ?? DEFAULT_RETAIN_TIMEOUT_MS;
    this.#maxResponse = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE;
  }

  async #authKey(): Promise<string> {
    if (this.#key && Date.now() - this.#key.at < KEY_TTL_MS) return this.#key.value;
    const value = await this.#apiKey();
    if (value === null || value === '')
      throw new KnowledgeServiceError('knowledge_auth', null, false);
    this.#key = { value, at: Date.now() };
    return value;
  }

  async #request(
    method: string,
    pathname: string,
    options: {
      body?: unknown;
      signal?: AbortSignal | undefined;
      timeoutMs?: number;
      auth?: boolean;
      /** Statuses returned to the caller instead of thrown. */
      accept?: number[];
    } = {},
  ): Promise<{ status: number; json: unknown }> {
    const auth = options.auth ?? true;
    for (let attempt = 0; ; attempt += 1) {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (auth) headers.authorization = `Bearer ${await this.#authKey()}`;
      if (options.body !== undefined) headers['content-type'] = 'application/json';
      const timeout = AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.#fetch(`${this.#origin}${pathname}`, {
          method,
          headers,
          ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
          signal,
          redirect: 'error',
        });
      } catch {
        if (options.signal?.aborted) throw new KnowledgeServiceError('cancelled', null, false);
        throw new KnowledgeServiceError('knowledge_unavailable', null, true);
      }
      // A rotated key: read it again once.
      if (response.status === 401 && auth && attempt === 0) {
        await response.body?.cancel().catch(() => {});
        this.#key = null;
        continue;
      }
      const json = await this.#readJson(response);
      if (response.ok || options.accept?.includes(response.status))
        return { status: response.status, json };
      throw HindsightClient.errorFor(response.status);
    }
  }

  static errorFor(status: number): KnowledgeServiceError {
    if (status === 401 || status === 403)
      return new KnowledgeServiceError('knowledge_auth', status, false);
    if (status === 429) return new KnowledgeServiceError('knowledge_rate_limited', status, true);
    if (status === 408 || status >= 500)
      return new KnowledgeServiceError('knowledge_unavailable', status, true);
    return new KnowledgeServiceError('knowledge_rejected', status, false);
  }

  async #readJson(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > this.#maxResponse) {
        await reader.cancel().catch(() => {});
        throw new KnowledgeServiceError('knowledge_bad_response', response.status, false);
      }
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim() === '') return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      if (!response.ok) return null;
      throw new KnowledgeServiceError('knowledge_bad_response', response.status, false);
    }
  }

  /* ------------------------------------------------------------- service */

  async health(signal?: AbortSignal): Promise<boolean> {
    const { json } = await this.#request('GET', '/health', { auth: false, signal });
    return (json as { status?: unknown } | null)?.status === 'healthy';
  }

  async version(signal?: AbortSignal): Promise<string | null> {
    const { json } = await this.#request('GET', '/version', { auth: false, signal });
    return str((json as { api_version?: unknown } | null)?.api_version);
  }

  /* --------------------------------------------------------------- banks */

  /**
   * Creates the bank with its settings (`PUT /v1/default/banks/{id}`). An existing bank is left as
   * it is unless `settings.enforce` (K-218): its configuration may have been changed on purpose.
   */
  async ensureBank(bank: string, settings: BankSettings, signal?: AbortSignal): Promise<void> {
    if (!settings.enforce && (await this.listBanks(signal)).includes(bank)) return;
    await this.#request('PUT', `/v1/default/banks/${seg(bank)}`, {
      body: {
        enable_observations: settings.enableObservations,
        ...(settings.retainMission ? { retain_mission: settings.retainMission } : {}),
      },
      signal,
    });
  }

  /** Test and smoke cleanup only; no route deletes a whole bank. */
  async deleteBank(bank: string, signal?: AbortSignal): Promise<boolean> {
    const { status } = await this.#request('DELETE', `/v1/default/banks/${seg(bank)}`, {
      signal,
      accept: [404],
    });
    return status !== 404;
  }

  /* ----------------------------------------------------------- documents */

  /**
   * Synchronous retain (`async: false`): Hindsight extracts facts inside the request, so the
   * LLM profile checked just before is the one that processes the content. An existing document
   * with the same id is replaced (Hindsight's native upsert).
   */
  async retain(bank: string, items: readonly RetainItem[], signal?: AbortSignal): Promise<void> {
    const { json } = await this.#request('POST', `/v1/default/banks/${seg(bank)}/memories`, {
      body: {
        async: false,
        items: items.map((item) => ({
          content: item.content,
          context: item.context,
          document_id: item.documentId,
          metadata: item.metadata,
          tags: item.tags,
          ...(item.timestamp ? { timestamp: item.timestamp } : {}),
          update_mode: 'replace',
        })),
      },
      signal,
      timeoutMs: this.#retainTimeoutMs,
    });
    if ((json as { success?: unknown } | null)?.success !== true)
      throw new KnowledgeServiceError('knowledge_bad_response', 200, false);
  }

  /**
   * Deletes a document with its memory units, links and the observations built on them
   * (Hindsight's native cascade). `false`: it was not there (already gone).
   */
  async deleteDocument(bank: string, documentId: string, signal?: AbortSignal): Promise<boolean> {
    const { status } = await this.#request(
      'DELETE',
      `/v1/default/banks/${seg(bank)}/documents/${seg(documentId)}`,
      { signal, accept: [404] },
    );
    return status !== 404;
  }

  /** One document's stored text (unmasked unless the source masks, K-187); null when it is not there. */
  async documentText(
    bank: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; contentHash: string | null } | null> {
    const { status, json } = await this.#request(
      'GET',
      `/v1/default/banks/${seg(bank)}/documents/${seg(documentId)}`,
      { signal, accept: [404] },
    );
    if (status === 404) return null;
    const doc = json as { original_text?: unknown; content_hash?: unknown } | null;
    return { text: str(doc?.original_text) ?? '', contentHash: str(doc?.content_hash) };
  }

  /** One page of a bank's documents. A bank that does not exist has none. */
  async listDocuments(
    bank: string,
    page: { limit?: number; cursor?: string | null; q?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ items: HindsightDocument[]; next: string | null; total: number }> {
    const query = new URLSearchParams({ limit: String(page.limit ?? 100) });
    if (page.cursor) query.set('cursor', page.cursor);
    if (page.q) query.set('q', page.q);
    const { status, json } = await this.#request(
      'GET',
      `/v1/default/banks/${seg(bank)}/documents?${query.toString()}`,
      { signal, accept: [404] },
    );
    if (status === 404) return { items: [], next: null, total: 0 };
    const body = json as { items?: unknown; next_cursor?: unknown; total?: unknown } | null;
    const items = Array.isArray(body?.items) ? (body.items as Record<string, unknown>[]) : [];
    return {
      items: items.map((item) => ({
        id: str(item.id) ?? '',
        contentHash: str(item.content_hash),
        updatedAt: str(item.updated_at),
        metadata: stringMap(item.document_metadata),
        tags: strings(item.tags),
        memoryUnits: typeof item.memory_unit_count === 'number' ? item.memory_unit_count : 0,
      })),
      next: str(body?.next_cursor),
      total: typeof body?.total === 'number' ? body.total : items.length,
    };
  }

  /**
   * How many documents a bank holds, from one keyed `…/documents?limit=1` (its `total`). Unlike
   * `listDocuments`, a bank that does not exist (404) is told apart from an empty one.
   */
  async documentCount(
    bank: string,
    signal?: AbortSignal,
  ): Promise<{ exists: boolean; total: number }> {
    const { status, json } = await this.#request(
      'GET',
      `/v1/default/banks/${seg(bank)}/documents?limit=1`,
      { signal, accept: [404] },
    );
    if (status === 404) return { exists: false, total: 0 };
    const total = (json as { total?: unknown } | null)?.total;
    if (typeof total !== 'number' || !Number.isInteger(total) || total < 0)
      throw new KnowledgeServiceError('knowledge_bad_response', status, false);
    return { exists: true, total };
  }

  /** FAZ 7.4: the ids of the banks that exist (`GET /v1/default/banks`). */
  async listBanks(signal?: AbortSignal): Promise<string[]> {
    const { json } = await this.#request('GET', '/v1/default/banks?limit=500', { signal });
    const banks = (json as { banks?: unknown } | null)?.banks;
    if (!Array.isArray(banks))
      throw new KnowledgeServiceError('knowledge_bad_response', 200, false);
    return (banks as Record<string, unknown>[])
      .map((bank) => str(bank.bank_id))
      .filter((id): id is string => id !== null);
  }

  /** FAZ 7.4: one document's text and metadata; null when it is not there. */
  async document(
    bank: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; metadata: Record<string, string>; tags: string[] } | null> {
    const { status, json } = await this.#request(
      'GET',
      `/v1/default/banks/${seg(bank)}/documents/${seg(documentId)}`,
      { signal, accept: [404] },
    );
    if (status === 404) return null;
    const doc = json as Record<string, unknown> | null;
    return {
      text: str(doc?.original_text) ?? '',
      metadata: stringMap(doc?.document_metadata),
      tags: strings(doc?.tags),
    };
  }

  /* -------------------------------------------------------------- recall */

  /**
   * FAZ 7.4: recall with the source facts of observations, under the caller's own time limit
   * (the gateway's: what is left of the question's one limit). No LLM is used. Measured on the
   * company banks: p50 10.9 s (Confluence) and 12.8 s (Jira), 98% of it the cross-encoder
   * (measured on a local Hindsight).
   */
  async recallDetailed(
    bank: string,
    query: string,
    options: {
      budget?: 'low' | 'mid' | 'high';
      maxTokens?: number;
      tags?: string[];
      timeoutMs?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<DetailedRecall> {
    const { json } = await this.#request('POST', `/v1/default/banks/${seg(bank)}/memories/recall`, {
      body: {
        query,
        budget: options.budget ?? 'mid',
        max_tokens: options.maxTokens ?? 2048,
        include: { entities: null, source_facts: { max_tokens: 4096 } },
        ...(options.tags && options.tags.length > 0
          ? { tags: options.tags, tags_match: 'any_strict' }
          : {}),
      },
      signal,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const body = json as { results?: unknown; source_facts?: unknown } | null;
    if (!Array.isArray(body?.results))
      throw new KnowledgeServiceError('knowledge_bad_response', 200, false);
    const sourceFacts = new Map<string, RecallHit>();
    if (body.source_facts !== null && typeof body.source_facts === 'object')
      for (const [id, fact] of Object.entries(body.source_facts as Record<string, unknown>))
        if (fact !== null && typeof fact === 'object')
          sourceFacts.set(id, hitOf(fact as Record<string, unknown>));
    return { hits: (body.results as Record<string, unknown>[]).map(hitOf), sourceFacts };
  }

  /**
   * FAZ 7.4: reflect. Hindsight's LLM writes the answer (the active profile: local or the
   * subscription bridge). The gateway decides whether the bank may be reflected on (K-225).
   */
  async reflect(
    bank: string,
    query: string,
    options: { budget?: 'low' | 'mid'; timeoutMs?: number } = {},
    signal?: AbortSignal,
  ): Promise<ReflectAnswer> {
    const { json } = await this.#request('POST', `/v1/default/banks/${seg(bank)}/reflect`, {
      body: {
        query,
        budget: options.budget ?? 'low',
        max_tokens: 2048,
        include: { facts: {} },
      },
      signal,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const body = json as { text?: unknown; abstained?: unknown; based_on?: unknown } | null;
    if (typeof body?.text !== 'string')
      throw new KnowledgeServiceError('knowledge_bad_response', 200, false);
    const memories = (body.based_on as { memories?: unknown } | null | undefined)?.memories;
    return {
      text: body.text,
      abstained: body.abstained === true,
      basedOn: Array.isArray(memories) ? (memories as Record<string, unknown>[]).map(hitOf) : [],
    };
  }

  async recall(
    bank: string,
    query: string,
    options: { budget?: 'low' | 'mid' | 'high'; maxTokens?: number; tags?: string[] } = {},
    signal?: AbortSignal,
  ): Promise<RecallHit[]> {
    const { json } = await this.#request('POST', `/v1/default/banks/${seg(bank)}/memories/recall`, {
      body: {
        query,
        budget: options.budget ?? 'mid',
        max_tokens: options.maxTokens ?? 2048,
        ...(options.tags ? { tags: options.tags, tags_match: 'any_strict' } : {}),
      },
      signal,
    });
    const results = (json as { results?: unknown } | null)?.results;
    if (!Array.isArray(results))
      throw new KnowledgeServiceError('knowledge_bad_response', 200, false);
    return (results as Record<string, unknown>[]).map((hit) => ({
      id: str(hit.id) ?? '',
      text: str(hit.text) ?? '',
      type: str(hit.type),
      documentId: str(hit.document_id),
      metadata: stringMap(hit.metadata),
      tags: strings(hit.tags),
    }));
  }
}
