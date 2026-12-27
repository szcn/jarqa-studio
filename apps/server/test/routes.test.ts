import { describe, expect, it } from 'vitest';
import {
  ApiError,
  DEFAULT_WORKSPACE_LAYOUT,
  Draft,
  DRAFT_MAX_LENGTH,
  HealthResponse,
  MetaResponse,
  NEW_CONVERSATION_DRAFT_ID,
  PreferenceResponse,
  PreferencesResponse,
  ReadinessResponse,
} from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { captureLogger, startApp } from './helpers.ts';

type Injected = Awaited<ReturnType<FastifyInstance['inject']>>;

function expectApiError(res: Injected, status: number, code: string) {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toMatch(/application\/json/);
  const body = ApiError.parse(res.json());
  expect(body.error.code).toBe(code);
  expect(body.error.requestId).toBe(res.headers['x-request-id']);
  return body.error;
}

function collectEvents(app: FastifyInstance): ExecutionEvent[] {
  const events: ExecutionEvent[] = [];
  app.studio.bus.subscribe((e) => events.push(e));
  return events;
}

describe('system routes', () => {
  it('GET /api/health matches the contract', async () => {
    const { app } = await startApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = HealthResponse.parse(res.json());
    expect(body.bootId).toBe(app.studio.bootId);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /api/health stays up without the database (liveness only)', async () => {
    const { app } = await startApp();
    await app.ready();
    app.studio.database.sqlite.close();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    HealthResponse.parse(res.json());
  });

  it('GET /api/ready is 200 when the database works', async () => {
    const { app } = await startApp();
    const res = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(res.statusCode).toBe(200);
    const body = ReadinessResponse.parse(res.json());
    expect(body).toEqual({
      status: 'ready',
      checks: { database: { ok: true, schemaVersion: 26 } },
    });
  });

  it('GET /api/ready is 503 with the same shape when the database is closed', async () => {
    const { app } = await startApp();
    await app.ready();
    app.studio.database.sqlite.close();
    const res = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(res.statusCode).toBe(503);
    const body = ReadinessResponse.parse(res.json());
    expect(body.status).toBe('not_ready');
    expect(body.checks.database).toEqual({
      ok: false,
      schemaVersion: null,
      detail: 'database unavailable',
    });
  });

  it('GET /api/ready is 503 when the schema table is gone (broken database)', async () => {
    const { app } = await startApp();
    app.studio.database.sqlite.exec('DROP TABLE schema_migrations');
    const res = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(res.statusCode).toBe(503);
    expect(ReadinessResponse.parse(res.json()).status).toBe('not_ready');
  });

  it('GET /api/meta matches the contract and is stable across calls', async () => {
    const { app } = await startApp();
    const first = MetaResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/meta' })).json(),
    );
    const second = MetaResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/meta' })).json(),
    );
    expect(first).toEqual(second);
    expect(first.schemaVersion).toBe(26);
    expect(first.installId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('errors', () => {
  it('unknown /api route returns the ApiError shape', async () => {
    const { app } = await startApp();
    expectApiError(await app.inject({ method: 'GET', url: '/api/nope' }), 404, 'not_found');
    expectApiError(await app.inject({ method: 'POST', url: '/api/health' }), 404, 'not_found');
  });

  it('malformed JSON is a 400 bad_request', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      headers: { 'content-type': 'application/json' },
      payload: '{"text":',
    });
    expectApiError(res, 400, 'bad_request');
  });

  it('unsupported content type is a 415 unsupported_media_type', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      headers: { 'content-type': 'application/xml' },
      payload: '<a/>',
    });
    expectApiError(res, 415, 'unsupported_media_type');
  });

  it('rejects deeply nested JSON with a 400, never a crash or a 500', async () => {
    const { app } = await startApp();
    const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
    // 33 levels is one past JSON_MAX_DEPTH; the largest still fits under the body limit.
    for (const depth of [33, 5000, 120_000]) {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/preferences/app/deep',
        headers: { 'content-type': 'application/json' },
        payload: `{"value":${nested(depth)}}`,
      });
      const error = expectApiError(res, 400, 'validation_failed');
      expect(error.details?.[0]?.path).toBe('body.value');
    }
    const objects = `{"value":${'{"a":'.repeat(5000)}1${'}'.repeat(5000)}}`;
    expectApiError(
      await app.inject({
        method: 'PUT',
        url: '/api/preferences/workspace/layout',
        headers: { 'content-type': 'application/json' },
        payload: objects,
      }),
      400,
      'validation_failed',
    );
    const atLimit = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/deep',
      headers: { 'content-type': 'application/json' },
      payload: `{"value":${nested(32)}}`,
    });
    expect(atLimit.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/ready' })).statusCode).toBe(200);
  });

  it('bodies over 256 KB are rejected with payload_too_large', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/big',
      payload: { value: 'x'.repeat(257 * 1024) },
    });
    expectApiError(res, 413, 'payload_too_large');
  });

  it('unexpected failures are a 500 internal_error that leaks nothing, and are logged', async () => {
    const { logger, lines } = await captureLogger();
    const { app } = await startApp({ logger });
    await app.ready();
    app.studio.database.sqlite.close();
    const res = await app.inject({ method: 'GET', url: '/api/drafts/a' });
    const error = expectApiError(res, 500, 'internal_error');
    expect(error.message).toBe('Internal server error');
    expect(res.body).not.toMatch(/sqlite|database|stack|\.ts/i);
    const logged = lines.find((l) => l.msg === 'request failed');
    expect(logged?.requestId).toBe(res.headers['x-request-id']);
    expect(logged?.err).toBeTruthy();
  });
});

describe('preferences', () => {
  it('lists an empty scope', async () => {
    const { app } = await startApp();
    const res = await app.inject({ method: 'GET', url: '/api/preferences/app' });
    expect(res.statusCode).toBe(200);
    expect(PreferencesResponse.parse(res.json())).toEqual({ scope: 'app', values: {} });
  });

  it('puts, lists, overwrites and deletes values, keeping scopes separate', async () => {
    const { app } = await startApp();
    const events = collectEvents(app);

    const put = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/sidebar.collapsed',
      payload: { value: true },
    });
    expect(put.statusCode).toBe(200);
    const saved = PreferenceResponse.parse(put.json());
    expect(saved).toMatchObject({ scope: 'app', key: 'sidebar.collapsed', value: true });

    for (const value of [null, 0, 'text', [1, 'a', null], { nested: { deep: [true] } }]) {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/preferences/app/misc',
        payload: { value },
      });
      expect(PreferenceResponse.parse(res.json()).value).toEqual(value);
    }
    await app.inject({
      method: 'PUT',
      url: '/api/preferences/workspace/other',
      payload: { value: 1 },
    });

    const list = PreferencesResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/preferences/app' })).json(),
    );
    expect(list.values).toEqual({ 'sidebar.collapsed': true, misc: { nested: { deep: [true] } } });
    const ws = PreferencesResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/preferences/workspace' })).json(),
    );
    expect(ws.values).toEqual({ other: 1 });

    const del = await app.inject({ method: 'DELETE', url: '/api/preferences/app/misc' });
    expect(del.statusCode).toBe(204);
    expect(del.body).toBe('');
    const again = await app.inject({ method: 'DELETE', url: '/api/preferences/app/misc' });
    expect(again.statusCode).toBe(204);

    const after = PreferencesResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/preferences/app' })).json(),
    );
    expect(after.values).toEqual({ 'sidebar.collapsed': true });

    const prefEvents = events.filter((e) => e.type === 'preferences.updated');
    // 1 + 5 + 1 puts, and exactly one effective delete.
    expect(prefEvents).toHaveLength(8);
    expect(prefEvents.at(-1)?.payload).toEqual({ scope: 'app', key: 'misc' });
  });

  it('rejects unknown scopes, bad keys and missing values', async () => {
    const { app } = await startApp();
    const scope = expectApiError(
      await app.inject({ method: 'GET', url: '/api/preferences/nope' }),
      400,
      'validation_failed',
    );
    expect(scope.details?.[0]?.path).toBe('params.scope');

    const key = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/Bad-Key',
      payload: { value: 1 },
    });
    expect(expectApiError(key, 400, 'validation_failed').details?.[0]?.path).toBe('params.key');

    const missing = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/ok',
      payload: {},
    });
    expect(expectApiError(missing, 400, 'validation_failed').details?.[0]?.path).toBe('body.value');

    const noBody = await app.inject({ method: 'PUT', url: '/api/preferences/app/ok' });
    expectApiError(noBody, 400, 'validation_failed');

    const delBad = await app.inject({ method: 'DELETE', url: '/api/preferences/app/Bad-Key' });
    expectApiError(delBad, 400, 'validation_failed');
  });

  it('validates workspace/layout against WorkspaceLayout', async () => {
    const { app } = await startApp();
    const ok = await app.inject({
      method: 'PUT',
      url: '/api/preferences/workspace/layout',
      payload: {
        value: {
          ...DEFAULT_WORKSPACE_LAYOUT,
          mode: 'split',
          panels: [{ id: 'p1', kind: 'test_plan' }],
        },
      },
    });
    expect(ok.statusCode).toBe(200);
    // Stored in parsed form: schema defaults are applied.
    expect(PreferenceResponse.parse(ok.json()).value).toMatchObject({
      mode: 'split',
      panels: [{ id: 'p1', kind: 'test_plan', pinned: false, target: {} }],
    });

    const cases: unknown[] = [
      { ...DEFAULT_WORKSPACE_LAYOUT, chatSize: 5 },
      { ...DEFAULT_WORKSPACE_LAYOUT, version: 2 },
      { ...DEFAULT_WORKSPACE_LAYOUT, panels: [{ id: 'p1', kind: 'arbitrary_html' }] },
      {
        ...DEFAULT_WORKSPACE_LAYOUT,
        panels: [{ id: 'p1', kind: 'test_plan', target: { html: '<b>x</b>' } }],
      },
      {
        ...DEFAULT_WORKSPACE_LAYOUT,
        panels: [
          { id: 'p1', kind: 'test_plan' },
          { id: 'p1', kind: 'run_summary' },
        ],
      },
      { ...DEFAULT_WORKSPACE_LAYOUT, activePanelId: 'ghost' },
      { ...DEFAULT_WORKSPACE_LAYOUT, fullscreenPanelId: 'ghost' },
      'not-a-layout',
      null,
    ];
    for (const value of cases) {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/preferences/workspace/layout',
        payload: { value },
      });
      const error = expectApiError(res, 400, 'validation_failed');
      expect(error.details?.[0]?.path).toMatch(/^body\.value/);
    }
    // The same key in another scope is not the known layout key.
    const other = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/layout',
      payload: { value: 'free-form' },
    });
    expect(other.statusCode).toBe(200);

    const stored = PreferencesResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/preferences/workspace' })).json(),
    );
    expect(stored.values.layout).toMatchObject({ mode: 'split' });
  });

  it('validates the known app/sidebar.collapsed key as a boolean', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/sidebar.collapsed',
      payload: { value: 'yes' },
    });
    expectApiError(res, 400, 'validation_failed');
  });

  it('caps a value at 64 KB of JSON', async () => {
    const { app } = await startApp();
    const tooBig = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/blob',
      payload: { value: 'x'.repeat(64 * 1024) },
    });
    expectApiError(tooBig, 413, 'payload_too_large');

    const fits = await app.inject({
      method: 'PUT',
      url: '/api/preferences/app/blob',
      payload: { value: 'x'.repeat(64 * 1024 - 2) },
    });
    expect(fits.statusCode).toBe(200);
  });
});

describe('drafts', () => {
  it('reads an absent draft as empty text with a null timestamp, never a 404', async () => {
    const { app } = await startApp();
    const res = await app.inject({ method: 'GET', url: '/api/drafts/missing' });
    expect(res.statusCode).toBe(200);
    expect(Draft.parse(res.json())).toEqual({ id: 'missing', text: '', updatedAt: null });
  });

  it('puts, gets, overwrites and deletes a draft; empty text deletes the row', async () => {
    const { app } = await startApp();
    const events = collectEvents(app);
    const url = `/api/drafts/${NEW_CONVERSATION_DRAFT_ID}`;
    const absent = { id: NEW_CONVERSATION_DRAFT_ID, text: '', updatedAt: null };
    const rows = () =>
      app.studio.database.sqlite.prepare('SELECT COUNT(*) AS n FROM composer_drafts').get();

    const put = await app.inject({ method: 'PUT', url, payload: { text: 'merhaba dünya' } });
    expect(put.statusCode).toBe(200);
    const saved = Draft.parse(put.json());
    expect(saved).toMatchObject({ id: NEW_CONVERSATION_DRAFT_ID, text: 'merhaba dünya' });
    expect(saved.updatedAt).not.toBeNull();
    expect(Draft.parse((await app.inject({ method: 'GET', url })).json())).toEqual(saved);

    // Empty text removes the row; doing it again changes nothing and emits nothing.
    for (let i = 0; i < 2; i++) {
      const cleared = await app.inject({ method: 'PUT', url, payload: { text: '' } });
      expect(cleared.statusCode).toBe(200);
      expect(Draft.parse(cleared.json())).toEqual(absent);
    }
    expect(rows()).toEqual({ n: 0 });
    expect(Draft.parse((await app.inject({ method: 'GET', url })).json())).toEqual(absent);

    await app.inject({ method: 'PUT', url, payload: { text: 'again' } });
    const del = await app.inject({ method: 'DELETE', url });
    expect(del.statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(204);
    expect(Draft.parse((await app.inject({ method: 'GET', url })).json())).toEqual(absent);

    expect(events.filter((e) => e.type === 'draft.updated').map((e) => e.payload)).toEqual([
      { draftId: NEW_CONVERSATION_DRAFT_ID, deleted: false },
      { draftId: NEW_CONVERSATION_DRAFT_ID, deleted: true },
      { draftId: NEW_CONVERSATION_DRAFT_ID, deleted: false },
      { draftId: NEW_CONVERSATION_DRAFT_ID, deleted: true },
    ]);
  });

  it('accepts a body-less DELETE that still carries a JSON content type', async () => {
    const { app } = await startApp();
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/drafts/a',
      headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(204);
  });

  it('validates id and body', async () => {
    const { app } = await startApp();
    const badId = await app.inject({
      method: 'PUT',
      url: '/api/drafts/Not_Valid',
      payload: { text: 'x' },
    });
    expect(expectApiError(badId, 400, 'validation_failed').details?.[0]?.path).toBe('params.id');
    expectApiError(
      await app.inject({ method: 'GET', url: `/api/drafts/${'a'.repeat(65)}` }),
      400,
      'validation_failed',
    );

    const noText = await app.inject({ method: 'PUT', url: '/api/drafts/a', payload: {} });
    expect(expectApiError(noText, 400, 'validation_failed').details?.[0]?.path).toBe('body.text');

    const wrongType = await app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      payload: { text: 5 },
    });
    expectApiError(wrongType, 400, 'validation_failed');

    const tooLong = await app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      payload: { text: 'x'.repeat(DRAFT_MAX_LENGTH + 1) },
    });
    expectApiError(tooLong, 400, 'validation_failed');

    const max = await app.inject({
      method: 'PUT',
      url: '/api/drafts/a',
      payload: { text: 'x'.repeat(DRAFT_MAX_LENGTH) },
    });
    expect(max.statusCode).toBe(200);
  });

  it('stores hostile text verbatim (parameterised SQL)', async () => {
    const { app } = await startApp();
    const text = `'); DROP TABLE composer_drafts; -- <script>alert(1)</script> \u0000 🚀`;
    await app.inject({ method: 'PUT', url: '/api/drafts/a', payload: { text } });
    expect(
      Draft.parse((await app.inject({ method: 'GET', url: '/api/drafts/a' })).json()).text,
    ).toBe(text);
  });
});

describe('persistence', () => {
  it('keeps preferences, drafts and install identity across a restart on the same data dir', async () => {
    const first = await startApp();
    await first.app.inject({
      method: 'PUT',
      url: '/api/drafts/keep',
      payload: { text: 'still here' },
    });
    await first.app.inject({
      method: 'PUT',
      url: '/api/preferences/workspace/layout',
      payload: { value: { ...DEFAULT_WORKSPACE_LAYOUT, chatSize: 55 } },
    });
    const meta1 = MetaResponse.parse(
      (await first.app.inject({ method: 'GET', url: '/api/meta' })).json(),
    );
    const boot1 = first.app.studio.bootId;
    await first.app.close();

    const second = await startApp({ dataDir: first.dataDir });
    expect(second.app.studio.bootId).not.toBe(boot1);
    const draft = Draft.parse(
      (await second.app.inject({ method: 'GET', url: '/api/drafts/keep' })).json(),
    );
    expect(draft.text).toBe('still here');
    const prefs = PreferencesResponse.parse(
      (await second.app.inject({ method: 'GET', url: '/api/preferences/workspace' })).json(),
    );
    expect(prefs.values.layout).toMatchObject({ chatSize: 55 });
    const meta2 = MetaResponse.parse(
      (await second.app.inject({ method: 'GET', url: '/api/meta' })).json(),
    );
    expect(meta2).toEqual(meta1);
  });
});
