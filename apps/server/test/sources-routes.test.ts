import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DesignAccessResponse,
  DesignTokenStatus,
  ROLE_FORBIDDEN_MESSAGE,
  SourcesOverview,
} from '@studio/contracts';
import {
  MOCK_FIGMA_TOKEN,
  MOCK_ZEPLIN_TOKEN,
  startDesignMock,
} from '../../../tests/fixtures/design-mock/server.ts';
import { captureLogger, onCleanup, startApp, tempDir } from './helpers.ts';
import { MemoryJiraSecrets } from './jira-helpers.ts';

/*
 * K-444: the Figma and Zeplin tokens of the installation: saved, tried and removed by an
 * administrator, and never in an answer, a log line, the database or a file. Made-up values.
 */

const BASE = '/api/sources';
const ADMIN = 'yonetici@example.test';
const AYSE = 'ayse@example.test';

async function rig(options: { pod?: boolean; roles?: boolean } = {}) {
  const design = await startDesignMock();
  onCleanup(() => design.close());
  const { logger, lines } = await captureLogger('debug');
  const secrets = new MemoryJiraSecrets();
  const dataDir = tempDir();
  const { app } = await startApp({
    dataDir,
    logger,
    environmentSecrets: secrets,
    jira: { secrets: new MemoryJiraSecrets() },
    config: {
      logLevel: 'debug',
      sources: {
        testMode: true,
        figmaApiBase: design.url,
        zeplinApiBase: design.url,
        zeplinShortBase: design.url,
      },
      ...(options.pod
        ? {
            deployment: 'pod' as const,
            identityHeader: 'x-forwarded-email',
            admins: [ADMIN],
            ...(options.roles === false ? {} : { defaultRole: 'tester' as const }),
          }
        : {}),
    },
  });
  const received: string[] = [];
  const call = async (
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    url: string,
    payload?: object,
    who?: string,
  ) => {
    const response = await app.inject({
      method,
      url: `${BASE}${url}`,
      ...(payload === undefined ? {} : { payload }),
      ...(who === undefined
        ? {}
        : { remoteAddress: '10.42.0.17', headers: { 'x-forwarded-email': who } }),
    });
    received.push(JSON.stringify(response.headers), response.body);
    return response;
  };
  return { app, call, design, secrets, lines, received, dataDir };
}

describe('the design tokens', () => {
  it('overview: only whether a token is stored', async () => {
    const { call, secrets } = await rig();
    const empty: unknown = (await call('GET', '')).json();
    expect(SourcesOverview.parse(empty)).toEqual(empty);
    expect(empty).toEqual({
      secureStoreAvailable: true,
      providers: [
        { provider: 'figma', tokenStored: false },
        { provider: 'zeplin', tokenStored: false },
      ],
    });
    secrets.values.set('zeplin-api-token', MOCK_ZEPLIN_TOKEN);
    expect((await call('GET', '')).json()).toMatchObject({
      providers: [
        { provider: 'figma', tokenStored: false },
        { provider: 'zeplin', tokenStored: true },
      ],
    });
  });

  it('save, try, remove: each provider on its own', async () => {
    const { call, secrets, design } = await rig();
    expect((await call('POST', '/figma/test')).json()).toEqual({
      provider: 'figma',
      code: 'belirtec_yok',
    });
    expect(design.requests).toEqual([]);

    const saved = await call('PUT', '/figma/token', { token: `  ${MOCK_FIGMA_TOKEN}\n` });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(DesignTokenStatus.parse(saved.json())).toEqual({ provider: 'figma', tokenStored: true });
    expect([...secrets.values]).toEqual([['figma-api-token', MOCK_FIGMA_TOKEN]]);

    const tried = await call('POST', '/figma/test');
    expect(DesignAccessResponse.parse(tried.json())).toEqual({ provider: 'figma', code: 'tamam' });
    expect(design.requests).toEqual([
      { service: 'figma', method: 'GET', path: '/v1/me', credential: true },
    ]);
    // Zeplin has none of its own yet.
    expect((await call('POST', '/zeplin/test')).json()).toMatchObject({ code: 'belirtec_yok' });

    await call('PUT', '/zeplin/token', { token: MOCK_ZEPLIN_TOKEN });
    expect((await call('POST', '/zeplin/test')).json()).toEqual({
      provider: 'zeplin',
      code: 'tamam',
    });
    expect(design.requests.at(-1)).toEqual({
      service: 'zeplin',
      method: 'GET',
      path: '/v1/users/me',
      credential: true,
    });

    const removed = await call('DELETE', '/figma/token');
    expect(removed.json()).toEqual({ provider: 'figma', tokenStored: false });
    expect([...secrets.values.keys()]).toEqual(['zeplin-api-token']);
    // Removing what is not there is not an error.
    expect((await call('DELETE', '/figma/token')).statusCode).toBe(200);
  });

  it('a refused token, a rate limit and a service that is down are told apart', async () => {
    const { call, design } = await rig();
    await call('PUT', '/figma/token', { token: 'figd_yanlis-belirtec' });
    await call('PUT', '/zeplin/token', { token: 'yanlis-belirtec' });
    expect((await call('POST', '/figma/test')).json()).toMatchObject({ code: 'belirtec_gecersiz' });
    expect((await call('POST', '/zeplin/test')).json()).toMatchObject({
      code: 'belirtec_gecersiz',
    });
    await call('PUT', '/figma/token', { token: MOCK_FIGMA_TOKEN });
    design.setRetryAfter(600);
    design.setFigmaMode(429);
    expect((await call('POST', '/figma/test')).json()).toMatchObject({ code: 'hiz_siniri' });
    design.setFigmaMode(500);
    expect((await call('POST', '/figma/test')).json()).toMatchObject({ code: 'ulasilamadi' });
    design.setFigmaMode(404);
    expect((await call('POST', '/figma/test')).json()).toMatchObject({ code: 'ulasilamadi' });
  });

  it('refuses what is not a token or not a provider', async () => {
    const { call, secrets } = await rig();
    for (const token of ['', '   ', 'kısa', 'iki satır\nbelirteç-0123456789', 'x'.repeat(5000), 42])
      expect((await call('PUT', '/figma/token', { token })).statusCode, String(token)).toBe(400);
    expect(
      (await call('PUT', '/figma/token', { token: MOCK_FIGMA_TOKEN, extra: 1 })).statusCode,
    ).toBe(400);
    expect((await call('PUT', '/sketch/token', { token: MOCK_FIGMA_TOKEN })).statusCode).toBe(400);
    expect((await call('POST', '/sketch/test')).statusCode).toBe(400);
    expect(secrets.values.size).toBe(0);
  });

  it('without a secure store a token cannot be saved', async () => {
    const { call, secrets } = await rig();
    secrets.available = false;
    const refused = await call('PUT', '/figma/token', { token: MOCK_FIGMA_TOKEN });
    expect(refused.statusCode).toBe(503);
    expect((await call('GET', '')).json()).toMatchObject({ secureStoreAvailable: false });
  });
});

describe('who may call', () => {
  const WRITES = [
    ['PUT', '/figma/token', { token: MOCK_FIGMA_TOKEN }],
    ['DELETE', '/figma/token', undefined],
    ['POST', '/figma/test', undefined],
    ['PUT', '/zeplin/token', { token: MOCK_ZEPLIN_TOKEN }],
    ['DELETE', '/zeplin/token', undefined],
    ['POST', '/zeplin/test', undefined],
  ] as const;

  it('pod: nobody without the company sign-in', async () => {
    const { app, secrets } = await rig({ pod: true });
    for (const [method, url, payload] of [['GET', '', undefined] as const, ...WRITES]) {
      const response = await app.inject({
        method,
        url: `${BASE}${url}`,
        remoteAddress: '10.42.0.17',
        ...(payload === undefined ? {} : { payload }),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
    expect(secrets.values.size).toBe(0);
  });

  it('a Test mühendisi reads the overview and changes nothing (K-429)', async () => {
    const { call, secrets, design } = await rig({ pod: true });
    expect((await call('GET', '', undefined, AYSE)).statusCode).toBe(200);
    for (const [method, url, payload] of WRITES) {
      const refused = await call(method, url, payload, AYSE);
      expect(refused.statusCode, `${method} ${url}`).toBe(403);
      expect((refused.json() as { error: unknown }).error).toMatchObject({
        code: 'role_forbidden',
        message: ROLE_FORBIDDEN_MESSAGE,
      });
    }
    expect(secrets.values.size).toBe(0);
    expect(design.requests).toEqual([]);
  });

  it('an administrator saves, tries and removes', async () => {
    const { call, secrets } = await rig({ pod: true });
    expect((await call('PUT', '/figma/token', { token: MOCK_FIGMA_TOKEN }, ADMIN)).statusCode).toBe(
      200,
    );
    expect((await call('POST', '/figma/test', undefined, ADMIN)).json()).toMatchObject({
      code: 'tamam',
    });
    expect((await call('DELETE', '/figma/token', undefined, ADMIN)).statusCode).toBe(200);
    expect(secrets.values.size).toBe(0);
  });

  it('a request from another site’s page is refused', async () => {
    const { app, secrets } = await rig();
    const response = await app.inject({
      method: 'PUT',
      url: `${BASE}/figma/token`,
      payload: { token: MOCK_FIGMA_TOKEN },
      headers: { origin: 'https://ornek.test' },
    });
    expect(response.statusCode).toBe(403);
    expect(secrets.values.size).toBe(0);
  });

  it('the workspace door needs a live run’s token', async () => {
    const { app } = await rig();
    for (const headers of [{}, { 'x-studio-skill-token': 'uydurma-belirtec-0123456789' }]) {
      const response = await app.inject({
        method: 'GET',
        url: '/api/skill-mode/sources/SRC-1',
        headers,
      });
      expect(response.statusCode).toBe(403);
    }
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/skill-mode/sources/..%2F..%2Fetc',
          headers: { 'x-studio-skill-token': 'x' },
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe('the token leaks nowhere', () => {
  it('not in an answer, the log, the database, the events or a file of the data directory', async () => {
    const { app, call, lines, received, dataDir } = await rig();
    const events: string[] = [];
    app.studio.bus.subscribe((event) => events.push(JSON.stringify(event)));
    for (const [provider, token] of [
      ['figma', MOCK_FIGMA_TOKEN],
      ['zeplin', MOCK_ZEPLIN_TOKEN],
    ] as const) {
      await call('PUT', `/${provider}/token`, { token });
      await call('GET', '');
      await call('POST', `/${provider}/test`);
      // A malformed body is echoed by no error either.
      await call('PUT', `/${provider}/token`, { token, extra: token });
    }
    expect(lines.filter(({ msg }) => msg === 'design token tried')).toHaveLength(2);
    await app.close();
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name);
        if (statSync(file).isDirectory()) walk(file);
        else files.push(readFileSync(file).toString('latin1'));
      }
    };
    walk(dataDir);
    expect(files.length).toBeGreaterThan(0);
    const everything = [...received, JSON.stringify(lines), ...events, ...files].join('\n');
    for (const token of [MOCK_FIGMA_TOKEN, MOCK_ZEPLIN_TOKEN])
      expect(everything.includes(token), token.slice(0, 6)).toBe(false);
  });
});
