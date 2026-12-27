/**
 * FAZ 7.1 backend fixes (reviewer C-01…C-05, A-01, F-01, F-04): each with the scenario that
 * broke it.
 */
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunControlResponse } from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { ClockHolds, PausableTimer } from '../src/agents/clock-holds.ts';
import { openDatabase } from '../src/db/connection.ts';
import { EventStore } from '../src/db/events-store.ts';
import { acquireInstanceLock, InstanceLockError, LOCK_FILE_NAME } from '../src/db/instance-lock.ts';
import { EventBus } from '../src/events/bus.ts';
import type { EventLog } from '../src/events/bus.ts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import { agentChat } from './agent-helpers.ts';
import { create, getMessage, idle, post, rid } from './chat-helpers.ts';
import { button, CASE, FakeBrowser, FakeHttp, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { callTool, MemoryCredentialStore, untilAborted } from './fake-provider.ts';
import type { ScriptedProvider } from './fake-provider.ts';
import { executionAgents, RUN_BASE } from './faz5-helpers.ts';
import { onCleanup, startApp, tempDir, testConfig, waitFor } from './helpers.ts';

const SERVER_ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE_PASSWORD = 'Pazar123!';

/** A conversation row, as the routes would have written it. */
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

function question(app: FastifyInstance, conversationId: string, testRunId: string): string {
  const id = randomUUID();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, test_run_id, created_at)
       VALUES (?, ?, ?, 'ui-test-expert', ?, 'open', ?, ?)`,
    )
    .run(
      id,
      conversationId,
      randomUUID(),
      JSON.stringify([{ id: 'q1', kind: 'text', text: 'Hangi hesap?' }]),
      testRunId,
      new Date().toISOString(),
    );
  return id;
}

/** A run of a conversation that waits for the user's answer, with an open browser. */
async function waitingRun(r: Rig): Promise<{ conversationId: string; runId: string }> {
  const conversationId = conversation(r.app);
  const caller = r.caller({ conversationId });
  const runId = await r.startRun(caller);
  await r.tools.beginCase(runId, CASE, caller);
  await r.tools.open(runId, '/login', caller);
  r.tools.waitForInput(runId, question(r.app, conversationId, runId));
  expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
  return { conversationId, runId };
}

const rowCount = (app: FastifyInstance, table: string): number =>
  (app.studio.database.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number })
    .n;

/** Every file under `dir` (recursively) whose bytes contain `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (readFileSync(full).includes(needle)) found.push(full);
    }
  };
  walk(dir);
  return found;
}

/* ------------------------------------------------------------------------------------------
 * C-01 · one process per data directory; recovery never runs next to a live instance
 * ---------------------------------------------------------------------------------------- */

describe('C-01: data directory lock', () => {
  it('a second app on the same data directory refuses before touching the database', async () => {
    const r = await rig();
    const { conversationId, runId } = await waitingRun(r);
    const events = rowCount(r.app, 'events');
    const lock = path.join(r.dataDir, LOCK_FILE_NAME);
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ pid: process.pid });

    await expect(
      buildApp({
        config: testConfig(r.dataDir),
        providers: [],
        credentials: new MemoryCredentialStore(),
        environmentSecrets: new MemoryJiraSecrets(),
      }),
    ).rejects.toThrow(InstanceLockError);

    // Nothing of the first instance changed: no recovery ran, no event was written.
    expect(rowCount(r.app, 'events')).toBe(events);
    expect(r.execution.runs.get(runId)).toMatchObject({
      state: 'waiting_for_input',
      stateReason: null,
    });
    expect(r.execution.runs.stats().liveRuns).toBe(1);
    // And it keeps working: its events are numbered on, the run can be stopped.
    const stopped = await post(r.app, `/api/test-runs/${runId}/stop`);
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(RunControlResponse.parse(stopped.json()).run.state).toBe('cancelled');
    expect(rowCount(r.app, 'events')).toBeGreaterThan(events);
    expect(conversationId).toEqual(expect.any(String));
  });

  it('the real entry point exits with a clear message and leaves the running instance alone', async () => {
    const r = await rig();
    const { runId } = await waitingRun(r);
    const before = {
      events: rowCount(r.app, 'events'),
      lastSequence: r.app.studio.bus.lastSequence,
    };
    // Port 0: the port probe passes, so the lock is what stops it.
    const child = spawnSync(process.execPath, [path.join(SERVER_ROOT, 'src', 'main.ts')], {
      cwd: SERVER_ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        STUDIO_DATA_DIR: r.dataDir,
        STUDIO_PORT: '0',
        STUDIO_LOG_LEVEL: 'silent',
        STUDIO_GUARDS: 'on',
        NODE_ENV: 'production',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(1);
    expect(child.stderr).toContain(`başka bir JARQA Studio süreci (pid ${process.pid})`);
    expect(rowCount(r.app, 'events')).toBe(before.events);
    expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
    // The first instance goes on numbering its events from where it was.
    const stopped = await post(r.app, `/api/test-runs/${runId}/stop`);
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(r.app.studio.bus.lastSequence).toBeGreaterThan(before.lastSequence);
  }, 40_000);

  it('a lock left by a dead process is taken over; a live foreign pid is respected', () => {
    const dir = tempDir();
    const file = path.join(dir, LOCK_FILE_NAME);
    const dead = spawnSync(process.execPath, ['-e', '']).pid!;
    writeFileSync(file, JSON.stringify({ pid: dead, token: 'old' }));
    const taken = acquireInstanceLock(dir);
    expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBe(process.pid);
    taken.release();
    expect(existsSync(file)).toBe(false);

    // The parent process of this worker is alive and is not us.
    writeFileSync(file, JSON.stringify({ pid: process.ppid, token: 'other' }));
    expect(() => acquireInstanceLock(dir)).toThrow(InstanceLockError);
    expect(readFileSync(file, 'utf8')).toContain('other');
  });

  it('the event counter follows the log after someone else wrote to it, once', () => {
    const dataDir = tempDir();
    const db = openDatabase(dataDir);
    onCleanup(() => db.close());
    const store = new EventStore(db.sqlite);
    const conflicts: [number, number][] = [];
    const mine = new EventBus({
      store,
      onSequenceConflict: (had, found) => conflicts.push([had, found]),
    });
    const other = new EventBus({ store });
    const draft = { type: 'draft.updated', payload: { draftId: 'x', deleted: false } } as const;
    mine.publish(draft); // 1
    other.publish(draft); // other thinks 1: conflict there too
    expect(other.lastSequence).toBe(2);
    other.publish(draft); // 3
    const next = mine.publish(draft);
    expect(next.sequence).toBe(4);
    expect(conflicts).toEqual([[1, 3]]);
    // The buffer no longer covers the sequence: replay is served from the log, gapless.
    expect(mine.replayAfter(0).events.map((e) => e.sequence)).toEqual([1, 2, 3, 4]);
  });
});

/* ------------------------------------------------------------------------------------------
 * A-01 · a failed event append does not turn a committed change into a 500
 * ---------------------------------------------------------------------------------------- */

describe('A-01: event log failure after commit', () => {
  it('the bus reports it, delivers nothing and makes replay from before it a gap', () => {
    const dataDir = tempDir();
    const db = openDatabase(dataDir);
    onCleanup(() => db.close());
    const real = new EventStore(db.sqlite);
    let failing = false;
    const store: EventLog = {
      lastSequence: () => real.lastSequence(),
      readAfter: (s, l) => real.readAfter(s, l),
      append: (event) => {
        if (failing) throw new Error('disk I/O error');
        real.append(event);
      },
    };
    const lost: string[] = [];
    let losses = 0;
    const bus = new EventBus({ store, onAppendError: (_err, event) => lost.push(event.type) });
    bus.onLoss(() => (losses += 1));
    const heard: ExecutionEvent[] = [];
    bus.subscribe((event) => heard.push(event));
    const draft = { type: 'draft.updated', payload: { draftId: 'x', deleted: false } } as const;
    bus.publish(draft);
    failing = true;
    expect(() => bus.publish(draft)).not.toThrow();
    failing = false;
    bus.publish(draft);
    expect(lost).toEqual(['draft.updated']);
    expect(losses).toBe(1);
    expect(heard.map((e) => e.sequence)).toEqual([1, 2]);
    expect(bus.replayAfter(1)).toEqual({ events: [], gap: true });
    expect(bus.replayAfter(2)).toEqual({ events: [], gap: false });
  });

  it('PATCH and POST conversations answer normally when the event cannot be recorded', async () => {
    const { app, dataDir } = await startApp();
    await app.ready();
    const id = conversation(app);
    const events = app.studio.stores.events;
    const append = events.append.bind(events);
    events.append = () => {
      throw new Error('disk I/O error');
    };
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${id}`,
      payload: { title: 'Yeni ad' },
    });
    events.append = append;
    expect(res.statusCode, res.body).toBe(200);
    expect(app.studio.stores.conversations.getConversation(id)?.conversation.title).toBe('Yeni ad');
    expect(dataDir).toEqual(expect.any(String));
  });
});

/* ------------------------------------------------------------------------------------------
 * C-02 · deleting a conversation ends its waiting or paused run
 * ---------------------------------------------------------------------------------------- */

describe('C-02: deleting a conversation', () => {
  it('cancels its run that waits for an answer: slot, browser context and question go', async () => {
    const r = await rig();
    const { conversationId, runId } = await waitingRun(r);
    expect(r.browser.open).toBe(1);
    const res = await r.app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversationId}`,
    });
    expect(res.statusCode, res.body).toBe(204);
    expect(r.execution.runs.get(runId)).toMatchObject({
      state: 'cancelled',
      stateReason: 'Konuşma silindi; koşu durduruldu.',
      conversationId: null,
    });
    expect(r.execution.runs.detail(runId).questionId).toBeNull();
    expect(r.execution.runs.stats().liveRuns).toBe(0);
    expect(r.browser.open).toBe(0);
    // The slot is free: a new run starts.
    await expect(r.startRun(r.caller())).resolves.toEqual(expect.any(String));
  });

  it('cancels a paused run too', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    r.execution.runs.pause(runId);
    const res = await r.app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversationId}`,
    });
    expect(res.statusCode, res.body).toBe(204);
    expect(r.execution.runs.get(runId).state).toBe('cancelled');
    expect(r.execution.runs.stats().liveRuns).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------
 * C-03 · pausing does not use up the agent's time limit
 * ---------------------------------------------------------------------------------------- */

describe('C-03: agent time limits and a paused run', () => {
  it('PausableTimer does not count held time; ClockHolds counts holds', async () => {
    const holds = new ClockHolds();
    let fired = 0;
    const timer = new PausableTimer(120, () => (fired += 1));
    const stop = holds.watch('root', (held) => timer.follow(held));
    const a = holds.hold('root');
    const b = holds.hold('root');
    await new Promise((resolve) => setTimeout(resolve, 200));
    a();
    expect(holds.isHeld('root')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fired).toBe(0);
    b();
    await waitFor(() => fired === 1, 1000);
    stop();
    timer.clear();
  });

  it('a run paused longer than the agent limit stays paused; the limit then ends it with a truthful reason', async () => {
    const agents = executionAgents();
    agents['ui-test-expert'] = agents['ui-test-expert']!.replace(
      'max-duration-ms: 60000',
      'max-duration-ms: 10000',
    );
    const browser = new FakeBrowser();
    const built = await agentChat({
      agents,
      execution: { browser, http: new FakeHttp(), probe: () => Promise.resolve(true) },
    });
    const { app } = built;
    const provider: ScriptedProvider = built.provider;
    await app.ready();
    await app.studio.execution.environments.create({
      name: 'Mağaza',
      baseUrl: RUN_BASE,
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
    });
    const runs = app.studio.execution.runs;
    let paused: () => void = () => {};
    const pausedNow = new Promise<void>((resolve) => (paused = resolve));
    provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield* callTool(input, 'run.start', { title: 'Giriş', baseUrl: RUN_BASE });
      yield* callTool(input, 'run.case', {
        action: 'begin',
        title: 'giriş',
        kind: 'ui',
        technique: 'positive',
        expected: 'Giriş yapılır',
      });
      await pausedNow;
      // Held at the pause gate for as long as the run is paused.
      yield* callTool(input, 'browser.open', { url: `${RUN_BASE}/login` });
      // Then the agent never ends its turn: only its (remaining) time limit ends it.
      await untilAborted(input.signal);
    };
    const first = await create(app, 'başla', { agentId: 'ui-test-expert' });
    await waitFor(() => ['planning', 'running'].includes(runs.list({ limit: 1 })[0]?.state ?? ''));
    const runId = runs.list({ limit: 1 })[0]!.id;
    const pausedAt = Date.now();
    app.studio.execution.runs.pause(runId);
    paused();

    await new Promise((resolve) => setTimeout(resolve, 11_000));
    expect(app.studio.execution.runs.get(runId).state).toBe('paused');
    expect((await getMessage(app, first.conversation.id, first.assistantMessage.id)).status).toBe(
      'streaming',
    );

    app.studio.execution.runs.resume(runId);
    await waitFor(
      () =>
        app.studio.stores.conversations.getConversation(first.conversation.id)?.conversation
          .activeMessageId === null,
      15_000,
    );
    const failed = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({
      code: 'timeout',
      message: 'Ajan süre sınırını aştı (10 sn).',
    });
    // Counted without the pause: more than limit + pause of wall time went by.
    expect(Date.now() - pausedAt).toBeGreaterThan(11_000 + 5_000);
    expect(app.studio.execution.runs.get(runId)).toMatchObject({
      state: 'failed',
      stateReason: 'Ajan çalıştırması başarısız oldu: Ajan süre sınırını aştı (10 sn).',
    });
    expect(browser.calls).toContain(`open ${RUN_BASE}/login`);
  }, 40_000);

  it('the turn limit names itself, not the provider', async () => {
    const built = await agentChat({ engineTimeouts: { firstEventMs: 5000, totalMs: 300 } });
    built.provider.script = async function* (input) {
      yield { type: 'text', text: 'başladı' };
      await untilAborted(input.signal);
    };
    const first = await create(built.app, 'soru', { agentId: null });
    await idle(built.app, first.conversation.id);
    const failed = await getMessage(built.app, first.conversation.id, first.assistantMessage.id);
    expect(failed.error).toMatchObject({
      code: 'timeout',
      message: 'Yanıt süre sınırını aştı (300 ms).',
    });
  });
});

/* ------------------------------------------------------------------------------------------
 * C-04 / F-04 · browser artifacts live under the data directory; startup removes leftovers
 * ---------------------------------------------------------------------------------------- */

describe('C-04: browser artifacts and run work directories', () => {
  it('startup removes the work directory of a run a crash left live, and old browser artifacts', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    const workDir = path.join(r.dataDir, 'workspaces', 'runs', runId);
    expect(existsSync(workDir)).toBe(true);
    writeFileSync(path.join(workDir, 'trace-raw.zip'), `password=${FIXTURE_PASSWORD}`);
    const artifacts = path.join(r.dataDir, 'workspaces', 'browser', 'headless-old');
    mkdirSync(path.join(artifacts, 'resources'), { recursive: true });
    writeFileSync(path.join(artifacts, 'trace.trace'), `{"value":"${FIXTURE_PASSWORD}"}`);
    // What the next process finds after a kill: the database mid-run and the files.
    const crashed = tempDir();
    r.app.studio.database.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    cpSync(r.dataDir, crashed, { recursive: true });

    const two = await startApp({
      dataDir: crashed,
      execution: { browser: new FakeBrowser(), http: new FakeHttp() },
    });
    await two.app.ready();
    expect(two.app.studio.execution.runs.get(runId).state).toBe('error');
    expect(readdirSync(path.join(crashed, 'workspaces', 'runs'))).toEqual([]);
    expect(readdirSync(path.join(crashed, 'workspaces', 'browser'))).toEqual([]);
    expect(filesContaining(crashed, FIXTURE_PASSWORD)).toEqual([]);
  });

  it('a killed process leaves its live trace only in the data directory, and the next start removes it', async () => {
    const dataDir = tempDir();
    const artifactsRoot = path.join(dataDir, 'workspaces', 'browser');
    const workDir = path.join(dataDir, 'workspaces', 'runs', 'crash-run');
    // The child's temporary directory: Playwright must not put the trace there.
    const childTmp = mkdtempSync(path.join(tmpdir(), 'studio-crash-tmp-'));
    onCleanup(() => rmSync(childTmp, { recursive: true, force: true }));
    const child = spawn(
      process.execPath,
      [
        path.join(SERVER_ROOT, 'test', 'crash-browser-child.ts'),
        artifactsRoot,
        workDir,
        FIXTURE_PASSWORD,
      ],
      {
        cwd: SERVER_ROOT,
        env: { ...process.env, TMPDIR: childTmp },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    onCleanup(() => {
      child.kill('SIGKILL');
    });
    await waitFor(() => out.includes('READY') || child.exitCode !== null, 30_000);
    expect(out, err).toContain('READY');
    // The typed password reaches the live trace parts: under the data directory, not in TMPDIR.
    await waitFor(() => filesContaining(artifactsRoot, FIXTURE_PASSWORD).length > 0, 10_000);
    expect(
      readdirSync(childTmp).filter((name) => name.startsWith('playwright-artifacts-')),
    ).toEqual([]);
    child.kill('SIGKILL');
    await exited;
    expect(filesContaining(artifactsRoot, FIXTURE_PASSWORD).length).toBeGreaterThan(0);

    const next = await startApp({
      dataDir,
      execution: { browser: new FakeBrowser(), http: new FakeHttp() },
    });
    await next.app.ready();
    expect(readdirSync(artifactsRoot)).toEqual([]);
    expect(filesContaining(dataDir, FIXTURE_PASSWORD)).toEqual([]);
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------
 * C-05 · one rerun per request and per source
 * ---------------------------------------------------------------------------------------- */

describe('C-05: rerun idempotency', () => {
  async function finishedRun(r: Rig): Promise<string> {
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);
    // An action: a replay of it can be held (`browser.hold`).
    await r.tools.act(runId, { action: 'click', target: button('Giriş') }, caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    await r.tools.endCase(runId, {}, caller);
    await r.tools.finish(runId, { summary: 'kaynak' }, caller);
    return runId;
  }
  const reruns = (r: Rig, source: string): number =>
    (
      r.app.studio.database.sqlite
        .prepare('SELECT count(*) AS n FROM test_runs WHERE rerun_of = ?')
        .get(source) as { n: number }
    ).n;

  it('two concurrent requests with the same clientRequestId open one run', async () => {
    const r = await rig();
    const source = await finishedRun(r);
    const clientRequestId = rid();
    const [a, b] = await Promise.all([
      post(r.app, `/api/test-runs/${source}/rerun`, { clientRequestId }),
      post(r.app, `/api/test-runs/${source}/rerun`, { clientRequestId }),
    ]);
    expect(a.statusCode, a.body).toBe(202);
    expect(b.statusCode, b.body).toBe(202);
    expect(RunControlResponse.parse(a.json()).run.id).toBe(
      RunControlResponse.parse(b.json()).run.id,
    );
    expect(reruns(r, source)).toBe(1);
    // Repeated later (a network retry): still the same run.
    const again = await post(r.app, `/api/test-runs/${source}/rerun`, { clientRequestId });
    expect(RunControlResponse.parse(again.json()).run.id).toBe(
      RunControlResponse.parse(a.json()).run.id,
    );
    expect(reruns(r, source)).toBe(1);
  });

  it('without an id, a second concurrent request for the same source is refused', async () => {
    const r = await rig();
    const source = await finishedRun(r);
    r.browser.hold = { promise: new Promise<void>(() => {}), open: () => {} };
    const [a, b] = await Promise.all([
      post(r.app, `/api/test-runs/${source}/rerun`, {}),
      post(r.app, `/api/test-runs/${source}/rerun`, {}),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409]);
    expect(reruns(r, source)).toBe(1);
    // While that replay is live, another one is refused too; after it ends, it is allowed.
    const live = RunControlResponse.parse((a.statusCode === 202 ? a : b).json()).run.id;
    expect((await post(r.app, `/api/test-runs/${source}/rerun`, {})).statusCode).toBe(409);
    await r.execution.runs.stop(live);
    r.browser.hold = null;
    expect((await post(r.app, `/api/test-runs/${source}/rerun`, {})).statusCode).toBe(202);
  });
});

/* ------------------------------------------------------------------------------------------
 * F-01 · a browser that went away is reported, never silently replaced
 * ---------------------------------------------------------------------------------------- */

describe('F-01: browser crash in a run', () => {
  it('the next browser call fails with the reason, keeps the logs, then a new session starts', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    // Chromium died: the context closed without the run closing it.
    r.browser.sessions[0]!.closed = true;

    const refused = await r.tools
      .act(runId, { action: 'click', target: button('Giriş') }, caller)
      .catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ExecutionRefusal);
    expect((refused as ExecutionRefusal).code).toBe('browser_crashed');
    const steps = r.execution.runs.steps(runId, { limit: 100 }).items;
    expect(steps.at(-1)).toMatchObject({ status: 'failed' });
    expect(steps.at(-1)!.error).toContain('Tarayıcı oturumu beklenmedik biçimde kapandı');
    const kept = r.execution.runs.evidence(runId, {}).map((e) => e.type);
    expect(kept).toEqual(expect.arrayContaining(['console', 'network']));
    expect(r.browser.sessions).toHaveLength(1);

    // Told, the agent goes on: a new, empty session.
    await r.tools.open(runId, '/login', caller);
    expect(r.browser.sessions).toHaveLength(2);
    const { testCase } = await r.tools.endCase(runId, {}, caller);
    expect(testCase.result).toBe('error');
  });
});
