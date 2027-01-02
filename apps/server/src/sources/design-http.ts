/**
 * K-443: the two kinds of request the design readers (Figma, Zeplin) make.
 *
 * - `DesignApi.get`: a GET to the service's own API address with the token in the service's own
 *   header. Never another method, never another origin; a redirect is an error, not followed. A
 *   body is read only for a 200, bounded, and is never logged or put in an error.
 * - `fetchImage`: a GET for a rendered image at the address the API answered with. That address
 *   is signed and belongs to a file server, so NO credential goes with it; it must be `https` on
 *   a public host name, and a redirect is refused. The name is not believed: the connection's own
 *   lookup refuses it when it resolves to a private, loopback or link-local address, so there is
 *   no moment between the check and the connection in which the answer could change.
 */
import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { RunSourceReason } from '@studio/contracts';
import { parseRetryAfter } from '../jira/client.ts';
import { sanitizeText } from '../reports/sanitize.ts';
import { SourceError } from './types.ts';

export type DesignFetch = (input: string, init: RequestInit) => Promise<Response>;

/** What a header can carry; anything else would come back inside the runtime's own error text. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;

export interface DesignApiOptions {
  /** The service's API origin, or only in test mode `http://127.0.0.1:<port>`. */
  apiBase: string;
  /** The one origin accepted outside test mode. */
  realBase: string;
  testMode: boolean;
  /** Read once per instance, at the first request. */
  token: () => Promise<string | null>;
  /** The request headers that carry the token. */
  headers: (token: string) => Record<string, string>;
  /** What the service means by a status the table below does not know. */
  reasons?: Readonly<Record<number, RunSourceReason>> | undefined;
  /** Default 12, retries included: one source never costs more. */
  maxRequests?: number | undefined;
  /** Per attempt, the body included. Default 20 s. */
  timeoutMs?: number | undefined;
  /** A longer `Retry-After` is not waited for. Default 10 s. */
  maxWaitMs?: number | undefined;
  /** Largest answer read. Default 16 MB. */
  maxBodyBytes?: number | undefined;
  fetch?: DesignFetch | undefined;
  sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
}

export class DesignApi {
  readonly #o: DesignApiOptions;
  #token: Promise<string> | null = null;
  #requests = 0;

  constructor(options: DesignApiOptions) {
    if (
      options.apiBase !== options.realBase &&
      !(options.testMode && LOOPBACK.test(options.apiBase))
    )
      throw new Error('Tasarım servisi adresi kabul edilmiyor');
    this.#o = options;
  }

  get requests(): number {
    return this.#requests;
  }

  /** Requests this source may still make. */
  get requestsLeft(): number {
    return Math.max(0, (this.#o.maxRequests ?? 12) - this.#requests);
  }

  get testMode(): boolean {
    return this.#o.testMode;
  }

  /**
   * GET `path` (must begin with `/v1/`). The parsed JSON of a 200; otherwise `SourceError`:
   * 401 `token_invalid`, 403 `no_access`, 404 `not_found`, 429 `rate_limited` (after one wait of
   * at most `maxWaitMs`), anything else `unavailable`. `too_large`: the answer passed the limit.
   */
  async get(
    path: string,
    query: Record<string, string | number | undefined>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!/^\/v1\/[A-Za-z0-9/_.-]+$/.test(path) || path.includes('..'))
      throw new SourceError('link_unrecognized');
    const url = new URL(path, this.#o.apiBase);
    for (const [name, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(name, String(value));
    this.#token ??= this.#readToken();
    const token = await this.#token;
    for (let attempt = 0; ; attempt += 1) {
      const { status, retryAfterSec, body } = await this.#send(url, token, signal);
      if (status === 200) {
        try {
          return JSON.parse(body) as unknown;
        } catch {
          throw new SourceError('unavailable');
        }
      }
      const reason = this.#o.reasons?.[status] ?? reasonOfStatus(status);
      if (reason !== 'rate_limited' && !(status >= 500 && attempt === 0))
        throw new SourceError(reason);
      const waitMs = Math.max(1000, (retryAfterSec ?? 0) * 1000);
      if (attempt > 0 || waitMs > (this.#o.maxWaitMs ?? 10_000)) throw new SourceError(reason);
      try {
        await (this.#o.sleep ?? wait)(waitMs, signal);
      } catch {
        throw new SourceError('unavailable');
      }
    }
  }

  async #readToken(): Promise<string> {
    const token = await this.#o.token().catch(() => null);
    if (token === null || !HEADER_SAFE.test(token)) throw new SourceError('not_connected');
    return token;
  }

  async #send(
    url: URL,
    token: string,
    signal: AbortSignal | undefined,
  ): Promise<{ status: number; retryAfterSec: number | null; body: string }> {
    if (signal?.aborted) throw new SourceError('unavailable');
    if (this.#requests >= (this.#o.maxRequests ?? 12)) throw new SourceError('rate_limited');
    this.#requests += 1;
    const timeout = AbortSignal.timeout(this.#o.timeoutMs ?? 20_000);
    try {
      const response = await (this.#o.fetch ?? fetch)(url.href, {
        method: 'GET',
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { accept: 'application/json', ...this.#o.headers(token) },
      });
      const { status, headers } = response;
      const retryAfterSec = parseRetryAfter(headers.get('retry-after'));
      if (status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return { status, retryAfterSec, body: '' };
      }
      const data = await bodyOf(response, this.#o.maxBodyBytes ?? 16 * 1024 * 1024);
      return { status, retryAfterSec, body: data.toString('utf8') };
    } catch (err) {
      if (err instanceof SourceError) throw err;
      // The runtime's error is dropped here: it may name the address or a header.
      throw new SourceError('unavailable');
    }
  }
}

function reasonOfStatus(status: number): RunSourceReason {
  if (status === 401) return 'token_invalid';
  if (status === 403) return 'no_access';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

const wait = async (ms: number, signal?: AbortSignal): Promise<void> => {
  await delay(ms, undefined, { signal });
};

/** The whole body, at most `maxBytes`; `too_large` past it. */
async function bodyOf(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop cancels the rest of the body.
    if (size > maxBytes) throw new SourceError('too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Whether a rendered image may be fetched from this address: `https`, default port, no user
 * info, a host NAME (no IP literal, nothing local). In test mode also the loopback mock.
 */
export function publicImageUrl(raw: unknown, testMode: boolean): URL | null {
  if (typeof raw !== 'string' || raw.length > 4000 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username !== '' || url.password !== '') return null;
  if (testMode && url.protocol === 'http:' && url.hostname === '127.0.0.1') return url;
  if (url.protocol !== 'https:' || url.port !== '') return null;
  const host = url.hostname.toLowerCase();
  if (
    !host.includes('.') ||
    /^[\d.]+$/.test(host) ||
    host.startsWith('[') ||
    host === 'localhost' ||
    /\.(local|localhost|internal|lan|home|corp|svc)$/.test(host)
  )
    return null;
  return url;
}

/** Addresses no rendered image is fetched from: this machine, a private network, a link. */
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  // An IPv4 address written as IPv6, in its three spellings: judged as the IPv4 address below.
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv6');

/** `::ffff:10.0.0.1` or `::ffff:a00:1` → the IPv4 address inside; null for any other address. */
function mappedIpv4(address: string): string | null {
  const lower = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){2,5}ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)?.[1];
  if (dotted !== undefined) return dotted;
  const hexed = /^(?:0{0,4}:){2,5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hexed) return null;
  const high = parseInt(hexed[1]!, 16);
  const low = parseInt(hexed[2]!, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/** Whether `address` (an IP, not a name) is one a public file server can have. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC.check(address, 'ipv4');
  if (family !== 6) return false;
  const inner = mappedIpv4(address);
  if (inner !== null) return isIP(inner) === 4 && !NOT_PUBLIC.check(inner, 'ipv4');
  return !NOT_PUBLIC.check(address, 'ipv6');
}

export type AddressResolver = (
  hostname: string,
  options: { all: true; family?: number | undefined; hints?: number | undefined },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

/**
 * The lookup of ONE connection: the name's addresses, refused as a whole when any of them is not
 * public. The socket connects to what this function answers and to nothing else, so a name that
 * answers differently a moment later (DNS rebinding) gains nothing.
 */
export function guardedLookup(
  resolve: AddressResolver = dnsLookup as AddressResolver,
): LookupFunction {
  return (hostname, options, callback) => {
    const { family, hints } = options as { family?: number; hints?: number };
    resolve(hostname, { all: true, family, hints }, (err, addresses) => {
      const done = callback as (
        err: NodeJS.ErrnoException | null,
        address: string | LookupAddress[],
        family?: number,
      ) => void;
      if (err) return done(err, []);
      if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address)))
        // The error names neither the host nor the address: it may reach a log.
        return done(Object.assign(new Error('address not public'), { code: 'EADDRNOTPUBLIC' }), []);
      if ((options as { all?: boolean }).all === true) return done(null, addresses);
      return done(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

/** GET `url` over a connection of its own; the body of a 200, at most `maxBytes`. */
function getBytes(
  url: URL,
  options: { lookup: LookupFunction | null; signal: AbortSignal; maxBytes: number },
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(
      url,
      {
        method: 'GET',
        // A connection of its own: one kept open by an earlier request was looked up earlier.
        agent: false,
        signal: options.signal,
        // No `Authorization`, no token header: the file server is not the design service.
        headers: { accept: 'image/*', 'accept-encoding': 'identity' },
        ...(options.lookup !== null ? { lookup: options.lookup } : {}),
      },
      (response) => {
        // A redirect is an answer that is not 200: never followed.
        if (response.statusCode !== 200) {
          request.destroy();
          reject(new SourceError('render_failed'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) {
            request.destroy();
            reject(new SourceError('too_large'));
          } else chunks.push(chunk);
        });
        response.on('end', () => resolve(Buffer.concat(chunks)));
        response.on('error', () => reject(new SourceError('render_failed')));
      },
    );
    // The runtime's error is dropped here: it may name the address.
    request.on('error', () => reject(new SourceError('render_failed')));
    request.end();
  });
}

/**
 * Whether the runtime sends requests through a company proxy (`NODE_USE_ENV_PROXY` with an
 * `HTTPS_PROXY`). Then the proxy resolves the name, not this process: there is no address to
 * check here, and the request goes the way every other request of the server goes.
 */
const throughEnvProxy = (): boolean =>
  process.env.NODE_USE_ENV_PROXY === '1' &&
  (process.env.HTTPS_PROXY ?? process.env.https_proxy ?? '') !== '';

/** A rendered image, WITHOUT a credential. `render_failed` when it cannot be had. */
export async function fetchImage(
  raw: unknown,
  options: {
    testMode: boolean;
    maxBytes: number;
    signal?: AbortSignal | undefined;
    /** A stand-in for the network (tests); it is given the address as it is. */
    fetch?: DesignFetch | undefined;
    timeoutMs?: number | undefined;
    /** The name resolver behind the connection's lookup (tests). */
    resolve?: AddressResolver | undefined;
  },
): Promise<Buffer> {
  const url = publicImageUrl(raw, options.testMode);
  if (url === null) throw new SourceError('render_failed');
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    if (options.fetch === undefined && !throughEnvProxy()) {
      // The loopback mock of test mode is the one address reached without the guard; outside
      // test mode `publicImageUrl` admits no IP literal, so every connection is looked up.
      const mock = options.testMode && url.protocol === 'http:' && url.hostname === '127.0.0.1';
      return await getBytes(url, {
        lookup: mock ? null : guardedLookup(options.resolve),
        signal,
        maxBytes: options.maxBytes,
      });
    }
    const response = await (options.fetch ?? fetch)(url.href, {
      method: 'GET',
      redirect: 'manual',
      signal,
      // No `Authorization`, no token header: the file server is not the design service.
      headers: { accept: 'image/*' },
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new SourceError('render_failed');
    }
    return await bodyOf(response, options.maxBytes);
  } catch (err) {
    if (err instanceof SourceError) throw err;
    throw new SourceError('render_failed');
  }
}

/* ------------------------------------------------------------- shared text helpers */

/**
 * A value from a design as one line of Markdown text: no line break, no control character.
 * K-469: masked like an attachment's text (K-442, decision 6), and before it is cut: a layer's
 * text or a frame's name can carry a credential, and it goes to the model, the record and a
 * file name.
 */
export function inline(value: unknown, max = 200): string {
  if (typeof value !== 'string') return '';
  const text = sanitizeText(
    value
      .replace(/\p{C}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A number as the design tools show it: at most two decimals, no trailing zero. */
export function px(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? String(Math.round(value * 100) / 100)
    : null;
}

/** `#RRGGBB`, with the opacity when it is not 1. Channels are 0–255 here. */
export function hex(r: number, g: number, b: number, alpha: number): string {
  const part = (value: number): string =>
    Math.min(255, Math.max(0, Math.round(value)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  const base = `#${part(r)}${part(g)}${part(b)}`;
  return alpha >= 0.995 ? base : `${base} (%${Math.round(Math.max(0, alpha) * 100)} opak)`;
}

export const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
