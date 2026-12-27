import { randomUUID } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConsoleContent, HttpExchangeContent, NetworkContent, TestRun } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_EXECUTION_CONFIG } from '../src/config.ts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import { BASE_URL, button, CASE, gate, LocatorError, rig, VISIBLE } from './execution-fakes.ts';
import { ofType } from './chat-helpers.ts';
import { captureLogger, startApp, tempDir, waitFor } from './helpers.ts';

async function refusal(promise: Promise<unknown>): Promise<ExecutionRefusal> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ExecutionRefusal) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

function conversation(app: FastifyInstance): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'Konuşma', 'auto', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

/** Every file under a directory, as one buffer per file. */
function filesUnder(dir: string): { file: string; data: Buffer }[] {
  const out: { file: string; data: Buffer }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else if (entry.isFile()) out.push({ file: full, data: readFileSync(full) });
  }
  return out;
}

describe('run lifecycle', () => {
  it('records a whole run: states, steps, assertions, evidence and a derived result', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    expect(r.execution.runs.get(runId)).toMatchObject({
      state: 'planning',
      mode: 'agent',
      currentAgentId: 'ui-test-expert',
      environment: { baseUrl: BASE_URL, allowWrites: true },
      skills: [{ name: 'form-validation', agentId: 'ui-test-expert' }],
    });
    expect(r.browser.sessions).toHaveLength(0); // lazily created

    const { testCase } = await r.tools.beginCase(runId, CASE, caller);
    expect(r.execution.runs.get(runId).state).toBe('running');
    const opened = await r.tools.open(runId, '/login', caller);
    expect(opened.step).toMatchObject({
      index: 0,
      tool: 'browser.open',
      status: 'succeeded',
      caseId: testCase.id,
      action: { type: 'browser', spec: { action: 'goto', url: '/login' } },
    });
    await r.tools.observe(runId, {}, caller);
    await r.tools.act(runId, { action: 'click', target: { locator: { css: '#go' } } }, caller);
    const asserted = await r.tools.assertUi(
      runId,
      { description: 'Çıkış görünür', spec: VISIBLE },
      caller,
    );
    expect(asserted.assertions[0]).toMatchObject({ status: 'passed', source: 'deterministic' });
    expect(asserted.assertions[0]?.evidenceIds).toHaveLength(1);
    const requested = await r.tools.request(
      runId,
      {
        description: 'Profil',
        spec: { method: 'GET', url: '/api/me' },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    expect(requested.exchange.response?.json).toBeUndefined(); // unmasked JSON is not handed on
    r.http.onRequest = () => ({ json: { name: 'Ada' } });
    const profile = await r.tools.request(
      runId,
      { description: 'Ad', spec: { method: 'GET', url: '/api/me' }, assertions: [] },
      caller,
    );
    r.browser.onRead = () => ' Ada ';
    const compared = await r.tools.compare(
      runId,
      {
        description: 'Ad arayüzde aynı',
        ui: { target: button('Ad'), read: 'text' },
        api: { stepId: profile.step.id, path: 'name' },
      },
      caller,
    );
    expect(compared.assertions[0]).toMatchObject({
      type: 'compare.equals',
      status: 'passed',
      expected: 'Ada',
    });

    const ended = await r.tools.endCase(runId, {}, caller);
    expect(ended.testCase).toMatchObject({
      state: 'finished',
      result: 'passed',
      counts: { steps: 7, assertions: 3, passed: 3, failed: 0 },
    });
    const finished = await r.tools.finish(runId, { summary: 'Bitti' }, caller);
    expect(TestRun.parse(finished.run)).toMatchObject({
      state: 'completed',
      result: 'passed',
      summary: 'Bitti',
      counts: { total: 1, passed: 1, open: 0 },
      currentCaseId: null,
    });
    expect(r.browser.open).toBe(0);
    expect(r.execution.runs.stats().liveRuns).toBe(0);

    const states = ofType(r.events, 'run.state')
      .filter((e) => e.payload.runId === runId)
      .map((e) => e.payload.state);
    expect(states).toEqual(['preparing', 'planning', 'running', 'verifying', 'completed']);
    expect(ofType(r.events, 'run.created')).toHaveLength(1);
    expect(ofType(r.events, 'run.assertion.recorded')).toHaveLength(3);

    const steps = r.execution.runs.steps(runId, { limit: 50 }).items;
    expect(steps.map((s) => s.tool)).toEqual([
      'browser.open',
      'browser.observe',
      'browser.act',
      'browser.assert',
      'http.request',
      'http.request',
      'test.compare',
    ]);
    expect(steps[2]).toMatchObject({ brittle: true, kind: 'browser' });
    expect(steps[1]?.action).toBeNull();

    const evidence = r.execution.runs.evidence(runId, {});
    expect(evidence.map((e) => e.type).sort()).toEqual([
      'console',
      'http_exchange',
      'http_exchange',
      'network',
      'screenshot',
      'screenshot',
      'test_definition',
      'trace',
    ]);
    const read = (type: string): unknown =>
      JSON.parse(
        readFileSync(
          path.join(r.dataDir, evidence.find((e) => e.type === type)!.relativePath),
          'utf8',
        ),
      );
    expect(ConsoleContent.parse(read('console')).entries).toHaveLength(1);
    expect(NetworkContent.parse(read('network')).entries).toHaveLength(1);
    expect(HttpExchangeContent.parse(read('http_exchange')).response?.status).toBe(200);
    expect(read('test_definition')).toMatchObject({
      case: { title: 'Giriş' },
      actions: [
        { type: 'browser' },
        { type: 'browser' },
        { type: 'ui_assert' },
        { type: 'http' },
        { type: 'http' },
      ],
      comparisons: [{ api: { path: 'name' } }],
    });
    for (const item of evidence) {
      const file = path.join(r.dataDir, item.relativePath);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(file).size).toBe(item.sizeBytes);
    }
    expect(evidence.find((e) => e.type === 'screenshot')?.relativePath).toMatch(
      new RegExp(`^runs/${runId}/assertions/`),
    );
  });

  it('sends frames to the stream but never to the persisted log', async () => {
    const r = await rig();
    const runId = await r.startRun();
    await r.tools.open(runId, '/', r.caller());
    const frames = ofType(r.events, 'run.frame');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.payload).toMatchObject({ runId, sequence: 1, url: `${BASE_URL}/` });
    const logged = r.app.studio.database.sqlite
      .prepare("SELECT count(*) AS n FROM events WHERE type = 'run.frame'")
      .get() as { n: number };
    expect(logged.n).toBe(0);
    // The ordered stream has no hole: the frame took no sequence number.
    const sequences = r.events.filter((e) => e.type !== 'run.frame').map((e) => e.sequence);
    expect(sequences).toEqual(sequences.map((_, i) => sequences[0]! + i));
    expect(r.execution.runs.detail(runId).frame).toMatchObject({ runId, sequence: 1 });
  });

  it('frame sequences keep growing over a closed and reopened browser; a closed browser is announced', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.open(runId, '/', caller);
    r.browser.sessions[0]!.emitFrame();
    expect(r.execution.runs.detail(runId).frame).toMatchObject({ sequence: 2, browserOpen: true });

    await r.tools.closeBrowser(runId, caller);
    // The kept frame is the closed browser's last one, and the stream was told so.
    expect(r.execution.runs.detail(runId).frame).toMatchObject({ sequence: 2, browserOpen: false });
    expect(ofType(r.events, 'run.frame').at(-1)?.payload).toMatchObject({
      sequence: 2,
      browserOpen: false,
    });

    // The new session counts from 1 again; the run's sequence does not.
    await r.tools.open(runId, '/again', caller);
    expect(r.browser.sessions).toHaveLength(2);
    expect(r.browser.sessions[1]!.frame()?.sequence).toBe(1);
    expect(r.execution.runs.detail(runId).frame).toMatchObject({ sequence: 3, browserOpen: true });
    const image = await r.app.inject({ method: 'GET', url: `/api/test-runs/${runId}/frame` });
    expect(image.headers['x-frame-sequence']).toBe('3');
    r.browser.sessions[1]!.emitFrame();

    const published = ofType(r.events, 'run.frame').map((event) => event.payload);
    expect(published.map((frame) => frame.sequence)).toEqual([1, 2, 2, 3, 4]);
    expect(published.map((frame) => frame.browserOpen)).toEqual([true, true, false, true, true]);
    expect(published.at(-1)?.url).toBe(`${BASE_URL}/again`);
  });

  it('never derives passed without evidence, from a judgement alone or against a failed assertion', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);

    await r.tools.beginCase(runId, CASE, caller);
    r.browser.onAssert = () => ({ screenshot: null });
    await r.tools.assertUi(runId, { description: 'kanıtsız', spec: VISIBLE }, caller);
    expect((await r.tools.endCase(runId, {}, caller)).testCase).toMatchObject({
      result: 'inconclusive',
      resultReason: expect.stringMatching(/kanıt/) as string,
    });

    await r.tools.beginCase(runId, CASE, caller);
    const judged = await r.tools.judgement(
      runId,
      { description: 'Düzen iyi', verdict: 'acceptable', reasoning: 'görünüş' },
      caller,
    );
    expect(judged.assertions[0]).toMatchObject({ source: 'ai_judgement', status: 'inconclusive' });
    expect((await r.tools.endCase(runId, {}, caller)).testCase.result).toBe('inconclusive');

    await r.tools.beginCase(runId, CASE, caller);
    r.browser.onAssert = () => ({ status: 'failed', reason: 'görünmüyor' });
    await r.tools.assertUi(runId, { description: 'başarısız', spec: VISIBLE }, caller);
    expect(
      (await r.tools.endCase(runId, { outcome: 'skipped', reason: 'önemsiz' }, caller)).testCase
        .result,
    ).toBe('failed');

    await r.tools.beginCase(runId, CASE, caller);
    expect((await refusal(r.tools.endCase(runId, { outcome: 'blocked' }, caller))).code).toBe(
      'invalid_state',
    );
    expect(
      (await r.tools.endCase(runId, { outcome: 'blocked', reason: 'giriş yok' }, caller)).testCase,
    ).toMatchObject({ result: 'blocked', resultReason: 'giriş yok' });

    const { run } = await r.tools.finish(runId, { summary: '' }, caller);
    expect(run).toMatchObject({ state: 'completed', result: 'failed' });
    expect(run.counts).toMatchObject({
      total: 4,
      failed: 1,
      inconclusive: 2,
      blocked: 1,
      passed: 0,
    });
  });

  it('a locator problem is a failed step, not a failed test', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    r.browser.onAct = () =>
      new LocatorError({
        kind: 'not_found',
        message: 'Öğe bulunamadı',
        matches: 0,
        candidates: ['Kaydet'],
      });
    const acted = await r.tools.act(runId, { action: 'click', target: button('Kayde') }, caller);
    expect(acted).toMatchObject({
      page: null,
      problem: { kind: 'not_found' },
      step: { status: 'failed', error: 'Öğe bulunamadı' },
    });
    // Nothing measured after the technical failure: error, never failed.
    expect((await r.tools.endCase(runId, {}, caller)).testCase.result).toBe('error');
    await r.tools.beginCase(runId, CASE, caller);
    expect((await refusal(r.tools.beginCase(runId, CASE, caller))).code).toBe('invalid_state');
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'yok' }, caller);
    expect(
      (await refusal(r.tools.assertUi(runId, { description: 'x', spec: VISIBLE }, caller))).code,
    ).toBe('no_open_case');
  });
});

describe('environment policy', () => {
  it('refuses an unknown address and tells the agent to ask', async () => {
    const r = await rig({ environment: false });
    const err = await refusal(r.startRun());
    expect(err.code).toBe('environment_unknown');
    expect(err.details).toEqual({ baseUrl: BASE_URL });
    expect(err.message).toMatch(/user\.ask/);
    expect(r.execution.runs.list({ limit: 10 })).toHaveLength(0);

    // The user approves read-only: the environment exists, writes stay closed.
    await r.tools.resumeAfterInput(randomUUID(), [
      { id: 'q1', kind: 'environment', value: 'allow_read_only', baseUrl: `${BASE_URL}/login` },
    ]);
    expect(r.execution.environments.list()).toMatchObject([
      { baseUrl: BASE_URL, allowWrites: false, kind: 'test' },
    ]);
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const blocked = await refusal(
      r.tools.request(
        runId,
        { description: 'Sil', spec: { method: 'DELETE', url: '/api/items/1' }, assertions: [] },
        caller,
      ),
    );
    expect(blocked.code).toBe('writes_not_allowed');
    expect(r.http.requests).toHaveLength(0);
    expect(r.execution.runs.steps(runId, { limit: 5 }).items[0]).toMatchObject({
      status: 'failed',
      tool: 'http.request',
    });
    // Foreign origins are out of reach for the browser and for HTTP.
    expect((await refusal(r.tools.open(runId, 'http://evil.test/', caller))).code).toBe(
      'environment_unknown',
    );
    expect(
      (await refusal(r.tools.act(runId, { action: 'goto', url: 'file:///etc/passwd' }, caller)))
        .code,
    ).toBe('environment_unknown');
    expect(
      (
        await refusal(
          r.tools.request(
            runId,
            { description: '', spec: { method: 'GET', url: 'http://evil.test/x' }, assertions: [] },
            caller,
          ),
        )
      ).code,
    ).toBe('environment_unknown');
    expect(r.browser.calls).toEqual([]);
    // "deny" registers nothing.
    r.tools.resumeAfterInput(randomUUID(), [
      { id: 'q1', kind: 'environment', value: 'deny', baseUrl: 'http://other.test' },
    ]);
    expect(r.execution.environments.list()).toHaveLength(1);
  });

  it("never lets Studio's own addresses or other schemes be an environment", async () => {
    const r = await rig({
      environment: false,
      config: { port: 8901, allowedOrigins: ['https://studio.example'] },
    });
    for (const url of [
      'http://127.0.0.1:8901',
      'http://localhost:8900',
      'https://studio.example',
      'file:///tmp/x',
      'chrome://settings',
    ]) {
      expect((await refusal(r.startRun({}, url))).code, url).toBe('environment_forbidden');
      expect(await r.execution.environments.approve(url, true), url).toBeNull();
    }
    expect(r.execution.environments.list()).toHaveLength(0);
  });

  it('an unreachable environment fails the run; nothing is passed or failed', async () => {
    const r = await rig();
    r.reachable.value = false;
    expect((await refusal(r.startRun())).code).toBe('environment_unreachable');
    const [run] = r.execution.runs.list({ limit: 10 });
    expect(run).toMatchObject({
      state: 'failed',
      result: null,
      stateReason: expect.stringMatching(/yanıt vermiyor/) as string,
    });
    expect(r.execution.runs.stats().liveRuns).toBe(0);
    expect(r.browser.sessions).toHaveLength(0);
  });
});

describe('secrets', () => {
  it('keeps a secret out of the database, the events, the evidence and the logs', async () => {
    const SECRET = 'S3cr3t-Parola-9f2c';
    const LITERAL = 'Duz-Parola-77aa';
    const { logger, lines } = await captureLogger('debug');
    const r = await rig({ logger });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);

    const questionId = randomUUID();
    r.tools.waitForInput(runId, questionId);
    expect(r.execution.runs.detail(runId)).toMatchObject({
      run: { state: 'waiting_for_input' },
      questionId,
    });
    expect(
      (
        await refusal(
          r.tools.act(
            runId,
            { action: 'fill', target: button('x'), value: '{{secret:NOPE}}' },
            caller,
          ),
        )
      ).code,
    ).toBe('secret_unknown');
    r.tools.waitForInput(runId, questionId);
    r.tools.resumeAfterInput(questionId, [
      { id: 'q1', kind: 'secret', value: SECRET, secretName: 'PAROLA' },
    ]);
    expect(r.execution.runs.detail(runId)).toMatchObject({
      run: { state: 'running' },
      questionId: null,
    });

    await r.tools.open(runId, '/login', caller);
    r.browser.onRead = (_target, what, name) =>
      what === 'state' && name === 'type' ? 'password' : 'x';
    const byRef = await r.tools.act(
      runId,
      { action: 'fill', target: { locator: { label: 'Parola' } }, value: '{{secret:PAROLA}}' },
      caller,
    );
    expect(byRef.step.action).toMatchObject({ spec: { value: '{{secret:PAROLA}}' } });
    const literal = await r.tools.act(
      runId,
      { action: 'fill', target: { locator: { label: 'Parola' } }, value: LITERAL },
      caller,
    );
    expect(literal.step.action).toMatchObject({ spec: { value: '••••••' } });
    // The browser really got the values.
    expect(r.browser.sessions[0]?.typed).toEqual([SECRET, LITERAL]);
    // Text that echoes the secret is masked before it is stored or returned.
    r.browser.onAssert = () => ({
      status: 'failed',
      actual: `değer ${SECRET}`,
      reason: `beklenmeyen ${SECRET}`,
    });
    const echoed = await r.tools.assertUi(runId, { description: 'değer', spec: VISIBLE }, caller);
    expect(echoed.assertions[0]).toMatchObject({
      actual: 'değer {{secret:PAROLA}}',
      failureReason: 'beklenmeyen {{secret:PAROLA}}',
    });
    await r.tools.request(
      runId,
      {
        description: 'Giriş',
        spec: { method: 'POST', url: '/api/login', json: { password: '{{secret:PAROLA}}' } },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    expect(r.http.requests[0]?.resolved).toContain(SECRET);
    await r.tools.endCase(runId, {}, caller);
    const { run } = await r.tools.finish(runId, { summary: `parola ${SECRET} idi` }, caller);
    expect(run.summary).toBe('parola {{secret:PAROLA}} idi');
    expect(run.hasSensitiveEvidence).toBe(true); // trace of a filled password field
    expect(r.execution.runs.evidence(runId, { type: 'trace' })[0]?.sensitive).toBe(true);

    r.app.studio.database.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const stored = filesUnder(r.dataDir);
    expect(stored.some((f) => f.file.endsWith('studio.db'))).toBe(true);
    expect(
      stored.filter((f) => f.file.includes(`${path.sep}runs${path.sep}`)).length,
    ).toBeGreaterThan(3);
    for (const needle of [SECRET, LITERAL]) {
      for (const { file, data } of stored) expect(data.includes(needle), file).toBe(false);
      expect(JSON.stringify(r.events)).not.toContain(needle);
      expect(JSON.stringify(lines)).not.toContain(needle);
      expect(JSON.stringify(r.execution.runs.evidence(runId, {}))).not.toContain(needle);
    }
  });

  it('keeps literal credentials of a recorded request out of every record, yet verifies while the run lives', async () => {
    const RAW = [
      'Pazar123!',
      'tok-abc-123',
      'Bearer-zzz-999',
      'key-777-xyz',
      'url-tok-555',
      'goto-tok-888',
      'form-pw-444',
    ];
    const { logger, lines } = await captureLogger('debug');
    const r = await rig({ logger });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.http.onRequest = () => ({ status: 500 });
    const { testCase } = await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, caller);
    const opened = await r.tools.open(runId, '/login?token=goto-tok-888&tab=1', caller);
    expect(opened.step).toMatchObject({
      title: 'aç: /login?token=••••••&tab=1',
      action: { spec: { url: '/login?token=••••••&tab=1' } },
    });
    const login = await r.tools.request(
      runId,
      {
        description: '',
        spec: {
          method: 'POST',
          url: '/api/login?token=url-tok-555',
          query: { apiKey: 'key-777-xyz', page: '1', access_token: '{{var:t}}' },
          headers: {
            'X-Auth-Token': 'tok-abc-123',
            Authorization: 'Bearer-zzz-999',
            Accept: 'application/json',
          },
          json: {
            email: 'ada@example.test',
            password: 'Pazar123!',
            nested: [{ apiKey: 'key-777-xyz' }],
          },
        },
        assertions: [
          { type: 'status', expected: 200 },
          { type: 'field_equals', path: 'data.token', expected: 'tok-abc-123' },
        ],
      },
      caller,
    );
    expect(login.step.title).toBe('POST /api/login?token=••••••');
    expect(login.step.action).toEqual({
      type: 'http',
      spec: {
        method: 'POST',
        url: '/api/login?token=••••••',
        query: { apiKey: '••••••', page: '1', access_token: '{{var:t}}' },
        headers: { 'X-Auth-Token': '••••••', Authorization: '••••••', Accept: 'application/json' },
        json: { email: 'ada@example.test', password: '••••••', nested: [{ apiKey: '••••••' }] },
      },
      assertions: [
        { type: 'status', expected: 200 },
        { type: 'field_equals', path: 'data.token', expected: '••••••' },
      ],
    });
    expect(login.assertions[1]?.expected).toBe('••••••');
    await r.tools.request(
      runId,
      {
        description: 'Form',
        spec: { method: 'POST', url: '/api/form', form: { user: 'ada', parola: 'form-pw-444' } },
        assertions: [],
      },
      caller,
    );
    expect((await r.tools.endCase(runId, {}, caller)).testCase.result).toBe('failed');

    // While the run lives the request is replayed as it was given: the failure reproduces.
    const sent = r.http.requests.length;
    const verified = await r.tools.verify(
      runId,
      { caseId: testCase.id, attempts: 2, allowSideEffects: true },
      caller,
    );
    expect(verified.verification).toMatchObject({
      attempts: 2,
      failures: 2,
      classification: 'product_defect',
    });
    expect(r.http.requests).toHaveLength(sent + 4);
    expect(r.http.requests.at(-2)?.spec).toMatchObject({
      json: { password: 'Pazar123!' },
      headers: { 'X-Auth-Token': 'tok-abc-123' },
    });
    expect(r.browser.calls.at(-1)).toBe('open /login?token=goto-tok-888&tab=1');
    await r.tools.reportDefect(
      runId,
      testCase.id,
      {
        title: 'Giriş 500',
        description: 'd',
        preconditions: [],
        steps: ['POST /api/login'],
        expected: '200',
        actual: '500',
      },
      caller,
    );
    await r.tools.finish(runId, { summary: 'bitti' }, caller);

    const definition = r.execution.runs.evidence(runId, { type: 'test_definition' })[0]!;
    expect(readFileSync(path.join(r.dataDir, definition.relativePath), 'utf8')).toContain(
      '"password": "••••••"',
    );
    r.app.studio.database.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    const stored = filesUnder(r.dataDir);
    expect(
      stored.filter((f) => f.file.includes(`${path.sep}runs${path.sep}${runId}${path.sep}`)).length,
    ).toBeGreaterThan(3);
    const eventLog = JSON.stringify(
      r.app.studio.database.sqlite.prepare('SELECT event_json FROM events').all(),
    );
    for (const needle of RAW) {
      for (const { file, data } of stored)
        expect(data.includes(needle), `${needle} in ${file}`).toBe(false);
      expect(eventLog).not.toContain(needle);
      expect(JSON.stringify(r.events)).not.toContain(needle);
      expect(JSON.stringify(lines)).not.toContain(needle);
      expect(JSON.stringify(r.execution.runs.detail(runId))).not.toContain(needle);
      expect(JSON.stringify(r.execution.runs.steps(runId, { limit: 50 }))).not.toContain(needle);
      expect(JSON.stringify(r.execution.runs.assertions(runId, { limit: 50 }))).not.toContain(
        needle,
      );
    }

    // After the run the value is gone for good: the case cannot be replayed.
    const again = await r.execution.runs.rerun(runId, { scope: 'all', allowSideEffects: true });
    await waitFor(() => r.execution.runs.get(again.id).state === 'completed');
    expect(r.execution.runs.detail(again.id).cases[0]).toMatchObject({
      result: 'blocked',
      resultReason: expect.stringMatching(
        /"aç: \/login\?token=••••••&tab=1" adımı bir kimlik bilgisi gerektiriyor/,
      ) as string,
    });
    expect(r.http.requests).toHaveLength(sent + 4);
  });

  it('a secret answered before the run exists reaches the next run of the conversation', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const questionId = randomUUID();
    r.app.studio.database.sqlite
      .prepare(
        `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
         VALUES (?, ?, 'm', 'a', '[]', 'open', ?)`,
      )
      .run(questionId, conversationId, new Date().toISOString());
    r.tools.resumeAfterInput(questionId, [
      { id: 'q1', kind: 'secret', value: 'erken-sir', secretName: 'ERKEN' },
    ]);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    await r.tools.act(
      runId,
      { action: 'fill', target: button('x'), value: '{{secret:ERKEN}}' },
      caller,
    );
    expect(r.browser.sessions[0]?.typed).toEqual(['erken-sir']);
  });
});

describe('pause, resume, stop', () => {
  it('pause during a step is pending, takes effect after it and holds the next call until resume', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const hold = gate();
    r.browser.hold = hold;
    let started = false;
    r.browser.onActStarted = () => (started = true);
    const first = r.tools.act(runId, { action: 'click', target: button('A') }, caller);
    await waitFor(() => started);

    expect(r.execution.runs.pause(runId)).toMatchObject({ state: 'running', pausePending: true });
    expect(() => r.execution.runs.pause(runId)).toThrow(/zaten/);
    hold.open();
    r.browser.hold = null;
    expect((await first).step.status).toBe('succeeded');
    expect(r.execution.runs.get(runId)).toMatchObject({ state: 'paused', pausePending: false });

    let secondDone = false;
    const second = r.tools
      .act(runId, { action: 'click', target: button('B') }, caller)
      .then((v) => {
        secondDone = true;
        return v;
      });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(secondDone).toBe(false);
    expect(r.browser.calls.filter((c) => c === 'act click')).toHaveLength(1);

    expect(r.execution.runs.resume(runId).state).toBe('running');
    expect((await second).step).toMatchObject({ index: 1, status: 'succeeded' });
    expect(() => r.execution.runs.resume(runId)).toThrow(/duraklatılmış değil/);
    const states = ofType(r.events, 'run.state').map(
      (e) => `${e.payload.state}${e.payload.pausePending ? '+pending' : ''}`,
    );
    expect(states.slice(2)).toEqual(['running', 'running+pending', 'paused', 'running']);

    // Idle run: pause is immediate.
    expect(r.execution.runs.pause(runId).state).toBe('paused');
    expect(r.execution.runs.resume(runId).state).toBe('running');
  });

  it('stop aborts the step in flight, closes the session and cancels open cases', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const { testCase } = await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);
    r.browser.hold = gate(); // never opened
    let started = false;
    r.browser.onActStarted = () => (started = true);
    const inFlight = refusal(r.tools.act(runId, { action: 'click', target: button('A') }, caller));
    await waitFor(() => started);
    r.execution.runs.addInstruction(runId, 'Sepeti de dene');

    const stopped = await r.execution.runs.stop(runId);
    expect(stopped).toMatchObject({
      state: 'cancelled',
      result: null,
      counts: { cancelled: 1, open: 0 },
    });
    expect((await inFlight).code).toBe('run_not_active');
    expect(r.browser.open).toBe(0);
    expect(r.execution.runs.stats().liveRuns).toBe(0);
    expect(r.execution.runs.steps(runId, { limit: 9 }).items.map((s) => s.status)).toEqual([
      'succeeded',
      'cancelled',
    ]);
    expect(r.execution.runs.detail(runId).cases[0]).toMatchObject({
      id: testCase.id,
      result: 'cancelled',
    });
    expect(r.execution.runs.instructions(runId)).toMatchObject([{ status: 'expired' }]);
    await expect(r.execution.runs.stop(runId)).rejects.toThrow(/sona ermiş/);
    expect((await refusal(r.tools.open(runId, '/', caller))).code).toBe('run_not_active');
    expect(() => r.execution.runs.addInstruction(runId, 'x')).toThrow(/sona ermiş/);
    // Logs and trace of the interrupted session are kept.
    expect(r.execution.runs.evidence(runId, { type: 'trace' })).toHaveLength(1);
  });

  it('a paused run can be stopped; the held call is released with a refusal', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.execution.runs.pause(runId);
    const held = refusal(r.tools.open(runId, '/', caller));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await r.execution.runs.stop(runId);
    expect((await held).code).toBe('run_not_active');
  });
});

describe('ceilings and isolation', () => {
  it('runs two runs side by side, refuses a third and a second one in the same conversation', async () => {
    const r = await rig({ config: { execution: { ...DEFAULT_EXECUTION_CONFIG, maxTestRuns: 2 } } });
    const conversationId = conversation(r.app);
    const a = r.caller({ conversationId });
    const b = r.caller();
    const runA = await r.startRun(a);
    expect((await refusal(r.startRun({ conversationId }))).code).toBe('run_exists');
    expect(r.tools.active(conversationId)?.id).toBe(runA);
    const runB = await r.startRun(b);
    expect((await refusal(r.startRun())).code).toBe('too_many_runs');

    await r.tools.beginCase(runA, CASE, a);
    await r.tools.beginCase(runB, { ...CASE, title: 'B' }, b);
    await Promise.all([r.tools.open(runA, '/a', a), r.tools.open(runB, '/b', b)]);
    expect(r.browser.sessions).toHaveLength(2);
    expect(r.browser.sessions.map((s) => s.url).sort()).toEqual([`${BASE_URL}/a`, `${BASE_URL}/b`]);
    r.browser.onAssert = (_spec, session) =>
      session === 0 ? {} : { status: 'failed', reason: 'yok' };
    await r.tools.assertUi(runA, { description: 'a', spec: VISIBLE }, a);
    await r.tools.assertUi(runB, { description: 'b', spec: VISIBLE }, b);
    expect((await r.tools.finish(runA, { summary: 'a' }, a)).run.result).toBe('passed');
    expect(r.browser.open).toBe(1);
    expect(r.tools.active(conversationId)).toBeNull();
    expect((await r.tools.finish(runB, { summary: 'b' }, b)).run.result).toBe('failed');
    expect(r.execution.runs.steps(runA, { limit: 9 }).items.every((s) => s.runId === runA)).toBe(
      true,
    );
    expect(r.execution.runs.list({ conversationId, limit: 5 }).map((x) => x.id)).toEqual([runA]);
    await r.startRun(); // a slot is free again
  });

  it('the step ceiling fails the run; open cases become error', async () => {
    const r = await rig({ execution: { limits: { maxSteps: 2 } } });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    expect((await r.tools.open(runId, '/', caller)).budget.stepsLeft).toBe(1);
    await r.tools.assertUi(runId, { description: 'a', spec: VISIBLE }, caller);
    const err = await refusal(r.tools.observe(runId, {}, caller));
    expect(err.code).toBe('limit_reached');
    const detail = r.execution.runs.detail(runId);
    expect(detail.run).toMatchObject({
      state: 'failed',
      result: null,
      stateReason: expect.stringMatching(/Adım tavanı/) as string,
    });
    expect(detail.cases[0]).toMatchObject({ result: 'error' });
    expect(r.browser.open).toBe(0);
    expect((await refusal(r.tools.observe(runId, {}, caller))).code).toBe('run_not_active');
  });

  it('the duration and evidence ceilings fail the run', async () => {
    const timed = await rig({ execution: { limits: { maxDurationMs: 60 } } });
    const runId = await timed.startRun();
    await timed.tools.open(runId, '/', timed.caller());
    await waitFor(() => timed.execution.runs.get(runId).state === 'failed');
    expect(timed.execution.runs.get(runId).stateReason).toMatch(/Süre tavanı/);
    expect(timed.browser.open).toBe(0);

    const small = await rig({ execution: { limits: { maxEvidenceBytes: 4 } } });
    const caller = small.caller();
    const second = await small.startRun(caller);
    await small.tools.beginCase(second, CASE, caller);
    expect(
      (await refusal(small.tools.assertUi(second, { description: 'a', spec: VISIBLE }, caller)))
        .code,
    ).toBe('limit_reached');
    expect(small.execution.runs.get(second)).toMatchObject({
      state: 'failed',
      stateReason: expect.stringMatching(/Kanıt tavanı/) as string,
    });
    expect(small.execution.runs.evidence(second, {})).toHaveLength(0);
  });
});

describe('instructions and the agent run', () => {
  it('delivers a queued instruction with the next tool result', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const queued = r.execution.runs.addInstruction(runId, 'Önce sepeti dene');
    expect(queued.status).toBe('queued');
    const opened = await r.tools.open(runId, '/', caller);
    expect(opened.instructions).toMatchObject([
      { id: queued.id, status: 'delivered', text: 'Önce sepeti dene' },
    ]);
    expect((await r.tools.observe(runId, {}, caller)).instructions).toEqual([]);
    expect(r.execution.runs.instructions(runId)[0]?.deliveredAt).not.toBeNull();
    expect(ofType(r.events, 'run.instruction').map((e) => e.payload.status)).toEqual([
      'queued',
      'delivered',
    ]);
  });

  it('closes a run the agent left open; an unfinished case is never passed', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.assertUi(runId, { description: 'a', spec: VISIBLE }, caller);
    await r.tools.agentRunEnded(randomUUID(), 'completed', null); // someone else's run
    expect(r.execution.runs.get(runId).state).toBe('running');
    await r.tools.agentRunEnded(caller.agentRunId!, 'completed', null);
    const detail = r.execution.runs.detail(runId);
    expect(detail.run).toMatchObject({ state: 'completed', result: 'inconclusive' });
    expect(detail.cases[0]).toMatchObject({
      result: 'inconclusive',
      resultReason: expect.stringMatching(/kapatılmadı/i) as string,
    });
    expect(r.browser.open).toBe(0);
  });

  it.each([
    ['failed', 'failed', 'inconclusive'],
    ['cancelled', 'cancelled', 'cancelled'],
    ['interrupted', 'error', 'error'],
  ] as const)('agent run %s → run %s, open case %s', async (outcome, state, result) => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.agentRunEnded(caller.agentRunId!, outcome, 'neden');
    const detail = r.execution.runs.detail(runId);
    expect(detail.run).toMatchObject({ state, result: null });
    expect(detail.cases[0]?.result).toBe(result);
  });

  it('stays open while it waits for the user and is adopted by the next agent run', async () => {
    const r = await rig();
    const first = r.caller();
    const runId = await r.startRun(first);
    r.tools.waitForInput(runId, 'q-1');
    await r.tools.agentRunEnded(first.agentRunId!, 'completed', null);
    expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
    expect(() => r.execution.runs.pause(runId)).toThrow(/duraklatılamaz/);

    const next = r.caller();
    await r.tools.open(runId, '/', next); // the answer arrived as a message: the agent goes on
    expect(r.execution.runs.get(runId)).toMatchObject({
      state: 'running',
      agentRunId: next.agentRunId,
    });
    await r.tools.agentRunEnded(next.agentRunId!, 'completed', null);
    expect(r.execution.runs.get(runId).state).toBe('completed');
  });
});

describe('restart and shutdown', () => {
  it('a restart turns live runs into error; finished cases keep their result', async () => {
    const dataDir = tempDir();
    const r = await rig({ dataDir });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.assertUi(runId, { description: 'a', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Yarım' }, caller);
    await r.tools.assertUi(runId, { description: 'b', spec: VISIBLE }, caller);
    r.execution.runs.addInstruction(runId, 'bekleyen');

    // What the next process finds after the first one "died" without closing anything: a copy
    // of its data directory (a second process on the SAME directory is refused, K-129).
    const crashed = tempDir();
    r.app.studio.database.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    cpSync(dataDir, crashed, { recursive: true });
    const second = await startApp({
      dataDir: crashed,
      execution: { browser: r.browser, http: r.http },
    });
    await second.app.ready();
    const runs = second.app.studio.execution.runs;
    const detail = runs.detail(runId);
    expect(detail.run).toMatchObject({
      state: 'error',
      result: null,
      stateReason: expect.stringMatching(/yeniden başladı/) as string,
      counts: { passed: 1, error: 1, open: 0 },
    });
    expect(detail.run.finishedAt).not.toBeNull();
    expect(detail.cases.map((c) => c.result)).toEqual(['passed', 'error']);
    expect(runs.instructions(runId)[0]?.status).toBe('expired');
    expect(() => runs.pause(runId)).toThrow(/sona ermiş/);
    expect(runs.list({ limit: 10 }).some((x) => x.state === 'completed')).toBe(false);
  });

  it('shutdown ends live runs as error and closes every session and the browser', async () => {
    const r = await rig();
    const runId = await r.startRun();
    await r.tools.open(runId, '/', r.caller());
    await r.app.close();
    expect(r.browser.open).toBe(0);
    expect(r.browser.shutdowns).toBe(1);
    expect(r.execution.runs.stats().liveRuns).toBe(0);
  });
});
