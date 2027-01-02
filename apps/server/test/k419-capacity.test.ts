/**
 * K-419 (#651): the container's memory decides whether one more run starts. The numbers come
 * from the cgroup files (written here into a temporary directory); the working set is
 * `memory.current` minus `inactive_file`. A start that does not fit waits and says why; with
 * nothing running a run always starts; without a memory limit only the count settings apply.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AgentRun, CapacityResponse, TestRunListResponse } from '@studio/contracts';
import { Capacity, readMemory } from '../src/capacity.ts';
import { DEFAULT_EXECUTION_CONFIG, loadConfig } from '../src/config.ts';
import { ADMIN_READ_PREFIX, adminReadUrl } from '../src/identity/ownership.ts';
import { agentChat } from './agent-helpers.ts';
import { post } from './chat-helpers.ts';
import { rig } from './execution-fakes.ts';
import { stall } from './fake-provider.ts';
import { waitFor } from './helpers.ts';

const MB = 1024 * 1024;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A cgroup v2 directory with the three files the gate reads. */
function cgroup(limitMb: number | 'max', currentMb: number, inactiveMb = 0): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k419-'));
  dirs.push(dir);
  use(dir, limitMb, currentMb, inactiveMb);
  return dir;
}
function use(dir: string, limitMb: number | 'max', currentMb: number, inactiveMb = 0): void {
  fs.writeFileSync(path.join(dir, 'memory.max'), limitMb === 'max' ? 'max\n' : `${limitMb * MB}\n`);
  fs.writeFileSync(path.join(dir, 'memory.current'), `${currentMb * MB}\n`);
  fs.writeFileSync(
    path.join(dir, 'memory.stat'),
    `anon ${(currentMb - inactiveMb) * MB}\ninactive_file ${inactiveMb * MB}\nshmem ${5 * MB}\n`,
  );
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

async function settled(promise: Promise<unknown>): Promise<boolean> {
  const mark = Symbol('pending');
  return (await Promise.race([promise.catch(() => undefined), Promise.resolve(mark)])) !== mark;
}

describe('K-419: reading the container memory', () => {
  it('the working set leaves out the page cache that can be dropped', () => {
    const dir = cgroup(8192, 3000, 1200);
    expect(readMemory(dir)).toEqual({
      limitBytes: 8192 * MB,
      currentBytes: 3000 * MB,
      inactiveFileBytes: 1200 * MB,
      shmemBytes: 5 * MB,
      workingSetBytes: 1800 * MB,
      // No `file` line in this stat: the working set stands in.
      inUseBytes: 1800 * MB,
    });
  });

  it('"in use" leaves out the cache nobody has mapped, wherever the kernel keeps it', () => {
    // 3000 MB charged: 1000 anon, 2000 file of which 100 is /dev/shm and 300 mapped code.
    // Only 400 of the cache is on the inactive list; the rest stays "active" after the runs.
    const dir = cgroup(8192, 3000);
    fs.writeFileSync(
      path.join(dir, 'memory.stat'),
      [
        `anon ${1000 * MB}`,
        `file ${2000 * MB}`,
        `shmem ${100 * MB}`,
        `file_mapped ${300 * MB}`,
        `inactive_file ${400 * MB}`,
        `active_file ${1500 * MB}`,
        '',
      ].join('\n'),
    );
    const memory = readMemory(dir)!;
    expect(memory.workingSetBytes).toBe(2600 * MB);
    // 3000 − (2000 − 100 − 300) = 1400: anon, shared memory and mapped code stay counted.
    expect(memory.inUseBytes).toBe(1400 * MB);
    // The gate decides on that: 1400 + 5500 fits under 85% of 8 GiB (6963); from the working
    // set (2600 + 5500) the same run would have been kept waiting.
    const capacity = new Capacity({
      admitPercent: 85,
      runBytes: 5500 * MB,
      agentBytes: 200 * MB,
      cgroupRoot: dir,
    });
    expect(capacity.fits('run')).toBe(true);
  });

  it('no limit is known without the files, with "max", and with the v1 "unlimited" number', () => {
    expect(readMemory(path.join(os.tmpdir(), 'k419-yok-' + randomUUID()))).toBeNull();
    expect(readMemory(cgroup('max', 500))).toBeNull();
    const v1 = fs.mkdtempSync(path.join(os.tmpdir(), 'k419-'));
    dirs.push(v1);
    fs.mkdirSync(path.join(v1, 'memory'));
    fs.writeFileSync(path.join(v1, 'memory', 'memory.limit_in_bytes'), '9223372036854771712\n');
    fs.writeFileSync(path.join(v1, 'memory', 'memory.usage_in_bytes'), `${100 * MB}\n`);
    expect(readMemory(v1)).toBeNull();
    // The same v1 files with a real limit are read.
    fs.writeFileSync(path.join(v1, 'memory', 'memory.limit_in_bytes'), `${2048 * MB}\n`);
    fs.writeFileSync(path.join(v1, 'memory', 'memory.stat'), `total_inactive_file ${40 * MB}\n`);
    expect(readMemory(v1)).toMatchObject({ limitBytes: 2048 * MB, workingSetBytes: 60 * MB });
  });
});

describe('K-419: does one more fit', () => {
  const options = { admitPercent: 85, runBytes: 700 * MB, agentBytes: 350 * MB };

  it('counts the working set, not the page cache, against 85% of the limit', () => {
    // 8 GiB, budget 6963 MB. Working set 6500: a run (700) does not fit, an agent (350) does.
    const tight = new Capacity({ ...options, cgroupRoot: cgroup(8192, 6500) });
    expect(tight.fits('run')).toBe(false);
    expect(tight.fits('agent')).toBe(true);
    // The same 6500 MB of which 2000 is droppable cache: the run fits.
    expect(new Capacity({ ...options, cgroupRoot: cgroup(8192, 6500, 2000) }).fits('run')).toBe(
      true,
    );
  });

  it('a start that was just let in is counted before its memory shows, and only for a while', () => {
    let now = 1_000_000;
    const capacity = new Capacity({
      ...options,
      cgroupRoot: cgroup(8192, 4500),
      rampMs: 60_000,
      now: () => now,
    });
    // 4500 + 700 = 5200, + 700 = 5900, + 700 = 6600, + 700 = 7300 > 6963: three fit, not four.
    for (let i = 0; i < 3; i += 1) {
      expect(capacity.fits('run')).toBe(true);
      capacity.reserve('run');
    }
    expect(capacity.fits('run')).toBe(false);
    expect(capacity.snapshot().reservedBytes).toBe(2100 * MB);
    now += 60_001;
    expect(capacity.snapshot().reservedBytes).toBe(0);
    expect(capacity.fits('run')).toBe(true);
  });

  it('asked for again for the same start, the time begins again and nothing is counted twice', () => {
    let now = 1_000_000;
    const capacity = new Capacity({
      ...options,
      cgroupRoot: cgroup(8192, 4500),
      rampMs: 60_000,
      now: () => now,
    });
    const aside = (): number => capacity.snapshot().reservedBytes / MB;
    const seat = {};
    capacity.reserve('agent', seat);
    capacity.reserve('agent');
    now += 50_000;
    capacity.reserve('agent', seat);
    expect(aside()).toBe(700);
    now += 50_000;
    expect(aside()).toBe(350);
    now += 10_001;
    expect(aside()).toBe(0);
    // Its time was over already: the same.
    capacity.reserve('agent', seat);
    expect(aside()).toBe(350);
  });

  it('without a limit, or switched off, everything fits and nothing is set aside', () => {
    const open = new Capacity({ ...options, cgroupRoot: cgroup('max', 99_999) });
    expect(open.limited()).toBe(false);
    expect(open.fits('run')).toBe(true);
    open.reserve('run');
    expect(open.snapshot()).toMatchObject({ memory: null, budgetBytes: null, reservedBytes: 0 });
    const off = new Capacity({ ...options, admitPercent: 0, cgroupRoot: cgroup(1000, 990) });
    expect(off.limited()).toBe(false);
    expect(off.fits('run')).toBe(true);
  });
});

describe('K-419: a test run that does not fit waits, and says it waits for memory', () => {
  const six = (cgroupRoot: string) => ({
    config: {
      execution: { ...DEFAULT_EXECUTION_CONFIG, maxTestRuns: 6 },
      capacity: { admitPercent: 85, runBytes: 250 * MB, agentBytes: 100 * MB, cgroupRoot },
    },
  });

  it('with no run at all a run starts even when the container is already over the budget', async () => {
    const r = await rig(six(cgroup(1000, 950)));
    const first = conversation(r.app);
    await r.startRun({ conversationId: first });
    expect(r.tools.active(first)).not.toBeNull();
  });

  it('three ask at once: two fit, the third waits for memory and opens when memory frees', async () => {
    // Limit 1000 MB, budget 850, in use 300, a run 250: 300 + 250 + 250 = 800 fits, a third not.
    const dir = cgroup(1000, 300);
    const r = await rig(six(dir));
    const ids = [conversation(r.app), conversation(r.app), conversation(r.app)];
    const starts = ids.map((conversationId) => r.startRun({ conversationId }));
    await waitFor(() => ids.filter((id) => r.tools.active(id) !== null).length === 2);
    await waitFor(() => ids.some((id) => r.execution.runs.queueOf(id) !== null));
    const waitingId = ids.find((id) => r.execution.runs.queueOf(id) !== null)!;
    const waiting = starts[ids.indexOf(waitingId)]!;
    // Four of the six slots are free: it is memory that it waits for.
    expect(r.execution.runs.queueOf(waitingId)).toMatchObject({
      ahead: 0,
      running: 2,
      limit: 6,
      reason: 'memory',
    });
    expect(await settled(waiting)).toBe(false);
    const listed = await r.app.inject({ url: `/api/test-runs?conversationId=${waitingId}` });
    expect(TestRunListResponse.parse(listed.json()).queue).toMatchObject({ reason: 'memory' });

    // Memory frees without any run ending; the waiting start looks again by itself.
    use(dir, 1000, 50);
    await waiting;
    expect(r.tools.active(waitingId)).not.toBeNull();
    expect(r.execution.runs.queueOf(waitingId)).toBeNull();
  }, 20_000);

  it('a full count still says "slots"', async () => {
    const r = await rig({
      config: {
        execution: { ...DEFAULT_EXECUTION_CONFIG, maxTestRuns: 1 },
        capacity: {
          admitPercent: 85,
          runBytes: 1 * MB,
          agentBytes: 1 * MB,
          cgroupRoot: cgroup(1000, 10),
        },
      },
    });
    await r.startRun({ conversationId: conversation(r.app) });
    const second = conversation(r.app);
    void r.startRun({ conversationId: second }).catch(() => undefined);
    await waitFor(() => r.execution.runs.queueOf(second) !== null);
    expect(r.execution.runs.queueOf(second)).toMatchObject({ reason: 'slots', limit: 1 });
  });
});

describe('K-419: an agent run that does not fit waits for memory', () => {
  it('the second waits while memory is short and starts when it frees; the first always starts', async () => {
    const dir = cgroup(1000, 900);
    const { app, provider } = await agentChat({
      config: {
        maxAgentRuns: 8,
        capacity: { admitPercent: 85, runBytes: 250 * MB, agentBytes: 100 * MB, cgroupRoot: dir },
      },
    });
    provider.script = stall();
    const start = () => post(app, '/api/agents/plain-writer/runs', { input: 'x' });
    // Nothing runs: the first starts although 900 + 100 is over the budget of 850.
    expect(AgentRun.parse((await start()).json()).status).toBe('running');
    await waitFor(() => provider.running === 1);

    const second = start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(app.studio.agents.runs.listByAgent('plain-writer')).toHaveLength(1);
    use(dir, 1000, 200);
    expect((await second).statusCode).toBe(202);
    expect(app.studio.agents.runs.listByAgent('plain-writer')).toHaveLength(2);
  }, 20_000);
});

describe('K-419: the numbers can be read', () => {
  it('GET /api/system/capacity gives memory, budget, counts and nothing else', async () => {
    const r = await rig({
      config: {
        execution: { ...DEFAULT_EXECUTION_CONFIG, maxTestRuns: 6 },
        capacity: {
          admitPercent: 85,
          runBytes: 700 * MB,
          agentBytes: 350 * MB,
          cgroupRoot: cgroup(8192, 2000, 500),
        },
      },
    });
    await r.startRun({ conversationId: conversation(r.app) });
    const answer = await r.app.inject({ url: '/api/system/capacity' });
    expect(answer.statusCode).toBe(200);
    const body = CapacityResponse.parse(answer.json());
    expect(body.memory).toMatchObject({ limitBytes: 8192 * MB, workingSetBytes: 1500 * MB });
    expect(body.budgetBytes).toBe(Math.floor(8192 * MB * 0.85));
    expect(body.reservedBytes).toBe(700 * MB);
    expect(body.runs).toEqual({ live: 1, queued: 0, limit: 6 });
    expect(body.agentRuns.limit).toBeGreaterThan(0);
    // The settings the server actually read (the cluster cannot be looked into otherwise).
    expect(body.limits).toEqual({
      maxTestRuns: 6,
      maxAgentRuns: body.agentRuns.limit,
      concurrentExecutors: 2,
      liveRunsPerConversation: 2,
      askWaitChat: false,
      memoryAdmitPercent: 85,
    });
    // Process groups carry a count and bytes only.
    for (const group of Object.values(body.processes ?? {}))
      expect(Object.keys(group).sort()).toEqual(['bytes', 'count']);
    // The administrator's read key reaches it under its own door.
    expect(adminReadUrl('GET', '/api/system/capacity')).toBe(
      ADMIN_READ_PREFIX + '/system/capacity',
    );
  });

  it('without a container limit the answer says so', async () => {
    const r = await rig({
      config: {
        capacity: { admitPercent: 85, runBytes: MB, agentBytes: MB, cgroupRoot: cgroup('max', 10) },
      },
    });
    const body = CapacityResponse.parse(
      (await r.app.inject({ url: '/api/system/capacity' })).json(),
    );
    expect(body.memory).toBeNull();
    expect(body.budgetBytes).toBeNull();
  });
});

describe('K-419 / K-420: the settings', () => {
  it('memory gate: 85% by default, 0 switches it off, estimates in MB', () => {
    expect(loadConfig({}).capacity).toEqual({
      admitPercent: 85,
      runBytes: 700 * MB,
      agentBytes: 200 * MB,
    });
    const set = loadConfig({
      STUDIO_MEMORY_ADMIT_PERCENT: '0',
      STUDIO_RUN_MEMORY_MB: '900',
      STUDIO_AGENT_MEMORY_MB: '400',
    });
    expect(set.capacity).toEqual({ admitPercent: 0, runBytes: 900 * MB, agentBytes: 400 * MB });
    expect(() => loadConfig({ STUDIO_MEMORY_ADMIT_PERCENT: '101' })).toThrow(
      /STUDIO_MEMORY_ADMIT_PERCENT/,
    );
    expect(() => loadConfig({ STUDIO_RUN_MEMORY_MB: '0' })).toThrow(/STUDIO_RUN_MEMORY_MB/);
  });

  it('K-420: the count ceilings only catch a typing mistake', () => {
    const big = loadConfig({
      STUDIO_MAX_TEST_RUNS: '64',
      STUDIO_MAX_AGENT_RUNS: '128',
      STUDIO_MAX_CONCURRENT_EXECUTORS: '16',
      STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION: '16',
    });
    expect(big.execution).toMatchObject({
      maxTestRuns: 64,
      maxConcurrentExecutors: 16,
      maxLiveRunsPerConversation: 16,
    });
    expect(big.maxAgentRuns).toBe(128);
    expect(() => loadConfig({ STUDIO_MAX_TEST_RUNS: '65' })).toThrow(/STUDIO_MAX_TEST_RUNS/);
    expect(() => loadConfig({ STUDIO_MAX_AGENT_RUNS: '129' })).toThrow(/STUDIO_MAX_AGENT_RUNS/);
    expect(() => loadConfig({ STUDIO_MAX_CONCURRENT_EXECUTORS: '17' })).toThrow(
      /STUDIO_MAX_CONCURRENT_EXECUTORS/,
    );
    expect(() => loadConfig({ STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION: '17' })).toThrow(
      /STUDIO_MAX_LIVE_RUNS_PER_CONVERSATION/,
    );
  });
});
