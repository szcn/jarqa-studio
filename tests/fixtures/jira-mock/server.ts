/**
 * Mock Jira: a small local HTTP server that answers the Jira REST endpoints Studio uses, in the
 * Cloud v3 (ADF) and Data Center v2 (wiki markup) shapes, with scripted failure states. For
 * isolated tests and the UI session's E2E only; it is not part of the product. Node core only,
 * in-memory state, binds to 127.0.0.1. Usage and the scripted keys: `README.md`.
 *
 *   JIRA_MOCK_PORT=8904 node tests/fixtures/jira-mock/server.ts
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AC_FIELD,
  EPIC_LINK_FIELD,
  IMPACT_FIELD,
  MOCK_CLOUD_ID,
  MOCK_EMAIL,
  MOCK_EXPIRED_TOKEN,
  MOCK_FORBIDDEN_TOKEN,
  MOCK_PAT,
  MOCK_SCOPED_NOSCOPE_TOKEN,
  MOCK_SCOPED_TOKEN,
  MOCK_SCOPED_USERONLY_TOKEN,
  MOCK_TOKEN,
  NOTE_FIELD,
  SECRET_FIELD,
  doc,
  h,
  initialIssues,
  p,
  plain,
  ul,
} from './data.ts';
import type { Adf, MockIssue } from './data.ts';

export * from './data.ts';
export { MemoryJiraSecrets } from './secrets.ts';

export interface JiraMockOptions {
  port: number;
  host?: string;
}

/** One request as the mock saw it. The Authorization value is NEVER kept, only whether it was valid. */
export interface RecordedRequest {
  method: string;
  path: string;
  auth: 'valid' | 'invalid' | 'none';
  /** `site`: `/rest/api/…`; `gateway`: `/ex/jira/<cloudId>/…`; `tenant_info`: `/_edge/tenant_info`. */
  route: 'site' | 'gateway' | 'tenant_info' | 'other';
}

/**
 * `GET /_edge/tenant_info`. `ok`: `{ cloudId: MOCK_CLOUD_ID }`. `invalid`: a cloudId that is not a
 * UUID. `not_json`: an HTML page. `slow`: never answers. `redirect`: 302 elsewhere. `not_found`:
 * 404. `huge`: 1 MB of JSON.
 */
export type TenantMode = 'ok' | 'invalid' | 'not_json' | 'slow' | 'redirect' | 'not_found' | 'huge';

export interface MockWrite {
  kind: 'comment' | 'issue';
  key: string;
  id: string;
  body: string;
}

/**
 * `ok`: writes succeed. `hang_after_write`: the write is stored, the answer never comes (the
 * client times out: ambiguous). `fail_500_after_write`: stored, then 500 (ambiguous).
 * `fail_500_no_write`: not stored, 500 (ambiguous for the client). `reject_400`: not stored, 400.
 */
export type WriteMode =
  'ok' | 'hang_after_write' | 'fail_500_after_write' | 'fail_500_no_write' | 'reject_400';

export interface JiraMock {
  readonly url: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  readonly writes: MockWrite[];
  /** Restores the scripted issues and counters. */
  reset(): void;
  /** DEMO-5 style change: new summary, an added criterion, a later `updated`. */
  update(key: string): void;
  setWriteMode(mode: WriteMode): void;
  setTenantMode(mode: TenantMode): void;
  /** Adds `count` old comments (2020) before the existing ones: a long-discussed issue. */
  addOldComments(key: string, count: number): void;
  /** Adds (or replaces) one issue until the next `reset()`: scenario-specific issues. */
  addIssue(issue: MockIssue): void;
  /**
   * Replaces the project list (`/project/search`, `/project`); null restores the default (one
   * project per issue key prefix, ids 10000…).
   */
  setProjects(projects: unknown[] | null): void;
  /** Bytes the HUGE-1 answer had written when the client stopped reading. */
  readonly hugeBytesSent: number;
  /**
   * K-442: the bytes of an attachment (`/attachment/content/<id>`, and on the site
   * `/secure/attachment/<id>/<name>`) until the next `reset()`. `bytes`: answered directly when
   * `redirect=false`, otherwise a 303 to the media address. `media`: always that 303. `elsewhere`:
   * a 303 to another host, which no client may follow.
   */
  setAttachmentFile(id: string, data: Buffer, mode?: AttachmentMode): void;
  /** K-441: the issue's web links (`/issue/<KEY>/remotelink`) until the next `reset()`. */
  setRemoteLinks(key: string, links: { url: string; title: string }[]): void;
  /** K-442: the requests the media address got, and whether one carried a credential. */
  readonly mediaRequests: { id: string; authorization: boolean }[];
  close(): Promise<void>;
}

export type AttachmentMode = 'bytes' | 'media' | 'elsewhere';

/** The signature in the mock's media address: must never appear in a log, an event or a report. */
export const MOCK_MEDIA_SIGNATURE = 'mock-media-signature-9f3c1b7e';

const FIELD_NAMES: Record<string, string> = {
  [NOTE_FIELD]: 'Test ortamı notu',
  [IMPACT_FIELD]: 'Müşteri etkisi',
  [SECRET_FIELD]: 'Gizli alan',
  [AC_FIELD]: 'Acceptance Criteria',
};

const JSON_HEADERS = { 'content-type': 'application/json;charset=UTF-8' };

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { ...JSON_HEADERS, ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function errorBody(message: string): unknown {
  return { errorMessages: [message], errors: {} };
}

/**
 * Site route: classic token (Basic) or PAT (Bearer); a scoped token is refused, like Atlassian.
 * Gateway route: only a scoped token with the mock e-mail (Basic).
 */
function authOf(
  req: IncomingMessage,
  route: 'site' | 'gateway',
): {
  status: 'valid' | 'invalid' | 'none';
  token: string | null;
} {
  const header = req.headers.authorization ?? '';
  if (header === '') return { status: 'none', token: null };
  if (route === 'gateway') {
    if (!header.startsWith('Basic ')) return { status: 'invalid', token: null };
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    const token = decoded.slice(colon + 1);
    const ok =
      decoded.slice(0, colon) === MOCK_EMAIL &&
      [MOCK_SCOPED_TOKEN, MOCK_SCOPED_NOSCOPE_TOKEN, MOCK_SCOPED_USERONLY_TOKEN].includes(token);
    return { status: ok ? 'valid' : 'invalid', token };
  }
  if (header.startsWith('Bearer ')) {
    const token = header.slice(7);
    return {
      status: token === MOCK_PAT || token === MOCK_FORBIDDEN_TOKEN ? 'valid' : 'invalid',
      token,
    };
  }
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    const email = decoded.slice(0, colon);
    const token = decoded.slice(colon + 1);
    const ok = email === MOCK_EMAIL && (token === MOCK_TOKEN || token === MOCK_FORBIDDEN_TOKEN);
    return { status: ok ? 'valid' : 'invalid', token };
  }
  return { status: 'invalid', token: null };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error('too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

export async function startJiraMock(options: JiraMockOptions): Promise<JiraMock> {
  const host = options.host ?? '127.0.0.1';
  let issues = initialIssues();
  const counters = new Map<string, number>();
  const requests: RecordedRequest[] = [];
  const writes: MockWrite[] = [];
  const hanging = new Set<ServerResponse>();
  let writeMode: WriteMode = 'ok';
  let tenantMode: TenantMode = 'ok';
  let nextId = 30000;
  let nextIssue = 100;
  let origin = '';
  let mediaOrigin = '';
  let hugeBytes = 0;
  let projects: unknown[] | null = null;
  const attachmentFiles = new Map<string, { data: Buffer; mode: AttachmentMode }>();
  const remoteLinks = new Map<string, { url: string; title: string }[]>();
  const mediaRequests: { id: string; authorization: boolean }[] = [];
  const projectList = (): unknown[] =>
    projects ??
    [...new Set([...issues.keys()].map((key) => key.split('-')[0]!))]
      .filter((key) => /^[A-Z][A-Z0-9_]+$/.test(key))
      .sort()
      .map((key, i) => ({
        id: String(10000 + i),
        key,
        name: `${key} projesi`,
        self: `${origin}/x`,
      }));
  const projectId = (key: string): string => {
    const found = projectList().find((p) => (p as { key?: unknown }).key === key) as
      { id?: string } | undefined;
    return found?.id ?? '10000';
  };

  const bump = (key: string): number => {
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    return n;
  };

  const issueJson = (
    issue: MockIssue,
    version: '2' | '3',
    fields: string[] | null,
    expandNames = false,
  ): Record<string, unknown> => {
    const all: Record<string, unknown> = {
      summary: issue.summary,
      description:
        version === '3' ? issue.description : (issue.wiki ?? (plain(issue.description) || null)),
      status: { name: issue.status },
      issuetype: { name: issue.issueType },
      priority: { name: issue.priority },
      labels: issue.labels,
      components: issue.components.map((name) => ({ name })),
      fixVersions: issue.fixVersions.map((name) => ({ name })),
      created: issue.created,
      updated: issue.updated,
      project: {
        key: issue.key.split('-')[0],
        id: projectId(issue.key.split('-')[0]!),
        name: 'Demo',
      },
      resolution: issue.resolution ? { name: issue.resolution, id: '1' } : null,
      resolutiondate: issue.resolutionDate ?? null,
      security: issue.security ? { id: '10100', name: issue.security } : undefined,
      parent:
        issue.parentKey !== undefined
          ? {
              key: issue.parentKey,
              fields: {
                summary: issues.get(issue.parentKey)?.summary ?? issue.parentKey,
                issuetype:
                  version === '3'
                    ? { name: 'Story', hierarchyLevel: 0 }
                    : { name: 'Story', subtask: false },
              },
            }
          : version === '3' && issue.epic !== undefined
            ? {
                key: issue.epic,
                fields: {
                  summary: issues.get(issue.epic)?.summary ?? issue.epic,
                  issuetype: { name: 'Epic', hierarchyLevel: 1 },
                },
              }
            : undefined,
      ...(version === '2' && issue.epic !== undefined ? { [EPIC_LINK_FIELD]: issue.epic } : {}),
      ...Object.fromEntries(
        Object.entries(issue.custom ?? {}).map(([id, value]) => [
          id,
          version === '3' ? value.v3 : value.v2,
        ]),
      ),
      attachment: issue.attachments.map((a) => ({
        ...a,
        author: { displayName: 'Ayşe Test' },
        content: `${origin}/secure/attachment/${a.id}/${a.filename}`,
      })),
      subtasks: issue.subtasks.map((key) => ({
        key,
        fields: {
          summary: issues.get(key)?.summary ?? key,
          status: { name: 'To Do' },
          issuetype: { name: 'Sub-task' },
        },
      })),
      issuelinks: issue.links.map((link) => ({
        type: { name: link.type, outward: link.outward, inward: link.inward },
        [link.direction === 'outward' ? 'outwardIssue' : 'inwardIssue']: {
          key: link.key,
          fields: {
            summary: issues.get(link.key)?.summary ?? link.key,
            status: { name: 'To Do' },
            issuetype: { name: 'Story' },
          },
        },
      })),
      comment: { total: issue.comments.length },
      [AC_FIELD]: version === '3' ? (issue.acField ?? null) : (issue.acWiki ?? null),
    };
    Object.assign(all, issue.rawFields ?? {});
    for (const [name, value] of Object.entries(all)) if (value === undefined) delete all[name];
    const picked =
      fields === null || fields.includes('*all')
        ? all
        : Object.fromEntries(Object.entries(all).filter(([name]) => fields.includes(name)));
    return {
      id: String(10000 + [...issues.keys()].indexOf(issue.key)),
      key: issue.responseKey ?? issue.key,
      self: `${origin}/rest/api/${version}/issue/${issue.key}`,
      fields: picked,
      ...(expandNames
        ? {
            names: Object.fromEntries(Object.keys(picked).map((id) => [id, FIELD_NAMES[id] ?? id])),
          }
        : {}),
    };
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', origin);
    // Gateway: `/ex/jira/<cloudId>/rest/api/…` is served like the site's `/rest/api/…`.
    const gateway = /^\/ex\/jira\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const route: RecordedRequest['route'] = gateway
      ? 'gateway'
      : url.pathname === '/_edge/tenant_info'
        ? 'tenant_info'
        : url.pathname.startsWith('/rest/')
          ? 'site'
          : 'other';
    const auth = authOf(req, gateway ? 'gateway' : 'site');
    if (!url.pathname.startsWith('/__mock'))
      requests.push({
        method: req.method ?? 'GET',
        path: `${url.pathname}${url.search}`,
        auth: auth.status,
        route,
      });

    /* ---- K-442: the media address of an attachment; signed, takes no credential ---- */
    const media = /^\/__mock\/media\/(\d+)$/.exec(url.pathname);
    if (media && req.method === 'GET') {
      mediaRequests.push({ id: media[1]!, authorization: req.headers.authorization !== undefined });
      const file = attachmentFiles.get(media[1]!);
      if (!file || url.searchParams.get('sig') !== MOCK_MEDIA_SIGNATURE)
        return send(res, 403, errorBody('Forbidden'));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return void res.end(file.data);
    }
    /* ---- K-442: Data Center's own attachment address (the credential is required) ---- */
    const secure = /^\/secure\/attachment\/(\d+)\/[^/]+$/.exec(url.pathname);
    if (secure && req.method === 'GET') {
      const file = attachmentFiles.get(secure[1]!);
      if (auth.status !== 'valid') return send(res, 401, errorBody('You are not authenticated.'));
      if (!file) return send(res, 404, errorBody('Not found'));
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return void res.end(file.data);
    }

    /* ---- control (no auth; tests and E2E only) ---- */
    if (url.pathname === '/__mock/reset' && req.method === 'POST') {
      api.reset();
      return send(res, 204, undefined);
    }
    const update = /^\/__mock\/issues\/([A-Z0-9_-]+)\/update$/.exec(url.pathname);
    if (update && req.method === 'POST') {
      api.update(update[1]!);
      return send(res, 204, undefined);
    }
    if (url.pathname === '/__mock/write-mode' && req.method === 'POST') {
      const mode = url.searchParams.get('mode') as WriteMode | null;
      if (mode) api.setWriteMode(mode);
      return send(res, 204, undefined);
    }
    if (url.pathname === '/__mock/tenant-mode' && req.method === 'POST') {
      const mode = url.searchParams.get('mode') as TenantMode | null;
      if (mode) api.setTenantMode(mode);
      return send(res, 204, undefined);
    }
    if (url.pathname === '/__mock/requests') return send(res, 200, requests);
    if (url.pathname === '/__mock/writes') return send(res, 200, writes);

    /* ---- Atlassian Cloud: site id, no credential needed ---- */
    if (route === 'tenant_info' && req.method === 'GET') {
      switch (tenantMode) {
        case 'invalid':
          return send(res, 200, { cloudId: '../../admin/x-not-a-uuid-at-all-000000' });
        case 'not_json':
          res.writeHead(200, { 'content-type': 'text/html' });
          return void res.end('<html><body>login</body></html>');
        case 'slow':
          hanging.add(res);
          res.on('close', () => hanging.delete(res));
          return;
        case 'redirect':
          res.writeHead(302, { location: 'https://evil.example.test/_edge/tenant_info' });
          return void res.end();
        case 'not_found':
          return send(res, 404, errorBody('Not found'));
        case 'huge':
          return send(res, 200, { cloudId: MOCK_CLOUD_ID, pad: 'x'.repeat(1_000_000) });
        default:
          return send(res, 200, { cloudId: MOCK_CLOUD_ID });
      }
    }

    let restPath = url.pathname;
    if (gateway) {
      // Another site's cloudId, or anything outside `/rest/api/`: not served.
      if (gateway[1] !== MOCK_CLOUD_ID || !(gateway[2] ?? '').startsWith('/rest/api/'))
        return send(res, 404, { code: 404, message: 'Not Found' });
      restPath = gateway[2]!;
    }
    const api3 = /^\/rest\/api\/(2|3)(\/.*)$/.exec(restPath);
    if (!api3) return send(res, 404, errorBody('Not found'));
    const version = api3[1] as '2' | '3';
    const path = api3[2]!;

    if (auth.status !== 'valid' || auth.token === MOCK_EXPIRED_TOKEN)
      return send(res, 401, errorBody('You are not authenticated.'), {
        'www-authenticate': 'Basic realm="mock"',
      });
    // What the Atlassian gateway answers when the token's scopes do not cover the operation.
    if (
      gateway &&
      (auth.token === MOCK_SCOPED_NOSCOPE_TOKEN ||
        (auth.token === MOCK_SCOPED_USERONLY_TOKEN && path !== '/myself'))
    )
      return send(res, 401, { code: 401, message: 'Unauthorized; scope does not match' });

    if (path === '/myself' && req.method === 'GET') {
      if (auth.token === MOCK_FORBIDDEN_TOKEN) return send(res, 403, errorBody('Forbidden'));
      return send(res, 200, {
        accountId: 'mock-account',
        displayName: 'QA Bot',
        emailAddress: MOCK_EMAIL,
        active: true,
      });
    }
    const content = /^\/attachment\/content\/(\d+)$/.exec(path);
    if (content && req.method === 'GET') {
      const file = attachmentFiles.get(content[1]!);
      if (!file) return send(res, 404, errorBody('Attachment not found'));
      if (file.mode === 'elsewhere') {
        res.writeHead(303, { location: 'https://evil.example.test/media/1?sig=x' });
        return void res.end();
      }
      if (file.mode === 'media' || url.searchParams.get('redirect') !== 'false') {
        res.writeHead(303, {
          location: `${mediaOrigin}/__mock/media/${content[1]}?sig=${MOCK_MEDIA_SIGNATURE}`,
        });
        return void res.end();
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return void res.end(file.data);
    }
    const remote = /^\/issue\/([^/]+)\/remotelink$/.exec(path);
    if (remote && req.method === 'GET') {
      const key = decodeURIComponent(remote[1]!);
      if (!issues.has(key)) return send(res, 404, errorBody('Issue does not exist'));
      return send(
        res,
        200,
        (remoteLinks.get(key) ?? []).map((link, i) => ({
          id: 40000 + i,
          self: `${origin}/rest/api/${version}/issue/${key}/remotelink/${40000 + i}`,
          object: { url: link.url, title: link.title },
        })),
      );
    }
    if (path === '/field' && req.method === 'GET')
      return send(res, 200, [
        { id: 'summary', name: 'Summary', custom: false, schema: { type: 'string' } },
        { id: 'description', name: 'Description', custom: false, schema: { type: 'string' } },
        {
          id: AC_FIELD,
          name: 'Acceptance Criteria',
          custom: true,
          schema: {
            type: 'string',
            custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea',
          },
        },
        {
          id: 'customfield_10020',
          name: 'Sprint',
          custom: true,
          schema: { type: 'array', custom: 'com.pyxis.greenhopper.jira:gh-sprint' },
        },
        ...(version === '2'
          ? [
              {
                id: EPIC_LINK_FIELD,
                name: 'Epic Link',
                custom: true,
                schema: { type: 'any', custom: 'com.pyxis.greenhopper.jira:gh-epic-link' },
              },
            ]
          : []),
        ...[NOTE_FIELD, IMPACT_FIELD, SECRET_FIELD].map((id) => ({
          id,
          name: FIELD_NAMES[id],
          custom: true,
          schema: {
            type: 'string',
            custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea',
          },
        })),
      ]);
    if (path === '/project/search' && version === '3') {
      const all = projectList();
      const startAt = Math.max(0, Number(url.searchParams.get('startAt') ?? '0'));
      const maxResults = Math.min(
        50,
        Math.max(1, Number(url.searchParams.get('maxResults') ?? '50')),
      );
      const values = all.slice(startAt, startAt + maxResults);
      return send(res, 200, {
        startAt,
        maxResults,
        total: all.length,
        isLast: startAt + values.length >= all.length,
        values,
      });
    }
    if (path === '/project' && version === '2') return send(res, 200, projectList());
    // The old Cloud search endpoint is being removed (CHANGE-2046): answer like a removed endpoint.
    if (path === '/search' && version === '3')
      return send(
        res,
        410,
        errorBody(
          'The requested API has been removed. Please migrate to the /rest/api/3/search/jql API.',
        ),
      );
    if ((path === '/search/jql' && version === '3') || (path === '/search' && version === '2')) {
      const jql = url.searchParams.get('jql') ?? '';
      const project = /project\s*=\s*"([A-Z][A-Z0-9_]*)"/.exec(jql)?.[1];
      if (project !== undefined) {
        // Incremental search: `updated >= "yyyy-MM-dd HH:mm"` (UTC here), ORDER BY updated, key.
        const since = /updated\s*>=\s*"(\d{4}-\d{2}-\d{2} \d{2}:\d{2})"/.exec(jql)?.[1];
        const sinceMs = since ? Date.parse(`${since.replace(' ', 'T')}:00Z`) : null;
        const stamp = (value: string): number =>
          Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
        const found = [...issues.values()]
          .filter((issue) => issue.key.startsWith(`${project}-`))
          .filter((issue) => sinceMs === null || stamp(issue.updated) >= sinceMs)
          .sort((a, b) => stamp(a.updated) - stamp(b.updated) || a.key.localeCompare(b.key));
        const maxResults = Math.min(
          100,
          Math.max(1, Number(url.searchParams.get('maxResults') ?? '50')),
        );
        const token = url.searchParams.get('nextPageToken');
        const startAt =
          version === '3'
            ? token
              ? Number(
                  Buffer.from(token, 'base64url')
                    .toString('utf8')
                    .replace(/^page:/, ''),
                )
              : 0
            : Number(url.searchParams.get('startAt') ?? '0');
        if (!Number.isInteger(startAt) || startAt < 0)
          return send(res, 400, errorBody('Invalid page token'));
        const page = found.slice(startAt, startAt + maxResults);
        const rows = page.map((i) => issueJson(i, version, ['updated']));
        const after = startAt + page.length;
        return send(
          res,
          200,
          version === '3'
            ? {
                issues: rows,
                isLast: after >= found.length,
                ...(after < found.length
                  ? { nextPageToken: Buffer.from(`page:${after}`, 'utf8').toString('base64url') }
                  : {}),
              }
            : { startAt, maxResults, total: found.length, issues: rows },
        );
      }
      const label = /labels\s*=\s*"([^"]+)"/.exec(jql)?.[1];
      const found = [...issues.values()].filter(
        (issue) => label !== undefined && issue.labels.includes(label),
      );
      return send(
        res,
        200,
        version === '3'
          ? { issues: found.map((i) => issueJson(i, version, ['summary', 'labels'])), isLast: true }
          : {
              startAt: 0,
              maxResults: 50,
              total: found.length,
              issues: found.map((i) => issueJson(i, version, ['summary', 'labels'])),
            },
      );
    }

    const commentPath = /^\/issue\/([^/]+)\/comment$/.exec(path);
    const issuePath = /^\/issue\/([^/]+)$/.exec(path);
    const key = decodeURIComponent((commentPath ?? issuePath)?.[1] ?? '');

    /* ---- writes ---- */
    if (req.method === 'POST' && (commentPath || path === '/issue')) {
      const raw = await readBody(req);
      if (writeMode === 'reject_400') return send(res, 400, errorBody('Field error'));
      if (writeMode === 'fail_500_no_write')
        return send(res, 500, errorBody('Internal server error'));
      let id: string;
      let createdKey = key;
      if (commentPath) {
        const issue = issues.get(key);
        if (!issue)
          return send(
            res,
            404,
            errorBody('Issue does not exist or you do not have permission to see it.'),
          );
        id = String(nextId++);
        const parsed = JSON.parse(raw) as { body: unknown };
        issue.comments.push({
          id,
          author: 'QA Bot',
          created: new Date().toISOString(),
          body: (typeof parsed.body === 'object'
            ? parsed.body
            : doc(p(String(parsed.body)))) as Adf,
          wiki: typeof parsed.body === 'string' ? parsed.body : plain(parsed.body as Adf),
        });
        writes.push({ kind: 'comment', key, id, body: raw });
      } else {
        const parsed = JSON.parse(raw) as {
          fields: { summary: string; labels?: string[]; project: { key: string } };
        };
        id = String(nextId++);
        createdKey = `${parsed.fields.project.key}-${nextIssue++}`;
        issues.set(createdKey, {
          ...initialIssues().get('DEMO-2')!,
          key: createdKey,
          summary: parsed.fields.summary,
          labels: parsed.fields.labels ?? [],
          issueType: 'Bug',
        });
        writes.push({ kind: 'issue', key: createdKey, id, body: raw });
      }
      if (writeMode === 'hang_after_write') {
        hanging.add(res);
        res.on('close', () => hanging.delete(res));
        return;
      }
      if (writeMode === 'fail_500_after_write')
        return send(res, 500, errorBody('Internal server error'));
      return send(
        res,
        201,
        commentPath
          ? { id, self: `${origin}/rest/api/${version}/issue/${key}/comment/${id}` }
          : { id, key: createdKey, self: `${origin}/rest/api/${version}/issue/${id}` },
      );
    }
    if (req.method !== 'GET') return send(res, 405, errorBody('Method not allowed'));

    /* ---- scripted faults ---- */
    const count = bump(`${req.method} ${key}`);
    switch (key) {
      case 'DENIED-1':
        return send(
          res,
          403,
          errorBody('You do not have the permission to see the specified issue.'),
        );
      case 'EXPIRED-1':
        return send(res, 401, errorBody('You are not authenticated.'));
      case 'LIMIT-1':
        return send(res, 429, errorBody('Rate limit exceeded.'), {
          'retry-after': '1',
          'ratelimit-reason': 'jira-burst-based',
        });
      case 'BURST-1':
        if (count === 1)
          return send(res, 429, errorBody('Rate limit exceeded.'), { 'retry-after': '1' });
        break;
      case 'FLAKY-1':
        if (count === 1) return send(res, 503, errorBody('Service unavailable'));
        break;
      case 'DOWN-1':
        return send(res, 503, errorBody('Service unavailable'));
      case 'SLOW-1':
        hanging.add(res);
        res.on('close', () => hanging.delete(res));
        return;
      case 'REDIR-1':
        res.writeHead(302, { location: 'https://evil.example.test/rest/api/3/issue/REDIR-1' });
        return void res.end();
      case 'GWREDIR-1':
        // Same origin, ANOTHER site's gateway path: must not be followed.
        res.writeHead(302, {
          location: `${origin}/ex/jira/11111111-2222-4333-8444-555555555555/rest/api/3/issue/DEMO-1`,
        });
        return void res.end();
      case 'GWREDIR-2':
        // Same origin, outside the gateway prefix: must not be followed.
        res.writeHead(302, { location: `${origin}/rest/api/3/issue/DEMO-1` });
        return void res.end();
      case 'HUGE-1': {
        // 50 MB of JSON, chunked, no Content-Length: the client must stop at its own limit.
        res.writeHead(200, JSON_HEADERS);
        hugeBytes = 0;
        const chunk = Buffer.from(`"${'x'.repeat(65_534)}",`);
        res.write('{"key":"HUGE-1","fields":{"summary":[');
        const pump = (): void => {
          while (hugeBytes < 50_000_000 && !res.destroyed) {
            hugeBytes += chunk.length;
            if (!res.write(chunk)) return void res.once('drain', pump);
          }
          if (!res.destroyed) res.end('""]}}');
        };
        pump();
        return;
      }
    }

    const issue = issues.get(key);
    if (!issue)
      return send(
        res,
        404,
        errorBody('Issue does not exist or you do not have permission to see it.'),
      );
    if (commentPath) {
      const startAt = Number(url.searchParams.get('startAt') ?? '0');
      const maxResults = Math.min(
        100,
        Number(url.searchParams.get('maxResults') ?? (version === '3' ? '100' : '50')),
      );
      const ordered =
        url.searchParams.get('orderBy') === '-created'
          ? [...issue.comments].reverse()
          : issue.comments;
      const page = ordered.slice(startAt, startAt + maxResults);
      return send(res, 200, {
        startAt,
        maxResults,
        total: issue.comments.length,
        comments: page.map((c) => {
          const author = {
            displayName: c.author,
            emailAddress: 'someone@example.test',
            ...(c.accountId === undefined ? {} : { accountId: c.accountId }),
          };
          return {
            id: c.id,
            author,
            // Jira names the writer here too, until somebody else edits the comment.
            updateAuthor: author,
            ...c.people,
            created: c.created,
            updated: c.created,
            body: version === '3' ? c.body : c.wiki,
            ...(c.visibility ? { visibility: c.visibility } : {}),
            ...(c.jsdPublic !== undefined ? { jsdPublic: c.jsdPublic } : {}),
          };
        }),
      });
    }
    if (issuePath) {
      const fieldsParam = url.searchParams.getAll('fields').join(',');
      const fields = fieldsParam === '' ? null : fieldsParam.split(',').map((f) => f.trim());
      const expandNames = (url.searchParams.get('expand') ?? '').split(',').includes('names');
      return send(res, 200, issueJson(issue, version, fields, expandNames));
    }
    return send(res, 404, errorBody('Not found'));
  };

  const server = createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, errorBody('mock failure'));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  origin = `http://${host}:${port}`;
  // K-442: the media address is ANOTHER origin, as it is at Atlassian: a second port.
  const mediaServer = createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, errorBody('mock failure'));
    });
  });
  await new Promise<void>((resolve, reject) => {
    mediaServer.once('error', reject);
    mediaServer.listen(0, host, () => resolve());
  });
  mediaOrigin = `http://${host}:${(mediaServer.address() as AddressInfo).port}`;

  const api: JiraMock = {
    url: origin,
    port,
    requests,
    writes,
    reset() {
      issues = initialIssues();
      counters.clear();
      requests.length = 0;
      writes.length = 0;
      writeMode = 'ok';
      tenantMode = 'ok';
      projects = null;
      attachmentFiles.clear();
      remoteLinks.clear();
      mediaRequests.length = 0;
      for (const res of hanging) res.destroy();
      hanging.clear();
    },
    setAttachmentFile(id, data, mode = 'bytes') {
      attachmentFiles.set(id, { data, mode });
    },
    setRemoteLinks(key, links) {
      remoteLinks.set(key, links);
    },
    mediaRequests,
    update(key) {
      const issue = issues.get(key);
      if (!issue) return;
      issue.summary = `${issue.summary} (güncellendi)`;
      issue.description = doc(
        h('Kabul kriterleri'),
        ul(
          'Arama sonucunda bulunan ilan sayısı başlıkta gösterilir',
          'Sonuç yoksa "Sonuç bulunamadı" metni görünür',
        ),
      );
      issue.wiki =
        'h3. Kabul kriterleri\n* Arama sonucunda bulunan ilan sayısı başlıkta gösterilir\n* Sonuç yoksa "Sonuç bulunamadı" metni görünür';
      issue.status = 'In Review';
      issue.updated = new Date().toISOString();
    },
    addOldComments(key, count) {
      const issue = issues.get(key);
      if (!issue) return;
      const old = Array.from({ length: count }, (_, i) => ({
        id: String(1000 + i),
        author: 'Eski Yorumcu',
        created: new Date(Date.UTC(2020, 0, 1) + i * 60_000).toISOString(),
        body: doc(p(`Eski yorum ${i}`)),
        wiki: `Eski yorum ${i}`,
      }));
      issue.comments.unshift(...old);
    },
    addIssue(issue) {
      issues.set(issue.key, structuredClone(issue));
    },
    get hugeBytesSent() {
      return hugeBytes;
    },
    setWriteMode(mode) {
      writeMode = mode;
    },
    setTenantMode(mode) {
      tenantMode = mode;
    },
    setProjects(list) {
      projects = list;
    },
    close() {
      for (const res of hanging) res.destroy();
      hanging.clear();
      server.closeAllConnections();
      mediaServer.closeAllConnections();
      mediaServer.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return api;
}

// Command line: `node tests/fixtures/jira-mock/server.ts`.
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.JIRA_MOCK_PORT ?? '8904');
  const allowed = [8902, 8903, 8904, 8919];
  if (!allowed.includes(port)) {
    console.error(`JIRA_MOCK_PORT ${port} izinli değil (${allowed.join(', ')})`);
    process.exit(2);
  }
  const mock = await startJiraMock({ port });
  console.log(`Mock Jira: ${mock.url} (Cloud /rest/api/3, Data Center /rest/api/2)`);
  const stop = (): void => void mock.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
