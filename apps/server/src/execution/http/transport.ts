/**
 * Tek isteğin gönderilmesi: yönlendirmeler elle izlenir ve her sıçramada ortam politikası
 * yeniden denetlenir; gövde bayt sınırıyla okunur. Maskeleme bilmez, ham değer döner.
 */
import type { OriginPolicy } from '../ports.ts';

export const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie'];

export const isWriteMethod = (method: string): boolean => !SAFE_METHODS.has(method.toUpperCase());

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface TransportRequest {
  method: string;
  url: URL;
  headers: Headers;
  body: string | null;
  /**
   * Adrese özgü çerez kaynağı (tarayıcı oturumu). Her sıçramada, politika denetiminden sonra,
   * o sıçramanın adresiyle çağrılır; dönen değer yalnız o isteğe eklenir, sonrakine taşınmaz.
   */
  cookies?: (url: string) => Promise<string | null>;
  /**
   * K-325: adrese özgü `Authorization` kaynağı (tarayıcı oturumunun belirteci). Çerez kaynağı
   * gibi her sıçramada çağrılır; isteğin kendi `Authorization` başlığı varsa eklenmez.
   */
  authorization?: (url: string) => Promise<string | null>;
}

export interface TransportResponse {
  status: number;
  statusText: string;
  headers: Headers;
  bytes: Buffer;
  /** Gövde `maxBytes` sınırını aştı; fazlası okunmadı. */
  truncated: boolean;
}

export type TransportResult =
  | { kind: 'response'; response: TransportResponse; redirects: { status: number; url: string }[] }
  | { kind: 'blocked'; message: string; sent: boolean };

/** Yanıt alınamadan biten, ağ hatası sayılan durum (ör. yönlendirme sınırı). */
export class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransportError';
  }
}

/** Politika denetimi; engelse Türkçe gerekçe, değilse null. */
export function policyViolation(policy: OriginPolicy, method: string, url: URL): string | null {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `Yalnız http ve https adreslerine istek gönderilebilir (${url.protocol}).`;
  }
  if (!policy.allows(url.href)) {
    return `Ortam politikası: ${url.origin} kökeni bu koşunun ortamında izinli değil.`;
  }
  if (isWriteMethod(method) && !policy.allowWrites && policy.allowsAuthWrite?.(url.href) !== true) {
    return `Ortam politikası: bu ortamda veri değiştiren istek (${method}) kapalı.`;
  }
  return null;
}

async function readBody(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Buffer; truncated: boolean }> {
  if (response.body === null) return { bytes: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  return { bytes: Buffer.concat(chunks, total), truncated };
}

/**
 * İsteği gönderir. İlk adresin politikaya uygunluğu da burada denetlenir; engellenen istek
 * hiç gönderilmez. Zaman aşımı ve iptal `signal` ile gelir, hata olarak yükselir.
 */
export async function send(
  request: TransportRequest,
  policy: OriginPolicy,
  options: { fetch: FetchLike; signal: AbortSignal; maxBytes: number },
): Promise<TransportResult> {
  let method = request.method;
  let url = request.url;
  let body = request.body;
  const headers = new Headers(request.headers);
  const redirects: { status: number; url: string }[] = [];

  for (let hop = 0; ; hop += 1) {
    const violation = policyViolation(policy, method, url);
    if (violation !== null) {
      return {
        kind: 'blocked',
        message: hop === 0 ? violation : `Yönlendirme engellendi. ${violation}`,
        sent: hop > 0,
      };
    }
    let hopHeaders = headers;
    if (request.cookies !== undefined) {
      const sessionCookies = await request.cookies(url.href);
      if (sessionCookies) {
        const own = headers.get('cookie');
        hopHeaders = new Headers(headers);
        hopHeaders.set('cookie', own ? `${own}; ${sessionCookies}` : sessionCookies);
      }
    }
    if (request.authorization !== undefined && !headers.has('authorization')) {
      const sessionAuthorization = await request.authorization(url.href);
      if (sessionAuthorization) {
        if (hopHeaders === headers) hopHeaders = new Headers(headers);
        hopHeaders.set('authorization', sessionAuthorization);
      }
    }
    const response = await options.fetch(url.href, {
      method,
      headers: hopHeaders,
      body: body ?? undefined,
      redirect: 'manual',
      signal: options.signal,
    });

    const location = response.headers.get('location');
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      const { bytes, truncated } =
        method === 'HEAD'
          ? { bytes: Buffer.alloc(0), truncated: false }
          : await readBody(response, options.maxBytes);
      return {
        kind: 'response',
        response: {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
          bytes,
          truncated,
        },
        redirects,
      };
    }

    await response.body?.cancel().catch(() => undefined);
    if (hop >= MAX_REDIRECTS) {
      throw new TransportError(`${MAX_REDIRECTS} yönlendirmeden fazlası izlenmez.`);
    }
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      throw new TransportError('Yönlendirme adresi geçersiz.');
    }
    redirects.push({ status: response.status, url: next.href });

    // Tarayıcı davranışı: 303 her zaman, 301/302 ise POST için GET'e döner; 307/308 korur.
    const toGet =
      (response.status === 303 && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST');
    if (toGet) {
      method = 'GET';
      body = null;
      headers.delete('content-type');
      headers.delete('content-length');
    }
    if (next.origin !== url.origin) {
      for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    }
    url = next;
  }
}
