/**
 * HTTP/API test motoru. Arayüz: `../ports.ts` (`HttpEngine`, `HttpSession`); kurallar:
 * `docs/EXECUTION.md`. Oturum koşu başınadır: `extract` değişkenlerini ve yüklenen OpenAPI
 * belgesini bellekte tutar; veritabanına, olay yoluna ve diske dokunmaz.
 */
import type { EnvironmentProxy, HttpExchangeContent } from '@studio/contracts';

import type { CallOptions, HttpEngine, HttpSession, OriginPolicy, RawEvidence } from '../ports.ts';
import { createSocksFetch } from '../socks.ts';
import { checkAssertions } from './assertions.ts';
import { createValueMasker, maskUrl } from './mask.ts';
import { MAX_OPENAPI_BYTES, parseOpenApi } from './openapi.ts';
import type { LoadedOpenApi } from './openapi.ts';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_READ_BYTES,
  MAX_STORED_BODY_BYTES,
  MAX_TIMEOUT_MS,
  decodeBody,
  performRequest,
} from './request.ts';
import type { RequestConfig, SessionState } from './request.ts';
import { createTemplateResolver } from './template.ts';
import { send } from './transport.ts';
import type { FetchLike } from './transport.ts';

export interface HttpEngineOptions {
  /** Testte ya da özel ağ katmanında `fetch` yerine geçer (vekilsiz ortamlarda). */
  fetch?: FetchLike;
  /**
   * K-316: vekilli ortamın oturumu için `fetch` üreten işlev; varsayılan SOCKS5 istemcisi
   * (`../socks.ts`, uzak DNS). Yalnız testler değiştirir.
   */
  proxyFetch?: (proxy: EnvironmentProxy) => FetchLike;
  /** İstek ve çağrı zaman aşımı vermediğinde (varsayılan 30 sn; üst sınır 60 sn). */
  defaultTimeoutMs?: number;
  /** Yanıt gövdesinden okunacak en çok bayt (varsayılan 2 MB). */
  maxReadBytes?: number;
  /** Saklanan metin gövdenin en çok baytı (varsayılan 256 kB). */
  maxStoredBodyBytes?: number;
}

function abortError(): Error {
  return new DOMException('İşlem iptal edildi.', 'AbortError');
}

async function fetchOpenApi(
  policy: OriginPolicy,
  config: RequestConfig,
  state: SessionState,
  rawUrl: string,
  options: CallOptions,
): Promise<string> {
  const resolver = createTemplateResolver(state.variables, options.resolve);
  const urlText = resolver.text(rawUrl);
  const maskValue = createValueMasker(
    [...resolver.secrets].map(([name, value]) => ({ value, replacement: `{{secret:${name}}}` })),
  );
  let url: URL;
  try {
    url = new URL(urlText, policy.baseUrl);
  } catch {
    throw new Error(`Geçersiz OpenAPI adresi: ${maskUrl(urlText, maskValue)}`);
  }
  if (options.signal.aborted) throw abortError();

  const timeoutMs = Math.min(
    Math.max(1, options.timeoutMs ?? config.defaultTimeoutMs),
    MAX_TIMEOUT_MS,
  );
  const timeout = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort();
  }, timeoutMs);
  let failure: Error;
  try {
    const result = await send(
      {
        method: 'GET',
        url,
        headers: new Headers({ accept: 'application/json, application/yaml, text/yaml, */*' }),
        body: null,
      },
      policy,
      {
        fetch: config.fetch,
        signal: AbortSignal.any([options.signal, timeout.signal]),
        maxBytes: MAX_OPENAPI_BYTES + 1,
      },
    );
    if (result.kind === 'blocked') throw new Error(result.message);
    const { status, bytes, headers } = result.response;
    if (status < 200 || status > 299) {
      throw new Error(`OpenAPI belgesi alınamadı: sunucu ${status} döndü.`);
    }
    if (bytes.length > MAX_OPENAPI_BYTES) throw new Error('OpenAPI belgesi 5 MB sınırını aşıyor.');
    const text = decodeBody(bytes, headers.get('content-type') ?? 'text/plain', false);
    if (text === null) throw new Error('OpenAPI belgesi metin değil.');
    return text;
  } catch (error) {
    // Özgün hata `cause` olarak taşınmaz: iletisi maskesiz adres içerebilir.
    if (options.signal.aborted) failure = abortError();
    else if (timedOut) failure = new Error(`OpenAPI belgesi ${timeoutMs} ms içinde alınamadı.`);
    else if (error instanceof Error && error.name !== 'TypeError') {
      failure = new Error(maskValue(error.message));
    } else {
      const detail =
        error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
      failure = new Error(
        maskValue(`OpenAPI belgesi alınamadı: bağlantı hatası${detail && ` (${detail})`}.`),
      );
    }
  } finally {
    clearTimeout(timer);
  }
  throw failure;
}

/** `HttpSession.snapshot()` çıktısı. Yalnız bellekte yaşar. */
interface VariableSnapshot {
  variables: [string, string][];
  sensitive: string[];
  /** Yüklenmiş OpenAPI belgesi (ayrıştırılmış hâliyle); yoksa null. */
  openapi: LoadedOpenApi | null;
}

function isSnapshot(value: unknown): value is VariableSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const { variables, sensitive } = value as Partial<VariableSnapshot>;
  return (
    Array.isArray(variables) &&
    variables.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        typeof entry[1] === 'string',
    ) &&
    Array.isArray(sensitive) &&
    sensitive.every((name) => typeof name === 'string')
  );
}

function createSession(policy: OriginPolicy, base: RequestConfig, seed?: unknown): HttpSession {
  // K-316: a proxied environment's requests (and its OpenAPI document) go through its proxy;
  // the origin policy and the redirect walk in `send` are the same either way.
  const config: RequestConfig =
    policy.proxy && base.proxyFetch ? { ...base, fetch: base.proxyFetch(policy.proxy) } : base;
  // Tanınmayan tohum yok sayılır: oturum boş değişkenlerle başlar.
  const snapshot = isSnapshot(seed) ? seed : null;
  const state: SessionState = {
    policy,
    variables: new Map(snapshot?.variables ?? []),
    sensitiveVariables: new Set(snapshot?.sensitive ?? []),
  };
  // Tohumlanan oturum, kaynağın yüklediği OpenAPI belgesini de bilir (`openapi` doğrulaması).
  let openapi: LoadedOpenApi | null = snapshot?.openapi ?? null;

  return {
    request: (spec, options) => performRequest(state, config, spec, options),

    check: (exchange, assertions) => checkAssertions(exchange, assertions, { openapi }),

    evidence(exchange, title): RawEvidence {
      // Alanlar tek tek seçilir: `response.json` (maskesiz) kanıta girmez.
      // Biçim: sözleşmedeki `HttpExchangeContent`.
      const content: HttpExchangeContent = {
        request: {
          method: exchange.request.method,
          url: exchange.request.url,
          headers: exchange.request.headers,
          body: exchange.request.body,
        },
        response:
          exchange.response === null
            ? null
            : {
                status: exchange.response.status,
                statusText: exchange.response.statusText,
                headers: exchange.response.headers,
                body: exchange.response.body,
                sizeBytes: exchange.response.sizeBytes,
                truncated: exchange.response.truncated,
              },
        failure: exchange.failure,
        durationMs: exchange.durationMs,
        startedAt: exchange.startedAt,
        ...(exchange.browserSession ? { browserSession: exchange.browserSession } : {}),
      };
      return {
        type: 'http_exchange',
        title,
        mediaType: 'application/json',
        extension: 'json',
        data: Buffer.from(`${JSON.stringify(content, null, 2)}\n`, 'utf8'),
        metadata: {
          method: exchange.request.method,
          url: exchange.request.url,
          status: exchange.response?.status ?? null,
          durationMs: exchange.durationMs,
        },
      };
    },

    async loadOpenApi(source, options) {
      const text =
        'url' in source
          ? await fetchOpenApi(policy, config, state, source.url, options)
          : source.document;
      const loaded = parseOpenApi(text);
      openapi = loaded;
      return { title: loaded.title, version: loaded.version, operations: loaded.operations };
    },

    /**
     * Kopya döner. Değerler MASKESİZDİR (sonraki isteklerde kullanılacak gerçek değerler);
     * kayda ya da araç sonucuna yazılacaksa `HttpExchange.extracted` (maskeli) kullanılmalı.
     */
    variables: () => Object.fromEntries(state.variables),

    snapshot: (): VariableSnapshot => ({
      variables: [...state.variables],
      sensitive: [...state.sensitiveVariables],
      openapi,
    }),
  };
}

export function createHttpEngine(options: HttpEngineOptions = {}): HttpEngine {
  const config: RequestConfig = {
    fetch: options.fetch ?? ((url, init) => fetch(url, init)),
    proxyFetch: options.proxyFetch ?? createSocksFetch,
    defaultTimeoutMs: options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxReadBytes: options.maxReadBytes ?? MAX_READ_BYTES,
    maxStoredBodyBytes: options.maxStoredBodyBytes ?? MAX_STORED_BODY_BYTES,
  };
  return {
    createSession: ({ policy, variables }) => createSession(policy, config, variables),
  };
}
