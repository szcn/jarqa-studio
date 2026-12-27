/**
 * `HttpSession.request`: başvuruları çözer, politikayı denetler, gönderir, yanıtı okur,
 * değişkenleri çıkarır ve maskeli `HttpExchange` üretir.
 */
import type { BrowserSessionUse, EnvironmentProxy, HttpRequestSpec, Json } from '@studio/contracts';

import type { HttpExchange, HttpSession, OriginPolicy } from '../ports.ts';
import {
  MASK,
  createValueMasker,
  cutToBytes,
  isSensitiveField,
  isSensitiveHeader,
  maskBodyText,
  maskHeaders,
  maskJson,
  maskUrl,
} from './mask.ts';
import type { ValueMasker } from './mask.ts';
import { parsePath, readPath } from './path.ts';
import type { PathSegment } from './path.ts';
import { createTemplateResolver } from './template.ts';
import { TransportError, isWriteMethod, send } from './transport.ts';
import type { FetchLike, TransportResponse } from './transport.ts';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 60_000;
export const MAX_READ_BYTES = 2 * 1024 * 1024;
export const MAX_STORED_BODY_BYTES = 256 * 1024;
/** Değeri başka yerde de aranıp maskelenecek hassas değişken için en kısa uzunluk. */
const MIN_SENSITIVE_VARIABLE_LENGTH = 6;
/**
 * Çağıranın belirleyemeyeceği başlıklar: bağlantıya ait olanlar ve isteğin kimden, nereye
 * gittiğini söyleyenler. Verilirse gönderilmez; kayda "yok sayıldı" diye not düşülür.
 */
const FORBIDDEN_HEADER =
  /^(host|origin|referer|content-length|transfer-encoding|connection|upgrade|te)$|^sec-fetch-|^proxy-/i;
/** Kayıttaki istek başlıkları arasında notun anahtarı (geçerli bir başlık adı olamaz). */
export const IGNORED_HEADERS_NOTE = '(yok sayılan başlıklar)';

export interface SessionState {
  policy: OriginPolicy;
  variables: Map<string, string>;
  /** Hassas kaynaktan (hassas adlı alan/başlık) çıkarılmış değişkenler. */
  sensitiveVariables: Set<string>;
}

export interface RequestConfig {
  fetch: FetchLike;
  /** K-316: vekilli ortamda oturumun `fetch`'ini üretir (`http/index.ts` seçer). */
  proxyFetch?: (proxy: EnvironmentProxy) => FetchLike;
  defaultTimeoutMs: number;
  maxReadBytes: number;
  maxStoredBodyBytes: number;
}

/**
 * `HttpExchange`'in kayda girmeyen eşi: maskesiz yanıt başlıkları (başlık doğrulaması
 * gerçek değerle karşılaştırır) ve bu çağrının değer maskesi.
 * Yalnız bellekte, değişimin kendisine bağlı yaşar; hiçbir dönüş değerine girmez.
 */
export interface ExchangePrivate {
  rawResponseHeaders: Record<string, string>;
  maskValue: ValueMasker;
  /** Gövde okuma sınırını aştı (JSON bu yüzden ayrıştırılamamış olabilir). */
  readTruncated: boolean;
  /** Çağıranın verdiği ama gönderilmeyen başlık adları. */
  ignoredHeaders: string[];
}

const PRIVATE = new WeakMap<HttpExchange, ExchangePrivate>();

export const exchangePrivate = (exchange: HttpExchange): ExchangePrivate | null =>
  PRIVATE.get(exchange) ?? null;

type ExtractPlan =
  | { name: string; kind: 'header'; header: string; sensitive: boolean }
  | { name: string; kind: 'field'; segments: PathSegment[]; sensitive: boolean };

function planExtracts(spec: HttpRequestSpec): ExtractPlan[] {
  return (spec.extract ?? []).map(({ name, path }): ExtractPlan => {
    const header = /^header:(.+)$/i.exec(path.trim());
    if (header) {
      const headerName = (header[1] ?? '').trim();
      return {
        name,
        kind: 'header',
        header: headerName.toLowerCase(),
        sensitive: isSensitiveHeader(headerName) || isSensitiveField(name),
      };
    }
    const segments = parsePath(path);
    return {
      name,
      kind: 'field',
      segments,
      sensitive:
        isSensitiveField(name) ||
        segments.some((segment) => typeof segment === 'string' && isSensitiveField(segment)),
    };
  });
}

function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (name !== 'set-cookie') out[name] = value;
  });
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) out['set-cookie'] = cookies.join('\n');
  return out;
}

const TEXT_TYPE =
  /^\s*(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|x-ndjson|yaml|x-yaml|graphql)|[^;]*\+(json|xml|yaml))/i;
const BINARY_TYPE =
  /^\s*(image|audio|video|font)\/|^\s*application\/(octet-stream|pdf|zip|gzip|x-tar|wasm|protobuf|x-protobuf|msgpack)/i;

/** Gövdeyi metne çevirir; ikili içerikte null. */
export function decodeBody(bytes: Buffer, contentType: string | null, truncated: boolean) {
  if (bytes.length === 0) return '';
  const type = contentType ?? '';
  if (TEXT_TYPE.test(type)) {
    const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1] ?? 'utf-8';
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
  if (BINARY_TYPE.test(type)) return null;
  // Türü belirsiz: geçerli UTF-8 ise ve NUL içermiyorsa metin say.
  try {
    const text = new TextDecoder('utf-8', { fatal: !truncated }).decode(bytes);
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

export function parseJsonBody(text: string | null): Json | undefined {
  if (text === null || text.trim().length === 0) return undefined;
  try {
    return JSON.parse(text) as Json;
  } catch {
    return undefined;
  }
}

function stringify(value: Json): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function describeError(error: unknown): string {
  if (error instanceof TransportError) return error.message;
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current instanceof Error; depth += 1) {
    const code = (current as NodeJS.ErrnoException).code;
    const text = [code, current.message].filter(Boolean).join(' ');
    if (text && !parts.includes(text) && current.message !== 'fetch failed') parts.push(text);
    current = current.cause;
  }
  return `Bağlantı hatası: ${parts.join(' · ') || 'sunucuya ulaşılamadı'}`;
}

function formBody(form: Record<string, string>, masked: boolean): string {
  if (!masked) return new URLSearchParams(form).toString();
  return Object.entries(form)
    .map(([key, value]) => {
      const pair = new URLSearchParams({ [key]: value }).toString();
      return isSensitiveField(key) ? `${pair.slice(0, pair.indexOf('='))}=${MASK}` : pair;
    })
    .join('&');
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

export async function performRequest(
  state: SessionState,
  config: RequestConfig,
  spec: HttpRequestSpec,
  options: Parameters<HttpSession['request']>[1],
): Promise<HttpExchange> {
  const startedAt = new Date().toISOString();
  const method = spec.method;

  /* ---- gönderimden önce: girdi hataları atılır, hiçbir şey gönderilmez ---- */
  if (spec.json !== undefined && spec.form !== undefined) {
    throw new Error('İstekte "json" ve "form" birlikte verilemez; yalnız biri kullanılır.');
  }
  const hasBody = spec.json !== undefined || spec.form !== undefined;
  if (hasBody && (method === 'GET' || method === 'HEAD')) {
    throw new Error(`${method} isteği gövde taşıyamaz; "json"/"form" kaldırılmalı.`);
  }
  const extracts = planExtracts(spec);

  const resolver = createTemplateResolver(state.variables, options.resolve);
  const urlText = resolver.text(spec.url);
  const query = resolver.record(spec.query);
  const headerValues: Record<string, string> = {};
  const ignoredHeaders: string[] = [];
  for (const [name, value] of Object.entries(resolver.record(spec.headers))) {
    if (FORBIDDEN_HEADER.test(name.trim())) ignoredHeaders.push(name.trim());
    else headerValues[name] = value;
  }
  const json = spec.json === undefined ? undefined : resolver.json(spec.json);
  const form = spec.form === undefined ? undefined : resolver.record(spec.form);

  const maskValue = createValueMasker([
    ...[...resolver.secrets].map(([name, value]) => ({
      value,
      replacement: `{{secret:${name}}}`,
    })),
    ...[...state.sensitiveVariables].flatMap((name) => {
      const value = state.variables.get(name);
      return value !== undefined && value.length >= MIN_SENSITIVE_VARIABLE_LENGTH
        ? [{ value, replacement: `{{var:${name}}}` }]
        : [];
    }),
  ]);

  let url: URL;
  try {
    url = new URL(urlText, state.policy.baseUrl);
  } catch {
    throw new Error(`Geçersiz adres: ${maskUrl(urlText, maskValue)}`);
  }
  for (const [key, value] of Object.entries(query)) url.searchParams.append(key, value);

  let body: string | null = null;
  let shownBody: string | null = null;
  if (json !== undefined) {
    body = JSON.stringify(json);
    shownBody = maskValue(JSON.stringify(maskJson(json)));
    if (!hasHeader(headerValues, 'content-type')) headerValues['Content-Type'] = 'application/json';
  } else if (form !== undefined) {
    body = formBody(form, false);
    shownBody = maskValue(formBody(form, true));
    if (!hasHeader(headerValues, 'content-type')) {
      headerValues['Content-Type'] = 'application/x-www-form-urlencoded';
    }
  }
  const cookieSource = spec.useBrowserSession === true ? options.cookieHeader : null;
  if (typeof cookieSource === 'string' && cookieSource.length > 0) {
    const existing = Object.keys(headerValues).find((key) => key.toLowerCase() === 'cookie');
    if (existing === undefined) headerValues['Cookie'] = cookieSource;
    else headerValues[existing] = `${headerValues[existing]}; ${cookieSource}`;
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(headerValues)) {
    try {
      headers.set(name, value);
    } catch {
      throw new Error(`Geçersiz istek başlığı: ${name}`);
    }
  }

  const request: HttpExchange['request'] = {
    method,
    url: maskUrl(url.href, maskValue),
    headers: maskHeaders(headerValues, maskValue),
    body: shownBody,
  };
  if (ignoredHeaders.length > 0) request.headers[IGNORED_HEADERS_NOTE] = ignoredHeaders.join(', ');
  /**
   * İşlev biçimindeki çerez kaynağı burada, bütün başvurular çözülüp son adres kurulduktan
   * sonra bağlanır: gönderim katmanı onu her sıçramanın kendi adresiyle çağırır, böylece
   * çerez yalnız ait olduğu kökene gider.
   */
  /** K-325: which hop origins got the browser session's cookies / bearer, and which bearer. */
  const sessionCookieOrigins = new Set<string>();
  const sessionBearers = new Map<string, string>();
  const cookies =
    typeof cookieSource === 'function'
      ? async (hopUrl: string): Promise<string | null> => {
          let value: string | null;
          try {
            value = await cookieSource(hopUrl);
          } catch {
            // Özgün ileti taşınmaz: çerez değeri içerebilir.
            throw new TransportError('Tarayıcı oturumunun çerezleri okunamadı.');
          }
          if (!value) return null;
          sessionCookieOrigins.add(new URL(hopUrl).origin);
          if (hopUrl === url.href && !hasHeader(request.headers, 'cookie')) {
            request.headers['Cookie'] = MASK;
          }
          return value;
        }
      : undefined;
  // K-325: the request's own Authorization header wins; the browser's is then never asked for.
  const authorizationSource =
    spec.useBrowserSession === true && !hasHeader(headerValues, 'authorization')
      ? (options.authorizationHeader ?? null)
      : null;
  const readAuthorization = async (hopUrl: string): Promise<string | null> => {
    if (authorizationSource === null) return null;
    try {
      return await authorizationSource(hopUrl);
    } catch {
      // Özgün ileti taşınmaz: belirteç içerebilir.
      throw new TransportError('Tarayıcı oturumunun kimliği okunamadı.');
    }
  };
  const authorization =
    authorizationSource !== null
      ? async (hopUrl: string): Promise<string | null> => {
          const value = await readAuthorization(hopUrl);
          if (!value) return null;
          sessionBearers.set(new URL(hopUrl).origin, value);
          if (hopUrl === url.href) request.headers['Authorization'] = MASK;
          return value;
        }
      : undefined;
  const privateData: ExchangePrivate = {
    rawResponseHeaders: {},
    maskValue,
    readTruncated: false,
    ignoredHeaders,
  };
  const started = performance.now();
  const finish = (
    partial: Pick<
      HttpExchange,
      'response' | 'failure' | 'extracted' | 'wroteData' | 'browserSession'
    >,
  ): HttpExchange => {
    const exchange: HttpExchange = {
      request,
      ...partial,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      startedAt,
    };
    PRIVATE.set(exchange, privateData);
    return exchange;
  };
  const sessionUse = (
    origin: string,
    refresh: BrowserSessionUse['refresh'],
  ): BrowserSessionUse | null =>
    spec.useBrowserSession === true
      ? {
          origin,
          authorization: sessionBearers.has(origin),
          cookies: sessionCookieOrigins.has(origin),
          refresh,
        }
      : null;
  const fail = (
    kind: NonNullable<HttpExchange['failure']>['kind'],
    message: string,
    sent: boolean,
  ): HttpExchange =>
    finish({
      response: null,
      failure: { kind, message: maskValue(message) },
      extracted: {},
      // Hiç gönderilmeyen istek veri değiştirmiş olamaz.
      wroteData: sent && isWriteMethod(method),
      browserSession: sessionUse(url.origin, 'not_needed'),
    });

  if (options.signal.aborted) return fail('aborted', 'İstek gönderilmeden iptal edildi.', false);

  /* ------------------------------- gönderim ------------------------------- */
  const timeoutMs = Math.min(
    Math.max(1, spec.timeoutMs ?? options.timeoutMs ?? config.defaultTimeoutMs),
    MAX_TIMEOUT_MS,
  );
  const timeout = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort();
  }, timeoutMs);

  let received: TransportResponse;
  let finalOrigin: string;
  let refresh: BrowserSessionUse['refresh'] = 'not_needed';
  try {
    const attempt = () =>
      send({ method, url, headers, body, cookies, authorization }, state.policy, {
        fetch: config.fetch,
        signal: AbortSignal.any([options.signal, timeout.signal]),
        maxBytes: config.maxReadBytes,
      });
    let result = await attempt();
    if (result.kind === 'blocked') return fail('blocked', result.message, result.sent);
    let finalUrl = result.redirects.at(-1)?.url ?? url.href;
    finalOrigin = new URL(finalUrl).origin;
    // K-325: a 401 to the browser's bearer: read the browser's latest header ONCE; only a newer
    // one is worth one more try. Otherwise the 401 stands and the result says why.
    const usedBearer = sessionBearers.get(finalOrigin);
    if (result.response.status === 401 && usedBearer !== undefined) {
      const latest = await readAuthorization(finalUrl);
      if (latest && latest !== usedBearer) {
        sessionCookieOrigins.clear();
        sessionBearers.clear();
        result = await attempt();
        if (result.kind === 'blocked') return fail('blocked', result.message, true);
        finalUrl = result.redirects.at(-1)?.url ?? url.href;
        finalOrigin = new URL(finalUrl).origin;
        refresh = 'refreshed';
      } else refresh = 'no_newer';
    }
    received = result.response;
  } catch (error) {
    if (options.signal.aborted) return fail('aborted', 'İstek iptal edildi.', true);
    if (timedOut) return fail('timeout', `İstek ${timeoutMs} ms içinde yanıtlanmadı.`, true);
    return fail('network', describeError(error), true);
  } finally {
    clearTimeout(timer);
  }

  /* -------------------------------- yanıt -------------------------------- */
  const rawHeaders = headerRecord(received.headers);
  privateData.rawResponseHeaders = rawHeaders;
  privateData.readTruncated = received.truncated;
  const contentType = rawHeaders['content-type'] ?? null;
  const text = decodeBody(received.bytes, contentType, received.truncated);
  const parsed = parseJsonBody(text);

  const extracted: Record<string, string> = {};
  for (const plan of extracts) {
    let value: string | null = null;
    if (plan.kind === 'header') {
      value = rawHeaders[plan.header] ?? null;
    } else if (parsed !== undefined) {
      const read = readPath(parsed, plan.segments);
      value = read.found ? stringify(read.value) : null;
    }
    // Bulunamayan (ya da null) alan değişken tanımlamaz; eski değer de kalmaz.
    state.variables.delete(plan.name);
    state.sensitiveVariables.delete(plan.name);
    if (value === null) continue;
    state.variables.set(plan.name, value);
    if (plan.sensitive) state.sensitiveVariables.add(plan.name);
    extracted[plan.name] = plan.sensitive ? MASK : maskValue(value);
  }

  let storedBody: string | null = null;
  let cut = false;
  if (text !== null) {
    const masked = maskBodyText(text, contentType, parsed, maskValue);
    ({ text: storedBody, cut } = cutToBytes(masked, config.maxStoredBodyBytes));
  }

  return finish({
    response: {
      status: received.status,
      statusText: received.statusText,
      headers: maskHeaders(rawHeaders, maskValue),
      body: storedBody,
      // MASKESİZ. Yalnız `check` içindeki doğrulamalar ve `test.compare` okuması içindir;
      // kanıta, adıma, olaya ya da araç sonucuna yazılmaz. Kalıcı ve görünür olan her şey
      // `body` (maskeli) üzerinden gider. Bu nesneyi olduğu gibi serileştirme.
      json: parsed,
      sizeBytes: received.bytes.length,
      truncated: received.truncated || cut,
    },
    failure: null,
    extracted,
    wroteData: isWriteMethod(method),
    browserSession: sessionUse(finalOrigin, refresh),
  });
}
