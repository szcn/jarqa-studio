/**
 * K-333: the test site's two password-reset requests (the reset mail request, then the new
 * password with the token). An optional page first (GET, the site's form sets cookies), then a
 * JSON POST to a PATH of the environment's own base address: the request never leaves the
 * environment's origin, goes through the environment's SOCKS5 proxy when it has one (K-316),
 * follows no redirect and never logs a URL, a body or a reply (the token rides in the URL of
 * the second page and the password in the body).
 */
import type { AccountResetRequest, EnvironmentProxy } from '@studio/contracts';
import type { FetchLike } from '../execution/http/transport.ts';
import { createSocksFetch } from '../execution/socks.ts';

export const RESET_TIMEOUT_MS = 30_000;
const REPLY_MAX = 256 * 1024;

export interface ResetFields {
  username: string;
  password?: string;
  token?: string;
}

/** What one reset request did: `ok`, or why not (a short code, never a value). */
export type ResetOutcome = 'ok' | 'network' | 'status' | 'refused' | 'origin';

/** Sends one reset request of the definition to the environment. Never throws. */
export type ResetPoster = (input: {
  baseUrl: string;
  proxy: EnvironmentProxy | null;
  request: AccountResetRequest;
  fields: ResetFields;
  signal?: AbortSignal;
}) => Promise<ResetOutcome>;

/** `{token}` / `{username}` / `{password}` of a template; an unknown field stays empty. */
export function fillTemplate(template: string, fields: ResetFields): string {
  return template.replace(/\{([a-z_]+)\}/g, (_m, name: string) => {
    const value = (fields as unknown as Record<string, string | undefined>)[name];
    return value ?? '';
  });
}

function pathUrl(baseUrl: string, path: string, fields: ResetFields): URL | null {
  const origin = new URL(baseUrl).origin;
  // A path field is URL-encoded (a token is a GUID; anything else must not change the path).
  const filled = path.replace(/\{([a-z_]+)\}/g, (_m, name: string) =>
    encodeURIComponent((fields as unknown as Record<string, string | undefined>)[name] ?? ''),
  );
  const url = new URL(filled, `${origin}/`);
  return url.origin === origin ? url : null;
}

/** `name=value` of every Set-Cookie of a reply. */
function cookiesOf(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const all =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (response.headers.get('set-cookie') ?? '').split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
  return all.map((line) => line.split(';')[0]!.trim()).filter((pair) => /^[^=\s]+=/.test(pair));
}

async function readSmall(response: Response): Promise<string> {
  const text = await response.text();
  return text.length > REPLY_MAX ? '' : text;
}

function succeeded(text: string, key: string): boolean {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return false;
  const record = answer as Record<string, unknown>;
  if (record[key] === true) return true;
  const data = record.Data;
  return (
    typeof data === 'object' && data !== null && (data as Record<string, unknown>)[key] === true
  );
}

/** The real poster (Node's fetch, or the environment's SOCKS5 proxy). */
export function httpResetPoster(
  options: { fetch?: FetchLike; timeoutMs?: number } = {},
): ResetPoster {
  return async ({ baseUrl, proxy, request, fields, signal }) => {
    const send: FetchLike =
      options.fetch ?? (proxy ? createSocksFetch(proxy) : (url, init) => fetch(url, init));
    const timeout = AbortSignal.timeout(options.timeoutMs ?? RESET_TIMEOUT_MS);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const target = pathUrl(baseUrl, request.path, fields);
    const prime =
      request.primePath !== undefined ? pathUrl(baseUrl, request.primePath, fields) : null;
    if (target === null || (request.primePath !== undefined && prime === null)) return 'origin';
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/plain, */*',
      'x-requested-with': 'XMLHttpRequest',
    };
    try {
      if (prime !== null) {
        const page = await send(prime.href, {
          method: 'GET',
          redirect: 'manual',
          signal: abort,
          headers: { accept: 'text/html,*/*' },
        });
        const cookies = cookiesOf(page);
        await page.body?.cancel().catch(() => {});
        if (cookies.length > 0) headers.cookie = cookies.join('; ');
        headers.referer = prime.href;
      }
      const body = Object.fromEntries(
        Object.entries(request.json).map(([key, template]) => [
          key,
          fillTemplate(template, fields),
        ]),
      );
      const reply = await send(target.href, {
        method: 'POST',
        redirect: 'manual',
        signal: abort,
        headers,
        body: JSON.stringify(body),
      });
      if (reply.status < 200 || reply.status >= 300) {
        await reply.body?.cancel().catch(() => {});
        return 'status';
      }
      if (request.successKey === undefined) {
        await reply.body?.cancel().catch(() => {});
        return 'ok';
      }
      return succeeded(await readSmall(reply), request.successKey) ? 'ok' : 'refused';
    } catch {
      return 'network';
    }
  };
}
