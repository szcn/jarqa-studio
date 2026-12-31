/**
 * Atlassian Cloud API gateway for scoped API tokens (`docs/JIRA.md` §1, K-112).
 *
 * A scoped token is accepted only at `https://api.atlassian.com/ex/jira/<cloudId>/…`, never at
 * the site's own origin. The site's `cloudId` is read once, when the connection is added, from
 * `https://<site>.atlassian.net/_edge/tenant_info`: a GET with NO credential, no redirect, a
 * timeout and a byte limit; the answer must be a canonical UUID. The credential then goes only to
 * the gateway origin under `/ex/jira/<that cloudId>/` (the read client and the writer enforce the
 * prefix on every request and on every redirect).
 */
import { JIRA_CLOUD_ID_PATTERN } from '@studio/contracts';
import type { FetchLike } from './client.ts';
import { JiraError } from './errors.ts';
import type { JiraFailureReason } from './errors.ts';
import type { NormalizedSite } from './site.ts';

/** The real gateway. The only non-loopback value `STUDIO_JIRA_GATEWAY_BASE` may take. */
export const ATLASSIAN_GATEWAY = 'https://api.atlassian.com';

/** `<name>.atlassian.net`: the only site host a scoped-token connection accepts (outside tests). */
const CLOUD_SITE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;

/**
 * The gateway origin a deployment may use: exactly the real gateway, or, only in Jira test mode,
 * `http://127.0.0.1:<port>` (the local mock). Anything else is refused: the value comes from
 * the environment at startup (or a test's `buildApp` option), never from the UI or the API.
 */
export function parseGatewayBase(raw: string, testMode: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== raw) return null; // no path, query, user info or trailing slash
  if (raw === ATLASSIAN_GATEWAY) return raw;
  if (testMode && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '')
    return raw;
  return null;
}

/** May a scoped-token connection be added for this site? */
export function isCloudSite(site: NormalizedSite, testMode: boolean): boolean {
  if (site.basePath !== '') return false;
  const url = new URL(site.origin);
  if (url.protocol === 'https:' && url.port === '' && CLOUD_SITE_HOST.test(url.hostname))
    return true;
  return testMode && url.protocol === 'http:' && url.hostname === '127.0.0.1';
}

/**
 * K-426: may the OTHER Cloud credential kind (classic on the site ↔ scoped through the gateway)
 * be tried for this site? Only a bare `https://<name>.atlassian.net` site (in test mode also the
 * loopback mock). A loopback mock site's token is never sent to a non-loopback gateway.
 */
export function kindDiscoveryAllowed(
  site: NormalizedSite,
  gatewayOrigin: string,
  testMode: boolean,
): boolean {
  if (!isCloudSite(site, testMode)) return false;
  const loopback = (origin: string): boolean => new URL(origin).hostname === '127.0.0.1';
  return !loopback(site.origin) || loopback(gatewayOrigin);
}

/** The API target of a scoped-token connection: gateway origin + `/ex/jira/<cloudId>`. */
export function gatewayTarget(gatewayOrigin: string, cloudId: string): NormalizedSite {
  if (!JIRA_CLOUD_ID_PATTERN.test(cloudId))
    throw new JiraError('jira_cloud_id_unresolved', 'Kayıtlı cloudId geçersiz.', {
      reason: 'invalid_cloud_id',
    });
  const basePath = `/ex/jira/${cloudId}`;
  return { baseUrl: `${gatewayOrigin}${basePath}`, origin: gatewayOrigin, basePath };
}

export interface ResolveCloudIdOptions {
  fetch?: FetchLike | undefined;
  /** Default 10 s. */
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

const TENANT_INFO_MAX_BYTES = 16 * 1024;

function unresolved(message: string, reason: JiraFailureReason, httpStatus?: number): JiraError {
  return new JiraError(
    'jira_cloud_id_unresolved',
    `Sitenin Atlassian kimliği (cloudId) çözülemedi: ${message} Site adresinin https://<ad>.atlassian.net biçiminde ve doğru olduğunu denetleyin.`,
    { reason, httpStatus: httpStatus ?? null },
  );
}

/**
 * `GET <site origin>/_edge/tenant_info` → `{ "cloudId": "<uuid>" }`. Sends no credential and
 * no cookie; never follows a redirect; reads at most 16 KB; the value must be a canonical UUID.
 * Nothing of the answer other than the validated UUID leaves this function.
 */
export async function resolveCloudId(
  site: NormalizedSite,
  options: ResolveCloudIdOptions = {},
): Promise<string> {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 10_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const url = new URL('/_edge/tenant_info', site.origin);
  if (url.origin !== site.origin) throw unresolved('adres geçersiz.', 'unknown_site');
  let response: Response;
  try {
    response = await doFetch(url.href, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      signal,
      headers: { accept: 'application/json' },
    });
  } catch {
    if (options.signal?.aborted) throw unresolved('istek iptal edildi.', 'cancelled');
    if (timeout.aborted)
      throw unresolved(`site ${Math.round(timeoutMs / 1000)} sn içinde yanıt vermedi.`, 'timeout');
    throw unresolved('siteye ulaşılamadı (ağ hatası).', 'network');
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 300 && response.status < 400)
      throw unresolved(
        'site başka bir adrese yönlendirdi (izlenmedi).',
        'redirect',
        response.status,
      );
    throw unresolved(`site ${response.status} yanıtı verdi.`, 'server', response.status);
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
        throw unresolved('yanıt okunamadı.', timeout.aborted ? 'timeout' : 'network');
      }
      if (part.done) break;
      size += part.value.byteLength;
      if (size > TENANT_INFO_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw unresolved('yanıt beklenenden büyük.', 'invalid_cloud_id');
      }
      chunks.push(part.value);
    }
  let cloudId: unknown;
  try {
    cloudId = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { cloudId?: unknown })
      ?.cloudId;
  } catch {
    throw unresolved('yanıt JSON değil.', 'invalid_cloud_id');
  }
  if (typeof cloudId !== 'string' || cloudId.length !== 36 || !JIRA_CLOUD_ID_PATTERN.test(cloudId))
    throw unresolved('yanıtta geçerli bir cloudId yok.', 'invalid_cloud_id');
  return cloudId;
}
