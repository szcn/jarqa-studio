import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AssertionListResponse,
  Environment,
  EnvironmentListResponse,
  Evidence,
  EvidenceListResponse,
  RunControlResponse,
  RunInstruction,
  RunInstructionListResponse,
  RunStepListResponse,
  TestRunDetailResponse,
  TestRunListResponse,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { expectApiError, ofType, post } from './chat-helpers.ts';
import { BASE_URL, CASE, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';

const get = (app: FastifyInstance, url: string) => app.inject({ method: 'GET', url });
const put = (app: FastifyInstance, url: string, payload: object) =>
  app.inject({ method: 'PUT', url, payload });
const env = (over: object = {}) => ({
  name: 'Hazırlık',
  baseUrl: 'https://staging.example',
  kind: 'staging',
  allowWrites: true,
  ...over,
});

/** A finished run with one case: a page, an assertion, an HTTP exchange, logs and a trace. */
async function finishedRun(r: Rig): Promise<string> {
  const caller = r.caller();
  const runId = await r.startRun(caller);
  await r.tools.beginCase(runId, CASE, caller);
  await r.tools.open(runId, '/', caller);
  await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
  await r.tools.request(
    runId,
    {
      description: 'Liste',
      spec: { method: 'GET', url: '/api/items' },
      assertions: [{ type: 'status', expected: 200 }],
    },
    caller,
  );
  await r.tools.finish(runId, { summary: 'bitti' }, caller);
  return runId;
}

describe('environment routes', () => {
  it('creates, lists, updates and deletes environments', async () => {
    const r = await rig({ environment: false });
    const created = await post(
      r.app,
      '/api/environments',
      env({ extraOrigins: ['https://api.staging.example/'] }),
    );
    expect(created.statusCode, created.body).toBe(201);
    const environment = Environment.parse(created.json());
    expect(environment).toMatchObject({
      baseUrl: 'https://staging.example',
      extraOrigins: ['https://api.staging.example'],
      allowWrites: true,
    });
    expect(
      EnvironmentListResponse.parse((await get(r.app, '/api/environments')).json()).items,
    ).toHaveLength(1);

    // Production is never written to, whatever was asked.
    const updated = await put(
      r.app,
      `/api/environments/${environment.id}`,
      env({ kind: 'production' }),
    );
    expect(Environment.parse(updated.json())).toMatchObject({
      kind: 'production',
      allowWrites: false,
      extraOrigins: [],
    });
    expect(await r.execution.environments.approve('https://staging.example', true)).toMatchObject({
      allowWrites: false,
    });

    expectApiError(
      await post(r.app, '/api/environments', env({ name: 'İkinci' })),
      409,
      'conflict',
    );
    expect(ofType(r.events, 'environment.changed').length).toBeGreaterThanOrEqual(2);

    expect(
      (await r.app.inject({ method: 'DELETE', url: `/api/environments/${environment.id}` }))
        .statusCode,
    ).toBe(204);
    expectApiError(
      await r.app.inject({ method: 'DELETE', url: `/api/environments/${environment.id}` }),
      404,
      'not_found',
    );
    expectApiError(
      await put(r.app, `/api/environments/${environment.id}`, env()),
      404,
      'not_found',
    );
  });

  it('rejects addresses that can never be an environment', async () => {
    const r = await rig({
      environment: false,
      config: { port: 8901, allowedOrigins: ['http://localhost:5173'] },
    });
    for (const baseUrl of [
      'file:///etc/passwd',
      'chrome://settings',
      'ftp://files.example',
      'http://user:pw@shop.example',
      'https://shop.example/admin',
      'http://127.0.0.1:8901',
      'http://localhost:8901',
      'http://[::1]:8900',
      'http://localhost:5173',
    ])
      expectApiError(
        await post(r.app, '/api/environments', env({ baseUrl })),
        400,
        'validation_failed',
      );
    expectApiError(
      await post(r.app, '/api/environments', env({ extraOrigins: ['http://127.0.0.1:8900'] })),
      400,
      'validation_failed',
    );
    expectApiError(
      await post(r.app, '/api/environments', env({ kind: 'prod' })),
      400,
      'validation_failed',
    );
    expect(r.execution.environments.list()).toHaveLength(0);
    // Another local port is an ordinary application under test.
    expect(
      (
        await post(
          r.app,
          '/api/environments',
          env({ baseUrl: 'http://127.0.0.1:3000', kind: 'local' }),
        )
      ).statusCode,
    ).toBe(201);
  });
});

describe('test run routes', () => {
  it('serves runs, cases, steps, assertions and evidence in the contract shapes', async () => {
    const r = await rig();
    const runId = await finishedRun(r);
    expect(
      TestRunListResponse.parse((await get(r.app, '/api/test-runs')).json()).items.map((x) => x.id),
    ).toEqual([runId]);
    expect(
      TestRunListResponse.parse((await get(r.app, '/api/test-runs?conversationId=nope')).json())
        .items,
    ).toEqual([]);
    const detail = TestRunDetailResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}`)).json(),
    );
    expect(detail).toMatchObject({
      run: { state: 'completed', result: 'passed' },
      questionId: null,
    });
    expect(detail.cases).toHaveLength(1);

    const page1 = RunStepListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/steps?limit=2`)).json(),
    );
    expect(page1).toMatchObject({ hasMore: true, items: [{ index: 0 }, { index: 1 }] });
    const page2 = RunStepListResponse.parse(
      (
        await get(r.app, `/api/test-runs/${runId}/steps?after=1&caseId=${detail.cases[0]!.id}`)
      ).json(),
    );
    expect(page2).toMatchObject({ hasMore: false, items: [{ index: 2, tool: 'http.request' }] });

    const all = AssertionListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/assertions`)).json(),
    );
    expect(all.items.map((a) => a.type)).toEqual(['ui.visible', 'api.status']);
    const after = AssertionListResponse.parse(
      (
        await get(r.app, `/api/test-runs/${runId}/assertions?after=${all.items[0]!.id}&limit=1`)
      ).json(),
    );
    expect(after).toMatchObject({ hasMore: false, items: [{ type: 'api.status' }] });
    expect(
      AssertionListResponse.parse(
        (await get(r.app, `/api/test-runs/${runId}/assertions?status=failed`)).json(),
      ).items,
    ).toEqual([]);
    expect(
      AssertionListResponse.parse(
        (await get(r.app, `/api/test-runs/${runId}/assertions?limit=1`)).json(),
      ).hasMore,
    ).toBe(true);

    const evidence = EvidenceListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/evidence`)).json(),
    ).items;
    expect(evidence.length).toBeGreaterThanOrEqual(6);
    const shots = EvidenceListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/evidence?type=screenshot`)).json(),
    ).items;
    expect(shots).toHaveLength(1);
    expect(Evidence.parse((await get(r.app, `/api/evidence/${shots[0]!.id}`)).json()).id).toBe(
      shots[0]!.id,
    );

    for (const url of [
      `/api/test-runs/nope`,
      '/api/test-runs/nope/steps',
      '/api/test-runs/nope/assertions',
      '/api/test-runs/nope/evidence',
      '/api/test-runs/nope/frame',
      '/api/test-runs/nope/instructions',
      '/api/evidence/nope',
      '/api/evidence/nope/content',
    ])
      expectApiError(await get(r.app, url), 404, 'not_found');
    expectApiError(
      await get(r.app, `/api/test-runs/${runId}/steps?limit=0`),
      400,
      'validation_failed',
    );
    expectApiError(
      await get(r.app, `/api/test-runs/${runId}/evidence?type=video`),
      400,
      'validation_failed',
    );
  });

  it('serves evidence bytes safely: typed, nosniff, never rendered as a document', async () => {
    const r = await rig();
    const runId = await finishedRun(r);
    const of = (type: string): Evidence =>
      r.execution.runs.evidence(runId, {}).find((e) => e.type === type)!;

    const shot = await get(r.app, `/api/evidence/${of('screenshot').id}/content`);
    expect(shot.statusCode).toBe(200);
    expect(shot.headers).toMatchObject({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
    });
    expect(shot.headers['content-disposition']).toMatch(/^inline; filename="[a-f0-9-]+\.png"$/);
    expect(shot.rawPayload.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(
      (await get(r.app, `/api/evidence/${of('screenshot').id}/content?download=1`)).headers[
        'content-disposition'
      ],
    ).toMatch(/^attachment;/);

    const exchange = await get(r.app, `/api/evidence/${of('http_exchange').id}/content`);
    expect(exchange.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(exchange.headers['content-disposition']).toMatch(/^inline;/);
    expect(exchange.json()).toMatchObject({ request: { method: 'GET' } });
    // Anything else is a download, and so is every sensitive item.
    expect((await get(r.app, `/api/evidence/${of('trace').id}/content`)).headers).toMatchObject({
      'content-type': 'application/zip',
      'content-disposition': expect.stringMatching(/^attachment;/) as string,
    });
    const sqlite = r.app.studio.database.sqlite;
    // Kanıt kaydı değişmez (0008 tetikleyicisi); test, dosyası elle kurcalanmış bir veritabanını canlandırır.
    sqlite.exec('DROP TRIGGER evidence_immutable');
    sqlite.prepare('UPDATE evidence SET sensitive = 1 WHERE id = ?').run(of('screenshot').id);
    expect(
      (await get(r.app, `/api/evidence/${of('screenshot').id}/content`)).headers[
        'content-disposition'
      ],
    ).toMatch(/^attachment;/);
    sqlite
      .prepare("UPDATE evidence SET media_type = 'text/html' WHERE id = ?")
      .run(of('console').id);
    const html = await get(r.app, `/api/evidence/${of('console').id}/content`);
    expect(html.headers['content-disposition']).toMatch(/^attachment;/);
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    sqlite.prepare("UPDATE evidence SET media_type = 'x' WHERE id = ?").run(of('network').id);
    expect(
      (await get(r.app, `/api/evidence/${of('network').id}/content`)).headers['content-type'],
    ).toBe('application/octet-stream');
  });

  it('refuses stored paths that leave the run directory or pass through a link', async () => {
    const r = await rig();
    const runId = await finishedRun(r);
    const [shot, exchange, trace] = ['screenshot', 'http_exchange', 'trace'].map((type) =>
      r.execution.runs.evidence(runId, {}).find((e) => e.type === type)!,
    ) as [Evidence, Evidence, Evidence];
    const sqlite = r.app.studio.database.sqlite;
    // Elle kurcalanmış veritabanı: değişmezlik tetikleyicisi olmadan.
    sqlite.exec('DROP TRIGGER evidence_immutable');
    const outside = path.join(r.dataDir, 'secret.txt');
    writeFileSync(outside, 'gizli');

    for (const bad of [
      '../secret.txt',
      `runs/${runId}/../../secret.txt`,
      'secret.txt',
      'studio.db',
      '/etc/passwd',
      `runs/${runId}//x`,
      'runs/./x',
    ]) {
      sqlite.prepare('UPDATE evidence SET relative_path = ? WHERE id = ?').run(bad, shot.id);
      const res = await get(r.app, `/api/evidence/${shot.id}/content`);
      expectApiError(res, 403, 'forbidden');
      expect(res.body).not.toContain('gizli');
    }

    // The file was swapped for a link to something outside.
    const file = path.join(r.dataDir, exchange.relativePath);
    rmSync(file);
    symlinkSync(outside, file);
    const linked = await get(r.app, `/api/evidence/${exchange.id}/content`);
    expectApiError(linked, 403, 'forbidden');
    expect(linked.body).not.toContain('gizli');

    // A directory on the way was swapped for a link.
    const dir = path.dirname(path.join(r.dataDir, trace.relativePath));
    const elsewhere = path.join(r.dataDir, 'elsewhere');
    renameSync(dir, elsewhere);
    symlinkSync(elsewhere, dir);
    expectApiError(await get(r.app, `/api/evidence/${trace.id}/content`), 403, 'forbidden');
    // A directory is not evidence.
    mkdirSync(path.join(r.dataDir, 'runs', runId, 'screenshots', 'd.png'), { recursive: true });
    sqlite
      .prepare('UPDATE evidence SET relative_path = ? WHERE id = ?')
      .run(`runs/${runId}/screenshots/d.png`, shot.id);
    expectApiError(await get(r.app, `/api/evidence/${shot.id}/content`), 403, 'forbidden');
  });

  it('retention removes old files at startup; the content is then 410', async () => {
    const r = await rig();
    const old = await finishedRun(r);
    const recent = await finishedRun(r);
    const sqlite = r.app.studio.database.sqlite;
    const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    sqlite.prepare('UPDATE test_runs SET finished_at = ? WHERE id = ?').run(longAgo, old);

    expect(r.execution.recover()).toMatchObject({ runs: 0, retention: { runs: 1 } });
    const gone = r.execution.runs.evidence(old, {});
    expect(gone.length).toBeGreaterThan(0);
    expect(gone.every((e) => e.missing)).toBe(true);
    const res = await get(r.app, `/api/evidence/${gone[0]!.id}/content`);
    expect(res.statusCode).toBe(410);
    expect(Evidence.parse((await get(r.app, `/api/evidence/${gone[0]!.id}`)).json()).missing).toBe(
      true,
    );
    // The run and its results stay; the recent run is untouched.
    expect(r.execution.runs.get(old)).toMatchObject({ state: 'completed', result: 'passed' });
    const kept = r.execution.runs.evidence(recent, {});
    expect(kept.every((e) => !e.missing)).toBe(true);
    expect((await get(r.app, `/api/evidence/${kept[0]!.id}/content`)).statusCode).toBe(200);

    // A file that vanished by other means is found out on read.
    rmSync(path.join(r.dataDir, kept[0]!.relativePath));
    expect((await get(r.app, `/api/evidence/${kept[0]!.id}/content`)).statusCode).toBe(410);
    expect(r.execution.evidence.get(kept[0]!.id).missing).toBe(true);
  });

  it('the total evidence ceiling removes the oldest finished runs first', async () => {
    const r = await rig({
      config: {
        execution: { webPort: 8900, maxTestRuns: 2, runRetentionDays: 30, evidenceMaxBytes: 1 },
      },
    });
    const first = await finishedRun(r);
    const live = await r.startRun();
    await r.tools.open(live, '/', r.caller());
    expect(r.execution.recover().retention.runs).toBe(1);
    expect(r.execution.runs.evidence(first, {}).every((e) => e.missing)).toBe(true);
    expect(r.execution.runs.get(live).state).toBe('running'); // a live run is never touched
  });

  it('serves the live frame and controls the run', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    expectApiError(await get(r.app, `/api/test-runs/${runId}/frame`), 404, 'not_found');
    await r.tools.open(runId, '/', caller);
    const frame = await get(r.app, `/api/test-runs/${runId}/frame`);
    expect(frame.statusCode).toBe(200);
    expect(frame.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'cache-control': 'no-store',
      'x-frame-sequence': '1',
    });
    expect(frame.headers['x-frame-captured-at']).toMatch(/^\d{4}-/);
    expect(frame.rawPayload.subarray(0, 2).toString('hex')).toBe('ffd8');
    expect(
      TestRunDetailResponse.parse((await get(r.app, `/api/test-runs/${runId}`)).json()).frame,
    ).toMatchObject({ sequence: 1, url: `${BASE_URL}/` });

    const paused = await post(r.app, `/api/test-runs/${runId}/pause`);
    expect(RunControlResponse.parse(paused.json()).run.state).toBe('paused');
    expectApiError(await post(r.app, `/api/test-runs/${runId}/pause`), 409, 'conflict');
    expect(
      RunControlResponse.parse((await post(r.app, `/api/test-runs/${runId}/resume`)).json()).run
        .state,
    ).toBe('running');
    expectApiError(await post(r.app, `/api/test-runs/${runId}/resume`), 409, 'conflict');

    const created = await post(r.app, `/api/test-runs/${runId}/instructions`, {
      text: 'Sepeti dene',
    });
    expect(created.statusCode).toBe(201);
    expect(RunInstruction.parse(created.json())).toMatchObject({
      status: 'queued',
      text: 'Sepeti dene',
    });
    expectApiError(
      await post(r.app, `/api/test-runs/${runId}/instructions`, { text: '' }),
      400,
      'validation_failed',
    );
    expect(
      RunInstructionListResponse.parse(
        (await get(r.app, `/api/test-runs/${runId}/instructions`)).json(),
      ).items,
    ).toHaveLength(1);

    const stopped = await post(r.app, `/api/test-runs/${runId}/stop`);
    expect(RunControlResponse.parse(stopped.json()).run).toMatchObject({
      state: 'cancelled',
      result: null,
    });
    for (const action of ['pause', 'resume', 'stop'])
      expectApiError(await post(r.app, `/api/test-runs/${runId}/${action}`), 409, 'conflict');
    expectApiError(
      await post(r.app, `/api/test-runs/${runId}/instructions`, { text: 'geç' }),
      409,
      'conflict',
    );
    expectApiError(await post(r.app, '/api/test-runs/nope/stop'), 404, 'not_found');
    // The last frame outlives the browser context.
    expect((await get(r.app, `/api/test-runs/${runId}/frame`)).statusCode).toBe(200);
  });

  it('answering an unknown question is a 404', async () => {
    const r = await rig();
    expectApiError(
      await post(r.app, '/api/questions/nope/answer', { answers: [{ id: 'q1', value: 'x' }] }),
      404,
      'not_found',
    );
    expectApiError(
      await post(r.app, '/api/questions/nope/answer', { answers: [] }),
      400,
      'validation_failed',
    );
  });
});
