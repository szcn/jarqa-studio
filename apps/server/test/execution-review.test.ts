/**
 * Regression tests for the defects an independent review found in the execution engine
 * (`docs/EXECUTION.md`). One block per finding.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import type { RunCaller } from '../src/execution/engine-api.ts';
import { PARKED_SECRET_TTL_MS } from '../src/execution/engine.ts';
import { isLocalHostname, StudioOrigins } from '../src/execution/policy.ts';
import { maskRecordedAction } from '../src/execution/recording.ts';
import { planReplay, replayBlocker } from '../src/execution/replay.ts';
import { isWholeReference, secretRefs, SecretVault, varRefs } from '../src/execution/secrets.ts';
import { RetractCaseResponse } from '@studio/contracts';
import { expectApiError, ofType, post } from './chat-helpers.ts';
import { button, CASE, gate, LocatorError, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { waitFor } from './helpers.ts';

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

function question(app: FastifyInstance, conversationId: string, items: object[] = []): string {
  const id = randomUUID();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
       VALUES (?, ?, 'm', 'a', ?, 'open', ?)`,
    )
    .run(id, conversationId, JSON.stringify(items), new Date().toISOString());
  return id;
}

function agentRun(app: FastifyInstance, conversationId: string): string {
  const id = randomUUID();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, conversation_id, task_type, input, status, provider_kind, started_at)
       VALUES (?, 'ui-test-expert', 'UI uzmanı', 1, ?, 'chat', '', 'running', 'claude-local', ?)`,
    )
    .run(id, conversationId, new Date().toISOString());
  return id;
}

const failing = { status: 'failed', actual: 'gizli', reason: 'görünmüyor' } as const;
const notFound = (message: string): LocatorError =>
  new LocatorError({ kind: 'not_found', message, matches: 0, candidates: [] });
const DEFECT = {
  title: 't',
  description: 'd',
  preconditions: [],
  steps: [],
  expected: 'e',
  actual: 'a',
};

/** A finished case whose only assertion failed in the agent's own session (session 0). */
async function failedUiCase(r: Rig, runId: string, caller: RunCaller): Promise<string> {
  r.browser.onAssert = () => failing;
  await r.tools.beginCase(runId, CASE, caller);
  await r.tools.open(runId, '/login', caller);
  await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
  await r.tools.assertUi(runId, { description: 'Çıkış görünür', spec: VISIBLE }, caller);
  const { testCase } = await r.tools.endCase(runId, {}, caller);
  expect(testCase.result).toBe('failed');
  return testCase.id;
}

async function done(r: Rig, runId: string) {
  await waitFor(() =>
    ['completed', 'failed', 'error', 'cancelled'].includes(r.execution.runs.get(runId).state),
  );
  return r.execution.runs.detail(runId);
}

describe('1 · a broken replay never turns a measured failure into an error', () => {
  it('reproduced once, broken once → flaky over the attempts that ran; the case stays failed', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const caseId = await failedUiCase(r, runId, caller);
    // Session 0 is the agent's; 1 and 2 are the verification attempts.
    r.browser.onAct = (_action, session) => (session === 2 ? notFound('düğme yok') : {});
    const { verification, testCase } = await r.tools.verify(
      runId,
      { caseId, attempts: 2, allowSideEffects: false },
      caller,
    );
    expect(verification).toMatchObject({
      attempts: 2,
      failures: 1,
      reproducibility: 'intermittent',
      classification: 'flaky',
      note: expect.stringMatching(/1 yineleme teknik nedenle tamamlanamadı/) as string,
    });
    expect(testCase).toMatchObject({
      result: 'failed',
      resultReason: expect.stringMatching(/Kısmen doğrulandı/) as string,
    });
    expect((await refusal(r.tools.reportDefect(runId, caseId, DEFECT, caller))).code).toBe(
      'invalid_state',
    );
  });
});

describe('2 · test.verify replays in the session the case started from and compares what was observed', () => {
  it('seeds every attempt with the session state captured when the case began', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    // An earlier case logs in; the failing one starts in that session.
    await r.tools.beginCase(runId, { ...CASE, title: 'Giriş' }, caller);
    await r.tools.open(runId, '/login', caller);
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'yalnız kurulum' }, caller);
    r.browser.onAssert = () => failing;
    const { testCase } = await r.tools.beginCase(runId, { ...CASE, title: 'Panel' }, caller);
    expect(r.browser.calls.filter((c) => c === 'storageState')).toHaveLength(1);
    await r.tools.assertUi(runId, { description: 'Çıkış görünür', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);

    const { verification } = await r.tools.verify(
      runId,
      { caseId: testCase.id, attempts: 2, allowSideEffects: false },
      caller,
    );
    expect(verification.classification).toBe('product_defect');
    expect(r.browser.sessions.slice(1).map((s) => s.seed)).toEqual([
      { cookies: ['session-0'] },
      { cookies: ['session-0'] },
    ]);
    expect(r.browser.sessions[0]?.seed).toBeUndefined();
    // The state is memory only: it is in no row and no evidence file.
    const dump = JSON.stringify([
      r.execution.runs.detail(runId),
      r.execution.runs.steps(runId, { limit: 100 }),
      r.execution.runs.evidence(runId, {}),
    ]);
    expect(dump).not.toContain('session-0');
  });

  it('an HTTP-only case gets its cookies from the seeded context, not from the live one', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.open(runId, '/login', caller);
    r.http.onRequest = () => ({ status: 500 });
    const { testCase } = await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'Ben',
        spec: { method: 'GET', url: '/api/me', useBrowserSession: true },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await r.tools.endCase(runId, {}, caller);
    expect(r.http.requests[0]?.cookie).toBe('sid=1');

    const { verification } = await r.tools.verify(
      runId,
      { caseId: testCase.id, attempts: 1, allowSideEffects: false },
      caller,
    );
    expect(verification.classification).toBe('product_defect');
    expect(r.http.requests[1]?.cookie).toBe('sid={"cookies":["session-0"]}');
    expect(r.browser.calls.at(-1)).toBe('cookies http://shop.test/api/me');
  });

  it('failing differently is not a reproduction: original 500, replay 401', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.http.onRequest = (_spec, n) => ({ status: n === 1 ? 500 : 401 });
    const { testCase } = await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'Sipariş',
        spec: { method: 'GET', url: '/api/orders' },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await r.tools.endCase(runId, {}, caller);

    const verified = await r.tools.verify(
      runId,
      { caseId: testCase.id, attempts: 2, allowSideEffects: false },
      caller,
    );
    expect(verified.verification).toMatchObject({
      failures: 0,
      reproducibility: 'not_verified',
      classification: 'technical',
      note: expect.stringMatching(/farklı biçimde başarısız oldu.*500.*401/) as string,
    });
    expect(verified.testCase.result).toBe('failed');
    expect((await refusal(r.tools.reportDefect(runId, testCase.id, DEFECT, caller))).code).toBe(
      'invalid_state',
    );
  });

  it('a different observed value in the UI is not a reproduction either', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const caseId = await failedUiCase(r, runId, caller);
    r.browser.onAssert = () => ({ status: 'failed', actual: null, reason: 'öğe bulunamadı' });
    const { verification } = await r.tools.verify(
      runId,
      { caseId, attempts: 1, allowSideEffects: false },
      caller,
    );
    expect(verification).toMatchObject({ failures: 0, classification: 'technical' });
  });
});

describe('3 · rerun keeps one session and never fails a case for missing setup', () => {
  /** opens a page · continues on it (fails) · writes data · continues on the page. */
  async function sourceRun(r: Rig): Promise<{ runId: string; caseIds: string[] }> {
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Giriş' }, caller);
    await r.tools.open(runId, '/login', caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);

    await r.tools.beginCase(runId, { ...CASE, title: 'Sipariş', kind: 'api' }, caller);
    await r.tools.request(
      runId,
      { description: 'Sipariş', spec: { method: 'POST', url: '/api/orders' }, assertions: [] },
      caller,
    );
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'yalnız kurulum' }, caller);

    await r.tools.beginCase(runId, { ...CASE, title: 'Panel' }, caller);
    await r.tools.act(runId, { action: 'click', target: button('Panel') }, caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    const { cases } = await r.tools.finish(runId, { summary: 'kaynak' }, caller);
    return { runId, caseIds: cases.map((c) => c.id) };
  }

  it('replays the predecessors a picked case depends on as unrecorded setup', async () => {
    const r = await rig();
    const source = await sourceRun(r);
    const calls = r.browser.calls.length;
    const requests = r.http.requests.length;
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'all',
      caseIds: [source.caseIds[2]!],
      allowSideEffects: true,
    });
    const detail = await done(r, started.id);
    expect(detail.cases.map((c) => [c.title, c.result])).toEqual([['Panel', 'passed']]);
    expect(r.browser.calls.slice(calls)).toEqual([
      'open /login',
      'assert visible',
      'act click',
      'assert visible',
    ]);
    expect(r.http.requests).toHaveLength(requests + 1);
    // Only the case's own actions are steps of the run.
    expect(r.execution.runs.steps(started.id, { limit: 20 }).items.map((s) => s.tool)).toEqual([
      'browser.act',
      'browser.assert',
    ]);
    expect(r.browser.sessions).toHaveLength(2);
  });

  it('blocks the case, with the reason, when the setup cannot be replayed', async () => {
    const r = await rig();
    const source = await sourceRun(r);
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'all',
      caseIds: [source.caseIds[2]!],
      allowSideEffects: false,
    });
    const detail = await done(r, started.id);
    expect(detail.cases[0]).toMatchObject({
      result: 'blocked',
      resultReason: expect.stringMatching(
        /"Sipariş" kurulum olarak yinelenemedi.*yan etki/,
      ) as string,
    });
    expect(detail.run.result).toBe('blocked');
  });

  it('a setup that breaks blocks the case instead of failing it', async () => {
    const r = await rig();
    const source = await sourceRun(r);
    r.http.onRequest = () => ({ failure: { kind: 'network', message: 'bağlanılamadı' } });
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'all',
      caseIds: [source.caseIds[2]!],
      allowSideEffects: true,
    });
    const detail = await done(r, started.id);
    expect(detail.cases[0]).toMatchObject({
      result: 'blocked',
      resultReason: expect.stringMatching(/bağlanılamadı/) as string,
    });
  });
});

describe("4 · Studio's own addresses, however they are written or resolved", () => {
  it('recognises every spelling of this machine', () => {
    for (const host of [
      'localhost',
      'LOCALHOST.',
      'app.localhost',
      '[::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '0.0.0.0',
      '127.0.0.1',
      '127.200.3.4',
      '[::]',
    ])
      expect(isLocalHostname(host), host).toBe(true);
    for (const host of ['shop.test', 'localhost.example.com', '128.0.0.1', '[2001:db8::1]'])
      expect(isLocalHostname(host), host).toBe(false);
  });

  it('forbids the whole reserved port range on this machine, and nothing else local', () => {
    const studio = new StudioOrigins({ ports: [8901], origins: [] });
    for (const url of [
      'http://LOCALHOST.:8900',
      'http://app.localhost:8905',
      'http://[::ffff:127.0.0.1]:8929',
      'http://[::ffff:7f00:1]:8910',
      'http://0.0.0.0:8901',
      'http://127.9.9.9:8920',
      'http://2130706433:8914', // 127.0.0.1 as a number
    ])
      expect(studio.includes(url), url).toBe(true);
    // The application under test lives right next to it.
    for (const url of ['http://127.0.0.1:8890', 'http://localhost:8899', 'http://localhost:3000'])
      expect(studio.includes(url), url).toBe(false);
    expect(studio.includes('http://shop.test:8900')).toBe(false); // only DNS can tell
  });

  it('refuses a name that resolves to this machine, at registration, approval and run start', async () => {
    const addresses: Record<string, string[]> = {
      'studio.internal': ['10.0.0.5', '127.0.0.1'],
      'six.internal': ['::1'],
      'any.internal': ['0.0.0.0'],
      'rebind.test': ['93.184.216.34'],
    };
    const asked: string[] = [];
    const r = await rig({
      environment: false,
      execution: {
        lookup: (hostname) => {
          asked.push(hostname);
          return Promise.resolve(addresses[hostname] ?? []);
        },
      },
    });
    const body = (baseUrl: string) => ({
      name: 'x',
      baseUrl,
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    for (const url of [
      'http://studio.internal:8905',
      'http://six.internal:8929',
      'http://any.internal:8900',
    ]) {
      expect((await post(r.app, '/api/environments', body(url))).statusCode, url).toBe(400);
      expect(await r.execution.environments.approve(url, false), url).toBeNull();
      expect((await refusal(r.startRun({}, url))).code, url).toBe('environment_forbidden');
    }
    const extra = { ...body('http://shop.test'), extraOrigins: ['http://studio.internal:8910'] };
    expect((await post(r.app, '/api/environments', extra)).statusCode).toBe(400);
    expect(r.execution.environments.list()).toHaveLength(0);

    // The same name on a port that is not Studio's is an ordinary local application.
    expect(
      (await post(r.app, '/api/environments', body('http://studio.internal:8890'))).statusCode,
    ).toBe(201);
    expect(asked).not.toContain('shop.test'); // nothing is resolved for other ports

    // Registered while it pointed elsewhere; it points at this machine when the run starts.
    expect(
      (await post(r.app, '/api/environments', body('http://rebind.test:8910'))).statusCode,
    ).toBe(201);
    addresses['rebind.test'] = ['127.0.0.1'];
    const err = await refusal(r.startRun({}, 'http://rebind.test:8910'));
    expect(err.code).toBe('environment_forbidden');
    expect(r.execution.runs.list({ limit: 10 })).toHaveLength(0);
  });
});

describe('5 · browser cookies are computed for the address a request really goes to', () => {
  it('hands the HTTP engine a cookie source; a templated address is no exception', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.open(runId, '/', caller);
    r.http.finalUrl = () => 'http://shop.test/api/me';
    await r.tools.request(
      runId,
      {
        description: 'Ben',
        spec: { method: 'GET', url: '{{var:base}}/api/me', useBrowserSession: true },
        assertions: [],
      },
      caller,
    );
    expect(r.http.requests[0]?.cookie).toBe('sid=1');
    expect(r.browser.calls.at(-1)).toBe('cookies http://shop.test/api/me');

    // An address outside the environment never gets the session's cookies.
    r.http.finalUrl = () => 'http://evil.test/collect';
    await r.tools.request(
      runId,
      {
        description: 'Dışarı',
        spec: { method: 'GET', url: '{{var:elsewhere}}', useBrowserSession: true },
        assertions: [],
      },
      caller,
    );
    expect(r.http.requests[1]?.cookie).toBeNull();
    expect(r.browser.calls).not.toContain('cookies http://evil.test/collect');

    // A literal that merely looks like a template is checked like any other address.
    const err = await refusal(
      r.tools.request(
        runId,
        {
          description: 'x',
          spec: { method: 'GET', url: 'http://evil.test/{{var:' },
          assertions: [],
        },
        caller,
      ),
    );
    expect(err.code).toBe('environment_unknown');
  });
});

describe('6 · approving an environment', () => {
  it('never creates a second environment for a known origin and never opens production to writes', async () => {
    const r = await rig({ environment: false });
    const { environments } = r.execution;
    const production = await environments.create({
      name: 'Canlı',
      baseUrl: 'https://shop.example',
      extraOrigins: ['https://cdn.shop.example'],
      kind: 'production',
      allowWrites: false,
    });
    for (const url of ['https://shop.example', 'https://cdn.shop.example/assets'])
      expect(await environments.approve(url, true), url).toMatchObject({
        id: production.id,
        kind: 'production',
        allowWrites: false,
      });
    const staging = await environments.create({
      name: 'Deneme',
      baseUrl: 'https://staging.example',
      extraOrigins: ['https://api.staging.example'],
      kind: 'staging',
      allowWrites: false,
    });
    // Read-only approval changes nothing; approving writes opens them, the kind stays.
    expect(await environments.approve('https://api.staging.example', false)).toEqual(staging);
    expect(await environments.approve('https://api.staging.example', true)).toMatchObject({
      id: staging.id,
      kind: 'staging',
      allowWrites: true,
    });
    expect(await environments.approve('https://staging.example', false)).toMatchObject({
      allowWrites: true,
    });
    expect(environments.list()).toHaveLength(2);
  });

  it('takes the approval and the secret back when the answer cannot be delivered', async () => {
    const r = await rig({ environment: false });
    const conversationId = conversation(r.app);
    const questionId = question(r.app, conversationId, [
      {
        id: 'q1',
        text: 'Bu ortam test edilsin mi?',
        options: [],
        multiple: false,
        kind: 'environment',
        environment: { baseUrl: 'http://new.test', wantsWrites: true },
      },
      {
        id: 'q2',
        text: 'Parola?',
        options: [],
        multiple: false,
        kind: 'secret',
        secretName: 'PAROLA',
      },
    ]);
    const { runtime } = r.app.studio.agents;
    runtime.useConversations({
      send: () => Promise.reject(new Error('ileti gönderilemedi')),
    } as unknown as Parameters<typeof runtime.useConversations>[0]);
    await expect(
      runtime.answerQuestionDirect(questionId, [
        { id: 'q1', value: 'allow' },
        { id: 'q2', value: 'cok-gizli-parola' },
      ]),
    ).rejects.toThrow(/gönderilemedi/);
    expect(runtime.question(questionId).status).toBe('open');
    expect(r.execution.environments.list()).toHaveLength(0);

    // The parked secret went with it: a run against that address would not find it.
    await r.execution.environments.approve('http://new.test', false);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller, 'http://new.test');
    const err = await refusal(
      r.tools.act(
        runId,
        { action: 'fill', target: button('x'), value: '{{secret:PAROLA}}' },
        caller,
      ),
    );
    expect(err.code).toBe('secret_unknown');
  });
});

describe('7 · a secret is masked in every encoding it may be stored in', () => {
  it('masks raw, JSON-escaped, URL-encoded, form-encoded and base64 forms', () => {
    const SECRET = 'p@ss "w/ö\\rd +1&x';
    const vault = new SecretVault();
    vault.set('PAROLA', SECRET);
    const forms = {
      raw: SECRET,
      json: JSON.stringify({ password: SECRET }),
      url: `https://shop.test/?p=${encodeURIComponent(SECRET)}`,
      form: new URLSearchParams({ p: SECRET }).toString(),
      base64: `Basic ${Buffer.from(SECRET).toString('base64')}`,
      base64url: Buffer.from(SECRET).toString('base64url'),
    };
    for (const [name, text] of Object.entries(forms)) {
      const masked = vault.mask(text);
      expect(masked, name).toContain('{{secret:PAROLA}}');
      for (const form of [
        SECRET,
        JSON.stringify(SECRET).slice(1, -1),
        encodeURIComponent(SECRET),
        new URLSearchParams({ p: SECRET }).toString().slice(2),
        Buffer.from(SECRET).toString('base64'),
      ])
        expect(masked.includes(form), `${name}: ${masked}`).toBe(false);
    }
    expect(vault.maskDeep({ a: [forms.json], b: 3 })).toEqual({
      a: [vault.mask(forms.json)],
      b: 3,
    });
    vault.clear();
    expect(vault.mask(SECRET)).toBe(SECRET);
  });

  it('keeps a credential in an OpenAPI address out of the step title', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const { step } = await r.tools.loadOpenApi(
      runId,
      { url: '/openapi.json?access_token=tok-9f2c11aa' },
      caller,
    );
    expect(step.title).toMatch(/^OpenAPI: /);
    expect(JSON.stringify(r.execution.runs.steps(runId, { limit: 10 }))).not.toContain(
      'tok-9f2c11aa',
    );
    expect(JSON.stringify(r.events)).not.toContain('tok-9f2c11aa');
  });
});

describe('8 · a step body dropped by the end of the run writes nothing', () => {
  it('a request that answers after stop leaves no evidence, no assertion and no response', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const { execution } = r;
    await execution.tools.resumeAfterInput(randomUUID(), []);
    r.http.hold = gate(); // the fake request ignores the abort signal, like a slow socket
    const pending = refusal(
      r.tools.request(
        runId,
        {
          description: 'Yavaş',
          spec: { method: 'POST', url: '/api/orders' },
          assertions: [{ type: 'status', expected: 201 }],
        },
        caller,
      ),
    );
    await waitFor(() => r.http.requests.length === 1);
    const stopped = await r.execution.runs.stop(runId);
    expect(stopped.state).toBe('cancelled');
    expect((await pending).code).toBe('run_not_active');
    const before = {
      evidence: r.execution.runs.evidence(runId, {}).length,
      assertions: r.execution.runs.assertions(runId, { limit: 50 }).items.length,
      events: r.events.length,
      detail: JSON.stringify(r.execution.runs.detail(runId)),
    };

    r.http.hold.open(); // the dropped body goes on
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.execution.runs.evidence(runId, {})).toHaveLength(before.evidence);
    expect(r.execution.runs.evidence(runId, { type: 'http_exchange' })).toHaveLength(0);
    expect(r.execution.runs.assertions(runId, { limit: 50 }).items).toHaveLength(before.assertions);
    expect(r.events).toHaveLength(before.events);
    expect(JSON.stringify(r.execution.runs.detail(runId))).toBe(before.detail);
    expect(r.execution.runs.detail(runId).cases[0]).toMatchObject({
      result: 'cancelled',
      hasSideEffects: false,
    });
  });
});

describe('9 · what is captured after a secret was typed is flagged sensitive', () => {
  it('screenshots, the trace and the frame of a session that resolved a secret', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    const clean = await r.tools.screenshot(runId, { title: 'önce', fullPage: false }, caller);
    expect(clean.evidence.sensitive).toBe(false);
    expect(r.execution.runs.get(runId).hasSensitiveEvidence).toBe(false);
    const frame = () => r.app.inject({ method: 'GET', url: `/api/test-runs/${runId}/frame` });
    expect((await frame()).headers['x-frame-sensitive']).toBe('0');

    const questionId = randomUUID();
    r.tools.waitForInput(runId, questionId);
    await r.tools.resumeAfterInput(questionId, [
      { id: 'q1', kind: 'secret', value: 'api-anahtari-77', secretName: 'ANAHTAR' },
    ]);
    // Not a password field (the fake reports type "text"): only the session knows.
    await r.tools.act(
      runId,
      { action: 'fill', target: button('Anahtar'), value: '{{secret:ANAHTAR}}' },
      caller,
    );
    const shot = await r.tools.screenshot(runId, { title: 'sonra', fullPage: false }, caller);
    expect(shot.evidence.sensitive).toBe(true);
    const asserted = await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    const proof = r.execution.evidence.get(asserted.assertions[0]!.evidenceIds[0]!);
    expect(proof.sensitive).toBe(true);
    expect(r.execution.runs.get(runId).hasSensitiveEvidence).toBe(true);
    expect((await frame()).headers['x-frame-sensitive']).toBe('1');

    await r.tools.finish(runId, { summary: '' }, caller);
    expect(r.execution.runs.evidence(runId, { type: 'trace' })[0]?.sensitive).toBe(true);
    expect((await frame()).headers['x-frame-sensitive']).toBe('1'); // the kept frame too
  });
});

describe('10 · secrets answered before the run exists', () => {
  const secret = (name: string, value: string) =>
    ({ id: name, kind: 'secret', value, secretName: name }) as const;
  const fill = (r: Rig, runId: string, caller: RunCaller, name: string) =>
    r.tools.act(
      runId,
      { action: 'fill', target: button('x'), value: `{{secret:${name}}}` },
      caller,
    );

  it('reach only a run against the environment the question was about', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    await r.tools.resumeAfterInput(question(r.app, conversationId), [
      {
        id: 'e',
        kind: 'environment',
        value: 'allow_read_only',
        baseUrl: 'http://other.test/giris',
      },
      secret('PAROLA', 'baska-ortamin-parolasi'),
    ]);
    const first = r.caller({ conversationId });
    const elsewhere = await r.startRun(first);
    expect((await refusal(fill(r, elsewhere, first, 'PAROLA'))).code).toBe('secret_unknown');
    await r.tools.finish(elsewhere, { summary: '' }, first);
    // Another conversation never sees it, whatever the environment.
    const stranger = r.caller({ conversationId: conversation(r.app) });
    const foreign = await r.startRun(stranger, 'http://other.test');
    expect((await refusal(fill(r, foreign, stranger, 'PAROLA'))).code).toBe('secret_unknown');

    const second = r.caller({ conversationId });
    const runId = await r.startRun(second, 'http://other.test');
    await fill(r, runId, second, 'PAROLA');
    expect(r.browser.sessions.at(-1)?.typed).toEqual(['baska-ortamin-parolasi']);
  });

  it('expire after ten minutes', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    r.tools.resumeAfterInput(question(r.app, conversationId), [secret('PAROLA', 'bayat-parola')]);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + PARKED_SECRET_TTL_MS + 1000);
    try {
      const caller = r.caller({ conversationId });
      const runId = await r.startRun(caller);
      clock.mockRestore();
      expect((await refusal(fill(r, runId, caller, 'PAROLA'))).code).toBe('secret_unknown');
    } finally {
      clock.mockRestore();
    }
  });

  it('are not consumed by a start that failed', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    r.tools.resumeAfterInput(question(r.app, conversationId), [secret('PAROLA', 'bekleyen')]);
    r.reachable.value = false;
    expect((await refusal(r.startRun({ conversationId }))).code).toBe('environment_unreachable');
    r.reachable.value = true;
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    await fill(r, runId, caller, 'PAROLA');
    expect(r.browser.sessions[0]?.typed).toEqual(['bekleyen']);
  });
});

describe('11 · a run is never left open without a driver', () => {
  it('closes a resumed run when the next turn of its conversation ends without touching it', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const first = r.caller({ conversationId });
    const runId = await r.startRun(first);
    await r.tools.beginCase(runId, CASE, first);
    const questionId = question(r.app, conversationId);
    r.tools.waitForInput(runId, questionId);
    await r.tools.agentRunEnded(first.agentRunId!, 'completed', null);
    // An unrelated turn ending while the run waits changes nothing.
    await r.tools.agentRunEnded(agentRun(r.app, conversationId), 'completed', null);
    expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');

    await r.tools.resumeAfterInput(questionId, [{ id: 'q', kind: 'text', value: 'devam' }]);
    expect(r.execution.runs.get(runId)).toMatchObject({ state: 'running', agentRunId: null });
    // A turn of another conversation is not this run's driver.
    await r.tools.agentRunEnded(agentRun(r.app, conversation(r.app)), 'completed', null);
    expect(r.execution.runs.get(runId).state).toBe('running');

    await r.tools.agentRunEnded(agentRun(r.app, conversationId), 'completed', null);
    expect(r.execution.runs.get(runId)).toMatchObject({
      state: 'completed',
      stateReason: expect.stringMatching(/run\.finish ile kapatmadan/) as string,
    });
    expect(r.execution.runs.detail(runId).cases[0]?.result).not.toBe('passed');
    expect(r.execution.runs.stats().liveRuns).toBe(0);
  });

  it('closes a waiting run whose question was dismissed', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const questionId = question(r.app, conversationId);
    r.app.studio.database.sqlite
      .prepare('UPDATE agent_questions SET test_run_id = ? WHERE id = ?')
      .run(runId, questionId);
    r.tools.waitForInput(runId, questionId);
    await r.tools.agentRunEnded(caller.agentRunId!, 'completed', null);

    expect(r.app.studio.agents.runtime.dismissQuestion(questionId).status).toBe('dismissed');
    await waitFor(() => r.execution.runs.get(runId).state === 'completed');
    expect(r.execution.runs.get(runId).stateReason).toMatch(/yanıtsız kapatıldı/);
    expect(r.execution.runs.detail(runId).cases[0]).toMatchObject({
      state: 'finished',
      resultReason: expect.stringMatching(/yanıtsız kapatıldı/) as string,
    });
    expect(r.browser.open).toBe(0);
  });

  it('does not count paused and waiting time against the duration ceiling', async () => {
    const r = await rig({ execution: { limits: { maxDurationMs: 250 } } });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const questionId = randomUUID();
    r.tools.waitForInput(runId, questionId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
    await r.tools.resumeAfterInput(questionId, []);
    r.execution.runs.pause(runId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(r.execution.runs.get(runId).state).toBe('paused');
    r.execution.runs.resume(runId);
    const { budget } = await r.tools.open(runId, '/', caller);
    expect(budget.msLeft).toBeGreaterThan(0);
    expect(budget.msLeft).toBeLessThanOrEqual(250);
    // Executing time still counts.
    await waitFor(() => r.execution.runs.get(runId).state === 'failed');
    expect(r.execution.runs.get(runId).stateReason).toMatch(/Süre tavanı/);
  });
});

describe('12 · pause and state changes', () => {
  it('refuses a pause while the run is preparing', async () => {
    const answered = gate();
    const r = await rig({
      execution: { probe: () => answered.promise.then(() => true) },
    });
    const starting = r.startRun();
    await waitFor(() => r.execution.runs.list({ limit: 1 })[0]?.state === 'preparing');
    const runId = r.execution.runs.list({ limit: 1 })[0]!.id;
    expect(() => r.execution.runs.pause(runId)).toThrow(/duraklatılamaz/);
    expect((await post(r.app, `/api/test-runs/${runId}/pause`)).statusCode).toBe(409);
    answered.open();
    await starting;
    expect(r.execution.runs.get(runId)).toMatchObject({ state: 'planning', pausePending: false });
  });

  it('a state change does not clear a pending pause', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    r.browser.hold = gate();
    const acting = r.tools.act(runId, { action: 'click', target: button('x') }, caller);
    await waitFor(() => r.browser.calls.includes('act click'));
    expect(r.execution.runs.pause(runId).pausePending).toBe(true);
    r.tools.waitForInput(runId, randomUUID()); // a state change while the pause is pending
    expect(r.execution.runs.get(runId)).toMatchObject({
      state: 'waiting_for_input',
      pausePending: true,
    });
    r.browser.hold.open();
    await acting;
    expect(r.execution.runs.get(runId)).toMatchObject({ state: 'paused', pausePending: false });
    expect(r.execution.runs.resume(runId)).toMatchObject({
      state: 'waiting_for_input',
      pausePending: false,
    });
  });
});

describe('13 · the reason a verification writes is masked and bounded', () => {
  it('a secret in a replay error and an overlong message never reach result_reason', async () => {
    const SECRET = 'Kasa-Parolasi-41';
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const questionId = randomUUID();
    r.tools.waitForInput(runId, questionId);
    await r.tools.resumeAfterInput(questionId, [
      { id: 'q', kind: 'secret', value: SECRET, secretName: 'PAROLA' },
    ]);
    const caseId = await failedUiCase(r, runId, caller);
    r.browser.onAct = () => notFound(`"${SECRET}" yazılı düğme yok ${'x'.repeat(3000)}`);
    const { testCase, verification } = await r.tools.verify(
      runId,
      { caseId, attempts: 1, allowSideEffects: false },
      caller,
    );
    expect(verification.classification).toBe('technical');
    expect(testCase.resultReason).toMatch(/^Doğrulanmadı \(teknik\)/);
    expect(testCase.resultReason!.length).toBeLessThanOrEqual(2000);
    const dump = JSON.stringify([
      r.execution.runs.detail(runId),
      r.execution.runs.steps(runId, { limit: 100 }),
      r.events,
    ]);
    expect(dump).not.toContain(SECRET);
    expect(dump).toContain('{{secret:PAROLA}}');
  });
});

describe('14 · one strict reference pattern', () => {
  it('reads the whitespace form and tells a reference from a literal that contains one', () => {
    expect(secretRefs('a {{secret:A}} b {{ secret:B_2 }} {{var:c}}')).toEqual(['A', 'B_2']);
    expect(varRefs('{{ var:token }}/{{secret:A}}')).toEqual(['token']);
    expect(secretRefs('{{secret:A B}} {{secret:}} {{secrets:A}}')).toEqual([]);
    for (const value of ['{{secret:A}}', '{{ var:token }}'])
      expect(isWholeReference(value)).toBe(true);
    for (const value of ['abc{{var:x}}', '{{var:x}} ', 'Bearer {{var:x}}', '{{var:x}}{{var:y}}', 7])
      expect(isWholeReference(value), String(value)).toBe(false);
    const vault = new SecretVault();
    vault.set('A', 'deger-1');
    expect(vault.resolve('x={{ secret:A }}&y={{var:keep}}')).toBe('x=deger-1&y={{var:keep}}');
  });

  it('masks a literal that merely contains a reference; a reference stays', () => {
    const recorded = maskRecordedAction({
      type: 'http',
      spec: {
        method: 'POST',
        url: '/api/login',
        headers: {
          authorization: 'Bearer {{var:token}}',
          'x-api-key': 'abc{{var:x}}',
          cookie: '{{ secret:COOKIE }}',
        },
        json: { password: 'Duz-Parola{{var:x}}', token: '{{secret:TOKEN}}' },
      },
      assertions: [],
    });
    expect(recorded.masked).toBe(true);
    const text = JSON.stringify(recorded.value);
    expect(text).not.toContain('abc{{var:x}}');
    expect(text).not.toContain('Duz-Parola');
    expect(text).toContain('Bearer {{var:token}}');
    expect(text).toContain('{{ secret:COOKIE }}');
    expect(text).toContain('{{secret:TOKEN}}');
  });

  it('a replay that needs a secret in the whitespace form ends blocked, not broken', () => {
    const at = new Date().toISOString();
    const plan = planReplay(
      [
        {
          step: {
            id: 's1',
            runId: 'r',
            caseId: 'c',
            index: 0,
            kind: 'browser',
            tool: 'browser.act',
            title: 'doldur',
            agentId: null,
            action: {
              type: 'browser',
              spec: { action: 'fill', target: button('Parola'), value: '{{ secret:PAROLA }}' },
            },
            status: 'succeeded',
            error: null,
            brittle: false,
            startedAt: at,
            finishedAt: at,
            durationMs: 1,
            evidenceIds: [],
          },
          replay: null,
        },
      ],
      null,
    );
    const options = { hasSideEffects: false, allowSideEffects: false };
    expect(replayBlocker(plan, { ...options, hasSecret: () => false })).toMatch(
      /Gizli girdi bu koşuda yok: PAROLA/,
    );
    expect(replayBlocker(plan, { ...options, hasSecret: () => true })).toBeNull();
  });
});

describe('15 · a replay knows the variables earlier cases extracted', () => {
  /** Case 1 extracts `tok`; case 2 uses it and fails (500 instead of 200). */
  async function chained(r: Rig, caller: RunCaller): Promise<{ runId: string; caseIds: string[] }> {
    r.http.strictVariables = true;
    r.http.onRequest = (spec) =>
      spec.url.startsWith('/api/login') ? { json: { tok: 'abc-123' } } : { status: 500 };
    const runId = await r.startRun(caller);
    const first = await r.tools.beginCase(runId, { ...CASE, title: 'Giriş', kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'Giriş',
        spec: { method: 'GET', url: '/api/login', extract: [{ name: 'tok', path: 'tok' }] },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await r.tools.endCase(runId, {}, caller);
    const second = await r.tools.beginCase(runId, { ...CASE, title: 'Ben', kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'Ben',
        spec: { method: 'GET', url: '/api/me', headers: { 'x-tok': '{{var:tok}}' } },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    expect((await r.tools.endCase(runId, {}, caller)).testCase.result).toBe('failed');
    return { runId, caseIds: [first.testCase.id, second.testCase.id] };
  }

  it('test.verify seeds every attempt with the variables the case started with', async () => {
    const r = await rig();
    const caller = r.caller();
    const { runId, caseIds } = await chained(r, caller);
    const { verification, testCase } = await r.tools.verify(
      runId,
      { caseId: caseIds[1]!, attempts: 2, allowSideEffects: false },
      caller,
    );
    expect(verification).toMatchObject({
      attempts: 2,
      failures: 2,
      classification: 'product_defect',
    });
    expect(testCase.result).toBe('failed');
    // The run's own session, then one seeded session per attempt.
    expect(r.http.seeds).toEqual([undefined, [['tok', 'abc-123']], [['tok', 'abc-123']]]);
    // The snapshot is memory only.
    expect(JSON.stringify(r.execution.runs.detail(runId))).not.toContain('abc-123');
    expect(JSON.stringify(r.execution.runs.steps(runId, { limit: 50 }))).not.toContain('abc-123');
  });

  it('a case that starts before any variable exists is seeded with none', async () => {
    const r = await rig();
    const caller = r.caller();
    r.http.strictVariables = true;
    r.http.onRequest = () => ({ status: 500 });
    const runId = await r.startRun(caller);
    const { testCase } = await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, caller);
    await r.tools.request(
      runId,
      {
        description: 'x',
        spec: { method: 'GET', url: '/api/x' },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await r.tools.endCase(runId, {}, caller);
    await r.tools.verify(
      runId,
      { caseId: testCase.id, attempts: 1, allowSideEffects: false },
      caller,
    );
    expect(r.http.seeds).toEqual([undefined, undefined]);
  });

  it('rerun replays the case that extracted the variable as setup', async () => {
    const r = await rig();
    const caller = r.caller();
    const source = await chained(r, caller);
    await r.tools.finish(source.runId, { summary: '' }, caller);
    const requests = r.http.requests.length;
    const started = await r.execution.runs.rerun(source.runId, {
      scope: 'failed',
      allowSideEffects: false,
    });
    const detail = await done(r, started.id);
    // Not `error` ("Bilinmeyen değişken") and not `blocked`: the failure is measured again.
    expect(detail.cases.map((c) => [c.title, c.result])).toEqual([['Ben', 'failed']]);
    expect(r.http.requests.slice(requests).map((q) => q.spec.url)).toEqual([
      '/api/login',
      '/api/me',
    ]);
    expect(r.execution.runs.steps(started.id, { limit: 20 }).items).toHaveLength(1);
  });
});

describe('16 · a mistaken failure can be retracted, with a reason', () => {
  const REASON = 'Beklenen toplam 2 yanlıştı: test verisinde 7 ilan var, varsayım dayanaksızdı.';

  it('the agent withdraws its own wrong test: failed → inconclusive, records stay', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    const caseId = await failedUiCase(r, runId, caller);
    await r.tools.verify(runId, { caseId, attempts: 2, allowSideEffects: false }, caller);
    await r.tools.reportDefect(runId, caseId, DEFECT, caller);
    const before = {
      assertions: r.execution.runs.assertions(runId, { limit: 50 }).items,
      evidence: r.execution.runs.evidence(runId, {}),
    };
    expect(r.execution.runs.detail(runId).cases[0]?.defect).not.toBeNull();

    // Refused: too short, another conversation, an unknown case.
    for (const attempt of [
      r.tools.retractCase(runId, caseId, 'yanlıştı', caller),
      r.tools.retractCase(runId, caseId, REASON, r.caller({ conversationId: conversation(r.app) })),
      r.tools.retractCase(runId, caseId, REASON, r.caller()),
      r.tools.retractCase(runId, randomUUID(), REASON, caller),
    ])
      expect((await refusal(attempt)).code).toBe('invalid_state');
    expect(r.execution.runs.detail(runId).cases[0]?.result).toBe('failed');

    const events = r.events.length;
    const { testCase, run } = await r.tools.retractCase(runId, caseId, `  ${REASON}  `, caller);
    expect(testCase).toMatchObject({
      state: 'finished',
      result: 'inconclusive',
      resultReason: `Geri çekildi: ${REASON}`,
      verification: {
        classification: 'test_error',
        attempts: 2,
        failures: 2,
        reproducibility: 'consistent',
      },
      defect: null,
      counts: { failed: 1 },
    });
    expect(run.counts).toMatchObject({ total: 1, failed: 0, inconclusive: 1 });
    expect(r.execution.runs.assertions(runId, { limit: 50 }).items).toEqual(before.assertions);
    expect(r.execution.runs.evidence(runId, {})).toEqual(before.evidence);
    expect(ofType(r.events.slice(events), 'run.case.updated').at(-1)?.payload).toMatchObject({
      caseId,
      result: 'inconclusive',
    });

    // Once only; and neither a defect nor another verification can follow.
    expect((await refusal(r.tools.retractCase(runId, caseId, REASON, caller))).code).toBe(
      'invalid_state',
    );
    expect((await refusal(r.tools.reportDefect(runId, caseId, DEFECT, caller))).code).toBe(
      'invalid_state',
    );
    await expect(
      r.tools.verify(runId, { caseId, attempts: 1, allowSideEffects: false }, caller),
    ).rejects.toMatchObject({ code: 'invalid_state' });

    const finished = await r.tools.finish(runId, { summary: '' }, caller);
    expect(finished.run.result).toBe('inconclusive');
  });

  it('never touches a passed, an open or an unverifiable case; an unverified failure gets its own record', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const passed = await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    expect((await r.tools.endCase(runId, {}, caller)).testCase.result).toBe('passed');
    expect(
      (await refusal(r.tools.retractCase(runId, passed.testCase.id, REASON, caller))).code,
    ).toBe('invalid_state');
    const open = await r.tools.beginCase(runId, CASE, caller);
    expect((await refusal(r.tools.retractCase(runId, open.testCase.id, REASON, caller))).code).toBe(
      'invalid_state',
    );
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'gerek yok' }, caller);
    expect(r.execution.runs.detail(runId).cases.map((c) => c.result)).toEqual([
      'passed',
      'skipped',
    ]);

    // Retracted before any test.verify: the verification says that nothing was replayed.
    const caseId = await failedUiCase(r, runId, caller);
    const { testCase } = await r.tools.retractCase(runId, caseId, REASON, caller);
    expect(testCase.verification).toMatchObject({
      classification: 'test_error',
      attempts: 0,
      failures: 0,
      reproducibility: 'not_verified',
    });
  });

  it('the user retracts through the API, after the run ended too; the run result is derived again', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    const caseId = await failedUiCase(r, runId, caller);
    await r.tools.beginCase(runId, CASE, caller);
    r.browser.onAssert = () => ({});
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    const finished = await r.tools.finish(runId, { summary: '' }, caller);
    expect(finished.run).toMatchObject({ state: 'completed', result: 'failed' });
    const url = `/api/test-runs/${runId}/cases/${caseId}/retract`;

    expect((await post(r.app, url, { reason: 'kısa' })).statusCode).toBe(400);
    expect((await post(r.app, url, {})).statusCode).toBe(400);
    expect((await post(r.app, url, { reason: REASON, result: 'passed' })).statusCode).toBe(400);
    expect(
      (await post(r.app, `/api/test-runs/${runId}/cases/nope/retract`, { reason: REASON }))
        .statusCode,
    ).toBe(404);
    expect(
      (await post(r.app, `/api/test-runs/nope/cases/${caseId}/retract`, { reason: REASON }))
        .statusCode,
    ).toBe(404);
    const passedId = finished.cases[1]!.id;
    expect(
      (await post(r.app, `/api/test-runs/${runId}/cases/${passedId}/retract`, { reason: REASON }))
        .statusCode,
    ).toBe(409);
    expect(r.execution.runs.get(runId).result).toBe('failed');

    const res = await post(r.app, url, { reason: REASON });
    expect(res.statusCode, res.body).toBe(200);
    const body = RetractCaseResponse.parse(res.json());
    expect(body.case).toMatchObject({
      id: caseId,
      result: 'inconclusive',
      resultReason: `Geri çekildi: ${REASON}`,
      verification: { classification: 'test_error' },
    });
    // failed + passed became inconclusive + passed.
    expect(body.run).toMatchObject({
      state: 'completed',
      result: 'inconclusive',
      counts: { failed: 0, inconclusive: 1, passed: 1 },
    });
    expect(r.execution.runs.assertions(runId, { status: 'failed', limit: 10 }).items).toHaveLength(
      1,
    );
    expect((await post(r.app, url, { reason: REASON })).statusCode).toBe(409);
  });
});

describe('17 · an approval that registers nothing is never reported as an approval', () => {
  const STUDIO = 'http://127.0.0.1:8901';
  const environmentItem = (baseUrl: string, wantsWrites = false) => ({
    id: 'q1',
    text: 'Bu ortam test edilsin mi?',
    options: [],
    multiple: false,
    kind: 'environment',
    environment: { baseUrl, wantsWrites },
  });
  const forbiddenRig = () =>
    rig({
      environment: false,
      config: { port: 8901 },
      execution: {
        lookup: (host) => Promise.resolve(host === 'studio.internal' ? ['127.0.0.1'] : []),
      },
    });

  it('tells, before anybody is asked, whether an address can be an environment at all', async () => {
    const r = await forbiddenRig();
    for (const url of [
      STUDIO,
      'http://localhost:8915/x',
      'http://studio.internal:8905',
      'file:///etc',
    ])
      expect((await refusal(r.tools.checkEnvironment(url))).code, url).toBe(
        'environment_forbidden',
      );
    // Unknown but possible: this is what an approval question is for.
    await expect(r.tools.checkEnvironment('http://new.test/login')).resolves.toBeUndefined();
    await expect(r.tools.checkEnvironment('http://127.0.0.1:8890')).resolves.toBeUndefined();
  });

  it('the engine refuses the whole answer: nothing registered, no secret taken, earlier approvals undone', async () => {
    const r = await forbiddenRig();
    const conversationId = conversation(r.app);
    const questionId = question(r.app, conversationId);
    await expect(
      r.tools.resumeAfterInput(questionId, [
        { id: 'a', kind: 'environment', value: 'allow', baseUrl: 'http://new.test' },
        { id: 'b', kind: 'environment', value: 'allow_read_only', baseUrl: STUDIO },
        { id: 'c', kind: 'secret', value: 'bos-yere-verilen', secretName: 'PAROLA' },
      ]),
    ).rejects.toMatchObject({ code: 'environment_forbidden', statusCode: 409 });
    expect(r.execution.environments.list()).toEqual([]);
    // The secret was not parked either.
    await r.execution.environments.approve('http://new.test', false);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller, 'http://new.test');
    const err = await refusal(
      r.tools.act(
        runId,
        { action: 'fill', target: button('x'), value: '{{secret:PAROLA}}' },
        caller,
      ),
    );
    expect(err.code).toBe('secret_unknown');
  });

  it('the receipt says what the approval really did', async () => {
    const r = await rig({ environment: false });
    await r.execution.environments.create({
      name: 'Canlı',
      baseUrl: 'https://shop.example',
      extraOrigins: [],
      kind: 'production',
      allowWrites: false,
    });
    const receipt = await r.tools.resumeAfterInput(randomUUID(), [
      { id: 'a', kind: 'environment', value: 'allow', baseUrl: 'https://shop.example/x' },
      { id: 'b', kind: 'environment', value: 'allow', baseUrl: 'http://new.test' },
      { id: 'c', kind: 'environment', value: 'deny', baseUrl: 'http://other.test' },
    ]);
    expect(receipt?.approvals).toEqual([
      { id: 'a', baseUrl: 'https://shop.example', allowWrites: false },
      { id: 'b', baseUrl: 'http://new.test', allowWrites: true },
    ]);
  });

  it('the answer route: 409 environment_forbidden, no chat message, the question stays open', async () => {
    const r = await forbiddenRig();
    const conversationId = conversation(r.app);
    const questionId = question(r.app, conversationId, [environmentItem(STUDIO)]);
    const { runtime } = r.app.studio.agents;
    const sent: string[] = [];
    runtime.useConversations({
      send: (_id: string, input: { text: string }) => {
        sent.push(input.text);
        return Promise.reject(new Error('gönderim bu testte yok'));
      },
    } as unknown as Parameters<typeof runtime.useConversations>[0]);

    for (const value of ['allow_read_only', 'allow']) {
      const res = await post(r.app, `/api/questions/${questionId}/answer`, {
        answers: [{ id: 'q1', value }],
      });
      const error = expectApiError(res, 409, 'environment_forbidden');
      expect(error.message).toMatch(/test ortamı olamaz.*onay kaydedilmedi/);
    }
    expect(sent).toEqual([]); // the chat never hears "Ortam onaylandı"
    expect(runtime.question(questionId).status).toBe('open');
    expect(r.execution.environments.list()).toEqual([]);

    // The open question can still be answered honestly.
    await post(r.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'deny' }],
    });
    expect(sent).toEqual([`Ortam onaylanmadı: ${STUDIO}`]);
  });

  it('the chat text is written from the result: a production environment is approved read-only whatever was asked', async () => {
    const r = await rig({ environment: false });
    await r.execution.environments.create({
      name: 'Canlı',
      baseUrl: 'https://shop.example',
      extraOrigins: [],
      kind: 'production',
      allowWrites: false,
    });
    const conversationId = conversation(r.app);
    const { runtime } = r.app.studio.agents;
    const sent: string[] = [];
    runtime.useConversations({
      send: (_id: string, input: { text: string }) => {
        sent.push(input.text);
        return Promise.reject(new Error('gönderim bu testte yok'));
      },
    } as unknown as Parameters<typeof runtime.useConversations>[0]);
    const answer = async (baseUrl: string, value: string) =>
      post(
        r.app,
        `/api/questions/${question(r.app, conversationId, [environmentItem(baseUrl, true)])}/answer`,
        {
          answers: [{ id: 'q1', value }],
        },
      );
    await answer('https://shop.example', 'allow');
    await answer('http://new.test', 'allow');
    await answer('http://read.test', 'allow_read_only');
    expect(sent).toEqual([
      'Ortam onaylandı: https://shop.example (yalnız okuma)',
      'Ortam onaylandı: http://new.test (veri değiştirmeye izin var)',
      'Ortam onaylandı: http://read.test (yalnız okuma)',
    ]);
  });
  it('"read-only" on an address that is already a writable environment changes nothing, and the chat text says writes stay on', async () => {
    const r = await rig({ environment: false });
    const existing = await r.execution.environments.create({
      name: 'Deneme',
      baseUrl: 'http://writable.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
    });
    const conversationId = conversation(r.app);
    const { runtime } = r.app.studio.agents;
    const sent: string[] = [];
    runtime.useConversations({
      send: (_id: string, input: { text: string }) => {
        sent.push(input.text);
        return Promise.reject(new Error('gönderim bu testte yok'));
      },
    } as unknown as Parameters<typeof runtime.useConversations>[0]);
    await post(
      r.app,
      `/api/questions/${question(r.app, conversationId, [environmentItem('http://writable.test/login')])}/answer`,
      { answers: [{ id: 'q1', value: 'allow_read_only' }] },
    );
    expect(sent).toEqual([
      'Ortam onaylandı: http://writable.test/login (veri değiştirmeye izin var)',
    ]);
    const after = r.execution.environments.list();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: existing.id, allowWrites: true, kind: 'test' });
  });
});

describe('18 · a replay knows the OpenAPI document that was loaded before the case', () => {
  const PROBLEM = '/price: must be number';
  const schemaCheck = (r: Rig, runId: string, caller: RunCaller, url = '/api/listings/1') =>
    r.tools.request(
      runId,
      {
        description: 'İlan şemaya uyar',
        spec: { method: 'GET', url },
        assertions: [{ type: 'openapi' }],
      },
      caller,
    );

  /**
   * 1 "Giriş": opens the page, loads the OpenAPI document (passes).
   * 2 "Şema": a response that breaks the schema (fails).
   * 3 "Panel": goes on in the page case 1 opened (passes).
   */
  async function sourceRun(r: Rig, caller: RunCaller) {
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, { ...CASE, title: 'Giriş' }, caller);
    await r.tools.open(runId, '/login', caller);
    await r.tools.loadOpenApi(runId, { url: '/openapi.json' }, caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);

    r.http.schemaProblem = PROBLEM;
    const schema = await r.tools.beginCase(runId, { ...CASE, title: 'Şema', kind: 'api' }, caller);
    await schemaCheck(r, runId, caller);
    await r.tools.endCase(runId, {}, caller);

    await r.tools.beginCase(runId, { ...CASE, title: 'Panel' }, caller);
    await r.tools.act(runId, { action: 'click', target: button('Panel') }, caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    const results = r.execution.runs.detail(runId).cases.map((c) => [c.title, c.result]);
    expect(results).toEqual([
      ['Giriş', 'passed'],
      ['Şema', 'failed'],
      ['Panel', 'passed'],
    ]);
    return { runId, schemaCaseId: schema.testCase.id };
  }
  const failedActuals = (r: Rig, runId: string) =>
    r.execution.runs
      .assertions(runId, { status: 'failed', limit: 20 })
      .items.map((a) => [a.type, a.actual]);

  it('test.verify: a schema violation is a reproduced defect, not a technical break', async () => {
    const r = await rig();
    const caller = r.caller();
    const { runId, schemaCaseId } = await sourceRun(r, caller);
    const loads = r.http.loads.length;
    const { verification, testCase } = await r.tools.verify(
      runId,
      { caseId: schemaCaseId, attempts: 3, allowSideEffects: false },
      caller,
    );
    expect(verification).toMatchObject({
      attempts: 3,
      failures: 3,
      reproducibility: 'consistent',
      classification: 'product_defect',
    });
    expect(testCase.result).toBe('failed');
    // Each attempt's session knew the document; nothing was fetched again.
    expect(r.http.openApiSeeds.slice(1)).toEqual([
      '/openapi.json',
      '/openapi.json',
      '/openapi.json',
    ]);
    expect(r.http.loads).toHaveLength(loads);
  });

  it('test.verify: a document loaded outside any case is known too', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.loadOpenApi(runId, { document: '{"openapi":"3.0.0"}' }, caller);
    r.http.schemaProblem = PROBLEM;
    const { testCase } = await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, caller);
    await schemaCheck(r, runId, caller);
    await r.tools.endCase(runId, {}, caller);
    const { verification } = await r.tools.verify(
      runId,
      { caseId: testCase.id, attempts: 1, allowSideEffects: false },
      caller,
    );
    expect(verification.classification).toBe('product_defect');
    expect(r.http.openApiSeeds.at(-1)).toBe('inline');
  });

  it('rerun (all and failed) gives the source results again, with the same observed failure', async () => {
    const r = await rig();
    const caller = r.caller();
    const source = await sourceRun(r, caller);
    await r.tools.finish(source.runId, { summary: '' }, caller);
    const expected = failedActuals(r, source.runId);
    expect(expected).toEqual([['api.openapi', PROBLEM]]);

    const all = await done(
      r,
      (await r.execution.runs.rerun(source.runId, { scope: 'all', allowSideEffects: false })).id,
    );
    expect(all.cases.map((c) => [c.title, c.result])).toEqual([
      ['Giriş', 'passed'],
      ['Şema', 'failed'],
      ['Panel', 'passed'],
    ]);
    expect(all.run).toMatchObject({ state: 'completed', result: 'failed' });
    expect(failedActuals(r, all.run.id)).toEqual(expected);
    // The document load is a recorded step of the case that loaded it.
    expect(r.execution.runs.steps(all.run.id, { limit: 50 }).items.map((s) => s.tool)).toContain(
      'http.openapi',
    );

    // Only the failed case: the document is loaded first, unrecorded, as setup.
    const loads = r.http.loads.length;
    const failed = await done(
      r,
      (await r.execution.runs.rerun(source.runId, { scope: 'failed', allowSideEffects: false })).id,
    );
    expect(failed.cases.map((c) => [c.title, c.result])).toEqual([['Şema', 'failed']]);
    expect(failedActuals(r, failed.run.id)).toEqual(expected);
    expect(r.http.loads.slice(loads)).toEqual([{ url: '/openapi.json' }]);
    expect(r.execution.runs.steps(failed.run.id, { limit: 50 }).items.map((s) => s.tool)).toEqual([
      'http.request',
    ]);

    // The case that depends on the login: its predecessors run as setup, it passes again.
    const panel = await done(
      r,
      (
        await r.execution.runs.rerun(source.runId, {
          scope: 'all',
          caseIds: [all.cases.length > 0 ? r.execution.runs.detail(source.runId).cases[2]!.id : ''],
          allowSideEffects: false,
        })
      ).id,
    );
    expect(panel.cases.map((c) => [c.title, c.result])).toEqual([['Panel', 'passed']]);
  });

  it('rerun: when the document cannot be loaded again the case is blocked, with the reason', async () => {
    const r = await rig();
    const caller = r.caller();
    const source = await sourceRun(r, caller);
    await r.tools.finish(source.runId, { summary: '' }, caller);
    r.http.loadFailure = 'belge alınamadı (404)';
    const failed = await done(
      r,
      (await r.execution.runs.rerun(source.runId, { scope: 'failed', allowSideEffects: false })).id,
    );
    expect(failed.cases[0]).toMatchObject({
      title: 'Şema',
      result: 'blocked',
      resultReason: expect.stringMatching(/kurulum olarak yinelenemedi.*404/) as string,
    });

    // An inline document that was too large to keep: blocked as well, never technical.
    const big = await rig();
    const bigCaller = big.caller();
    const runId = await big.startRun(bigCaller);
    await big.tools.loadOpenApi(runId, { document: 'x'.repeat(300 * 1024) }, bigCaller);
    big.http.schemaProblem = PROBLEM;
    await big.tools.beginCase(runId, { ...CASE, kind: 'api' }, bigCaller);
    await schemaCheck(big, runId, bigCaller);
    await big.tools.endCase(runId, {}, bigCaller);
    await big.tools.finish(runId, { summary: '' }, bigCaller);
    const again = await done(
      big,
      (await big.execution.runs.rerun(runId, { scope: 'all', allowSideEffects: false })).id,
    );
    expect(again.cases[0]).toMatchObject({
      result: 'blocked',
      resultReason: expect.stringMatching(/satır içi verilmiş ve kayıtta saklanmamış/) as string,
    });
  });
});

describe('19 · a run that could not start is still pointed at', () => {
  it('the refusal of an unreachable environment names the run that was recorded', async () => {
    const r = await rig();
    r.reachable.value = false;
    const err = await refusal(r.startRun());
    expect(err.code).toBe('environment_unreachable');
    const [run] = r.execution.runs.list({ limit: 5 });
    expect(run).toMatchObject({ state: 'failed', result: null });
    expect(err.details).toEqual({ baseUrl: 'http://shop.test', runId: run!.id });
  });
});

describe('20 · an agent that joins a run brings its skills to the run record', () => {
  it('a delegated expert is added to agents and skills at its first call, once', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const opener = r.caller({ conversationId });
    const runId = await r.startRun(opener);
    expect(r.execution.runs.get(runId).skills).toEqual([
      { name: 'form-validation', version: '1.0.0', revision: 1, agentId: 'ui-test-expert' },
    ]);
    const expert = r.caller({
      conversationId,
      agentRunId: opener.agentRunId,
      agentId: 'api-test-expert',
      agent: { id: 'api-test-expert', name: 'API uzmanı', version: '1.2.0' },
      skills: [
        { name: 'api-functional-testing', version: '1.0.0', revision: 3 },
        { name: 'form-validation', version: '1.0.0', revision: 1 },
      ],
    });
    await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, expert);
    await r.tools.endCase(runId, { outcome: 'skipped', reason: 'yalnız katılım' }, opener);
    await r.tools.beginCase(runId, { ...CASE, kind: 'api' }, expert); // second time: nothing added
    const run = r.execution.runs.get(runId);
    expect(run.currentAgentId).toBe('api-test-expert');
    expect(run.agents.map((a) => a.id)).toEqual(['ui-test-expert', 'api-test-expert']);
    expect(run.skills).toEqual([
      { name: 'form-validation', version: '1.0.0', revision: 1, agentId: 'ui-test-expert' },
      { name: 'api-functional-testing', version: '1.0.0', revision: 3, agentId: 'api-test-expert' },
      { name: 'form-validation', version: '1.0.0', revision: 1, agentId: 'api-test-expert' },
    ]);
  });
});
