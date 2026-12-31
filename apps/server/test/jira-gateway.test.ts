import { cpSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  JiraConnection,
  JiraConnectionListResponse,
  JiraDefectDraft,
  JiraIssueRead,
  JiraWriteApproval,
  JiraWritePreview,
  JiraWriteResult,
} from '@studio/contracts';
import { openDatabase } from '../src/db/connection.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';
import { JiraReadClient } from '../src/jira/client.ts';
import type { FetchLike, JiraAuth } from '../src/jira/client.ts';
import { JiraError } from '../src/jira/errors.ts';
import { JiraStore, toConnection } from '../src/jira/store.ts';
import {
  ATLASSIAN_GATEWAY,
  gatewayTarget,
  isCloudSite,
  parseGatewayBase,
  resolveCloudId,
} from '../src/jira/gateway.ts';
import { normalizeSite } from '../src/jira/site.ts';
import { failedCase, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { captureLogger, tempDir } from './helpers.ts';
import {
  FAST_CLIENT,
  MOCK_CLOUD_ID,
  MOCK_EMAIL,
  MOCK_SCOPED_NOSCOPE_TOKEN,
  MOCK_SCOPED_TOKEN,
  MOCK_SCOPED_USERONLY_TOKEN,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  mockOn,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/**
 * Atlassian Cloud scoped API tokens through the API gateway (`docs/JIRA.md` §1, K-112), against
 * the mock (port 8906), which serves `/_edge/tenant_info` and `/ex/jira/<cloudId>/rest/api/…`.
 * The gateway base is pointed at the mock with the test-only `gatewayBase` option (in the
 * product: `STUDIO_JIRA_GATEWAY_BASE`, read at startup, never from the UI or the API).
 */
let mock: JiraMock;
beforeAll(async () => {
  mock = await mockOn(8906);
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

const scoped: JiraAuth = { kind: 'basic', email: MOCK_EMAIL, token: MOCK_SCOPED_TOKEN };
const OTHER_CLOUD_ID = '11111111-2222-4333-8444-555555555555';

function gatewayClient(auth: JiraAuth = scoped, cloudId = MOCK_CLOUD_ID): JiraReadClient {
  return new JiraReadClient({
    site: gatewayTarget(mock.url, cloudId),
    route: 'cloud_gateway',
    deployment: 'cloud',
    auth,
    timeoutMs: 1000,
    maxRetries: 0,
  });
}

async function failure(promise: Promise<unknown>): Promise<JiraError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(JiraError);
    return err as JiraError;
  }
  throw new Error('expected a JiraError');
}

const site = () => normalizeSite(mock.url, { testMode: true });

describe('Ağ geçidi adresi ve site kuralı', () => {
  it('ağ geçidi yalnız gerçek adres ya da sınama kipinde 127.0.0.1:<port>', () => {
    expect(parseGatewayBase(ATLASSIAN_GATEWAY, false)).toBe('https://api.atlassian.com');
    expect(parseGatewayBase('http://127.0.0.1:8906', true)).toBe('http://127.0.0.1:8906');
    for (const [raw, testMode] of [
      ['http://127.0.0.1:8906', false],
      ['http://127.0.0.1', true],
      ['http://localhost:8906', true],
      ['https://api.atlassian.com/', false],
      ['https://api.atlassian.com/ex/jira', false],
      ['https://user@api.atlassian.com', false],
      ['https://api.atlassian.com.evil.test', false],
      ['http://api.atlassian.com', false],
    ] as const)
      expect(parseGatewayBase(raw, testMode), raw).toBeNull();
  });

  it('kapsamlı belirteç yalnız bağlam yolu olmayan <ad>.atlassian.net sitesiyle', () => {
    const p = { testMode: false };
    expect(isCloudSite(normalizeSite('https://ornek.atlassian.net', p), false)).toBe(true);
    expect(isCloudSite(normalizeSite('https://ornek-2.atlassian.net/', p), false)).toBe(true);
    for (const raw of [
      'https://ornek.atlassian.net/jira',
      'https://jira.ornek.com',
      'https://atlassian.net',
      'https://ornek.atlassian.net.evil.test',
      'https://ornek.atlassian.net:8443',
      'https://a.b.atlassian.net',
    ])
      expect(isCloudSite(normalizeSite(raw, p), false), raw).toBe(false);
    expect(isCloudSite(site(), false)).toBe(false);
    expect(isCloudSite(site(), true)).toBe(true);
  });

  it('ağ geçidi hedefi geçersiz cloudId ile kurulmaz', () => {
    expect(gatewayTarget(ATLASSIAN_GATEWAY, MOCK_CLOUD_ID)).toEqual({
      baseUrl: `https://api.atlassian.com/ex/jira/${MOCK_CLOUD_ID}`,
      origin: 'https://api.atlassian.com',
      basePath: `/ex/jira/${MOCK_CLOUD_ID}`,
    });
    for (const bad of ['../admin', `${MOCK_CLOUD_ID}/x`, '', 'x'.repeat(36)])
      expect(() => gatewayTarget(ATLASSIAN_GATEWAY, bad), bad).toThrow(JiraError);
  });
});

describe('cloudId çözümü (/_edge/tenant_info)', () => {
  it('başarılı: kanonik UUID; kimlik bilgisi gönderilmez, yalnız GET', async () => {
    expect(await resolveCloudId(site())).toBe(MOCK_CLOUD_ID);
    expect(mock.requests).toEqual([
      { method: 'GET', path: '/_edge/tenant_info', auth: 'none', route: 'tenant_info' },
    ]);
    // Injected fetch: no Authorization header, no redirect following, no credentials.
    let seen: RequestInit | undefined;
    const spy: FetchLike = async (_url, init) => {
      seen = init;
      return new Response(JSON.stringify({ cloudId: MOCK_CLOUD_ID.toUpperCase() }));
    };
    expect(await resolveCloudId(site(), { fetch: spy })).toBe(MOCK_CLOUD_ID.toUpperCase());
    expect(seen).toMatchObject({ method: 'GET', redirect: 'manual', credentials: 'omit' });
    expect(JSON.stringify(seen?.headers).toLowerCase()).not.toContain('authorization');
  });

  it.each([
    ['invalid', 'invalid_cloud_id', null],
    ['not_json', 'invalid_cloud_id', null],
    ['not_found', 'server', 404],
    ['redirect', 'redirect', 302],
    ['huge', 'invalid_cloud_id', null],
  ] as const)('%s → jira_cloud_id_unresolved (%s)', async (mode, reason, httpStatus) => {
    mock.setTenantMode(mode);
    const err = await failure(resolveCloudId(site()));
    expect(err).toMatchObject({ jiraCode: 'jira_cloud_id_unresolved', reason, httpStatus });
    expect(err.statusCode).toBe(502);
    // Nothing of the answer (the bogus value, the HTML page) is echoed.
    expect(err.message).not.toMatch(/admin|html|login|evil/i);
  });

  it('zaman aşımı sınırlıdır', async () => {
    mock.setTenantMode('slow');
    const started = Date.now();
    const err = await failure(resolveCloudId(site(), { timeoutMs: 300 }));
    expect(err).toMatchObject({ jiraCode: 'jira_cloud_id_unresolved', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('UUID olmayan ya da bozuk değerler kabul edilmez', async () => {
    for (const cloudId of [
      `${MOCK_CLOUD_ID}/../x`,
      MOCK_CLOUD_ID.replace(/-/g, ''),
      ` ${MOCK_CLOUD_ID}`,
      12345,
      null,
      'g'.repeat(8) + MOCK_CLOUD_ID.slice(8),
    ]) {
      const spy: FetchLike = async () => new Response(JSON.stringify({ cloudId }));
      const err = await failure(resolveCloudId(site(), { fetch: spy }));
      expect(err.reason, String(cloudId)).toBe('invalid_cloud_id');
    }
  });
});

describe('Okuma istemcisi ağ geçidinde', () => {
  it('istekler yalnız /ex/jira/<cloudId>/rest/api/3 altına gider', async () => {
    const c = gatewayClient();
    expect((await c.myself()).displayName).toBe('QA Bot');
    expect((await c.issue('DEMO-1', ['summary'])).key).toBe('DEMO-1');
    expect(mock.requests.map((r) => [r.route, r.auth])).toEqual([
      ['gateway', 'valid'],
      ['gateway', 'valid'],
    ]);
    expect(
      mock.requests.every((r) => r.path.startsWith(`/ex/jira/${MOCK_CLOUD_ID}/rest/api/3/`)),
    ).toBe(true);
  });

  it('izin listesi: ağ geçidinde başka yol ya da başka cloudId reddedilir (istek gitmez)', async () => {
    const c = gatewayClient();
    for (const path of ['/../../admin', '//evil.example.test/x', 'relative', '/a/../../b'])
      expect(() => c.urlFor(path), path).toThrow(JiraError);
    // Dot segments in percent form are normalised by URL; the prefix check still holds.
    expect(() => c.urlFor('/%2e%2e/%2e%2e/%2e%2e/admin')).toThrow(JiraError);
    expect(mock.requests).toEqual([]);

    // Redirect to ANOTHER cloudId on the same origin, or out of the gateway prefix: not followed.
    for (const key of ['GWREDIR-1', 'GWREDIR-2']) {
      const err = await failure(c.issue(key, ['summary']));
      expect(err, key).toMatchObject({ jiraCode: 'jira_site_not_allowed', reason: 'redirect' });
    }
    expect(mock.requests.some((r) => r.path.includes(OTHER_CLOUD_ID))).toBe(false);
    expect(mock.requests.some((r) => r.route === 'site')).toBe(false);
  });

  it('kapsam eksik: jira_scope_missing; gövde iletiye girmez', async () => {
    let err = await failure(
      gatewayClient({ ...scoped, token: MOCK_SCOPED_NOSCOPE_TOKEN }).myself(),
    );
    expect(err).toMatchObject({ jiraCode: 'jira_scope_missing', httpStatus: 401, reason: 'scope' });
    expect(err.statusCode).toBe(502);
    expect(err.message).toMatch(/read:jira-work/);
    expect(err.message).not.toMatch(/does not match|Unauthorized/);

    // read:jira-user only: myself works, the issue read is the scope that is missing.
    const userOnly = gatewayClient({ ...scoped, token: MOCK_SCOPED_USERONLY_TOKEN });
    expect((await userOnly.myself()).displayName).toBe('QA Bot');
    err = await failure(userOnly.issue('DEMO-1', ['summary']));
    expect(err.jiraCode).toBe('jira_scope_missing');

    // Wrong token at the gateway: plain auth error, with a gateway hint.
    err = await failure(gatewayClient({ ...scoped, token: MOCK_TOKEN }).myself());
    expect(err.jiraCode).toBe('jira_auth_invalid');
    expect(err.message).toMatch(/ağ geçidi/);

    // A cloudId the gateway does not know: 404, nothing else.
    err = await failure(gatewayClient(scoped, OTHER_CLOUD_ID).myself());
    expect(err.jiraCode).toBe('jira_bad_response');
  });

  it('kapsam ipucu yalnız ağ geçidi yolunda ve sınırlı okunur', async () => {
    const answers: Array<() => Response> = [
      () =>
        new Response('{}', {
          status: 403,
          headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
        }),
      () => new Response(`${' '.repeat(10_000)}scope does not match`, { status: 401 }),
    ];
    const fetchOf =
      (answer: () => Response): FetchLike =>
      async () =>
        answer();
    const make = (answer: () => Response, route: 'site' | 'cloud_gateway') =>
      new JiraReadClient({
        site: gatewayTarget(ATLASSIAN_GATEWAY, MOCK_CLOUD_ID),
        route,
        deployment: 'cloud',
        auth: scoped,
        fetch: fetchOf(answer),
        maxRetries: 0,
      });
    expect((await failure(make(answers[0]!, 'cloud_gateway').myself())).jiraCode).toBe(
      'jira_scope_missing',
    );
    // The hint is past the 4 KB that are looked at: an ordinary auth error.
    expect((await failure(make(answers[1]!, 'cloud_gateway').myself())).jiraCode).toBe(
      'jira_auth_invalid',
    );
    // Classic route: never "scope", whatever the body says.
    expect(
      (
        await failure(
          make(
            () => new Response('Unauthorized; scope does not match', { status: 401 }),
            'site',
          ).myself(),
        )
      ).jiraCode,
    ).toBe('jira_auth_invalid');
  });

  it('kapsamlı belirteç sitenin kendi adresinde kabul edilmez (Atlassian gibi)', async () => {
    const c = new JiraReadClient({
      site: site(),
      deployment: 'cloud',
      auth: scoped,
      maxRetries: 0,
    });
    expect((await failure(c.myself())).jiraCode).toBe('jira_auth_invalid');
  });
});

/* --------------------------------------------------------------- the app */

const post = (w: World, url: string, payload?: object) =>
  w.app.inject({ method: 'POST', url, payload: payload ?? {} });
const get = (w: World, url: string) => w.app.inject({ method: 'GET', url });

const scopedBody = (token = MOCK_SCOPED_TOKEN) => ({
  baseUrl: mock.url,
  deployment: 'cloud',
  authMethod: 'scoped_api_token',
  accountLabel: 'Cloud — kapsamlı, salt okunur',
  email: MOCK_EMAIL,
  token,
});

async function app(options: Parameters<typeof world>[0] = {}) {
  const secrets = new MemoryJiraSecrets();
  const w = await world({
    ...options,
    jira: {
      secrets,
      testMode: true,
      gatewayBase: mock.url,
      client: FAST_CLIENT,
      writeTimeoutMs: 600,
      ...options.jira,
    },
  });
  return { w, secrets };
}

function databaseText(w: World): string {
  const sqlite = w.app.studio.database.sqlite;
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return tables
    .map((t) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${t.name}"`).all()))
    .join('\n');
}

describe('Kapsamlı belirteç bağlantısı (uygulama içinde)', () => {
  it('cloudId çözülür ve saklanır; denetim ağ geçidi yolunu bildirir; kayıt adresi sitenindir', async () => {
    const { w, secrets } = await app();
    const res = await post(w, '/api/jira/connections', scopedBody());
    expect(res.statusCode, res.body).toBe(201);
    const connection = JiraConnection.parse(res.json());
    expect(connection).toMatchObject({
      baseUrl: mock.url,
      deployment: 'cloud',
      authMethod: 'scoped_api_token',
      apiVersion: '3',
      apiRoute: 'cloud_gateway',
      cloudId: MOCK_CLOUD_ID,
      apiBaseUrl: `${mock.url}/ex/jira/${MOCK_CLOUD_ID}`,
      status: { state: 'connected', remoteDisplayName: 'QA Bot' },
    });
    expect(secrets.values.get(`jira-${connection.id}-token`)).toBe(MOCK_SCOPED_TOKEN);
    expect(secrets.values.get(`jira-${connection.id}-email`)).toBe(MOCK_EMAIL);
    // tenant_info first, without credentials; then only the gateway.
    expect(mock.requests[0]).toMatchObject({ route: 'tenant_info', auth: 'none' });
    expect(mock.requests.slice(1).every((r) => r.route === 'gateway')).toBe(true);
    expect(
      w.app.studio.database.sqlite
        .prepare('SELECT auth_method, cloud_id FROM jira_connections')
        .all(),
    ).toEqual([{ auth_method: 'scoped_api_token', cloud_id: MOCK_CLOUD_ID }]);

    // Re-check: still the gateway, cloudId not re-resolved.
    mock.reset();
    const checked = JiraConnection.parse(
      (await post(w, `/api/jira/connections/${connection.id}/check`)).json(),
    );
    expect(checked).toMatchObject({ apiRoute: 'cloud_gateway', status: { state: 'connected' } });
    expect(mock.requests.map((r) => r.route)).toEqual(['gateway']);

    // Reading by key and by the site's browse URL: same issue; the link shown is the site's.
    const byKey = await post(w, '/api/jira/issues/read', { ref: 'DEMO-1' });
    expect(byKey.statusCode, byKey.body).toBe(201);
    const read = JiraIssueRead.parse(byKey.json());
    expect(read.issue.url).toBe(`${mock.url}/browse/DEMO-1`);
    const byUrl = JiraIssueRead.parse(
      (await post(w, '/api/jira/issues/read', { ref: `${mock.url}/browse/DEMO-1` })).json(),
    );
    expect(byUrl.criteria.map((c) => c.id)).toEqual(read.criteria.map((c) => c.id));
    // A gateway URL is not an issue URL of a registered site.
    const resolved = (
      await post(w, '/api/jira/resolve', {
        text: `https://api.atlassian.com/ex/jira/${MOCK_CLOUD_ID}/browse/DEMO-1`,
      })
    ).json();
    expect(resolved.mentions).toEqual([]);
    expect(resolved.rejected).toEqual([{ host: 'api.atlassian.com', reason: 'unknown_site' }]);
    expect(mock.requests.filter((r) => r.auth !== 'none').every((r) => r.route === 'gateway')).toBe(
      true,
    );

    // Credential renewal keeps the route.
    const renewed = JiraConnection.parse(
      (
        await w.app.inject({
          method: 'PUT',
          url: `/api/jira/connections/${connection.id}/credential`,
          payload: { email: MOCK_EMAIL, token: MOCK_SCOPED_NOSCOPE_TOKEN },
        })
      ).json(),
    );
    expect(renewed).toMatchObject({
      apiRoute: 'cloud_gateway',
      cloudId: MOCK_CLOUD_ID,
      status: { state: 'scope_missing', httpStatus: 401 },
    });

    const list = JiraConnectionListResponse.parse((await get(w, '/api/jira/connections')).json());
    expect(list.items[0]?.apiRoute).toBe('cloud_gateway');
  });

  it('kapsam eksik: durum scope_missing, okuma jira_scope_missing', async () => {
    const { w } = await app();
    let connection = JiraConnection.parse(
      (await post(w, '/api/jira/connections', scopedBody(MOCK_SCOPED_NOSCOPE_TOKEN))).json(),
    );
    expect(connection.status).toMatchObject({ state: 'scope_missing', httpStatus: 401 });
    expect(connection.status.detail).toMatch(/read:jira-work/);
    await w.app.inject({ method: 'DELETE', url: `/api/jira/connections/${connection.id}` });

    connection = JiraConnection.parse(
      (await post(w, '/api/jira/connections', scopedBody(MOCK_SCOPED_USERONLY_TOKEN))).json(),
    );
    expect(connection.status.state).toBe('connected');
    const res = await post(w, '/api/jira/issues/read', { ref: 'DEMO-1' });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('jira_scope_missing');
    expect(res.body).not.toMatch(/does not match/);
  });

  it('cloudId çözülemezse bağlantı eklenmez, belirteç saklanmaz ve hiçbir yere gitmez', async () => {
    const { w, secrets } = await app();
    for (const mode of ['invalid', 'not_found', 'redirect', 'slow'] as const) {
      mock.reset();
      mock.setTenantMode(mode);
      const res = await post(w, '/api/jira/connections', scopedBody());
      expect(res.statusCode, mode).toBe(502);
      expect(res.json().error.code).toBe('jira_cloud_id_unresolved');
      expect(mock.requests.every((r) => r.auth === 'none' && r.route === 'tenant_info')).toBe(true);
    }
    expect(secrets.values.size).toBe(0);
    expect(
      JiraConnectionListResponse.parse((await get(w, '/api/jira/connections')).json()).items,
    ).toEqual([]);
  });

  it('site kuralı: bağlam yolu, Data Center ve atlassian.net olmayan site ağa çıkmadan reddedilir', async () => {
    const calls: string[] = [];
    const spy: FetchLike = async (url) => {
      calls.push(url);
      throw new Error('ağa çıkılmamalı');
    };
    const { w } = await app({
      jira: { testMode: false, gatewayBase: ATLASSIAN_GATEWAY, fetch: spy },
    });
    for (const baseUrl of [
      'https://ornek.atlassian.net/jira',
      'https://jira.ornek.example.test',
      'http://ornek.atlassian.net',
    ]) {
      const res = await post(w, '/api/jira/connections', { ...scopedBody(), baseUrl });
      expect(res.statusCode, baseUrl).toBe(400);
      expect(res.json().error.code).toBe('jira_site_not_allowed');
    }
    const dc = await post(w, '/api/jira/connections', {
      ...scopedBody(),
      baseUrl: 'https://ornek.atlassian.net',
      deployment: 'data_center',
    });
    expect(dc.statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('ağ geçidi tabanı yalnız sınama kipinde yerel olabilir', async () => {
    await expect(app({ jira: { testMode: false, gatewayBase: mock.url } })).rejects.toThrow(
      /gateway base/,
    );
    await expect(app({ jira: { gatewayBase: 'https://evil.example.test' } })).rejects.toThrow(
      /gateway base/,
    );
  });

  it('korumalı yazma da ağ geçidinden gider; onay ağ geçidi kökenini ve yolunu bağlar', async () => {
    const { w } = await app();
    const connection = JiraConnection.parse(
      (await post(w, '/api/jira/connections', scopedBody())).json(),
    );
    const conversationId = (await import('node:crypto')).randomUUID();
    w.app.studio.stores.conversations.insertConversation({
      id: conversationId,
      title: 'Jira',
      providerKind: 'claude-local',
      model: null,
      now: new Date().toISOString(),
    });
    await post(w, '/api/jira/issues/read', { ref: 'DEMO-1', conversationId });
    const caller = w.caller({ conversationId });
    const runId = await w.startRun({ conversationId });
    const failed = await failedCase(w, runId, caller, { title: 'Uyarı görünür' });
    await uiCase(w, runId, caller, { title: 'Geçen' });
    const draft = JiraDefectDraft.parse(
      (await post(w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    await w.app.inject({
      method: 'PATCH',
      url: `/api/jira/connections/${connection.id}`,
      payload: { writesEnabled: true },
    });
    const target = { connectionId: connection.id, operation: 'comment', issueKey: 'DEMO-1' };
    const preview = JiraWritePreview.parse(
      (await post(w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    expect(preview).toMatchObject({
      siteOrigin: mock.url,
      path: `/ex/jira/${MOCK_CLOUD_ID}/rest/api/3/issue/DEMO-1/comment`,
      blockers: [],
    });
    const approval = JiraWriteApproval.parse(
      (
        await post(w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
          ...target,
          contentHash: preview.contentHash,
        })
      ).json(),
    );
    mock.requests.length = 0;
    const result = JiraWriteResult.parse(
      (await post(w, `/api/jira/approvals/${approval.id}/execute`)).json(),
    );
    expect(result.outcome).toBe('created');
    expect(mock.writes).toHaveLength(1);
    expect(mock.requests.filter((r) => r.method === 'POST')).toEqual([
      {
        method: 'POST',
        path: `/ex/jira/${MOCK_CLOUD_ID}/rest/api/3/issue/DEMO-1/comment`,
        auth: 'valid',
        route: 'gateway',
      },
    ]);

    // The writer refuses a path outside the gateway prefix even with a matching hash.
    const auth = await w.app.studio.jira.service.authFor(connection.id);
    const { site: apiSite } = w.app.studio.jira.service.apiTarget(connection.id);
    const { writeHash } = await import('../src/jira/writer.ts');
    const outside = '/rest/api/3/issue/DEMO-1/comment';
    await expect(
      w.app.studio.jira.defects.writer.post({
        approvalId: approval.id,
        site: apiSite,
        auth,
        path: outside,
        body: '{}',
        contentHash: writeHash(apiSite.origin, outside, '{}'),
      }),
    ).rejects.toMatchObject({ jiraCode: 'jira_write_refused' });
    expect(mock.writes).toHaveLength(1);
  });

  it('belirteç günlüğe, olaya, veritabanına ve yanıtlara girmez', { timeout: 20_000 }, async () => {
    const { logger, lines } = await captureLogger('debug');
    const { w } = await app({ logger, config: { logLevel: 'debug' } });
    const bodies: string[] = [];
    const call = async (method: 'POST' | 'PUT' | 'GET', url: string, payload?: object) => {
      const res = await w.app.inject({ method, url, ...(payload ? { payload } : {}) });
      bodies.push(res.body);
      return res;
    };
    const created = await call('POST', '/api/jira/connections', scopedBody());
    const id = JiraConnection.parse(created.json()).id;
    await call('POST', '/api/jira/issues/read', { ref: 'DEMO-1' });
    await call('PUT', `/api/jira/connections/${id}/credential`, {
      email: MOCK_EMAIL,
      token: MOCK_SCOPED_NOSCOPE_TOKEN,
    });
    await call('POST', '/api/jira/issues/read', { ref: 'DEMO-1' });
    await call('PUT', `/api/jira/connections/${id}/credential`, {
      email: MOCK_EMAIL,
      token: MOCK_TOKEN,
    });
    await call('GET', '/api/jira/connections');
    await w.app.inject({ method: 'DELETE', url: `/api/jira/connections/${id}` });
    mock.setTenantMode('invalid');
    const unresolved = await call(
      'POST',
      '/api/jira/connections',
      scopedBody(MOCK_SCOPED_USERONLY_TOKEN),
    );
    expect(unresolved.json().error.code).toBe('jira_cloud_id_unresolved');

    const secrets = [
      MOCK_SCOPED_TOKEN,
      MOCK_SCOPED_NOSCOPE_TOKEN,
      MOCK_SCOPED_USERONLY_TOKEN,
      MOCK_TOKEN,
      ...[MOCK_SCOPED_TOKEN, MOCK_SCOPED_NOSCOPE_TOKEN, MOCK_TOKEN].map((t) =>
        Buffer.from(`${MOCK_EMAIL}:${t}`).toString('base64'),
      ),
    ];
    const outputs = {
      log: JSON.stringify(lines),
      events: JSON.stringify(w.events),
      database: databaseText(w),
      responses: bodies.join('\n'),
    };
    expect(lines.length).toBeGreaterThan(0);
    for (const [where, text] of Object.entries(outputs))
      for (const secret of secrets)
        expect(text.includes(secret), `${where}: ${secret.slice(0, 8)}…`).toBe(false);
    // The e-mail is a credential part too: only the keychain has it.
    expect(outputs.database.includes(MOCK_EMAIL)).toBe(false);
    expect(outputs.log.includes(MOCK_EMAIL)).toBe(false);
  });
});

describe('Göç 0010', () => {
  it('var olan bağlantılar korunur; kapsamlı belirteç cloudId olmadan saklanamaz', async () => {
    const dataDir = tempDir();
    const upTo9 = path.join(tempDir(), 'migrations');
    cpSync(MIGRATIONS_DIR, upTo9, { recursive: true });
    for (const file of readdirSync(upTo9)) if (file >= '0010') rmSync(path.join(upTo9, file));
    const before = openDatabase(dataDir, upTo9);
    before.sqlite
      .prepare(
        `INSERT INTO jira_connections (id, base_url, origin, deployment, auth_method, account_label,
          credential_stored, writes_enabled, criteria_fields_json, state, created_at, updated_at)
         VALUES ('j1', 'https://ornek.atlassian.net', 'https://ornek.atlassian.net', 'cloud',
          'api_token', 'Eski', 1, 1, '[]', 'connected', 'now', 'now')`,
      )
      .run();
    await before.close();

    const after = openDatabase(dataDir, MIGRATIONS_DIR);
    expect(after.migration.applied.map((m) => m.name)).toEqual([
      'jira_scoped_token',
      'jira_updated_prompt',
      'jira_question_answers',
      'jira_answer_supersede',
      'knowledge',
      'knowledge_gateway',
      'task_graph',
      'composition',
      'review',
      'test_run_graph',
      'environment_proxy',
      'environment_auth_origins',
      'verdict_source',
      'mcp_connections',
      'account_acquisitions',
      'users',
      'graph_criteria',
      'test_run_knowledge',
      'test_case_tags',
      'agent_run_owner',
      'case_report_fields',
      'run_devices',
      'test_apps',
      'app_builds',
    ]);
    expect(
      after.sqlite
        .prepare(
          'SELECT id, auth_method, cloud_id, writes_enabled, state, account_label FROM jira_connections',
        )
        .all(),
    ).toEqual([
      {
        id: 'j1',
        auth_method: 'api_token',
        cloud_id: null,
        writes_enabled: 1,
        state: 'connected',
        account_label: 'Eski',
      },
    ]);
    const insert = (
      id: string,
      base: string,
      deployment: string,
      method: string,
      cloudId: string | null,
    ) =>
      after.sqlite
        .prepare(
          `INSERT INTO jira_connections (id, base_url, origin, deployment, auth_method, cloud_id,
            account_label, criteria_fields_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'x', '[]', 'now', 'now')`,
        )
        .run(id, base, base, deployment, method, cloudId);
    expect(() =>
      insert('j2', 'https://b.atlassian.net', 'cloud', 'scoped_api_token', null),
    ).toThrow(/CHECK/);
    expect(() =>
      insert('j3', 'https://c.atlassian.net', 'cloud', 'api_token', MOCK_CLOUD_ID),
    ).toThrow(/CHECK/);
    expect(() =>
      insert('j4', 'https://d.example.test', 'data_center', 'scoped_api_token', MOCK_CLOUD_ID),
    ).toThrow(/CHECK/);
    expect(() =>
      insert('j5', 'https://e.atlassian.net', 'cloud', 'scoped_api_token', 'kısa'),
    ).toThrow(/CHECK/);
    insert('j6', 'https://f.atlassian.net', 'cloud', 'scoped_api_token', MOCK_CLOUD_ID);
    expect(
      after.sqlite.prepare("SELECT cloud_id FROM jira_connections WHERE id = 'j6'").get(),
    ).toEqual({ cloud_id: MOCK_CLOUD_ID });
    await after.close();
  });
});

describe('Göç 0011', () => {
  it('bağlantı external_model_allowed ve boş ek alanla kalır; eski okuma sürüm bilgisiyle yüklenir', async () => {
    const dataDir = tempDir();
    const upTo10 = path.join(tempDir(), 'migrations');
    cpSync(MIGRATIONS_DIR, upTo10, { recursive: true });
    for (const file of readdirSync(upTo10)) if (file >= '0011') rmSync(path.join(upTo10, file));
    const before = openDatabase(dataDir, upTo10);
    before.sqlite
      .prepare(
        `INSERT INTO jira_connections (id, base_url, origin, deployment, auth_method, account_label,
          credential_stored, writes_enabled, criteria_fields_json, state, created_at, updated_at)
         VALUES ('j1', 'https://ornek.atlassian.net', 'https://ornek.atlassian.net', 'cloud',
          'api_token', 'Eski', 1, 0, '[]', 'connected', '2026-12-19T09:00:00.000Z',
          '2026-12-19T09:00:00.000Z')`,
      )
      .run();
    const hash = 'b'.repeat(64);
    const oldRead = {
      id: 'r1',
      connectionId: 'j1',
      issueKey: 'MOB-1',
      conversationId: null,
      readAt: '2026-12-19T10:00:00.000Z',
      jiraUpdated: '2026-12-19T09:00:00.000+0000',
      contentHash: hash,
      issue: {
        connectionId: 'j1',
        key: 'MOB-1',
        projectKey: 'MOB',
        url: 'https://ornek.atlassian.net/browse/MOB-1',
        summary: 's',
        description: '',
        descriptionFormat: 'none',
        status: null,
        issueType: null,
        priority: null,
        labels: [],
        components: [],
        fixVersions: [],
        created: null,
        updated: '2026-12-19T09:00:00.000+0000',
        attachments: [],
        counts: { subtasks: 0, links: 0, attachments: 0 },
        redactions: 0,
        truncated: false,
      },
      criteria: [],
      questions: [],
      environment: {
        status: 'not_requested',
        requested: null,
        environmentId: null,
        candidates: [],
      },
      previousReadId: null,
      changedSincePrevious: false,
      focusChangedFrom: null,
    };
    before.sqlite
      .prepare(
        `INSERT INTO jira_issue_reads (id, connection_id, issue_key, read_at, jira_updated,
          content_hash, read_json) VALUES ('r1', 'j1', 'MOB-1', 'now', 'x', ?, ?)`,
      )
      .run(hash, JSON.stringify(oldRead));
    await before.close();

    const after = openDatabase(dataDir, MIGRATIONS_DIR);
    expect(after.migration.applied.map((m) => m.name)).toEqual([
      'jira_updated_prompt',
      'jira_question_answers',
      'jira_answer_supersede',
      'knowledge',
      'knowledge_gateway',
      'task_graph',
      'composition',
      'review',
      'test_run_graph',
      'environment_proxy',
      'environment_auth_origins',
      'verdict_source',
      'mcp_connections',
      'account_acquisitions',
      'users',
      'graph_criteria',
      'test_run_knowledge',
      'test_case_tags',
      'agent_run_owner',
      'case_report_fields',
      'run_devices',
      'test_apps',
      'app_builds',
    ]);
    const store = new JiraStore(after.sqlite);
    const row = store.getConnection('j1')!;
    expect(row.contentPolicy).toBe('external_model_allowed');
    expect(row.extraFields).toEqual([]);
    const connection = toConnection(row, 'https://api.atlassian.com');
    expect(connection.contentPolicy).toBe('external_model_allowed');
    store.updateConnection('j1', { contentPolicy: 'local_only' });
    expect(store.getConnection('j1')!.contentPolicy).toBe('local_only');
    expect(connection.extraFields).toEqual([]);
    expect(() =>
      after.sqlite.prepare("UPDATE jira_connections SET content_policy = 'external'").run(),
    ).toThrow(/CHECK/);
    store.updateConnection('j1', { extraFields: ['customfield_10050'] });
    expect(store.getConnection('j1')!.extraFields).toEqual(['customfield_10050']);

    const read = store.getRead('r1')!;
    expect(read.revision).toEqual({
      jiraUpdated: oldRead.jiraUpdated,
      contentHash: hash,
      readId: 'r1',
      previousReadId: null,
      hashVersion: 1,
    });
    expect(read.issue.issueId).toBeNull();
    expect(read.issue.sourceId).toBeNull();
    expect(
      after.sqlite
        .prepare("SELECT issue_id, source_id FROM jira_issue_reads WHERE id = 'r1'")
        .get(),
    ).toEqual({ issue_id: null, source_id: null });
    await after.close();
  });
});
