/**
 * K-316: ortamın ağ vekili için en küçük SOCKS5 istemcisi (RFC 1928: yalnız CONNECT, kimlik
 * doğrulamasız) ve onun üstünde HTTP/1.1 `fetch` karşılığı. Yeni bağımlılık eklenmedi.
 *
 * - Ad çözümü vekilde yapılır (uzak DNS): hedef adı vekile AD olarak gider (ATYP 0x03); bu
 *   makinede DNS sorulmaz. Sayısal adres olduğu gibi gider.
 * - HTTPS sertifikası her zaman doğrulanır (Node'un varsayılanı; kapatma seçeneği yoktur).
 * - Yönlendirme izlenmez (`redirect: 'manual'` gibi): yönlendirmeyi ve her sıçramanın ortam
 *   politikasını `http/transport.ts` yürütür. Vekil neye ulaşılabileceğini değiştirmez.
 * - Hata `fetch` gibi `TypeError('fetch failed', { cause })` olarak yükselir; iptalde
 *   `signal.reason`. Vekil adresi ve hedef dışında bir şey iletiye girmez.
 */
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { connect as netConnect, isIP } from 'node:net';
import type { Socket } from 'node:net';
import { Readable, pipeline } from 'node:stream';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';
import zlib from 'node:zlib';

import { proxyUrl } from '@studio/contracts';
import type { EnvironmentProxy } from '@studio/contracts';

import type { FetchLike } from './http/transport.ts';

/** Vekil bağlantısı ve SOCKS el sıkışması için üst sınır (istek süresi ayrıca çağıranda). */
export const SOCKS_HANDSHAKE_TIMEOUT_MS = 10_000;

/** Vekil ya da tünel kurulamadı (Türkçe ileti; sır ve gövde taşımaz). */
export class ProxyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProxyError';
    this.code = code;
  }
}

const REPLY_TEXT: Record<number, string> = {
  1: 'genel vekil hatası',
  2: 'vekilin kuralları bağlantıya izin vermiyor',
  3: 'ağa ulaşılamıyor',
  4: 'sunucuya ulaşılamıyor (ad çözülemedi ya da yol yok)',
  5: 'bağlantı reddedildi',
  6: 'süre doldu',
  7: 'komut desteklenmiyor',
  8: 'adres türü desteklenmiyor',
};

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('İşlem iptal edildi.', 'AbortError');
}

/** SOCKS5 CONNECT isteği: ad için ATYP 0x03 (uzak DNS), sayısal adres için 0x01 / 0x04. */
function connectRequest(host: string, port: number): Buffer {
  const portBytes = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
  const family = isIP(host);
  if (family === 4)
    return Buffer.concat([
      Buffer.from([5, 1, 0, 1]),
      Buffer.from(host.split('.').map(Number)),
      portBytes,
    ]);
  if (family === 6) {
    const groups = expandIpv6(host);
    const address = Buffer.alloc(16);
    groups.forEach((group, index) => address.writeUInt16BE(group, index * 2));
    return Buffer.concat([Buffer.from([5, 1, 0, 4]), address, portBytes]);
  }
  const name = Buffer.from(host, 'utf8');
  if (name.length === 0 || name.length > 255)
    throw new ProxyError('ERR_SOCKS_HOST', 'Hedef sunucu adı vekile gönderilemeyecek uzunlukta.');
  return Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, portBytes]);
}

/** `::1`, `fe80::1%en0` (bölge atılır), `::ffff:1.2.3.4` → sekiz 16 bitlik grup. */
function expandIpv6(address: string): number[] {
  let text = address.replace(/%.*$/, '');
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4?.[1]) {
    const [a = 0, b = 0, c = 0, d = 0] = v4[1].split('.').map(Number);
    text = `${text.slice(0, -v4[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const parse = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((group) => parseInt(group, 16));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const fill = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...(tail === undefined ? [] : fill), ...right];
}

/**
 * Vekil üzerinden `host:port`'a açık bir TCP tüneli. Dönen soket duraklatılmıştır; üstüne
 * TLS ya da HTTP kurulunca akış sürer.
 */
export function socksConnect(
  proxy: EnvironmentProxy,
  target: { host: string; port: number },
  signal?: AbortSignal,
): Promise<Socket> {
  const where = proxyUrl(proxy);
  return new Promise<Socket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    let request: Buffer;
    try {
      request = connectRequest(target.host, target.port);
    } catch (error) {
      reject(error);
      return;
    }
    const socket = netConnect({ host: proxy.host, port: proxy.port });
    let buffered = Buffer.alloc(0);
    let stage: 'connecting' | 'method' | 'reply' = 'connecting';
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.off('connect', onConnect);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onAbort = (): void => fail(abortReason(signal as AbortSignal));
    const onConnect = (): void => {
      stage = 'method';
      // Sürüm 5, tek yöntem: 0x00 (kimlik doğrulamasız).
      socket.write(Buffer.from([5, 1, 0]));
    };
    const onError = (error: NodeJS.ErrnoException): void =>
      fail(
        stage === 'connecting'
          ? new ProxyError(
              error.code ?? 'ERR_SOCKS_CONNECT',
              `Ağ vekiline (${where}) bağlanılamadı: ${error.code ?? error.message}. Tünelin açık olduğunu doğrulayın.`,
            )
          : new ProxyError(
              error.code ?? 'ERR_SOCKS_STREAM',
              `Ağ vekili bağlantısı koptu (${where}): ${error.code ?? error.message}.`,
            ),
      );
    const onClose = (): void =>
      fail(new ProxyError('ERR_SOCKS_CLOSED', `Ağ vekili (${where}) bağlantıyı kapattı.`));
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (stage === 'method') {
        if (buffered.length < 2) return;
        if (buffered[0] !== 5) {
          fail(new ProxyError('ERR_SOCKS_VERSION', `Ağ vekili (${where}) SOCKS5 konuşmuyor.`));
          return;
        }
        if (buffered[1] !== 0) {
          fail(
            new ProxyError(
              'ERR_SOCKS_AUTH',
              `Ağ vekili (${where}) kimlik doğrulamasız bağlantıyı kabul etmiyor; kimlik doğrulamalı vekil desteklenmiyor.`,
            ),
          );
          return;
        }
        buffered = buffered.subarray(2);
        stage = 'reply';
        socket.write(request);
      }
      if (stage !== 'reply' || buffered.length < 5) return;
      if (buffered[0] !== 5) {
        fail(new ProxyError('ERR_SOCKS_VERSION', `Ağ vekili (${where}) SOCKS5 konuşmuyor.`));
        return;
      }
      const reply = buffered[1] ?? 1;
      if (reply !== 0) {
        fail(
          new ProxyError(
            'ERR_SOCKS_REPLY',
            `Ağ vekili ${target.host}:${target.port} adresine bağlanamadı: ${REPLY_TEXT[reply] ?? `kod ${reply}`}.`,
          ),
        );
        return;
      }
      const atyp = buffered[3];
      const addressLength =
        atyp === 1 ? 4 : atyp === 4 ? 16 : atyp === 3 ? 1 + (buffered[4] ?? 0) : -1;
      if (addressLength < 0) {
        fail(new ProxyError('ERR_SOCKS_REPLY', `Ağ vekilinin (${where}) yanıtı anlaşılamadı.`));
        return;
      }
      const total = 4 + addressLength + 2;
      if (buffered.length < total) return;
      settled = true;
      cleanup();
      socket.pause();
      const rest = buffered.subarray(total);
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };
    const timer = setTimeout(
      () =>
        fail(
          new ProxyError(
            'ERR_SOCKS_TIMEOUT',
            `Ağ vekili (${where}) ${SOCKS_HANDSHAKE_TIMEOUT_MS} ms içinde tünel açmadı.`,
          ),
        ),
      SOCKS_HANDSHAKE_TIMEOUT_MS,
    );
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('connect', onConnect);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

/** Tünelin üstünde TLS; sertifika ve ad doğrulanır. El sıkışması bitince döner. */
function secureOver(tunnel: Socket, hostname: string, signal?: AbortSignal): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const secure = tlsConnect({
      socket: tunnel,
      host: hostname,
      ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: true,
    });
    const onAbort = (): void => {
      secure.destroy();
      reject(abortReason(signal as AbortSignal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    secure.once('secureConnect', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(secure);
    });
    secure.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      secure.destroy();
      reject(error);
    });
  });
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/** `fetch` gibi: sıkıştırılmış gövde açılır (başlık olduğu gibi kalır). */
function decoded(response: IncomingMessage): Readable {
  const coding = (response.headers['content-encoding'] ?? '').trim().toLowerCase();
  let decoder: Duplex | null = null;
  if (coding === 'gzip' || coding === 'x-gzip')
    decoder = zlib.createGunzip({
      flush: zlib.constants.Z_SYNC_FLUSH,
      finishFlush: zlib.constants.Z_SYNC_FLUSH,
    });
  else if (coding === 'deflate') decoder = zlib.createInflate();
  else if (coding === 'br') decoder = zlib.createBrotliDecompress();
  if (decoder === null) return response;
  return pipeline(response, decoder, () => undefined) as unknown as Readable;
}

function toResponse(response: IncomingMessage, method: string): Response {
  const headers = new Headers();
  for (let index = 0; index + 1 < response.rawHeaders.length; index += 2) {
    const name = response.rawHeaders[index];
    const value = response.rawHeaders[index + 1];
    if (name !== undefined && value !== undefined) headers.append(name, value);
  }
  const status = response.statusCode ?? 502;
  const empty = NULL_BODY_STATUSES.has(status) || method === 'HEAD';
  if (empty) response.resume();
  const body = empty
    ? null
    : (Readable.toWeb(decoded(response)) as unknown as ReadableStream<Uint8Array>);
  return new Response(body, { status, statusText: response.statusMessage ?? '', headers });
}

async function socksFetch(
  proxy: EnvironmentProxy,
  input: string,
  init: RequestInit,
): Promise<Response> {
  const signal = init.signal ?? undefined;
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new TypeError('fetch failed', {
      cause: new ProxyError('ERR_SOCKS_SCHEME', 'Vekil üzerinden yalnız http ve https.'),
    });
  const secure = url.protocol === 'https:';
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port !== '' ? Number(url.port) : secure ? 443 : 80;
  const method = (init.method ?? 'GET').toUpperCase();

  let tunnel: Socket | null = null;
  let socket: Socket;
  try {
    tunnel = await socksConnect(proxy, { host: hostname, port }, signal);
    // Until the HTTP client listens (next tick) an error must not go unhandled; the request's
    // own `error` event reports it.
    tunnel.on('error', () => undefined);
    socket = secure ? await secureOver(tunnel, hostname, signal) : tunnel;
    socket.on('error', () => undefined);
  } catch (error) {
    tunnel?.destroy();
    if (signal?.aborted) throw abortReason(signal);
    throw new TypeError('fetch failed', { cause: error });
  }

  const headers = new Headers(init.headers);
  if (!headers.has('accept')) headers.set('accept', '*/*');
  if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'gzip, deflate, br');
  if (!headers.has('user-agent')) headers.set('user-agent', 'node');
  const body = typeof init.body === 'string' ? init.body : null;
  if (init.body !== undefined && init.body !== null && body === null) {
    socket.destroy();
    throw new TypeError('fetch failed', {
      cause: new ProxyError('ERR_SOCKS_BODY', 'Vekil üzerinden yalnız metin gövde gönderilir.'),
    });
  }
  if (body !== null) {
    if (!headers.has('content-type')) headers.set('content-type', 'text/plain;charset=UTF-8');
    headers.set('content-length', String(Buffer.byteLength(body)));
  } else if (method !== 'GET' && method !== 'HEAD') headers.set('content-length', '0');
  const outgoing: Record<string, string> = { host: url.host };
  headers.forEach((value, name) => {
    if (name !== 'host' && name !== 'connection') outgoing[name] = value;
  });

  return new Promise<Response>((resolve, reject) => {
    const request = httpRequest({
      method,
      path: `${url.pathname}${url.search}`,
      headers: outgoing,
      setHost: false,
      // No agent (also not `agent: false`, which makes a fresh one): this socket, once.
      createConnection: () => socket,
    });
    const onAbort = (): void => {
      request.destroy(abortReason(signal as AbortSignal) as Error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    request.once('response', (response) => {
      response.once('close', () => signal?.removeEventListener('abort', onAbort));
      try {
        resolve(toResponse(response, method));
      } catch (error) {
        response.destroy();
        reject(new TypeError('fetch failed', { cause: error }));
      }
    });
    request.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      reject(
        signal?.aborted ? abortReason(signal) : new TypeError('fetch failed', { cause: error }),
      );
    });
    // The socket was paused at the end of the SOCKS handshake; the HTTP parser reads it now.
    socket.resume();
    request.end(body ?? undefined);
  });
}

/** Ortamın vekilinden geçen `fetch` karşılığı (HTTP motoru, OpenAPI belgesi, yoklama). */
export function createSocksFetch(proxy: EnvironmentProxy): FetchLike {
  return (url, init) => socksFetch(proxy, url, init);
}
