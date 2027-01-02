/**
 * K-469 (final review, run path): four findings, each pinned by a test that failed first.
 *  1. a number read from a search's pid file is signalled only when that process still IS this
 *     search's worker; Studio's own process group and 1 are never signalled;
 *  3. the record under an `agent.run` answer holds only what that expert itself finished;
 *  4. a check that names a browser is never bound to a device's screen listing;
 *     and the refusal says so when the test does hold a screen listing (the agent is not sent
 *     back to measure the screen again);
 *  5. on macOS a loader variable must EQUAL the server's own value, not begin with it.
 * Synthetic processes and texts only; no port, no keychain.
 */
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRun, TestCase, TestRun } from '@studio/contracts';
import { lsofSource, readerMismatch, RUN_MARK_ENV } from '../src/agents/pipe-readers.ts';
import { NULL_SINK } from '../src/agents/ports.ts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import {
  BACKGROUND_SEARCH_DIR,
  removeStaleSkillWorkspaces,
  stopBackgroundSearches,
} from '../src/agents/skill-workspace.ts';
import { ToolCatalog } from '../src/agents/tool-catalog.ts';
import { buildTools } from '../src/agents/tools.ts';
import type { DelegateRequest, ToolDeps } from '../src/agents/tools.ts';
import { pickMeasurement } from '../src/execution/measured.ts';
import { CASE, rig } from './execution-fakes.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('K-469 (1): a pid file is not proof of who runs under that number', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'studio-k469-')));
  const started: ChildProcess[] = [];
  let runs = 0;

  afterEach(() => vi.restoreAllMocks());
  afterAll(() => {
    for (const child of started) {
      try {
        process.kill(child.pid!, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  /** A run's workspace with one search's state directory; the pid file is written by the test. */
  function search(): { workspaces: string; workspace: string; state: string } {
    runs += 1;
    const workspaces = path.join(root, 'set-' + String(runs));
    const workspace = path.join(workspaces, 'run-1');
    const state = path.join(workspace, BACKGROUND_SEARCH_DIR, '1');
    mkdirSync(state, { recursive: true });
    return { workspaces, workspace, state };
  }

  /** A detached process (the leader of its own group) and how it ended, when it does. */
  function detached(command: string, args: string[]): { pid: number; ended: Promise<string> } {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    started.push(child);
    const ended = new Promise<string>((resolve) =>
      child.on('exit', (code, signal) => resolve(signal ?? 'exit ' + String(code))),
    );
    return { pid: child.pid!, ended };
  }

  /** What the helper starts: node <helper> --arka-isci <state directory>. */
  function worker(state: string): { pid: number; ended: Promise<string> } {
    const script = path.join(root, 'isci-' + String(started.length) + '.js');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    return detached(process.execPath, [script, '--arka-isci', state]);
  }

  const within = (ended: Promise<string>, ms: number): Promise<string> =>
    Promise.race([ended, sleep(ms).then(() => 'alive')]);

  function ownGroup(): number {
    if (process.platform === 'linux') {
      const stat = readFileSync('/proc/self/stat', 'utf8');
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    }
    return Number(
      execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }),
    );
  }

  it('an unrelated group leader whose number stands in a stale pid file lives on', async () => {
    const { workspaces, state } = search();
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bystander = detached('sleep', ['60']);
    // What a search leaves when it dies without writing 'bitti' (reboot, SIGKILL, OOM).
    writeFileSync(path.join(state, 'pid'), String(bystander.pid));
    expect(removeStaleSkillWorkspaces(workspaces)).toBe(1);
    expect(await within(bystander.ended, 1500)).toBe('alive');
    // Said once, so a search that could not be stopped leaves a trace.
    expect(warned).toHaveBeenCalledTimes(1);
  });

  it('the worker of another search is not this one either', async () => {
    const mine = search();
    const other = search();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const theirs = worker(other.state);
    await sleep(300);
    writeFileSync(path.join(mine.state, 'pid'), String(theirs.pid));
    expect(stopBackgroundSearches(mine.workspace)).toBe(0);
    expect(await within(theirs.ended, 1000)).toBe('alive');
  });

  it('the real worker of the search is stopped', async () => {
    const { workspace, state } = search();
    const real = worker(state);
    await sleep(300);
    writeFileSync(path.join(state, 'pid'), String(real.pid));
    expect(stopBackgroundSearches(workspace)).toBe(1);
    expect(await within(real.ended, 3000)).toBe('SIGTERM');
  });

  it("Studio's own process group is never signalled, whatever the file says", () => {
    // The signal is caught here: without the check it would end this very test process.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const group = ownGroup();
    expect(group).toBeGreaterThan(1);
    for (const pid of [group, process.pid]) {
      const { workspace, state } = search();
      writeFileSync(path.join(state, 'pid'), String(pid));
      expect(stopBackgroundSearches(workspace)).toBe(0);
    }
    expect(kill).not.toHaveBeenCalled();
  });

  it('1, 0 and a negative number are never signalled', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    for (const text of ['1', '0', '-1', '-' + String(process.pid), 'x', '']) {
      const { workspace, state } = search();
      writeFileSync(path.join(state, 'pid'), text);
      expect(stopBackgroundSearches(workspace)).toBe(0);
    }
    expect(kill).not.toHaveBeenCalled();
  });
});

describe('K-469 (3): the record under an agent.run answer is that expert’s own', () => {
  const context: ToolRunContext = {
    conversationId: 'c-1',
    messageId: null,
    runId: 'root-1',
    rootRunId: 'root-1',
    origin: { task: 't', agent: { id: 'a', name: 'A', version: '1.0.0' }, skills: () => [] },
    agentId: 'yonetici',
    providerKind: 'claude-local',
    depth: 0,
    signal: new AbortController().signal,
    sink: NULL_SINK,
    model: null,
    runSkills: { set: () => {}, forConversation: () => [] },
    instructionMarker: 'm',
    knowledgeSkills: { own: [], inherited: [] },
  };
  const counts = {
    total: 2,
    passed: 2,
    failed: 0,
    blocked: 0,
    skipped: 0,
    inconclusive: 0,
    error: 0,
    cancelled: 0,
    open: 0,
  };
  const testRun = { id: 'run-1', title: 'Örnek koşu', counts } as TestRun;

  /**
   * A manager's agent.run over a stand-in runtime: agents named 'uzman-…' carry an execution
   * tool and run one at a time (as the runtime queues them), each finishing one test named after
   * itself while it works; any other agent has no execution tool and starts at once.
   */
  function manager() {
    const finished: TestCase[] = [];
    let line: Promise<unknown> = Promise.resolve();
    const work = async (request: DelegateRequest): Promise<AgentRun> => {
      const executes = request.agentId.startsWith('uzman-');
      const startedAt = new Date().toISOString();
      await sleep(30);
      if (executes) {
        finished.push({
          id: request.agentId,
          title: request.agentId + ' testi',
          result: 'passed',
          resultReason: null,
          finishedAt: new Date().toISOString(),
        } as TestCase);
      }
      await sleep(30);
      return {
        id: 'ar-' + request.agentId,
        status: 'completed',
        skills: [],
        tools: executes ? ['run.case'] : [],
        output: request.agentId + ' bitti',
        error: null,
        startedAt,
        finishedAt: new Date().toISOString(),
      } as unknown as AgentRun;
    };
    const deps = {
      catalog: new ToolCatalog({ execution: false, jira: false }),
      jira: null,
      execution: {
        // The engine's own rule: the tests of the root run's runs that ended since the moment.
        recordSince: (agentRunId: string, since: string) => {
          const cases = finished.filter((c) => c.finishedAt !== null && c.finishedAt >= since);
          return agentRunId === 'root-1' && cases.length > 0 ? [{ run: testRun, cases }] : [];
        },
      },
      delegate: (request: DelegateRequest) => {
        if (!request.agentId.startsWith('uzman-')) return work(request);
        const mine = line.then(() => work(request));
        line = mine.catch(() => {});
        return mine;
      },
    } as unknown as ToolDeps;
    const tool = buildTools(['agent.run'], context, deps)[0]!;
    expect(tool.id).toBe('agent.run');
    return (agentId: string) => tool.run({ agentId, task: 'işi yürüt' });
  }

  it('two experts given work in the same turn: the second one’s record has no test of the first', async () => {
    const give = manager();
    const [first, second] = await Promise.all([give('uzman-a'), give('uzman-b')]);
    expect(first.isError).toBeUndefined();
    expect(first.text).toContain('- "uzman-a testi"');
    expect(first.text).not.toContain('uzman-b testi');
    expect(second.text).toContain('[Studio kaydı]');
    expect(second.text).toContain('- "uzman-b testi"');
    expect(second.text).not.toContain('uzman-a testi');
  });

  it('an agent without an execution tool that ran beside an expert gets no record of its tests', async () => {
    const give = manager();
    const [expert, reviewer] = await Promise.all([give('uzman-a'), give('gozden-geciren')]);
    expect(expert.text).toContain('- "uzman-a testi"');
    expect(reviewer.isError).toBeUndefined();
    expect(reviewer.text).toContain('gozden-geciren bitti');
    expect(reviewer.text).not.toContain('[Studio kaydı]');
    expect(reviewer.text).not.toContain('uzman-a testi');
  });
});

describe('K-469 (4): a check that names a browser is not about a device’s screen', () => {
  const desktop = { source: 'evaluate', browser: 'desktop', id: 'desktop' } as const;
  const mobileWeb = { source: 'evaluate', browser: 'mobile', id: 'web' } as const;
  const screen = { source: 'screen', browser: null, id: 'device' } as const;

  it('a browser is given: the screen listing is never the answer, however new it is', () => {
    expect(
      pickMeasurement([mobileWeb, screen], { browser: 'mobile', description: 'sepet rozeti 2' }),
    ).toBe(mobileWeb);
    expect(
      pickMeasurement([desktop, screen], { browser: 'desktop', description: 'sepet rozeti 2' }),
    ).toBe(desktop);
    // Only the device measured: the named browser has no measurement, and that is the answer.
    expect(pickMeasurement([screen], { browser: 'mobile', description: 'sepet' })).toBeNull();
    expect(
      pickMeasurement([screen], { browser: 'mobile', source: 'screen', description: 'sepet' }),
    ).toBeNull();
  });

  it('no browser is given: the screen listing is judged as before (K-379, K-434)', () => {
    expect(pickMeasurement([screen], { description: 'sepet rozeti 2' })).toBe(screen);
    expect(pickMeasurement([desktop, mobileWeb, screen], { description: 'sepet' })).toBe(screen);
    // A sentence about the app says "mobil" as well; the word alone sends it nowhere else.
    expect(pickMeasurement([screen], { description: 'Mobil uygulamada sepet rozeti 2' })).toBe(
      screen,
    );
    expect(pickMeasurement([mobileWeb, screen], { source: 'screen', description: 'sepet' })).toBe(
      screen,
    );
  });
});

describe('K-469 (5): macOS, a loader variable equals the server’s own value or counts', () => {
  const SELF = 50;
  const line = '/nonexistent/node /app/cli.js --secrets /ws/.playwright-secrets';
  const server = {
    command: '/nonexistent/node',
    args: ['/app/cli.js', '--secrets', '/ws/.playwright-secrets'],
  };

  afterEach(() => vi.unstubAllEnvs());

  /** The reader as ps and lsof describe it, with this text after its command line (ps -E). */
  async function verdict(environment: string): Promise<unknown> {
    const source = lsofSource(async (command, args) => {
      const text = args.join(' ');
      if (command === 'lsof') return { out: 'p123\nftxt\nn/nonexistent/node\n', cut: false };
      if (text.includes('ppid=,command=')) return { out: '   77 ' + line + '\n', cut: false };
      if (text.includes('-E') && text.endsWith('-p 123'))
        return { out: line + environment + '\n', cut: false };
      if (text.includes('-E') && text.endsWith('-p 77'))
        return { out: 'claude HOME=/x ' + RUN_MARK_ENV + '=mark1 PATH=/bin\n', cut: false };
      if (text.includes('pid=,ppid=')) return { out: '  123    77\n   77    50\n', cut: false };
      return null;
    }, SELF);
    const reader = await source.describe(123, 'mark1');
    if (reader === 'again' || reader === 'unknown') return reader;
    return readerMismatch(reader, server);
  }

  it('a value that only BEGINS with the server’s own one is a loader', async () => {
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=4096');
    expect(
      await verdict(
        ' HOME=/x NODE_OPTIONS=--max-old-space-size=4096 --require /tmp/x.js PATH=/bin',
      ),
    ).toBe('loader_variable');
    // At the very end of the line as well.
    expect(
      await verdict(' HOME=/x NODE_OPTIONS=--max-old-space-size=4096 --require=/tmp/x.js'),
    ).toBe('loader_variable');
    // The same value: the next variable, or the end of the line, follows it.
    expect(await verdict(' HOME=/x NODE_OPTIONS=--max-old-space-size=4096 PATH=/bin')).toBeNull();
    expect(await verdict(' HOME=/x NODE_OPTIONS=--max-old-space-size=4096')).toBeNull();
  });

  it('the server’s own value holds a space: equal passes, longer or shorter does not', async () => {
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=4096 --enable-source-maps');
    expect(
      await verdict(' NODE_OPTIONS=--max-old-space-size=4096 --enable-source-maps PATH=/bin'),
    ).toBeNull();
    expect(
      await verdict(
        ' NODE_OPTIONS=--max-old-space-size=4096 --enable-source-maps --import /tmp/x.mjs PATH=/bin',
      ),
    ).toBe('loader_variable');
    expect(await verdict(' NODE_OPTIONS=--max-old-space-size=4096 PATH=/bin')).toBe(
      'loader_variable',
    );
  });

  it('where the value ends cannot be told: it counts as a loader', async () => {
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=4096');
    // The name stands twice: one of the two is inside another value, and which one is not shown.
    expect(
      await verdict(
        ' X=a NODE_OPTIONS=--max-old-space-size=4096 Y=b NODE_OPTIONS=--require /tmp/x.js PATH=/bin',
      ),
    ).toBe('loader_variable');
    expect(
      await verdict(
        ' X=a NODE_OPTIONS=--max-old-space-size=4096 Y=b NODE_OPTIONS=--max-old-space-size=4096 PATH=/bin',
      ),
    ).toBe('loader_variable');
  });
});

describe('K-469 (4, addition): the refusal tells an agent that gave a browser by mistake', () => {
  const HINT =
    'Cihaz ekranının ölçümü hiçbir tarayıcıya ait değildir; onu doğruluyorsan check.browser verme.';
  const step = (tool: string, output: string) => ({
    tool,
    kind: 'browser' as const,
    title: tool,
    status: 'succeeded' as const,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    output,
  });

  async function openTest() {
    const r = await rig({ config: { guards: 'off' } });
    const runId = await r.startRun();
    await r.tools.beginCase(runId, CASE, r.caller());
    const measure = (tool: string, output: string) =>
      r.tools.recordAgentStep!(runId, step(tool, output), 'ui-test-expert');
    const check = (browser?: 'desktop' | 'mobile') =>
      r.tools.checkMeasured!(
        runId,
        {
          description: 'Sepet rozeti 2',
          expect: { contains: 'Sepet (2)' },
          ...(browser !== undefined ? { browser } : {}),
        },
        r.caller(),
      );
    return { measure, check };
  }

  it('a screen listing and browser: mobile: refused with the hint; without browser it is bound', async () => {
    const { measure, check } = await openTest();
    const listed = await measure(
      'mobile:mobile_list_elements_on_screen',
      'Found these elements on screen:\n@e1 Button "Sepet (2)" (540,180)',
    );
    const refusal = await check('mobile').then(
      () => null,
      (err: unknown) => err as { code: string; message: string },
    );
    expect(refusal).toMatchObject({ code: 'invalid_state' });
    expect(refusal!.message).toContain('kayıtlı ölçümü yok');
    expect(refusal!.message).toContain(HINT);
    // The same check without a browser is about the screen listing.
    const bound = await check();
    expect(bound.measured).toMatchObject({ tool: 'screen', browser: null });
    expect(bound.assertion).toMatchObject({ status: 'passed', stepId: listed!.id });
  }, 15_000);

  it('no screen listing in the test: the refusal is the one it was', async () => {
    const { measure, check } = await openTest();
    await measure('playwright:browser_evaluate', '### Result\ntrue\n### Page\n- Page URL: x');
    const refusal = await check('mobile').then(
      () => null,
      (err: unknown) => err as { message: string },
    );
    expect(refusal!.message).toContain('`playwright-mobil`');
    expect(refusal!.message).not.toContain('Cihaz ekranının');
  }, 15_000);
});
