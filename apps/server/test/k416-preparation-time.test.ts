/**
 * K-416: how long a short web test request waits for company knowledge before its run opens.
 * Measured, not guessed: the real app, the real conversation engine, context step, gateway and
 * agent runtime, a scripted provider that answers at once (so the time seen is Studio's own
 * waiting), and an in-process knowledge service that scores ONE recall at a time, like the real
 * reranker (`max_concurrent=1`).
 *
 * Scale: 10 ms here stand for 1 s there. The cluster measured 11.2 s for one bank; ten banks are
 * attached. Only the service's answer time is scaled: Studio's own limits (2 min a question) are
 * the real ones, so no bank is cut by a limit in these tests.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import { asksToRunTest } from '../src/knowledge/flow.ts';
import type { FetchLike } from '../src/knowledge/hindsight.ts';
import type { ContextRequest } from '../src/agents/context-contributors.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, agentOf, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { createDone } from './chat-helpers.ts';
import { BASE_URL, FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { callTool } from './fake-provider.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

/** One bank's answer: 11.2 s on the cluster, 10.9 s of it the reranker. */
const BANK_MS = 112;
const SCALE = 100;
const seconds = (ms: number): number => Math.round((ms * SCALE) / 100) / 10;

const DOC_BANKS = ['ext-docs-1', 'ext-docs-2', 'ext-docs-3', 'ext-docs-4', 'ext-docs-5'];
const JIRA_BANKS = ['ext-jira-1', 'ext-jira-2', 'ext-jira-3', 'ext-jira-4', 'ext-jira-5'];
/** The gateway's order: documents and Jira alternate (its header comment). */
const ORDER = DOC_BANKS.flatMap((bank, i) => [bank, JIRA_BANKS[i]!]);

/** Stands in every synthetic fact: where it is read, company knowledge arrived. */
const FACT = 'SENTETİK-BİLGİ';

/** What `run_test` sends for a short criterion (`withEnvironment` in apps/mcp). */
const REQUEST = 'Giriş sayfası açılıyor ve Favoriler bağlantısı görünüyor — Mağaza ortamında koş.';

/** A knowledge service that scores one recall at a time; the others wait in its queue. */
function serialService(perBankMs: number) {
  const hs = new FakeHindsight();
  for (const bank of [...DOC_BANKS, ...JIRA_BANKS]) {
    const id = bank.includes('jira') ? `jira/s0a1b2c3d/${bank}` : `markdown/kb/${bank}.md`;
    hs.banks.set(bank, {
      settings: {},
      docs: new Map([
        [
          id,
          {
            id,
            text: `${FACT}: Favoriler bağlantısı giriş sayfasında görünür (${bank}).`,
            context: null,
            metadata: { source_type: bank.includes('jira') ? 'jira' : 'markdown' },
            tags: [],
            timestamp: null,
          },
        ],
      ]),
    });
  }
  /** Banks in the order their recall reached the service. */
  const arrived: string[] = [];
  let waiting = 0;
  let mostWaiting = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const fetch: FetchLike = (input, init) => {
    const url = new URL(input);
    const m = /^\/v1\/default\/banks\/([^/]+)\/memories\/recall$/.exec(url.pathname);
    if (!m || init.method !== 'POST') return hs.fetch(input, init);
    arrived.push(decodeURIComponent(m[1]!));
    waiting += 1;
    mostWaiting = Math.max(mostWaiting, waiting);
    const answer = async (): Promise<Response> => {
      try {
        await new Promise((resolve) => setTimeout(resolve, perBankMs));
        return await hs.fetch(input, init);
      } finally {
        waiting -= 1;
      }
    };
    const mine = tail.then(answer, answer);
    tail = mine.catch(() => {});
    return mine;
  };
  return {
    fetch,
    arrived,
    /** The most recalls the service held at once (answering + queued). */
    mostWaiting: () => mostWaiting,
  };
}

const ORCHESTRATOR = agentMd('qa-orchestrator', {
  title: 'QA Orchestrator',
  tools: ['agent.run', 'run.start', 'run.finish', 'user.ask', 'knowledge.recall'],
  capabilities: ['orchestration'],
  tasks: ['general'],
});
const EXECUTOR = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: ['skill.read', 'run.start', 'run.case', 'run.finish', 'browser.open', 'knowledge.recall'],
  skills: ['form-validation'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
});

const done = (): RuntimeEvent => ({
  type: 'done',
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
});

interface Options {
  guards: 'off' | 'on';
  /** Stands in for the app's own `skillMode` (guards off); `false` shows the behaviour before K-416. */
  skillMode?: boolean;
  recallParallel?: number;
  perBankMs?: number;
}

async function setup(options: Options) {
  const service = serialService(options.perBankMs ?? BANK_MS);
  const libraryDir = writeLibrary(
    { 'qa-orchestrator': ORCHESTRATOR, 'ui-test-expert': EXECUTOR },
    FIXTURE_SKILLS,
  );
  const knowledge: NonNullable<Config['knowledge']> = {
    enabled: true,
    url: 'http://127.0.0.1:8928',
    timeoutMs: 2000,
    roots: [],
    bankPrefix: 'tst',
    concurrency: 1,
    maxDocsPerRun: 50,
    retainTimeoutMs: 60_000,
    profileProbe: 'off',
    gateway: {
      ...DEFAULT_KNOWLEDGE_GATEWAY,
      attachedBanks: ['ext-*'],
      ...(options.recallParallel !== undefined ? { recallParallel: options.recallParallel } : {}),
    },
  };
  const built = await agentChat({
    libraryDir,
    config: { guards: options.guards, knowledge },
    skillModePlaywright: () => null,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: service.fetch,
      profileProbe: new FakeProbe(),
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
      ...(options.skillMode !== undefined ? { skillMode: () => options.skillMode! } : {}),
    },
  });
  await built.app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: BASE_URL,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  return { ...built, service };
}

interface Timeline {
  /** ms from the request to the orchestrator's first chance to act (its provider call). */
  orchestrator: number;
  /** ms from the request to the moment the executor can call `run.start`. */
  runStart: number;
  /** Bank recalls the service had received by each of the two moments. */
  recallsAtOrchestrator: number;
  recallsAtRunStart: number;
  runOpened: boolean;
  executorSkillMode: boolean;
  /** Did the search's answer reach this agent's prompt? */
  orchestratorKnows: boolean;
  executorKnows: boolean;
  conversationId: string;
}

/**
 * The request as Claude Desktop's `run_test` makes it: a conversation with the default agent. The
 * orchestrator hands it on verbatim (K-330b) and the executor opens the run; neither thinks.
 */
async function prepare(built: Awaited<ReturnType<typeof setup>>): Promise<Timeline> {
  const { app, provider, service } = built;
  const line: Partial<Timeline> = {};
  let t0 = 0;
  provider.script = async function* (input: TurnInput): AsyncGenerator<RuntimeEvent> {
    yield { type: 'session', sessionId: null, mode: 'new' };
    if (agentOf(input) === 'qa-orchestrator') {
      line.orchestrator = performance.now() - t0;
      line.recallsAtOrchestrator = service.arrived.length;
      line.orchestratorKnows = input.profile?.systemPrompt.includes(FACT) ?? false;
      yield* callTool(input, 'agent.run', { agentId: 'ui-test-expert', task: REQUEST });
    } else {
      line.executorSkillMode = input.profile?.skillMode !== undefined;
      line.executorKnows = input.profile?.systemPrompt.includes(FACT) ?? false;
      line.runStart = performance.now() - t0;
      line.recallsAtRunStart = service.arrived.length;
      const started = yield* callTool(input, 'run.start', { title: 'Giriş', baseUrl: BASE_URL });
      line.runOpened = started !== null && started.isError !== true;
      yield* callTool(input, 'run.finish', {});
    }
    yield done();
  };
  t0 = performance.now();
  const accepted = await createDone(app, REQUEST, { agentId: 'qa-orchestrator' });
  line.conversationId = accepted.conversation.id;
  return line as Timeline;
}

/** The measured numbers, for whoever reads the run's output (not an assertion). */
const say = (text: string): void => void process.stdout.write(`${text}\n`);

const report = (name: string, line: Timeline): void =>
  say(
    `[k416] ${name}: orkestratör ${Math.round(line.orchestrator)} ms (≈${seconds(line.orchestrator)} sn), run.start ${Math.round(line.runStart)} ms (≈${seconds(line.runStart)} sn), banka araması ${line.recallsAtRunStart}`,
  );

describe('K-416: the knowledge searches before a run opens (measured)', () => {
  it('before K-416 (skill mode, default agent): ONE search, ten banks one after another, before the orchestrator can act', async () => {
    const built = await setup({ guards: 'off', skillMode: false });
    const line = await prepare(built);
    report('bugün, skill kipi', line);

    // The context step of the orchestrator's turn: every bank, in the gateway's order, one at a
    // time. It is over before the orchestrator's first chance to act.
    expect(built.service.arrived).toEqual(ORDER);
    expect(built.service.mostWaiting()).toBe(1);
    expect(line.recallsAtOrchestrator).toBe(10);
    expect(line.orchestrator).toBeGreaterThanOrEqual(10 * BANK_MS - 20);
    // The executor works in skill mode: no knowledge step of its own (K-330b), so nothing more
    // is asked until it searches itself.
    expect(line.executorSkillMode).toBe(true);
    expect(line.recallsAtRunStart).toBe(10);
    // The answer reached the orchestrator's prompt only; the executor that tests never saw it.
    expect(line.orchestratorKnows).toBe(true);
    expect(line.executorKnows).toBe(false);
    expect(line.runOpened).toBe(true);
    expect(line.runStart).toBeGreaterThanOrEqual(10 * BANK_MS - 20);
    expect(line.runStart).toBeLessThan(10 * BANK_MS + 1500);
  });

  it('guards on: the orchestrator and then the executor ask; the same question is not asked twice', async () => {
    const built = await setup({ guards: 'on' });
    const line = await prepare(built);
    report('korumalar açık, aynı görev metni', line);

    // The task went on verbatim, so the executor's own knowledge step asks the same question:
    // every bank is served from the gateway's cache, nothing reaches the service again.
    expect(line.executorSkillMode).toBe(false);
    expect(line.executorKnows).toBe(true);
    expect(line.recallsAtOrchestrator).toBe(10);
    expect(line.recallsAtRunStart).toBe(10);
    expect(built.service.arrived).toEqual(ORDER);
    expect(line.runStart).toBeLessThan(10 * BANK_MS + 1500);
  });

  it('a search the agent asks for itself costs the same again, unless it is the same question', async () => {
    const built = await setup({ guards: 'on' });
    const { app, provider, service } = built;
    const marks: number[] = [];
    let t0 = 0;
    provider.script = async function* (input: TurnInput): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      marks.push(performance.now() - t0, service.arrived.length);
      // The same words as the request: served from the cache.
      yield* callTool(input, 'knowledge.recall', { query: REQUEST });
      marks.push(performance.now() - t0, service.arrived.length);
      // The agent's own words: a new question, every bank again.
      yield* callTool(input, 'knowledge.recall', { query: 'Favoriler bağlantısı kuralı' });
      marks.push(performance.now() - t0, service.arrived.length);
      yield done();
    };
    t0 = performance.now();
    await createDone(app, REQUEST, { agentId: 'qa-orchestrator' });
    const [atTurn, n0, atSame, n1, atOwn, n2] = marks as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    say(
      `[k416] ajanın kendi araması: bağlam ${Math.round(atTurn)} ms, aynı soru +${Math.round(atSame - atTurn)} ms, yeni soru +${Math.round(atOwn - atSame)} ms (≈${seconds(atOwn - atSame)} sn)`,
    );
    expect([n0, n1, n2]).toEqual([10, 10, 20]);
    expect(atSame - atTurn).toBeLessThan(BANK_MS);
    expect(atOwn - atSame).toBeGreaterThanOrEqual(10 * BANK_MS - 20);
    // K-367: the banks that answered longest ago go first; all answered together, so the order
    // is the same.
    expect(service.arrived.slice(10)).toEqual(ORDER);
    expect(service.mostWaiting()).toBe(1);
  });

  it('banks asked at once gain nothing: the service still scores one at a time', async () => {
    const built = await setup({ guards: 'off', skillMode: false, recallParallel: 8 });
    const line = await prepare(built);
    report('8 banka aynı anda', line);

    expect(built.service.mostWaiting()).toBe(8);
    expect(line.recallsAtOrchestrator).toBe(10);
    // Every bank's answer waits for the ones before it in the service's own queue.
    expect(line.orchestrator).toBeGreaterThanOrEqual(10 * BANK_MS - 20);
  });
});

describe('K-416: a request to run a test is left to the executor in skill mode', () => {
  it('the run opens without the orchestrator having searched; the executor still can', async () => {
    const built = await setup({ guards: 'off', skillMode: true });
    const line = await prepare(built);
    report('değişiklikle, skill kipi', line);

    expect(built.service.arrived).toEqual([]);
    expect(line.recallsAtOrchestrator).toBe(0);
    // What the executor is given is what it was given before: nothing of that search.
    expect(line.executorKnows).toBe(false);
    expect(line.executorSkillMode).toBe(true);
    expect(line.runOpened).toBe(true);
    // Not one bank's time was waited before the run could open.
    expect(line.runStart).toBeLessThan(5 * BANK_MS);

    // The step says what it did: understood, and no knowledge fetched for this turn.
    const stages = built.app.studio
      .knowledge!.gateway.store.latestActivity(line.conversationId)
      .map((a) => `${a.stage}:${a.status}:${a.code ?? ''}`);
    expect(stages).toContain('knowledge_requirement:skipped:not_needed');
    expect(stages.some((s) => s.startsWith('permission_filtering'))).toBe(false);
  });

  it('the orchestrator keeps its own search, with every bank and the whole time limit', async () => {
    const built = await setup({ guards: 'off', skillMode: true, perBankMs: 5 });
    const { app, provider, service } = built;
    let text = '';
    provider.script = async function* (input: TurnInput): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const result = yield* callTool(input, 'knowledge.recall', { query: 'Favoriler bağlantısı' });
      text = result?.text ?? '';
      yield done();
    };
    await createDone(app, REQUEST, { agentId: 'qa-orchestrator' });
    expect(service.arrived).toEqual(ORDER);
    expect(text).toContain('Bilgi durumu: ok');
    expect(text).toContain(FACT);
  });

  const request = (over: Partial<ContextRequest>): ContextRequest => ({
    runId: crypto.randomUUID(),
    agentId: 'qa-orchestrator',
    conversationId: null,
    taskType: 'general',
    task: REQUEST,
    depth: 0,
    providerKind: 'claude-local',
    externalModel: true,
    skills: [],
    tools: ['agent.run', 'knowledge.recall'],
    ...over,
  });

  it('everything else is asked as before', async () => {
    const built = await setup({ guards: 'off', skillMode: true, perBankMs: 1 });
    const flow = built.app.studio.knowledge!.flow;
    const gateway = built.app.studio.knowledge!.gateway;
    const asked = async (over: Partial<ContextRequest>): Promise<number> => {
      gateway.clearCache();
      const before = built.service.arrived.length;
      await flow.contribute(request(over), new AbortController().signal);
      return built.service.arrived.length - before;
    };
    // The case itself.
    expect(await asked({})).toBe(0);
    expect(await asked({ task: 'DEMO-7 işini oku ve Mağaza ortamında test et.' })).toBe(0);
    // A design or an analysis is the orchestrator's own work.
    expect(await asked({ task: 'Favoriler için test senaryoları yaz ve test et.' })).toBe(10);
    expect(await asked({ task: 'Favoriler sayfasının iş kuralları nelerdir?' })).toBe(10);
    expect(await asked({ taskType: 'requirement_analysis' })).toBe(10);
    // An agent that does not hand work on, and a run that was given its work.
    expect(await asked({ tools: ['knowledge.recall'] })).toBe(10);
    expect(await asked({ depth: 1 })).toBe(10);
  });

  it('with guards on (or the mode not given) nothing changes', async () => {
    for (const skillMode of [false, undefined]) {
      const built = await setup({
        guards: 'on',
        perBankMs: 1,
        ...(skillMode !== undefined ? { skillMode } : {}),
      });
      await built.app.studio.knowledge!.flow.contribute(request({}), new AbortController().signal);
      expect(built.service.arrived).toHaveLength(10);
    }
  });

  it('asksToRunTest: the words of a request to run, not of a design', () => {
    expect(asksToRunTest(REQUEST, 'ui_test')).toBe(true);
    expect(asksToRunTest('DEMO-7 işini oku ve test ortamında test et.', 'general')).toBe(true);
    expect(asksToRunTest('GİRİŞ SAYFASINI TEST EDİN', 'ui_test')).toBe(true);
    expect(asksToRunTest('Giriş testini ÇALIŞTIR', 'general')).toBe(true);
    expect(asksToRunTest('Sepet akışının testini yap', 'general')).toBe(true);
    // "koşul" is not "koş".
    expect(asksToRunTest('Giriş koşulları nelerdir?', 'general')).toBe(false);
    expect(asksToRunTest('Giriş sayfası için senaryo öner', 'general')).toBe(false);
    expect(asksToRunTest(REQUEST, 'test_scenario_generation')).toBe(false);
    expect(asksToRunTest(REQUEST, 'requirement_analysis')).toBe(false);
  });
});
