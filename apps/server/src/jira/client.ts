/**
 * The Jira READ client. It can only send GET: there is no other method in this class and the one
 * request function refuses anything else (`docs/JIRA.md`, "İstemci"). Writes live in
 * `writer.ts`, behind the approval guard.
 *
 * - Credentials go only to the connection's own origin; a redirect to another origin (or out of
 *   the context path) fails closed before it is followed.
 * - Every request has a timeout and honours the caller's AbortSignal.
 * - Only 429 and 503 are retried, a bounded number of times, waiting at least `Retry-After`.
 * - Failures map to one error taxonomy (`JiraError`); no message carries a response body.
 */
import { JiraIssueId, JiraIssueKey, JiraSyncCursor } from '@studio/contracts';
import type { JiraDeployment } from '@studio/contracts';
import { JiraError } from './errors.ts';
import type { JiraFailureReason } from './errors.ts';
import type { NormalizedSite } from './site.ts';

export type JiraAuth =
  { kind: 'basic'; email: string; token: string } | { kind: 'bearer'; token: string };

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface JiraClientOptions {
  /**
   * Where the REST requests go: the site itself, or for a scoped token the gateway target
   * (`https://api.atlassian.com` + `/ex/jira/<cloudId>`, `gateway.ts`). Every request and every
   * redirect must stay on this origin AND under this base path.
   */
  site: NormalizedSite;
  /**
   * `cloud_gateway`: a 401/403 whose (bounded, never echoed) body or `WWW-Authenticate` says
   * the scope does not match becomes `jira_scope_missing`. Default `site`.
   */
  route?: 'site' | 'cloud_gateway';
  deployment: JiraDeployment;
  auth: JiraAuth;
  fetch?: FetchLike;
  /** Per attempt. Default 15 s. */
  timeoutMs?: number;
  /** Retries after the first attempt, only for 429/503. Default 3. */
  maxRetries?: number;
  /** First backoff step; doubled each retry, jittered. Default 1 s. */
  baseDelayMs?: number;
  /** A `Retry-After` longer than this is not waited for: the call fails as rate limited. Default 30 s. */
  maxDelayMs?: number;
  /** Largest response body read. Default 5 MB. */
  maxBodyBytes?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

/** What a 404 of this call means. */
type NotFound = 'issue' | 'resource';

export interface GetOptions {
  query?: Record<string, string | number | undefined>;
  signal?: AbortSignal | undefined;
  notFound?: NotFound;
}

const REDIRECTS_MAX = 3;

/** K-442: why an attachment's bytes were not handed over, when Jira itself did not refuse. */
export class AttachmentRefused extends Error {
  readonly reason: 'too_large' | 'redirect_refused';

  constructor(reason: 'too_large' | 'redirect_refused') {
    super(reason);
    this.name = 'AttachmentRefused';
    this.reason = reason;
  }
}

export interface DownloadOptions {
  query?: Record<string, string | number | undefined>;
  signal?: AbortSignal | undefined;
  /** The body is read up to this many bytes; a longer one is `too_large`. */
  maxBytes: number;
  /** The whole download, body included. Default 60 s. */
  timeoutMs?: number | undefined;
  /**
   * Whether a redirect that leaves the connection's site may be followed WITHOUT the credential
   * (Atlassian's media address). Absent: such a redirect is refused.
   */
  mediaAllowed?: ((url: URL) => boolean) | undefined;
}

export function authHeader(auth: JiraAuth): string {
  return auth.kind === 'basic'
    ? `Basic ${Buffer.from(`${auth.email}:${auth.token}`, 'utf8').toString('base64')}`
    : `Bearer ${auth.token}`;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** `Retry-After`: seconds or an HTTP date. Null when absent or unreadable. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (value === null || value.trim() === '') return null;
  const trimmed = value.trim();
  if (/^\d{1,7}$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/** Jira's `+0000` offset → `+00:00`, which `Date.parse` reads everywhere. */
const norm = (stamp: string): string => stamp.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');

/** A Jira ISO-8601 time, or null. */
function isoStamp(value: string): string | null {
  if (value.length > 40) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value))
    return null;
  return Number.isFinite(Date.parse(norm(value))) ? value : null;
}

/**
 * An ISO time as a JQL date (`yyyy-MM-dd HH:mm`) in `timeZone`, floored to the minute. JQL reads
 * dates in the account's time zone and has no seconds. Throws `RangeError` on a bad time or zone.
 */
export function jqlMinute(iso: string, timeZone: string): string {
  const at = isoStamp(iso) === null ? Number.NaN : Date.parse(norm(iso));
  if (!Number.isFinite(at)) throw new RangeError('Eşitleme imlecinin tarihi ISO-8601 değil.');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

/** The error a final non-2xx status stands for. */
export function errorForStatus(
  status: number,
  headers: Headers,
  notFound: NotFound,
  retryAfterSec: number | null,
  route: 'site' | 'cloud_gateway' = 'site',
): JiraError {
  const seraph = (headers.get('x-seraph-loginreason') ?? '').toUpperCase();
  if (status === 401 || (status === 403 && /AUTHENTICAT(ED|ION)_(FAILED|DENIED)/.test(seraph)))
    return new JiraError(
      'jira_auth_invalid',
      route === 'cloud_gateway'
        ? 'Atlassian ağ geçidi kimlik bilgisini kabul etmedi: e-posta ya da kapsamlı (scoped) API belirteci geçersiz, süresi dolmuş ya da iptal edilmiş. Kapsamsız (klasik) belirteç için \'API belirteci\' yöntemini seçin. Belirteci "Belirteci değiştir" ile yenileyin.'
        : 'Jira kimlik bilgisi geçersiz, süresi dolmuş ya da iptal edilmiş. Belirteci "Belirteci değiştir" ile yenileyin.',
      { httpStatus: status },
    );
  if (status === 403)
    return new JiraError('jira_forbidden', 'Bu hesabın bu işlem için Jira izni yok.', {
      httpStatus: status,
    });
  if (status === 404)
    return notFound === 'issue'
      ? new JiraError(
          'jira_issue_not_found',
          'Kayıt bulunamadı ya da bu hesabın kaydı görme izni yok (Jira ikisini de 404 ile bildirir).',
          { httpStatus: status },
        )
      : new JiraError('jira_bad_response', 'Jira bu adresi tanımıyor (404).', {
          httpStatus: status,
        });
  if (status === 429)
    return new JiraError(
      'jira_rate_limited',
      'Jira hız sınırına ulaşıldı; daha sonra yeniden deneyin.',
      {
        httpStatus: status,
        retryAfterSec,
      },
    );
  if (status >= 500)
    return new JiraError('jira_unavailable', `Jira geçici olarak yanıt veremiyor (${status}).`, {
      httpStatus: status,
      reason: 'server',
      retryAfterSec,
    });
  return new JiraError('jira_bad_response', `Jira beklenmeyen bir yanıt verdi (${status}).`, {
    httpStatus: status,
  });
}

function unavailable(reason: JiraFailureReason, message: string): JiraError {
  return new JiraError('jira_unavailable', message, { reason });
}

/** At most this much of a 401/403 body is looked at for a scope hint; it is never echoed. */
const SCOPE_HINT_BYTES = 4096;
const SCOPE_HINT = /scope does not match|insufficient[_ ]scope|missing[_ ]scope/i;

export function scopeMissing(status: number): JiraError {
  return new JiraError(
    'jira_scope_missing',
    'Kapsamlı (scoped) API belirteci bu işlem için gereken kapsamı taşımıyor. Belirteci en az read:jira-work ve read:jira-user kapsamlarıyla (ya da granüler karşılıklarıyla) yeniden oluşturup "Belirteci değiştir" ile girin.',
    { httpStatus: status, reason: 'scope' },
  );
}

/** Does a gateway 401/403 say "scope"? Reads at most `SCOPE_HINT_BYTES`; keeps nothing. */
async function saysScopeMissing(response: Response): Promise<boolean> {
  if (SCOPE_HINT.test(response.headers.get('www-authenticate') ?? '')) {
    await response.body?.cancel().catch(() => undefined);
    return true;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < SCOPE_HINT_BYTES) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value);
      size += part.value.byteLength;
    }
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return SCOPE_HINT.test(Buffer.concat(chunks).subarray(0, SCOPE_HINT_BYTES).toString('utf8'));
}

export class JiraReadClient {
  readonly site: NormalizedSite;
  readonly route: 'site' | 'cloud_gateway';
  readonly apiBase: string;
  readonly #auth: JiraAuth;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #maxBodyBytes: number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #random: () => number;

  constructor(options: JiraClientOptions) {
    this.site = options.site;
    this.route = options.route ?? 'site';
    this.apiBase = `/rest/api/${options.deployment === 'cloud' ? '3' : '2'}`;
    this.#auth = options.auth;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#maxRetries = options.maxRetries ?? 3;
    this.#baseDelayMs = options.baseDelayMs ?? 1_000;
    this.#maxDelayMs = options.maxDelayMs ?? 30_000;
    this.#maxBodyBytes = options.maxBodyBytes ?? 5 * 1024 * 1024;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#random = options.random ?? Math.random;
  }

  /** The absolute URL of an API path; refuses a path that would leave the site. */
  urlFor(path: string, query?: Record<string, string | number | undefined>): URL {
    if (!path.startsWith('/') || path.includes('..') || path.includes('//'))
      throw new JiraError('jira_site_not_allowed', 'Geçersiz Jira yolu', {
        reason: 'unknown_site',
      });
    const url = new URL(`${this.site.baseUrl}${path}`);
    for (const [name, value] of Object.entries(query ?? {}))
      if (value !== undefined) url.searchParams.set(name, String(value));
    if (url.origin !== this.site.origin || !this.#underBase(url))
      throw new JiraError('jira_site_not_allowed', 'Adres bağlantının kökeni dışında', {
        reason: 'unknown_site',
      });
    return url;
  }

  /** Same origin, no user info, and under the base path (the gateway's `/ex/jira/<cloudId>`). */
  #underBase(url: URL): boolean {
    return (
      url.origin === this.site.origin &&
      url.username === '' &&
      url.password === '' &&
      (this.site.basePath === '' || url.pathname.startsWith(`${this.site.basePath}/`))
    );
  }

  /** GET an API path (relative to `/rest/api/<v>`), JSON answer. The ONLY request this class sends. */
  async get<T>(apiPath: string, options: GetOptions = {}): Promise<T> {
    return this.#send<T>('GET', this.urlFor(`${this.apiBase}${apiPath}`, options.query), options);
  }

  async #send<T>(method: 'GET', first: URL, options: GetOptions): Promise<T> {
    // Defence in depth: the type allows only GET, and so does the running code.
    if (method !== 'GET')
      throw new JiraError('jira_write_refused', 'Okuma istemcisi yalnız GET gönderir', {
        reason: 'not_approved',
      });
    const notFound = options.notFound ?? 'resource';
    let attempt = 0;
    for (;;) {
      const response = await this.#once(first, options.signal);
      if (response.ok) return this.#json<T>(response);
      const retryAfterSec = parseRetryAfter(response.headers.get('retry-after'));
      const retryable = response.status === 429 || response.status === 503;
      if (
        this.route === 'cloud_gateway' &&
        (response.status === 401 || response.status === 403) &&
        (await saysScopeMissing(response))
      )
        throw scopeMissing(response.status);
      await response.body?.cancel().catch(() => undefined);
      if (!retryable || attempt >= this.#maxRetries)
        throw errorForStatus(
          response.status,
          response.headers,
          notFound,
          retryAfterSec,
          this.route,
        );
      const backoff = Math.min(this.#maxDelayMs, this.#baseDelayMs * 2 ** attempt);
      const jittered = Math.round(backoff * (0.7 + this.#random() * 0.6));
      const wait = Math.max(jittered, (retryAfterSec ?? 0) * 1000);
      if (wait > this.#maxDelayMs)
        throw errorForStatus(
          response.status,
          response.headers,
          notFound,
          retryAfterSec,
          this.route,
        );
      attempt += 1;
      try {
        await this.#sleep(wait, options.signal);
      } catch {
        throw unavailable('cancelled', 'Jira isteği iptal edildi.');
      }
    }
  }

  /** One attempt, following same-site redirects only. */
  async #once(start: URL, signal: AbortSignal | undefined): Promise<Response> {
    let url = start;
    for (let hop = 0; ; hop += 1) {
      if (signal?.aborted) throw unavailable('cancelled', 'Jira isteği iptal edildi.');
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.#fetch(url.href, {
          method: 'GET',
          redirect: 'manual',
          signal: combined,
          headers: {
            accept: 'application/json',
            authorization: authHeader(this.#auth),
            // Cloud: tells Jira not to answer with a login page / CAPTCHA challenge.
            'x-atlassian-token': 'no-check',
          },
        });
      } catch {
        if (signal?.aborted) throw unavailable('cancelled', 'Jira isteği iptal edildi.');
        if (timeout.aborted)
          throw unavailable(
            'timeout',
            `Jira ${Math.round(this.#timeoutMs / 1000)} sn içinde yanıt vermedi.`,
          );
        throw unavailable('network', "Jira'ya ulaşılamadı (ağ hatası).");
      }
      if (response.status < 300 || response.status >= 400) return response;
      await response.body?.cancel().catch(() => undefined);
      const location = response.headers.get('location');
      let next: URL | null;
      try {
        next = location ? new URL(location, url) : null;
      } catch {
        next = null;
      }
      const sameSite = next !== null && this.#underBase(next);
      if (!sameSite || hop >= REDIRECTS_MAX)
        throw new JiraError(
          'jira_site_not_allowed',
          'Jira başka bir adrese yönlendirdi; kimlik bilgisi yalnız kayıtlı siteye gönderildiği için istek durduruldu.',
          { reason: 'redirect', httpStatus: response.status },
        );
      url = next!;
    }
  }

  /**
   * K-442: GET the bytes of an attachment (`/attachment/content/<id>`, or on Data Center the
   * attachment's own address under the site). Still GET only, one attempt, no retry.
   *
   * The credential goes only to the connection's own site (under its base path). A redirect that
   * leaves it is followed only when `mediaAllowed` accepts the address, and then WITHOUT the
   * `Authorization` header (the address is signed); from there on the credential is never sent
   * again, wherever the next hop leads. Any other redirect is refused before it is followed.
   */
  async download(target: string | URL, options: DownloadOptions): Promise<Buffer> {
    const first =
      typeof target === 'string'
        ? this.urlFor(`${this.apiBase}${target}`, options.query)
        : this.#siteUrl(target);
    const { signal } = options;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const failed = (): JiraError =>
      signal?.aborted
        ? unavailable('cancelled', 'Jira isteği iptal edildi.')
        : timeout.aborted
          ? unavailable('timeout', `Jira ${Math.round(timeoutMs / 1000)} sn içinde yanıt vermedi.`)
          : unavailable('network', "Jira'ya ulaşılamadı (ağ hatası).");
    let url = first;
    let withCredential = true;
    for (let hop = 0; ; hop += 1) {
      if (signal?.aborted) throw failed();
      let response: Response;
      try {
        response = await this.#fetch(url.href, {
          method: 'GET',
          redirect: 'manual',
          signal: combined,
          headers: withCredential
            ? {
                accept: '*/*',
                authorization: authHeader(this.#auth),
                'x-atlassian-token': 'no-check',
              }
            : { accept: '*/*' },
        });
      } catch {
        throw failed();
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        let next: URL | null;
        try {
          next = location ? new URL(location, url) : null;
        } catch {
          next = null;
        }
        if (next === null || hop >= REDIRECTS_MAX) throw new AttachmentRefused('redirect_refused');
        if (withCredential && this.#underBase(next)) {
          url = next;
          continue;
        }
        if (options.mediaAllowed?.(next) !== true) throw new AttachmentRefused('redirect_refused');
        withCredential = false;
        url = next;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        // A signed address that answers 401/403 says nothing about the connection's credential.
        if (!withCredential) throw unavailable('server', 'Jira eki indirilemedi.');
        throw errorForStatus(
          response.status,
          response.headers,
          'resource',
          parseRetryAfter(response.headers.get('retry-after')),
          this.route,
        );
      }
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > options.maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new AttachmentRefused('too_large');
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      if (reader)
        for (;;) {
          let part: Awaited<ReturnType<typeof reader.read>>;
          try {
            part = await reader.read();
          } catch {
            throw failed();
          }
          if (part.done) break;
          size += part.value.byteLength;
          if (size > options.maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new AttachmentRefused('too_large');
          }
          chunks.push(part.value);
        }
      return Buffer.concat(chunks);
    }
  }

  /** An address Jira itself gave (an attachment's `content`): only inside the connection's site. */
  #siteUrl(url: URL): URL {
    if (!this.#underBase(url) || url.pathname.includes('..'))
      throw new AttachmentRefused('redirect_refused');
    return url;
  }

  /** The issue's "web links" (`/issue/<KEY>/remotelink`): an array; each has `object.url`. */
  remoteLinks(key: string, signal?: AbortSignal): Promise<unknown> {
    return this.get(`/issue/${encodeURIComponent(key)}/remotelink`, { signal, notFound: 'issue' });
  }

  async #json<T>(response: Response): Promise<T> {
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > this.#maxBodyBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new JiraError('jira_bad_response', 'Jira yanıtı çok büyük.');
    }
    // Read with a byte counter and stop at the limit: a body without (or with a lying)
    // Content-Length is never buffered past it.
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    if (reader) {
      for (;;) {
        let part: Awaited<ReturnType<typeof reader.read>>;
        try {
          part = await reader.read();
        } catch {
          throw unavailable('network', 'Jira yanıtı okunamadı.');
        }
        if (part.done) break;
        size += part.value.byteLength;
        if (size > this.#maxBodyBytes) {
          await reader.cancel().catch(() => undefined);
          throw new JiraError('jira_bad_response', 'Jira yanıtı çok büyük.');
        }
        chunks.push(part.value);
      }
    }
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new JiraError(
        'jira_bad_response',
        'Jira JSON yerine başka bir yanıt verdi (ör. giriş sayfası). Site adresini ve kurulum türünü denetleyin.',
      );
    }
  }

  /* ------------------------------ endpoints ------------------------------ */

  myself(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.get('/myself', { signal });
  }

  fields(signal?: AbortSignal): Promise<unknown[]> {
    return this.get('/field', { signal });
  }

  /** `expand: 'names'` adds `names` (field id → display name) to the answer. */
  issue(
    key: string,
    fields: readonly string[],
    signal?: AbortSignal,
    expand?: 'names',
  ): Promise<Record<string, unknown>> {
    return this.get(`/issue/${encodeURIComponent(key)}`, {
      query: { fields: fields.join(','), expand },
      signal,
      notFound: 'issue',
    });
  }

  /**
   * Projects the account can browse, at most `limit` (≤ 50 per page). Cloud pages
   * `/project/search` (`startAt` + `isLast`); Data Center answers `/project` with the whole list.
   * `more`: Jira has more than what is returned.
   */
  async projects(
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ items: unknown[]; more: boolean }> {
    const max = Math.min(Math.max(1, limit), 1000);
    if (!this.apiBase.endsWith('/3')) {
      const all = await this.get<unknown>('/project', { signal });
      const list = Array.isArray(all) ? all : [];
      return { items: list.slice(0, max), more: list.length > max };
    }
    const items: unknown[] = [];
    let startAt = 0;
    for (let page = 0; page < 10; page += 1) {
      const body = await this.get<{ values?: unknown; isLast?: unknown; total?: unknown }>(
        '/project/search',
        {
          query: { startAt, maxResults: Math.min(50, max + 1 - items.length), orderBy: 'key' },
          signal,
        },
      );
      const values = Array.isArray(body.values) ? body.values : [];
      items.push(...values);
      startAt += values.length;
      const last = body.isLast === true || values.length === 0;
      if (items.length > max) return { items: items.slice(0, max), more: true };
      if (last) return { items, more: false };
    }
    return { items: items.slice(0, max), more: true };
  }

  /**
   * One page of an incremental search (readiness only, K-114; nothing ingests it in this phase):
   * `project = KEY [AND updated >= "<minute>"] ORDER BY updated ASC, key ASC`.
   *
   * JQL compares dates to the minute in the ACCOUNT's time zone, so `updatedSince` is floored to
   * the minute in `timeZone` (pass `myself.timeZone`; default UTC). The bound is inclusive: the
   * caller dedupes by `(issueId, updated)`. Cloud pages with `nextPageToken` (`/search/jql`),
   * Data Center with `startAt` (`/search`); the cursor's `pageToken` carries either. On the last
   * page `next` is the cursor of the NEXT sync: `updatedSince` = the newest `updated` seen (or
   * unchanged when nothing came), `pageToken` null.
   */
  async searchUpdatedSince(
    cursor: JiraSyncCursor,
    options: { pageSize?: number; timeZone?: string; signal?: AbortSignal } = {},
  ): Promise<{
    issues: { id: string; key: string; updated: string }[];
    next: JiraSyncCursor;
    done: boolean;
  }> {
    const parsed = JiraSyncCursor.parse(cursor);
    const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize ?? 50)));
    const since =
      parsed.updatedSince === null
        ? null
        : jqlMinute(parsed.updatedSince, options.timeZone ?? 'UTC');
    const jql = `project = "${parsed.projectKey}"${since ? ` AND updated >= "${since}"` : ''} ORDER BY updated ASC, key ASC`;
    const cloud = this.apiBase.endsWith('/3');
    let raw: unknown[];
    let nextToken: string | null;
    if (cloud) {
      const body = await this.get<{ issues?: unknown; nextPageToken?: unknown; isLast?: unknown }>(
        '/search/jql',
        {
          query: {
            jql,
            maxResults: pageSize,
            fields: 'updated',
            nextPageToken: parsed.pageToken ?? undefined,
          },
          signal: options.signal,
        },
      );
      raw = Array.isArray(body.issues) ? body.issues : [];
      const token = typeof body.nextPageToken === 'string' ? body.nextPageToken : null;
      nextToken =
        body.isLast !== true && token !== null && token.length <= 2000 && raw.length > 0
          ? token
          : null;
    } else {
      if (parsed.pageToken !== null && !/^\d{1,9}$/.test(parsed.pageToken))
        throw new JiraError('jira_bad_response', 'Eşitleme imlecinin sayfa belirteci geçersiz.');
      const startAt = Number(parsed.pageToken ?? '0');
      const body = await this.get<{ issues?: unknown; total?: unknown }>('/search', {
        query: { jql, startAt, maxResults: pageSize, fields: 'updated' },
        signal: options.signal,
      });
      raw = Array.isArray(body.issues) ? body.issues : [];
      const after = startAt + raw.length;
      nextToken =
        raw.length > 0 && typeof body.total === 'number' && after < body.total && after < 1e9
          ? String(after)
          : null;
    }
    const issues = raw.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const record = item as Record<string, unknown>;
      const id = JiraIssueId.safeParse(
        typeof record.id === 'number' ? String(record.id) : record.id,
      );
      const key = JiraIssueKey.safeParse(record.key);
      const fields = (record.fields ?? {}) as Record<string, unknown>;
      const updated = typeof fields.updated === 'string' ? isoStamp(fields.updated) : null;
      return id.success && key.success && updated !== null
        ? [{ id: id.data, key: key.data, updated }]
        : [];
    });
    if (nextToken !== null)
      return { issues, next: { ...parsed, pageToken: nextToken }, done: false };
    const newest = issues.reduce<string | null>(
      (best, issue) =>
        best === null || Date.parse(norm(issue.updated)) > Date.parse(norm(best))
          ? issue.updated
          : best,
      null,
    );
    return {
      issues,
      next: {
        projectKey: parsed.projectKey,
        updatedSince: newest ?? parsed.updatedSince,
        pageToken: null,
      },
      done: true,
    };
  }

  /** One page of comments (`startAt` paging, both API versions). */
  commentsPage(
    key: string,
    startAt: number,
    maxResults: number,
    signal?: AbortSignal,
    order: 'oldest' | 'newest' = 'oldest',
  ): Promise<{ comments?: unknown[]; total?: number; startAt?: number; maxResults?: number }> {
    return this.get(`/issue/${encodeURIComponent(key)}/comment`, {
      query: { startAt, maxResults, orderBy: order === 'newest' ? '-created' : 'created' },
      signal,
      notFound: 'issue',
    });
  }

  /** Comments, paged, at most `limit`. `total` is what Jira reported. */
  async comments(
    key: string,
    limit: number,
    signal?: AbortSignal,
    order: 'oldest' | 'newest' = 'oldest',
  ): Promise<{ comments: unknown[]; total: number | null }> {
    const out: unknown[] = [];
    let total: number | null = null;
    let startAt = 0;
    for (let page = 0; page < 10 && out.length < limit; page += 1) {
      const body = await this.commentsPage(
        key,
        startAt,
        Math.min(100, limit - out.length),
        signal,
        order,
      );
      const items = Array.isArray(body.comments) ? body.comments : [];
      if (typeof body.total === 'number') total = body.total;
      out.push(...items);
      startAt += items.length;
      if (items.length === 0 || (total !== null && startAt >= total)) break;
    }
    return { comments: out.slice(0, limit), total };
  }

  /**
   * JQL search, first page only (`maxResults` ≤ 50). Cloud uses the enhanced search
   * `/search/jql` (the old `/search` is being removed, CHANGE-2046); Data Center uses `/search`.
   */
  search(jql: string, maxResults: number, signal?: AbortSignal): Promise<{ issues?: unknown[] }> {
    const path = this.apiBase.endsWith('/3') ? '/search/jql' : '/search';
    return this.get(path, {
      query: { jql, maxResults: Math.min(50, maxResults), fields: 'key,summary,labels' },
      signal,
    });
  }
}
