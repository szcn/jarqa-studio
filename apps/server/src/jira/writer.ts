/**
 * The ONLY code that sends a non-GET request to Jira. It refuses any origin but the local mock
 * (K-122 write lock, `siteWriteAllowed`), and it refuses unless the approval guard
 * confirms, at the moment of sending, that this exact approval is executing for this exact
 * content (`verify`). It never follows a redirect and never retries: an unclear outcome is
 * reported to the caller, which marks the approval `ambiguous` and looks the write up before any
 * second attempt (`defects.ts`).
 */
import { createHash } from 'node:crypto';
import { authHeader } from './client.ts';
import type { FetchLike, JiraAuth } from './client.ts';
import { JiraError } from './errors.ts';
import type { NormalizedSite } from './site.ts';

export interface WriteRequest {
  approvalId: string;
  /** Where the request goes: the site, or for a scoped token the gateway target. */
  site: NormalizedSite;
  auth: JiraAuth;
  /**
   * Absolute path on that origin, e.g. `/rest/api/3/issue/MOB-1/comment`, or via the gateway
   * `/ex/jira/<cloudId>/rest/api/3/issue/MOB-1/comment`.
   */
  path: string;
  /** Exact JSON text sent. */
  body: string;
  contentHash: string;
}

export interface WriteResponse {
  status: number;
  json: Record<string, unknown> | null;
}

/** What the approval binds: origin, path and body. */
export function writeHash(origin: string, path: string, body: string): string {
  return createHash('sha256').update(`${origin}\n${path}\n${body}`, 'utf8').digest('hex');
}

export class JiraWriter {
  readonly #verify: (approvalId: string, contentHash: string) => boolean;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #allowOrigin: (origin: string) => boolean;

  constructor(options: {
    /** True only when this approval is `executing` with exactly this content hash. */
    verify: (approvalId: string, contentHash: string) => boolean;
    /** K-122 write lock (`siteWriteAllowed`): false for every origin but the local mock. */
    allowOrigin: (origin: string) => boolean;
    fetch?: FetchLike | undefined;
    timeoutMs?: number | undefined;
  }) {
    this.#verify = options.verify;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#allowOrigin = options.allowOrigin;
  }

  async post(request: WriteRequest): Promise<WriteResponse> {
    const refuse = (message: string): JiraError =>
      new JiraError('jira_write_refused', message, { reason: 'not_approved' });
    // K-122: the last line of the lock, before anything else is looked at.
    if (!this.#allowOrigin(request.site.origin))
      throw new JiraError(
        'jira_write_refused',
        "Jira'ya yazma bu sitede kilitli (K-122); yazılmadı.",
        { reason: 'site_write_locked' },
      );
    if (writeHash(request.site.origin, request.path, request.body) !== request.contentHash)
      throw refuse('Gönderilecek içerik onaylanan içerikle aynı değil; yazılmadı.');
    if (!this.#verify(request.approvalId, request.contentHash))
      throw refuse('Bu yazma için geçerli bir kullanıcı onayı yok; yazılmadı.');
    if (
      !request.path.startsWith(`${request.site.basePath}/rest/api/`) ||
      request.path.includes('..')
    )
      throw refuse('Yazma yolu sitenin REST API yolu değil; yazılmadı.');
    const url = new URL(`${request.site.origin}${request.path}`);
    // After URL normalisation too (`%2e%2e`): still on the origin and under its REST path. For a
    // scoped token the site here is the gateway target, so this is `/ex/jira/<cloudId>/rest/api/`.
    if (
      url.origin !== request.site.origin ||
      !url.pathname.startsWith(`${request.site.basePath}/rest/api/`)
    )
      throw refuse('Yazma hedefi bağlantının kökeni dışında; yazılmadı.');
    let response: Response;
    try {
      response = await this.#fetch(url.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: authHeader(request.auth),
          'x-atlassian-token': 'no-check',
        },
        body: request.body,
      });
    } catch {
      throw new JiraError(
        'jira_unavailable',
        'Jira yazma isteğine yanıt alınamadı; yazılıp yazılmadığı belirsiz.',
        { reason: 'network' },
      );
    }
    let json: Record<string, unknown> | null;
    try {
      const text = await response.text();
      json = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }
}
