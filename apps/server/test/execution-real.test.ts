import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { HttpExchangeContent } from '@studio/contracts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { RunCaller } from '../src/execution/engine-api.ts';
import { onCleanup, startApp } from './helpers.ts';

const PAGE = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Sayaç</title></head>
<body><h1>Sayaç</h1>
<button id="inc">Artır</button>
<p role="status" aria-label="Değer">0</p>
<script>
  let n = 0;
  document.getElementById('inc').addEventListener('click', () => {
    n += 1;
    document.querySelector('[role=status]').textContent = String(n);
  });
</script></body></html>`;

/** A tiny application under test: one page and one JSON endpoint. */
async function target(): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === '/api/limit') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ max: 1 }));
    } else if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onCleanup(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('execution engine with the real browser and HTTP engines', () => {
  it('runs, records, derives and verifies against a real page', { timeout: 30_000 }, async () => {
    const baseUrl = await target();
    const { app, dataDir } = await startApp();
    await app.ready();
    const { tools, runs, environments } = app.studio.execution;
    await environments.create({
      name: 'Sayaç',
      baseUrl,
      extraOrigins: [],
      kind: 'local',
      allowWrites: false,
    });
    const caller: RunCaller = {
      conversationId: null,
      agentId: 'ui-test-expert',
      agentRunId: 'agent-run-1',
      messageId: null,
      signal: new AbortController().signal,
    };
    const value = { locator: { role: 'status', name: 'Değer' } } as const;

    const { run } = await tools.start(
      {
        title: 'Sayaç',
        task: 'Sayacı test et',
        baseUrl,
        skills: [],
        agent: { id: 'ui-test-expert', name: 'UI', version: null },
      },
      caller,
    );
    // Passing case: one click shows 1, and the API agrees.
    await tools.beginCase(
      run.id,
      {
        title: 'Artır',
        kind: 'ui_api',
        technique: 'positive',
        requirement: null,
        expected: '1 olur',
      },
      caller,
    );
    const opened = await tools.open(run.id, '/', caller);
    expect(opened.page).toMatchObject({ title: 'Sayaç', url: `${baseUrl}/` });
    const observed = await tools.observe(run.id, {}, caller);
    expect(observed.page.snapshot).toContain('Artır');
    const clicked = await tools.act(
      run.id,
      { action: 'click', target: { locator: { role: 'button', name: 'Artır' } } },
      caller,
    );
    expect(clicked.problem).toBeNull();
    const asserted = await tools.assertUi(
      run.id,
      { description: 'Değer 1', spec: { type: 'text', target: value, expected: '1' } },
      caller,
    );
    expect(asserted.assertions[0]).toMatchObject({ status: 'passed', actual: '1' });
    const limit = await tools.request(
      run.id,
      {
        description: 'Sınır',
        spec: { method: 'GET', url: '/api/limit' },
        assertions: [
          { type: 'status', expected: 200 },
          { type: 'field_equals', path: 'max', expected: 1 },
        ],
      },
      caller,
    );
    expect(limit.assertions.map((a) => a.status)).toEqual(['passed', 'passed']);
    const compared = await tools.compare(
      run.id,
      {
        description: 'Arayüz sınırla aynı',
        ui: { target: value, read: 'text' },
        api: { stepId: limit.step.id, path: 'max' },
      },
      caller,
    );
    expect(compared.assertions[0]?.status).toBe('passed');
    expect((await tools.endCase(run.id, {}, caller)).testCase.result).toBe('passed');

    // Failing case: a second click is expected (wrongly) to leave the value at 1.
    const { testCase: wrong } = await tools.beginCase(
      run.id,
      { title: 'Sınır', kind: 'ui', technique: 'boundary', requirement: null, expected: '1 kalır' },
      caller,
    );
    await tools.open(run.id, '/', caller);
    await tools.act(
      run.id,
      { action: 'click', target: { locator: { role: 'button', name: 'Artır' } } },
      caller,
    );
    await tools.act(
      run.id,
      { action: 'click', target: { locator: { role: 'button', name: 'Artır' } } },
      caller,
    );
    const second = await tools.assertUi(
      run.id,
      { description: 'Değer 1 kalır', spec: { type: 'text', target: value, expected: '1' } },
      caller,
    );
    expect(second.assertions[0]).toMatchObject({ status: 'failed', actual: '2' });
    expect((await tools.endCase(run.id, {}, caller)).testCase.result).toBe('failed');
    // Writes are closed in this environment.
    await expect(
      tools.request(
        run.id,
        { description: 'Yaz', spec: { method: 'POST', url: '/api/limit' }, assertions: [] },
        caller,
      ),
    ).rejects.toMatchObject({ code: 'writes_not_allowed' });

    const verified = await tools.verify(
      run.id,
      { caseId: wrong.id, attempts: 1, allowSideEffects: false },
      caller,
    );
    expect(verified.verification).toMatchObject({
      attempts: 1,
      failures: 1,
      reproducibility: 'consistent',
      classification: 'product_defect',
    });

    const finished = await tools.finish(run.id, { summary: 'Bir geçti, bir kaldı.' }, caller);
    expect(finished.run).toMatchObject({
      state: 'completed',
      result: 'failed',
      counts: { total: 2, passed: 1, failed: 1 },
    });
    expect(runs.stats()).toMatchObject({ liveRuns: 0, browser: { sessions: 0 } });

    const evidence = runs.evidence(run.id, {});
    expect(new Set(evidence.map((e) => e.type))).toEqual(
      new Set(['screenshot', 'http_exchange', 'network', 'trace', 'test_definition', 'log']),
    );
    const exchange = evidence.find((e) => e.type === 'http_exchange')!;
    expect(
      HttpExchangeContent.parse(
        JSON.parse(readFileSync(path.join(dataDir, exchange.relativePath), 'utf8')),
      ).response?.status,
    ).toBe(200);
    const frame = await app.inject({ method: 'GET', url: `/api/test-runs/${run.id}/frame` });
    expect(frame.statusCode).toBe(200);
    expect(frame.rawPayload.subarray(0, 2).toString('hex')).toBe('ffd8');

    // Model-free rerun of the failed case reproduces the failure.
    const again = await runs.rerun(run.id, { scope: 'failed', allowSideEffects: false });
    for (let i = 0; i < 400 && runs.get(again.id).state !== 'completed'; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runs.detail(again.id)).toMatchObject({
      run: { state: 'completed', result: 'failed', mode: 'replay' },
      cases: [{ result: 'failed' }],
    });
  });
});
