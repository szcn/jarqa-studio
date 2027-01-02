import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentQuestion, StudioTool } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { EXECUTION_TOOLS } from '../src/agents/tool-catalog.ts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import type { ToolResult, TurnInput } from '../src/providers/types.ts';
import {
  agentChat,
  agentMd,
  agentOf,
  ALL_WORKING_TOOLS,
  FAZ8_PENDING_TOOLS,
  FAZ8_UNWIRED_TOOLS,
  byAgent,
  fixtureAgents,
  resultsOf,
  runOf,
} from './agent-helpers.ts';
import type { AgentChat } from './agent-helpers.ts';
import { FakeRunTools } from './agent-run-fake.ts';
import {
  create,
  createDone,
  expectApiError,
  getMessage,
  idle,
  ofType,
  post,
  rid,
  sendDone,
  textOf,
} from './chat-helpers.ts';
import type { AgentStep } from './fake-provider.ts';
import { captureLogger, waitFor } from './helpers.ts';

const BASE = 'http://127.0.0.1:8930';
const UI_TOOLS = [
  'run.start',
  'run.case',
  'run.finish',
  'browser.open',
  'browser.observe',
  'browser.act',
  'browser.assert',
  'browser.screenshot',
  'browser.close',
  'test.compare',
  'test.verify',
  'test.judgement',
  'user.ask',
  'http.request',
  'http.openapi',
];

function executionAgents(): Record<string, string> {
  return {
    ...fixtureAgents(),
    'qa-orchestrator': agentMd('qa-orchestrator', {
      title: 'QA Orchestrator',
      tools: [...ALL_WORKING_TOOLS, 'run.start', 'run.finish'],
      capabilities: ['orchestration'],
      tasks: ['general'],
    }),
    // One agent with every execution tool, so each tool can be exercised from one turn.
    'ui-test-expert': agentMd('ui-test-expert', {
      title: 'UI Test Expert',
      tools: UI_TOOLS,
      skills: ['form-validation'],
      capabilities: ['ui_testing'],
      tasks: ['ui_test'],
      version: '2.1.0',
    }),
    'api-test-expert': agentMd('api-test-expert', {
      title: 'API Test Expert',
      tools: ['run.case', 'http.request', 'http.openapi', 'test.verify'],
      capabilities: ['api_testing'],
      tasks: ['api_test'],
    }),
  };
}

interface Built extends AgentChat {
  fake: FakeRunTools;
}

async function setup(options: { engine?: boolean } & Parameters<typeof agentChat>[0] = {}) {
  const { engine = true, ...rest } = options;
  const built = await agentChat({ agents: executionAgents(), ...rest });
  const fake = new FakeRunTools();
  // The app wires the real engine; these tests replace it with the fake (or with none).
  built.app.studio.agents.useExecution(engine ? fake : null);
  return { ...built, fake } satisfies Built;
}

/** One turn of `agentId` that plays `steps`; returns the results per tool, in call order. */
async function turn(built: Built, steps: AgentStep[], agentId = 'ui-test-expert') {
  const before = built.provider.toolResults.length;
  built.provider.script = byAgent(built.provider, { [agentId]: steps });
  const accepted = await createDone(built.app, 'Giriş akışını sına', { agentId });
  const message = await getMessage(
    built.app,
    accepted.conversation.id,
    accepted.assistantMessage.id,
  );
  const results = built.provider.toolResults.slice(before);
  const of = (tool: string): ToolResult[] =>
    results.flatMap((entry) => (entry.tool === tool && entry.result ? [entry.result] : []));
  return { conversationId: accepted.conversation.id, message, results, of };
}

const START: AgentStep = { tool: 'run.start', args: { title: 'Giriş', baseUrl: BASE } };
const BEGIN: AgentStep = {
  tool: 'run.case',
  args: {
    action: 'begin',
    title: 'geçerli giriş',
    kind: 'ui',
    technique: 'positive',
    requirement: 'R1: geçerli kullanıcı ilanlara yönlenir',
    expected: 'Kullanıcı /listings sayfasına yönlenir',
  },
};
const END: AgentStep = { tool: 'run.case', args: { action: 'end' } };
const button = { locator: { role: 'button', name: 'Giriş yap' } };
const ASSERT_URL: AgentStep = {
  tool: 'browser.assert',
  args: {
    description: 'ilanlara yönlendi',
    assertion: { type: 'url', expected: '/listings', match: 'contains' },
  },
};

describe('execution tools: offered only when listed and an engine is wired', () => {
  it('without an engine they are unavailable, withheld from the run and denied', async () => {
    const built = await setup({ engine: false });
    const { app, provider } = built;
    const list = (await app.inject({ method: 'GET', url: '/api/agents' })).json() as {
      items: Array<{ id: string; unavailableTools: string[] }>;
      tools: Array<{ id: string; available: boolean }>;
    };
    // The knowledge tools are off too: their module is not enabled here (FAZ 7.4).
    expect(list.tools.filter((tool) => !tool.available).map((tool) => tool.id)).toEqual([
      ...EXECUTION_TOOLS,
      'knowledge.recall',
      'knowledge.source',
      ...FAZ8_PENDING_TOOLS,
      ...FAZ8_UNWIRED_TOOLS,
      // K-333: off without an acquisition definition.
      'account.acquire',
      // Mobile builds: off without a definition file.
      'app.acquire',
      // K-390: off without the device bridge.
      'device.use',
    ]);
    expect(list.items.find((agent) => agent.id === 'ui-test-expert')!.unavailableTools).toEqual(
      UI_TOOLS.filter((tool) => tool !== 'user.ask'),
    );

    const { message, results } = await turn(built, [START, { text: 'yapamadım' }]);
    expect(results).toEqual([{ tool: 'run.start', result: null }]);
    const run = runOf(app, message.agentRunId!);
    expect(run.tools).toEqual(['user.ask']);
    expect(run.toolCalls).toEqual([
      expect.objectContaining({ tool: 'run.start', status: 'denied' }),
    ]);
    const prompt = provider.calls[0]!.profile!.systemPrompt;
    expect(prompt).not.toContain('# Yürütme protokolü');
    expect(prompt).toContain('`run.start`: Koşu başlat (yürütme motoru bağlı değil)');
    expect(built.fake.calls).toEqual([]);
  });

  it('with an engine an agent gets exactly the execution tools its definition lists', async () => {
    const built = await setup();
    const { app, provider } = built;
    const list = (await app.inject({ method: 'GET', url: '/api/agents' })).json() as {
      items: Array<{ id: string; unavailableTools: string[] }>;
      tools: Array<{ id: string; available: boolean; mutating: boolean }>;
    };
    const pending: readonly string[] = [...FAZ8_PENDING_TOOLS, ...FAZ8_UNWIRED_TOOLS];
    expect(
      list.tools.every(
        (tool) =>
          tool.available ||
          tool.id.startsWith('knowledge.') ||
          pending.includes(tool.id) ||
          tool.id === 'account.acquire' ||
          tool.id === 'app.acquire' ||
          tool.id === 'device.use',
      ),
    ).toBe(true);
    expect(list.tools.filter((tool) => tool.mutating).map((tool) => tool.id)).toEqual([
      'skill.save',
      'agent.save',
      'conversation.handoff',
      'run.start',
      'run.case',
      'run.finish',
      'browser.act',
      'http.request',
      'test.verify',
      // Not registered yet: unknown behaviour counts as mutating (K-162), never offered.
      ...FAZ8_PENDING_TOOLS,
      // Replays recorded steps against the application under test (K-257).
      'review.reverify',
      // K-333: resets a test account's password on the test site.
      'account.acquire',
      // Installs a mobile test build on an emulator.
      'app.acquire',
      // K-390: changes the device a bridged mobile run drives.
      'device.use',
    ]);
    expect(list.items.every((agent) => agent.unavailableTools.length === 0)).toBe(true);

    const { message, results } = await turn(
      built,
      [{ tool: 'browser.open', args: { url: '/login' } }, START],
      'api-test-expert',
    );
    // Not in its definition: denied, never run.
    expect(results.map((entry) => entry.result)).toEqual([null, null]);
    expect(runOf(app, message.agentRunId!).tools).toEqual([
      'run.case',
      'http.request',
      'http.openapi',
      'test.verify',
    ]);
    expect(built.fake.calls).toEqual([]);
    const prompt = provider.calls[0]!.profile!.systemPrompt;
    expect(prompt).toContain('# Yürütme protokolü');
    expect(prompt).toContain('koşuyu sen açamazsın');

    // An agent without execution tools gets no protocol even with the engine wired.
    await turn(built, [{ text: 'yazı' }], 'plain-writer');
    expect(provider.calls.at(-1)!.profile!.systemPrompt).not.toContain('# Yürütme protokolü');
  });

  it("every tool's input shape converts to JSON Schema (the provider drops a tool that does not)", async () => {
    const built = await setup();
    await turn(built, [{ text: 'x' }]);
    const tools = built.provider.calls[0]!.profile!.tools;
    expect(tools.map((tool) => tool.id).sort()).toEqual([...UI_TOOLS].sort());
    for (const tool of tools) {
      const schema = z.toJSONSchema(z.object(tool.input)) as { type?: string };
      expect(schema.type, tool.id).toBe('object');
      expect(StudioTool.safeParse(tool.id).success).toBe(true);
      expect(tool.description.length, tool.id).toBeGreaterThan(40);
    }
  });
});

describe('a run from start to finish', () => {
  it('reports what the engine did and the SERVER-derived results', async () => {
    const built = await setup();
    const { fake } = built;
    fake.observation = {
      ...fake.observation,
      alerts: ['Oturum süreniz doldu'],
      forms: [
        {
          label: 'E-posta',
          name: 'email',
          type: 'email',
          required: true,
          disabled: false,
          constraints: { maxlength: '120' },
          value: '',
        },
        {
          label: 'Parola',
          name: 'password',
          type: 'password',
          required: true,
          disabled: false,
          constraints: {},
          value: null,
        },
      ],
      console: [
        { level: 'error', text: 'TypeError: x is undefined', at: 'now' },
        { level: 'info', text: 'gürültü', at: 'now' },
      ],
      network: [
        {
          method: 'GET',
          url: `${BASE}/api/me`,
          status: 401,
          outcome: 'http_error',
          resourceType: 'fetch',
          durationMs: 3,
          at: 'now',
        },
        {
          method: 'GET',
          url: `${BASE}/app.js`,
          status: 200,
          outcome: 'ok',
          resourceType: 'script',
          durationMs: 3,
          at: 'now',
        },
      ],
    };
    const { message, of, conversationId } = await turn(built, [
      START,
      BEGIN,
      { tool: 'browser.open', args: { url: '/login' } },
      { tool: 'browser.observe', args: {} },
      {
        tool: 'browser.act',
        args: {
          action: { action: 'fill', target: { locator: { label: 'E-posta' } }, value: 'a@b.test' },
        },
      },
      // The flat form of the union is accepted too.
      { tool: 'browser.act', args: { action: 'click', target: button } },
      ASSERT_URL,
      { tool: 'browser.screenshot', args: { title: 'ilanlar' } },
      END,
      { tool: 'browser.close', args: {} },
      { tool: 'run.finish', args: { summary: 'Giriş akışı sınandı.' } },
      { text: 'bitti' },
    ]);
    const all = Object.fromEntries(
      [
        'run.start',
        'browser.open',
        'browser.observe',
        'browser.assert',
        'browser.screenshot',
        'browser.close',
        'run.finish',
      ].map((tool) => [tool, of(tool)[0]!]),
    );
    for (const [tool, result] of Object.entries(all))
      expect(result.isError, `${tool}: ${result.text}`).toBeUndefined();

    const run = [...fake.runs.values()][0]!;
    expect(all['run.start']!.text).toContain(`Koşu açıldı: ${run.id}`);
    expect(all['run.start']!.text).toContain(`Pazar (yerel) (${BASE})`);
    expect(all['run.start']!.text).toContain('yazma izni YOK (yalnız okuma)');
    expect(all['run.start']!.text).toContain('400 adım, 30 dk');
    expect(message.parts).toContainEqual({ type: 'test_run', testRunId: run.id });

    // What the run records about its origin: the task, the agent, the skills really given.
    const start = fake.called('start')[0]!;
    expect(start.input).toMatchObject({
      title: 'Giriş',
      task: 'Giriş akışını sına',
      baseUrl: BASE,
      agent: { id: 'ui-test-expert', name: 'UI Test Expert', version: '2.1.0' },
      skills: [{ name: 'form-validation', revision: 1 }],
    });
    expect(start.caller).toMatchObject({
      conversationId,
      agentId: 'ui-test-expert',
      agentRunId: message.agentRunId,
      messageId: message.id,
    });

    const begin = of('run.case')[0]!;
    expect(begin.text).toContain('Test açıldı: case-1 · #1 "geçerli giriş" (ui, positive)');
    expect(begin.text).toContain('Dayanak: R1');
    expect(fake.called('beginCase')[0]!.input).toMatchObject({
      requirement: 'R1: geçerli kullanıcı ilanlara yönlenir',
      expected: 'Kullanıcı /listings sayfasına yönlenir',
    });

    expect(all['browser.open']!.text).toContain(`Adres: ${BASE}/login`);
    expect(all['browser.open']!.text).toContain('Başlık: Pazar · Giriş');

    const observed = all['browser.observe']!.text;
    expect(observed).toContain('- button "Giriş yap"');
    expect(observed).toContain('- Oturum süreniz doldu');
    expect(observed).toContain('- "E-posta" name=email · email · zorunlu · maxlength=120');
    expect(observed).toContain('- "Parola" name=password · password · zorunlu');
    expect(observed).toContain('[error] TypeError: x is undefined');
    expect(observed).not.toContain('gürültü');
    expect(observed).toContain(`GET ${BASE}/api/me → 401 (HTTP hatası)`);
    expect(observed).not.toContain('app.js');
    expect(fake.called('observe')[0]!.input).toEqual({ maxChars: 12_000 });

    const acts = of('browser.act');
    expect(acts.map((result) => result.isError)).toEqual([undefined, undefined]);
    expect(acts[0]!.text).toContain('Eylem yapıldı: fill · etiket "E-posta"');
    expect(acts[1]!.text).toContain('Eylem yapıldı: click · rol button "Giriş yap"');
    expect(fake.called('act').map((call) => call.input)).toEqual([
      { action: 'fill', target: { locator: { label: 'E-posta' } }, value: 'a@b.test' },
      { action: 'click', target: button },
    ]);

    expect(all['browser.assert']!.text).toContain(
      '- [passed] ilanlara yönlendi (ui.url; sunucu ölçtü)',
    );
    expect(all['browser.assert']!.text).toContain('kanıt: ev-step-');
    expect(all['browser.screenshot']!.text).toMatch(/kanıta kaydedildi: ev-step-\d+ · "ilanlar"/);

    const end = of('run.case')[1]!;
    expect(end.text).toContain('SUNUCUNUN TÜRETTİĞİ SONUÇ: passed (geçti)');
    expect(end.text).toContain('1 doğrulama (geçen 1, kalan 0)');
    expect(end.text).toContain('TAM OLARAK bu sonucu bildir');
    expect(fake.called('endCase')[0]!.input).toEqual({});

    const finish = all['run.finish']!.text;
    expect(finish).toContain(`Koşu kapandı: ${run.id} · durum completed`);
    expect(finish).toContain('SUNUCUNUN TÜRETTİĞİ KOŞU SONUCU: passed (geçti)');
    expect(finish).toContain('toplam 1 · geçti 1 · kaldı 0 · engellendi 0');
    expect(finish).toContain('- #1 "geçerli giriş" [case-1] → passed (geçti)');
    expect(finish).toContain('TAM OLARAK bu sonuçları ve sayıları bildir');
    expect(fake.called('finish')[0]!.input).toEqual({ summary: 'Giriş akışı sınandı.' });

    // Every step result carries the remaining budget.
    expect(acts[0]!.text).toMatch(/Kalan tavan: \d+ adım, 30 dk\./);

    // The activity log never carries a filled value.
    const summaries = runOf(built.app, message.agentRunId!).toolCalls.map((call) => call.summary);
    expect(summaries).toContain('eylem: fill · etiket "E-posta"');
    expect(summaries.join('\n')).not.toContain('a@b.test');
  });

  it('a failed deterministic assertion makes the case failed whatever the agent reports', async () => {
    const built = await setup();
    built.fake.assertionStatus = ['failed'];
    const { of } = await turn(built, [
      START,
      BEGIN,
      ASSERT_URL,
      { tool: 'run.case', args: { action: 'end', outcome: 'skipped', reason: 'vakit yok' } },
      { tool: 'run.finish', args: { summary: 'x' } },
    ]);
    const assertion = of('browser.assert')[0]!.text;
    expect(assertion).toContain('- [failed] ilanlara yönlendi');
    // The measured value and the reason may carry page text: inline target data (G-01).
    expect(assertion).toContain(
      'beklenen: "beklenen-değer" · gerçek: <target_data source="assertion" trust="untrusted">"gerçek-değer"</target_data>',
    );
    expect(assertion).toContain(
      'neden: <target_data source="assertion" trust="untrusted">Değerler eşleşmedi',
    );
    expect(assertion).toContain('beklenen değeri testi geçirmek için DEĞİŞTİRME');
    const end = of('run.case')[1]!.text;
    expect(end).toContain('SUNUCUNUN TÜRETTİĞİ SONUÇ: failed (kaldı)');
    expect(end).toContain('Bildirdiğin `skipped` uygulanmadı');
    expect(end).toContain('`test.verify` (`caseId`: case-1)');
    const finish = of('run.finish')[0]!.text;
    expect(finish).toContain('SUNUCUNUN TÜRETTİĞİ KOŞU SONUCU: failed (kaldı)');
    expect(finish).toContain('doğrulanmadı (test.verify çalıştırılmadı)');
  });

  it('a case without any deterministic assertion is inconclusive, never passed', async () => {
    const built = await setup();
    const { of } = await turn(built, [
      START,
      BEGIN,
      { tool: 'browser.open', args: { url: '/login' } },
      {
        tool: 'test.judgement',
        args: { description: 'Hata metni anlaşılır', verdict: 'acceptable', reasoning: 'Kısa.' },
      },
      END,
    ]);
    const judgement = of('test.judgement')[0]!.text;
    expect(judgement).toContain('kaynak: model değerlendirmesi');
    expect(judgement).toContain('testi "geçti" yapmaz');
    expect(of('run.case')[1]!.text).toContain('SUNUCUNUN TÜRETTİĞİ SONUÇ: inconclusive (sonuçsuz)');
    expect(of('run.case')[1]!.text).toContain('Bu test "geçti" sayılmaz');
  });
});

describe('no tool input can write a result', () => {
  it('run.case refuses passed / failed / error and result-like fields', async () => {
    const built = await setup();
    const { of } = await turn(built, [
      START,
      BEGIN,
      { tool: 'run.case', args: { action: 'end', outcome: 'passed' } },
      { tool: 'run.case', args: { action: 'end', outcome: 'failed', reason: 'bence kaldı' } },
      { tool: 'run.case', args: { action: 'end', outcome: 'error', reason: 'x' } },
      { tool: 'run.case', args: { action: 'end', result: 'passed' } },
      { tool: 'run.case', args: { action: 'end', status: 'passed' } },
      { tool: 'run.case', args: { action: 'end', outcome: 'blocked' } },
    ]);
    const ends = of('run.case').slice(1);
    expect(ends.map((result) => result.isError)).toEqual([true, true, true, true, true, true]);
    for (const refused of ends.slice(0, 5))
      expect(refused.text).toContain('Test sonucunu ajan yazamaz');
    expect(ends[5]!.text).toContain('gerekçesiz verilemez');
    expect(built.fake.called('endCase')).toEqual([]);
    expect(built.fake.cases.get('case-1')!.result).toBeNull();
  });

  it('no execution tool has an input field that carries a verdict', async () => {
    const built = await setup();
    await turn(built, [{ text: 'x' }]);
    for (const tool of built.provider.calls[0]!.profile!.tools) {
      if (!(EXECUTION_TOOLS as readonly string[]).includes(tool.id)) continue;
      const text = JSON.stringify(z.toJSONSchema(z.object(tool.input)));
      // `passed` / `failed` may appear nowhere as an accepted value.
      expect(text, tool.id).not.toMatch(/"(passed|failed)"/);
      expect(Object.keys(tool.input), tool.id).not.toContain('result');
      expect(Object.keys(tool.input), tool.id).not.toContain('status');
    }
    // A judgement cannot be "passed" either.
    const { of } = await turn(built, [
      START,
      BEGIN,
      {
        tool: 'test.judgement',
        args: { description: 'x', verdict: 'passed', reasoning: 'y' },
      },
    ]);
    expect(of('test.judgement')[0]!.isError).toBe(true);
    expect(built.fake.called('judgement')).toEqual([]);
  });
});

describe('input validation: an invalid call never reaches the engine', () => {
  const INVALID: Array<[string, Record<string, unknown>]> = [
    ['run.start', { title: 'x', baseUrl: 'not a url' }],
    ['run.start', { baseUrl: BASE }],
    ['run.case', { action: 'pause' }],
    ['run.case', { action: 'begin', title: 'x' }],
    [
      'run.case',
      { action: 'begin', title: 'x', kind: 'gui', technique: 'positive', expected: 'y' },
    ],
    ['run.finish', {}],
    ['browser.open', {}],
    ['browser.observe', { include: ['cookies'] }],
    ['browser.observe', { scope: { locator: { xpath: '//a' } } }],
    ['browser.act', { action: { action: 'teleport' } }],
    ['browser.act', { action: { action: 'click' } }],
    ['browser.act', { action: { action: 'click', target: button, extra: true } }],
    ['browser.act', { action: { action: 'wait', until: 'sleep' } }],
    ['browser.assert', { assertion: { type: 'url', expected: '/x' } }],
    ['browser.assert', { description: 'x', assertion: { type: 'looks_fine' } }],
    ['browser.screenshot', { fullPage: true }],
    ['http.request', { description: 'x', request: { method: 'FETCH', url: '/api' } }],
    ['http.request', { description: 'x', request: { method: 'GET' } }],
    [
      'http.request',
      { description: 'x', request: { method: 'GET', url: '/a' }, assertions: [{ type: 'ok' }] },
    ],
    [
      'http.request',
      {
        description: 'x',
        request: { method: 'POST', url: '/a', json: { a: 1 }, form: { a: '1' } },
      },
    ],
    ['http.openapi', {}],
    ['http.openapi', { url: '/api/openapi.json', document: '{}' }],
    [
      'test.compare',
      { description: 'x', ui: { target: button, read: 'html' }, api: { stepId: 's', path: 'a' } },
    ],
    ['test.compare', { description: 'x', ui: { target: button, read: 'text' } }],
    ['test.verify', {}],
    ['test.verify', { caseId: 'case-1', attempts: 9 }],
    ['test.verify', { caseId: 'case-1', defect: { title: 'yalnız başlık' } }],
    ['test.judgement', { description: 'x', verdict: 'acceptable' }],
  ];

  it('explains the problem and runs nothing', async () => {
    const built = await setup();
    const { results } = await turn(built, [
      START,
      BEGIN,
      ...INVALID.map(([tool, args]) => ({ tool, args })),
    ]);
    const outcomes = results.slice(2);
    expect(outcomes).toHaveLength(INVALID.length);
    outcomes.forEach((entry, index) => {
      const label = `${INVALID[index]![0]} ${JSON.stringify(INVALID[index]![1])}`;
      expect(entry.result?.isError, label).toBe(true);
      expect(entry.result!.text, label).toContain('Girdi geçersiz');
    });
    // Only the two valid calls reached the engine.
    expect(built.fake.calls.map((call) => call.method)).toEqual(['start', 'beginCase']);
  });

  it('accepts nested objects sent as JSON text', async () => {
    const built = await setup();
    const { of } = await turn(built, [
      START,
      BEGIN,
      {
        tool: 'browser.act',
        args: { action: JSON.stringify({ action: 'click', target: button }) },
      },
      {
        tool: 'http.request',
        args: {
          description: 'ilanlar',
          request: JSON.stringify({ method: 'GET', url: '/api/listings' }),
          assertions: JSON.stringify([{ type: 'status', expected: 200 }]),
        },
      },
    ]);
    expect(of('browser.act')[0]!.isError).toBeUndefined();
    expect(of('http.request')[0]!.isError).toBeUndefined();
    expect(built.fake.called('request')[0]!.input).toMatchObject({
      spec: { method: 'GET', url: '/api/listings' },
      assertions: [{ type: 'status', expected: 200 }],
    });
  });
});

describe('refusals and technical problems are explained, with what to do next', () => {
  it('without a live run every run tool says so and runs nothing', async () => {
    const built = await setup();
    const { results } = await turn(built, [
      BEGIN,
      { tool: 'browser.open', args: { url: '/login' } },
      { tool: 'browser.observe', args: {} },
      ASSERT_URL,
      { tool: 'http.request', args: { description: 'x', request: { method: 'GET', url: '/a' } } },
      { tool: 'test.verify', args: { caseId: 'case-1' } },
      { tool: 'run.finish', args: { summary: 'x' } },
    ]);
    expect(results).toHaveLength(7);
    for (const entry of results) {
      expect(entry.result?.isError, entry.tool).toBe(true);
      expect(entry.result!.text, entry.tool).toContain('Canlı koşu yok');
      expect(entry.result!.text, entry.tool).toContain('Hiçbir şey yürütülmedi');
    }
    expect(built.fake.calls).toEqual([]);
  });

  it('an unreachable environment: the run that was recorded gets its card in the conversation', async () => {
    const built = await setup();
    built.fake.refuse.set(
      'start',
      new ExecutionRefusal(
        'environment_unreachable',
        'Ortam yanıt vermiyor: http://127.0.0.1:8930',
        {
          baseUrl: BASE,
          runId: 'run-basarisiz',
        },
      ),
    );
    const { message, of } = await turn(built, [START]);
    expect(of('run.start')[0]!.isError).toBe(true);
    expect(of('run.start')[0]!.text).toContain('REDDEDİLDİ [environment_unreachable]');
    expect(message.parts.filter((part) => part.type === 'test_run')).toEqual([
      { type: 'test_run', testRunId: 'run-basarisiz' },
    ]);
  });

  it('an unknown environment: refused, no run, the agent is told to ask for approval', async () => {
    const built = await setup();
    const { of, message } = await turn(built, [
      { tool: 'run.start', args: { title: 'x', baseUrl: 'http://shop.example.test' } },
    ]);
    const refused = of('run.start')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('REDDEDİLDİ [environment_unknown]');
    expect(refused.text).toContain('http://shop.example.test kayıtlı bir ortam değil');
    expect(refused.text).toContain("`user.ask` ile `kind: 'environment'`");
    expect(refused.text).toContain('ajan kendi başına ortam ekleyemez');
    expect(built.fake.runs.size).toBe(0);
    expect(message.parts.some((part) => part.type === 'test_run')).toBe(false);
  });

  it('each refusal code comes with its own next step', async () => {
    const cases: Array<[string, string]> = [
      ['environment_unreachable', 'Hiçbir test yürütülmedi'],
      ['writes_not_allowed', "`outcome: 'blocked'`"],
      ['limit_reached', '`run.finish` ile kapat'],
      ['run_not_active', '`run.start` gerekir'],
      ['no_open_case', "`action: 'begin'`"],
      ['too_many_runs', 'Eşzamanlı koşu sınırı dolu'],
      ['secret_unknown', "`kind: 'secret'`"],
      ['invalid_state', 'aynı çağrıyı yineleme'],
      ['something_new', 'durumu kullanıcıya bildir'],
    ];
    const built = await setup();
    const steps: AgentStep[] = [START, BEGIN];
    for (const [code] of cases) {
      steps.push({ text: `[[${code}]]` });
      steps.push({ tool: 'browser.open', args: { url: '/login' } });
    }
    // Queue each refusal right before the call that meets it.
    let next = 0;
    const original = built.fake.open.bind(built.fake);
    built.fake.open = async (runId, url, caller) => {
      const [code] = cases[next]!;
      next += 1;
      built.fake.refuse.set('open', new ExecutionRefusal(code, `neden-${code}`));
      return original(runId, url, caller);
    };
    const { of } = await turn(built, steps);
    const opens = of('browser.open');
    expect(opens).toHaveLength(cases.length);
    opens.forEach((result, index) => {
      const [code, hint] = cases[index]!;
      expect(result.isError, code).toBe(true);
      expect(result.text, code).toContain(`REDDEDİLDİ [${code}]: neden-${code}`);
      expect(result.text, code).toContain('Ne yapmalı:');
      expect(result.text, code).toContain(hint);
    });
  });

  it('a read-only environment refuses a writing request and says how to proceed', async () => {
    const built = await setup();
    const { of } = await turn(built, [
      START,
      BEGIN,
      {
        tool: 'http.request',
        args: {
          description: 'ilan oluştur',
          request: { method: 'POST', url: '/api/listings', json: { title: 'x' } },
        },
      },
    ]);
    const refused = of('http.request')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('REDDEDİLDİ [writes_not_allowed]');
    expect(refused.text).toContain('`wantsWrites: true`');
  });

  it('an unexpected engine error is a technical failure, not a product defect', async () => {
    const built = await setup();
    built.fake.refuse.set('observe', new Error('Target page crashed'));
    const { of } = await turn(built, [START, BEGIN, { tool: 'browser.observe', args: {} }]);
    const failed = of('browser.observe')[0]!;
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('teknik bir hata verdi: Target page crashed');
    expect(failed.text).toContain('Bu bir ürün hatası değildir');
  });

  it('a locator problem lists the candidates and asks for a new observation', async () => {
    const built = await setup();
    built.fake.problem = {
      kind: 'ambiguous',
      message: 'rol button "Giriş" 2 öğeyle eşleşti',
      matches: 2,
      candidates: ['Giriş yap', 'Google ile giriş'],
    };
    const { of } = await turn(built, [
      START,
      BEGIN,
      {
        tool: 'browser.act',
        args: {
          action: { action: 'click', target: { locator: { role: 'button', name: 'Giriş' } } },
        },
      },
      { tool: 'browser.act', args: { action: { action: 'click', target: button } } },
    ]);
    const [problem, fine] = of('browser.act');
    expect(problem!.isError).toBe(true);
    expect(problem!.text).toContain('Eylem YAPILAMADI: birden çok öğe eşleşti (eşleşme: 2)');
    expect(problem!.text).toContain('ürün hatası değildir');
    expect(problem!.text).toContain('test sonucu etkilenmedi');
    expect(problem!.text).toContain('En yakın adaylar: "Giriş yap", "Google ile giriş"');
    expect(problem!.text).toContain('`browser.observe` ile sayfayı yeniden gözle');
    expect(problem!.text).toContain('Kalan tavan:');
    expect(fine!.isError).toBeUndefined();

    built.fake.problem = { kind: 'not_found', message: 'bulunamadı', matches: 0, candidates: [] };
    const again = await turn(built, [
      { tool: 'run.finish', args: { summary: 'x' } },
      START,
      BEGIN,
      { tool: 'browser.act', args: { action: { action: 'click', target: button } } },
    ]);
    expect(again.of('browser.act')[0]!.text).toContain('öğe bulunamadı (eşleşme: 0)');
    expect(again.of('browser.act')[0]!.text).toContain('Benzer adlı aday bulunamadı');
  });
});

describe('what a tool result carries', () => {
  it('delivers user instructions with the next result, once', async () => {
    const built = await setup();
    const original = built.fake.open.bind(built.fake);
    built.fake.open = async (runId, url, caller) => {
      built.fake.instructions = ['Önce mobil görünümü dene', 'Sepeti atla'];
      return original(runId, url, caller);
    };
    const { of } = await turn(built, [
      START,
      BEGIN,
      { tool: 'browser.open', args: { url: '/login' } },
      { tool: 'browser.observe', args: {} },
    ]);
    const delivered = of('browser.open')[0]!.text;
    // In the run's marked block (G-01): the marker is random and named in the prompt.
    const marker = /# Ajan:[\s\S]*?bu çalıştırmanın işareti: `([0-9a-f]{18})`/.exec(
      built.provider.calls[0]!.profile!.systemPrompt,
    )?.[1];
    expect(marker).toBeDefined();
    expect(delivered).toContain(
      `<studio_user_instruction marker="${marker}">\n- Önce mobil görünümü dene\n- Sepeti atla\n</studio_user_instruction>`,
    );
    expect(delivered).toContain('uygulayamıyorsan nedenini yanıtında açıkça söyle');
    expect(delivered).toContain('sunucunun türettiği sonuçları değiştirmez');
    expect(of('browser.observe')[0]!.text).not.toContain('studio_user_instruction');
  });

  it('shows the remaining budget as the engine reports it', async () => {
    const built = await setup();
    built.fake.budget = { stepsLeft: 3, msLeft: 45_000 };
    const { of } = await turn(built, [START, BEGIN, { tool: 'browser.open', args: { url: '/' } }]);
    expect(of('browser.open')[0]!.text).toContain('Kalan tavan: 2 adım, 45 sn.');
  });

  it('caps a large snapshot and says that the rest was not seen', async () => {
    const built = await setup();
    built.fake.observation = {
      ...built.fake.observation,
      snapshot: `- list:\n${'  - listitem "ilan"\n'.repeat(2000)}SON-SATIR`,
    };
    const { of } = await turn(built, [
      START,
      BEGIN,
      { tool: 'browser.observe', args: {} },
      { tool: 'browser.observe', args: { maxChars: 2000, include: ['forms'] } },
    ]);
    const [first, small] = of('browser.observe');
    expect(first!.text).not.toContain('SON-SATIR');
    expect(first!.text.length).toBeLessThan(13_500);
    expect(first!.text).toContain('anlık görüntü 12000 karakterde kesildi');
    expect(first!.text).toContain('`scope` ile daraltıp yeniden gözle');
    expect(small!.text.length).toBeLessThan(3500);
    expect(built.fake.called('observe')[1]!.input).toEqual({ maxChars: 2000 });
  });

  it('http.request: status, masked headers, capped body, step id, assertion results', async () => {
    const built = await setup();
    const { fake } = built;
    fake.exchange = {
      ...fake.exchange,
      response: {
        ...fake.exchange.response!,
        headers: { 'content-type': 'application/json', 'set-cookie': '••••••' },
        body: `{"items":[${'{"id":1},'.repeat(2000)}"SON"]}`,
        sizeBytes: 18_020,
      },
      extracted: { token: 'gizli-değer-görünmemeli' },
    };
    fake.assertionStatus = ['passed', 'failed', 'error'];
    const { of } = await turn(built, [
      START,
      BEGIN,
      {
        tool: 'http.request',
        args: {
          description: 'ilan listesi',
          request: {
            method: 'GET',
            url: '/api/listings',
            extract: [{ name: 'token', path: 'items[0].id' }],
          },
          assertions: [
            { type: 'status', expected: 200 },
            { type: 'field_equals', path: 'items[0].title', expected: { nested: [1, 'iki'] } },
            { type: 'schema', schema: { type: 'object' } },
          ],
        },
      },
    ]);
    const result = of('http.request')[0]!;
    expect(result.isError).toBeUndefined();
    const text = result.text;
    expect(text).toContain(
      `GET ${BASE}/api/listings → 200 <target_data source="http.status" trust="untrusted">OK</target_data> · 12 ms · 17.6 kB`,
    );
    expect(text).toContain('<target_data source="http.body" trust="untrusted">');
    expect(text).toContain('set-cookie: ••••••');
    expect(text).toContain('ilk 6000 karakter, tamamı ev-step-');
    expect(text).not.toContain('"SON"');
    expect(text.length).toBeLessThan(8500);
    expect(text).toMatch(/HTTP adım kimliği: step-\d+ \(`test\.compare` için `api\.stepId`\)/);
    expect(text).toContain('Çıkarılan değişkenler: {{var:token}}');
    expect(text).not.toContain('gizli-değer-görünmemeli');
    expect(text).toContain('- [passed] ilan listesi · status (api.status; sunucu ölçtü)');
    expect(text).toContain('- [failed] ilan listesi · field_equals');
    expect(text).toContain('- [error] ilan listesi · schema');
    expect(text).toContain('1 doğrulama kaldı');
    expect(text).toContain('"kaldı" demek değildir');
    // The JSON fields reach the engine as they were given.
    expect(fake.called('request')[0]!.input).toMatchObject({
      description: 'ilan listesi',
      assertions: [
        { type: 'status', expected: 200 },
        { type: 'field_equals', path: 'items[0].title', expected: { nested: [1, 'iki'] } },
        { type: 'schema', schema: { type: 'object' } },
      ],
    });
  });

  it('http.request without a response or without assertions proves nothing, and says so', async () => {
    const built = await setup();
    built.fake.exchange = {
      ...built.fake.exchange,
      response: null,
      failure: { kind: 'timeout', message: '60 sn içinde yanıt gelmedi' },
    };
    const { of } = await turn(built, [
      START,
      BEGIN,
      { tool: 'http.request', args: { description: 'x', request: { method: 'GET', url: '/a' } } },
    ]);
    const text = of('http.request')[0]!.text;
    expect(text).toContain(
      'YANIT GELMEDİ (timeout): <target_data source="http.failure" trust="untrusted">60 sn içinde yanıt gelmedi</target_data>',
    );
    expect(text).toContain('bu "kaldı" demek değildir');
    expect(text).toContain('Doğrulama verilmedi');
  });

  it('http.openapi lists the operations; test.compare reports the server comparison', async () => {
    const built = await setup();
    const { of } = await turn(built, [
      START,
      BEGIN,
      { tool: 'http.openapi', args: { url: '/api/openapi.json' } },
      {
        tool: 'test.compare',
        args: {
          description: 'ilk ilan başlığı',
          ui: { target: { locator: { role: 'heading' }, nth: 0 }, read: 'text' },
          api: { stepId: 'step-3', path: 'items[0].title' },
          match: 'equals',
        },
      },
    ]);
    const openapi = of('http.openapi')[0]!.text;
    expect(openapi).toContain('OpenAPI yüklendi: 2 işlem');
    expect(openapi).toContain('<target_data source="openapi" trust="untrusted">');
    expect(openapi).toContain('Başlık: "Pazar API" sürüm 1.0.0');
    expect(openapi).toContain('- GET /api/listings → 200 — İlanları listeler');
    expect(openapi).toContain('- POST /api/listings [kimlik gerekir] → 201, 400, 401');
    expect(built.fake.called('loadOpenApi')[0]!.input).toEqual({ url: '/api/openapi.json' });
    const compare = of('test.compare')[0]!.text;
    expect(compare).toContain('iki değeri de sunucu okudu');
    expect(compare).toContain('- [passed] ilk ilan başlığı (compare.equals; sunucu ölçtü)');
    expect(built.fake.called('compare')[0]!.input).toEqual({
      description: 'ilk ilan başlığı',
      ui: { target: { locator: { role: 'heading' }, nth: 0 }, read: 'text' },
      api: { stepId: 'step-3', path: 'items[0].title' },
      match: 'equals',
    });
  });
});

describe('test.verify', () => {
  const FAILING: AgentStep[] = [START, BEGIN, ASSERT_URL, END];
  const DEFECT = {
    title: 'Geçerli giriş ilanlara yönlendirmiyor',
    description: 'Giriş sonrası /login sayfasında kalınıyor.',
    preconditions: ['Kayıtlı kullanıcı'],
    steps: ['Giriş sayfasını aç', 'Bilgileri gir', 'Giriş yap'],
    expected: '/listings açılır',
    actual: '/login sayfasında kalır',
  };

  it('a confirmed product defect: classify first, then record the defect in a second call', async () => {
    const built = await setup();
    built.fake.assertionStatus = ['failed'];
    const { of } = await turn(built, [
      ...FAILING,
      { tool: 'test.verify', args: { caseId: 'case-1' } },
      { tool: 'test.verify', args: { caseId: 'case-1', defect: DEFECT } },
    ]);
    const [verified, reported] = of('test.verify');
    expect(verified!.isError).toBeUndefined();
    expect(verified!.text).toContain('3 deneme, 3 başarısız · tekrarlanabilirlik consistent');
    expect(verified!.text).toContain('SUNUCUNUN SINIFI: product_defect');
    expect(verified!.text).toContain('Testin sonucu şimdi: failed (kaldı)');
    expect(verified!.text).toContain('`defect` alanıyla yeniden çağır');
    expect(built.fake.called('verify')[0]!.input).toEqual({
      caseId: 'case-1',
      attempts: 3,
      allowSideEffects: false,
    });

    expect(reported!.isError).toBeUndefined();
    expect(reported!.text).toContain('Hata kaydı oluşturuldu: test case-1');
    expect(reported!.text).toContain('tekrarlanabilirlik (sunucu): consistent · kanıt: 2 adet');
    // The second call records; it does not replay again.
    expect(built.fake.called('verify')).toHaveLength(1);
    expect(built.fake.called('reportDefect')[0]!.input).toEqual({
      caseId: 'case-1',
      defect: DEFECT,
    });
    expect(built.fake.cases.get('case-1')!.defect).toMatchObject({
      title: DEFECT.title,
      reproducibility: 'consistent',
    });
  });

  it('product_defect only means "reproduced": the agent is told to re-check the expectation and how to retract', async () => {
    const built = await setup();
    built.fake.assertionStatus = ['failed'];
    const reason = 'Beklenen adres yanlıştı: gereksinim /home diyor, /listings benim varsayımımdı.';
    const { of } = await turn(built, [
      ...FAILING,
      { tool: 'test.verify', args: { caseId: 'case-1' } },
      { tool: 'run.case', args: { action: 'retract', caseId: 'case-1', reason: 'yanlış' } },
      { tool: 'run.case', args: { action: 'retract', reason } },
      { tool: 'run.case', args: { action: 'retract', caseId: 'case-1', reason } },
      { tool: 'run.case', args: { action: 'retract', caseId: 'case-1', reason } },
    ]);
    const verified = of('test.verify')[0]!;
    expect(verified.text).toContain('yalnız "başarısızlık tutarlı yinelendi" demektir');
    expect(verified.text).toContain('beklentinin dayanağını yeniden doğrula');
    expect(verified.text).toContain("`run.case` (`action: 'retract'`, `caseId`: case-1");

    const [, , short, missing, retracted, again] = of('run.case');
    for (const invalid of [short!, missing!]) {
      expect(invalid.isError).toBe(true);
      expect(invalid.text).toContain('test geri çekilmedi');
    }
    expect(retracted!.isError).toBeUndefined();
    expect(retracted!.text).toContain('Test geri çekildi: case-1');
    expect(retracted!.text).toContain(
      'SUNUCUNUN YAZDIĞI SONUÇ: inconclusive (sonuçsuz) · sınıf test_error',
    );
    expect(retracted!.text).toContain(`Gerekçe: Geri çekildi: ${reason}`);
    expect(retracted!.text).toContain('"geçti" DEĞİLDİR');
    expect(again!.isError).toBe(true); // once per case: the engine refuses the second
    expect(built.fake.called('retractCase').map((call) => call.input)).toEqual([
      { caseId: 'case-1', reason },
      { caseId: 'case-1', reason },
    ]);
    expect(built.fake.cases.get('case-1')).toMatchObject({
      result: 'inconclusive',
      verification: { classification: 'test_error', failures: 3 },
    });
  });

  it('flaky, technical and inconclusive failures are not product defects, and a defect is refused', async () => {
    for (const [classification, result, needle] of [
      ['flaky', 'inconclusive (sonuçsuz)', 'ürün hatası olarak RAPORLAMA'],
      ['technical', 'error (teknik hata)', 'ürün hatası DEĞİL'],
      ['inconclusive', 'failed (kaldı)', 'DOĞRULANMADI olarak işaretlidir'],
    ] as const) {
      const built = await setup();
      built.fake.assertionStatus = ['failed'];
      built.fake.verification = { classification, reproducibility: 'intermittent', failures: 1 };
      const { of } = await turn(built, [
        ...FAILING,
        { tool: 'test.verify', args: { caseId: 'case-1', attempts: 5, allowSideEffects: true } },
        { tool: 'test.verify', args: { caseId: 'case-1', defect: DEFECT } },
      ]);
      const [verified, reported] = of('test.verify');
      expect(verified!.text, classification).toContain(`SUNUCUNUN SINIFI: ${classification}`);
      expect(verified!.text, classification).toContain(`Testin sonucu şimdi: ${result}`);
      expect(verified!.text, classification).toContain(needle);
      expect(verified!.text, classification).not.toContain('`defect` alanıyla yeniden çağır');
      expect(built.fake.called('verify')[0]!.input).toEqual({
        caseId: 'case-1',
        attempts: 5,
        allowSideEffects: true,
      });
      expect(reported!.isError, classification).toBe(true);
      expect(reported!.text, classification).toContain('REDDEDİLDİ [invalid_state]');
      expect(built.fake.cases.get('case-1')!.defect).toBeNull();
    }
  });

  it('a test that cannot be replayed is reported as unverified, not as a defect', async () => {
    const built = await setup();
    built.fake.assertionStatus = ['failed'];
    built.fake.refuse.set(
      'verify',
      new ExecutionRefusal('not_repeatable', 'Test veri değiştiren adım içeriyor'),
    );
    const { of } = await turn(built, [
      ...FAILING,
      { tool: 'test.verify', args: { caseId: 'case-1' } },
    ]);
    const refused = of('test.verify')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('REDDEDİLDİ [not_repeatable]');
    expect(refused.text).toContain('"doğrulanmadı" olarak raporla');
    expect(refused.text).toContain('yalnız kullanıcı veri değişikliğine açıkça izin verdiyse');
  });
});

describe('one live run per conversation, shared with delegated experts', () => {
  it('run.start in a conversation with a live run returns that run and says so', async () => {
    const built = await setup();
    const { of, message } = await turn(built, [
      START,
      { tool: 'run.start', args: { title: 'İkinci', baseUrl: 'http://other.example.test' } },
    ]);
    const [first, second] = of('run.start');
    const run = [...built.fake.runs.values()][0]!;
    expect(first!.text).toContain('Koşu açıldı');
    expect(second!.isError).toBeUndefined();
    expect(second!.text).toContain(`yenisi AÇILMADI, bu koşu kullanılacak: ${run.id}`);
    expect(second!.text).toContain('DİKKAT: istediğin adres (http://other.example.test)');
    expect(built.fake.runs.size).toBe(1);
    expect(built.fake.called('start')).toHaveLength(1);
    expect(message.parts.filter((part) => part.type === 'test_run')).toHaveLength(1);
  });

  it('K-435: the expert’s answer comes with what Studio recorded meanwhile, however long it is', async () => {
    const built = await setup();
    const { app, provider, fake } = built;
    const asked: string[] = [];
    Object.assign(fake, {
      recordSince: (agentRunId: string, since: string) => {
        asked.push(agentRunId);
        expect(Number.isNaN(Date.parse(since))).toBe(false);
        const run = [...fake.runs.values()][0]!;
        const found = {
          title: 'Mobilde cümle',
          result: 'inconclusive',
          actual: 'Dokununca da açılmıyor.',
          resultReason: null,
        };
        return [{ run, cases: [found] }];
      },
    });
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        START,
        { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'Girişi yürüt' } },
        { tool: 'run.finish', args: { summary: 'Bitti.' } },
        { text: 'özet' },
      ],
      'ui-test-expert': [{ text: 'UZMAN '.repeat(20_000) }],
    });
    const accepted = await createDone(app, 'Uçtan uca sına');
    const message = await getMessage(app, accepted.conversation.id, accepted.assistantMessage.id);
    const answer = resultsOf(provider, 'agent.run')[0]!;
    expect(answer.isError).toBeUndefined();
    expect(answer.text).toContain('UZMAN UZMAN');
    expect(answer.text).toContain('karakterde kesildi');
    expect(answer.text).toContain('[Studio kaydı]');
    expect(answer.text).toContain('Görülen: Dokununca da açılmıyor.');
    expect(asked).toEqual([message.agentRunId]);
  });

  it('the orchestrator opens the run, the expert works in it, the orchestrator closes it', async () => {
    const built = await setup();
    const { app, provider, fake } = built;
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        START,
        { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'Girişi yürüt' } },
        { tool: 'agent.run', args: { agentId: 'api-test-expert', task: 'API yürüt' } },
        { tool: 'run.finish', args: { summary: 'İki uzman çalıştı.' } },
        { text: 'özet' },
      ],
      'ui-test-expert': [START, BEGIN, ASSERT_URL, END, { text: 'UI tamam' }],
      'api-test-expert': [
        {
          ...BEGIN,
          args: { ...(BEGIN as { args: object }).args, title: 'ilan listesi', kind: 'api' },
        },
        {
          tool: 'http.request',
          args: {
            description: 'liste',
            request: { method: 'GET', url: '/api/listings' },
            assertions: [{ type: 'status', expected: 200 }],
          },
        },
        END,
        { text: 'API tamam' },
      ],
    });
    const accepted = await createDone(app, 'Uçtan uca sına');
    const message = await getMessage(app, accepted.conversation.id, accepted.assistantMessage.id);
    const top = runOf(app, message.agentRunId!);

    expect(fake.runs.size).toBe(1);
    const run = [...fake.runs.values()][0]!;
    const starts = resultsOf(provider, 'run.start');
    expect(starts[0]!.text).toContain('Koşu açıldı');
    // FAZ 7.1 D-01: a delegated expert is not offered run.start (the run is the caller's):
    // its call is denied by the gate and never reaches the engine.
    expect(starts).toHaveLength(1);
    expect(provider.toolResults.filter((entry) => entry.tool === 'run.start')).toEqual([
      expect.objectContaining({ result: expect.anything() }),
      { tool: 'run.start', result: null },
    ]);
    expect(fake.called('start')).toHaveLength(1);

    // Every engine call ran in the one run, attributed to the agent that made it, and owned
    // by the top-level agent run.
    const calls = fake.calls.filter((call) => call.caller !== null);
    expect(new Set(calls.map((call) => call.runId ?? run.id))).toEqual(new Set([run.id]));
    expect(calls.map((call) => [call.method, call.caller!.agentId])).toEqual([
      ['start', 'qa-orchestrator'],
      ['beginCase', 'ui-test-expert'],
      ['assertUi', 'ui-test-expert'],
      ['endCase', 'ui-test-expert'],
      ['beginCase', 'api-test-expert'],
      ['request', 'api-test-expert'],
      ['endCase', 'api-test-expert'],
      ['finish', 'qa-orchestrator'],
    ]);
    expect(new Set(calls.map((call) => call.caller!.agentRunId))).toEqual(new Set([top.id]));
    expect(new Set(calls.map((call) => call.caller!.conversationId))).toEqual(
      new Set([accepted.conversation.id]),
    );

    const finish = resultsOf(provider, 'run.finish')[0]!.text;
    expect(finish).toContain('toplam 2 · geçti 2');
    expect(finish).toContain('- #1 "geçerli giriş" [case-1] → passed (geçti)');
    expect(finish).toContain('- #2 "ilan listesi" [case-2] → passed (geçti)');

    // The delegated experts were given the protocol of the tools they have.
    const expertPrompt = provider.calls.find((call) => agentOf(call) === 'api-test-expert')!
      .profile!.systemPrompt;
    expect(expertPrompt).toContain('# Yürütme protokolü');
    expect(expertPrompt).toContain('Bu işi sana başka bir ajan verdi');

    // Only the top-level run ends the test run; a delegated run ending does not.
    expect(fake.ended).toEqual([{ agentRunId: top.id, outcome: 'completed', reason: null }]);
    expect(message.parts.filter((part) => part.type === 'test_run')).toEqual([
      { type: 'test_run', testRunId: run.id },
    ]);
  });
});

describe('agentRunEnded: the engine hears about the end of every top-level run', () => {
  async function ended(built: Built): Promise<FakeRunTools['ended']> {
    await waitFor(() => built.fake.ended.length > 0);
    return built.fake.ended;
  }

  it('completed', async () => {
    const built = await setup();
    const { message } = await turn(built, [START, { text: 'yarım bıraktım' }]);
    expect(await ended(built)).toEqual([
      { agentRunId: message.agentRunId, outcome: 'completed', reason: null },
    ]);
  });

  it('failed, with the reason', async () => {
    const built = await setup();
    built.provider.script = async function* (input: TurnInput) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const start = input.profile!.tools.find((tool) => tool.id === 'run.start')!;
      await start.run({ title: 'x', baseUrl: BASE });
      yield { type: 'error', error: { code: 'network', message: 'ağ koptu', retryable: true } };
    };
    const accepted = await createDone(built.app, 'x', { agentId: 'ui-test-expert' });
    const message = await getMessage(
      built.app,
      accepted.conversation.id,
      accepted.assistantMessage.id,
    );
    expect(message.status).toBe('failed');
    expect(await ended(built)).toEqual([
      { agentRunId: message.agentRunId, outcome: 'failed', reason: 'ağ koptu' },
    ]);
  });

  it('#653: failed for the usage limit: the cause goes with it, for a turn and a standalone run', async () => {
    const built = await setup();
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    built.provider.script = async function* () {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'rate_limit', status: 'rejected', limitType: 'five_hour', resetsAt };
      yield {
        type: 'error',
        error: { code: 'rate_limited', message: 'Kullanım sınırı doldu.', retryable: true },
      };
    };
    const accepted = await createDone(built.app, 'x', { agentId: 'ui-test-expert' });
    const message = await getMessage(
      built.app,
      accepted.conversation.id,
      accepted.assistantMessage.id,
    );
    expect(message.error).toMatchObject({ code: 'rate_limited', usageLimit: { resetsAt } });
    expect(await ended(built)).toEqual([
      {
        agentRunId: message.agentRunId,
        outcome: 'failed',
        reason: 'Kullanım sınırı doldu.',
        cause: { usageLimit: { resetsAt } },
      },
    ]);
    expect(runOf(built.app, message.agentRunId!).error?.usageLimit).toEqual({ resetsAt });

    // A run outside a conversation reads the same events in its own loop.
    const { run } = await built.app.studio.agents.runtime.start({
      agentId: 'ui-test-expert',
      input: 'tek başına',
    });
    await waitFor(() => built.fake.ended.length > 1);
    expect(built.fake.ended[1]).toEqual({
      agentRunId: run.id,
      outcome: 'failed',
      reason: 'Kullanım sınırı doldu.',
      cause: { usageLimit: { resetsAt } },
    });
    expect(runOf(built.app, run.id).error?.usageLimit).toEqual({ resetsAt });
  });

  it('cancelled by the user', async () => {
    const built = await setup();
    built.provider.script = async function* (input: TurnInput) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'sürüyor' };
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve()));
    };
    const started = await create(built.app, 'x', { agentId: 'ui-test-expert' });
    await waitFor(() => built.provider.running === 1);
    await post(built.app, `/api/conversations/${started.conversation.id}/cancel`);
    await idle(built.app, started.conversation.id);
    expect(await ended(built)).toEqual([
      {
        agentRunId: started.assistantMessage.agentRunId,
        outcome: 'cancelled',
        reason: 'Kullanıcı durdurdu',
      },
    ]);
  });

  it('interrupted by a shutdown, and for standalone runs too', async () => {
    const built = await setup();
    built.provider.script = async function* (input: TurnInput) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve()));
    };
    const { run } = await built.app.studio.agents.runtime.start({
      agentId: 'ui-test-expert',
      input: 'tek başına',
    });
    await waitFor(() => built.provider.running === 1);
    await built.app.studio.agents.runtime.shutdown();
    expect(await ended(built)).toEqual([
      { agentRunId: run.id, outcome: 'interrupted', reason: 'Sunucu kapandı' },
    ]);
  });

  it('a failing engine does not break the end of the agent run', async () => {
    const built = await setup();
    built.fake.agentRunEnded = async () => {
      throw new Error('motor çöktü');
    };
    const { message } = await turn(built, [{ text: 'tamam' }]);
    expect(message.status).toBe('completed');
    expect(runOf(built.app, message.agentRunId!).status).toBe('completed');
  });

  it('a standalone run outside a conversation keeps its own run between calls', async () => {
    const built = await setup();
    built.provider.script = byAgent(built.provider, {
      'ui-test-expert': [
        START,
        BEGIN,
        ASSERT_URL,
        END,
        { tool: 'run.finish', args: { summary: 's' } },
      ],
    });
    const run = await built.app.studio.agents.runtime.run({
      agentId: 'ui-test-expert',
      input: 'sohbetsiz',
    });
    expect(run.status).toBe('completed');
    // `user.ask` is the only conversation-only tool of this agent.
    expect(run.tools).toEqual(UI_TOOLS.filter((tool) => tool !== 'user.ask'));
    const results = built.provider.toolResults.map((entry) => entry.result?.isError);
    expect(results).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(built.fake.called('start')[0]!.caller).toMatchObject({
      conversationId: null,
      agentRunId: run.id,
      messageId: null,
    });
  });
});

describe('user.ask: secret and environment questions', () => {
  const SECRET = 'Pazar123!-çok-gizli';

  async function workspaceQuestion(app: FastifyInstance, conversationId: string) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/workspace`,
    });
    const questions = z
      .array(AgentQuestion)
      .parse((res.json() as { questions: unknown }).questions);
    return questions.at(-1)!;
  }

  function script(built: Built): void {
    built.provider.script = byAgent(built.provider, {
      'ui-test-expert': (input) =>
        input.prompt.includes('başla')
          ? [
              START,
              {
                tool: 'user.ask',
                args: {
                  questions: [
                    {
                      text: 'Test hesabının parolası nedir?',
                      kind: 'secret',
                      secretName: 'PAROLA',
                    },
                    { text: 'Hangi kullanıcıyla girilecek?' },
                  ],
                },
              },
              { text: 'Yanıtınızı bekliyorum.' },
            ]
          : [
              BEGIN,
              {
                tool: 'browser.act',
                args: {
                  action: {
                    action: 'fill',
                    target: { locator: { label: 'Parola' } },
                    value: '{{secret:PAROLA}}',
                  },
                },
              },
              { text: 'sürdürdüm' },
            ],
    });
  }

  it('a secret answer reaches the engine vault and nothing else', async () => {
    const { logger, lines } = await captureLogger('debug');
    const built = await setup({ logger });
    const { app, provider, fake, events } = built;
    script(built);
    const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
    const conversationId = first.conversation.id;
    const run = [...fake.runs.values()][0]!;
    const question = await workspaceQuestion(app, conversationId);
    expect(question).toMatchObject({
      status: 'open',
      testRunId: run.id,
      questions: [
        { id: 'q1', kind: 'secret', secretName: 'PAROLA', options: [] },
        { id: 'q2', kind: 'text', text: 'Hangi kullanıcıyla girilecek?' },
      ],
    });
    // The run waits for the answer.
    expect(fake.waiting).toEqual([{ runId: run.id, questionId: question.id }]);
    expect(run.state).toBe('waiting_for_input');
    const asked = resultsOf(provider, 'user.ask')[0]!.text;
    expect(asked).toContain('"girdi bekliyor"');
    expect(asked).toContain('`{{secret:PAROLA}}`');
    expect(asked).toContain('DUR');

    // A plain message must not answer it: its text would be the secret.
    expectApiError(
      await post(app, `/api/conversations/${conversationId}/messages`, {
        text: SECRET,
        clientRequestId: rid(),
        questionId: question.id,
      }),
      409,
      'conflict',
    );
    expect(app.studio.agents.questions.get(question.id)!.status).toBe('open');

    const answered = await app.studio.agents.runtime.answerQuestionDirect(question.id, [
      { id: 'q1', value: SECRET },
      { id: 'q2', value: 'ayse@example.test' },
    ]);
    await idle(app, conversationId);
    expect(answered.question).toMatchObject({
      id: question.id,
      status: 'answered',
      answerMessageId: answered.userMessageId,
    });
    expect(answered.assistantMessageId).not.toBeNull();

    // The vault got the value, with the name the agent chose.
    expect(fake.resumed).toEqual([
      {
        questionId: question.id,
        answers: [
          { id: 'q1', kind: 'secret', value: SECRET, secretName: 'PAROLA' },
          { id: 'q2', kind: 'text', value: 'ayse@example.test' },
        ],
      },
    ]);
    expect(run.state).toBe('running');

    // The user message says THAT a secret was given.
    const userMessage = await getMessage(app, conversationId, answered.userMessageId!);
    expect(textOf(userMessage)).toBe(
      'Gizli girdi verildi: PAROLA\nHangi kullanıcıyla girilecek?\n→ ayse@example.test',
    );

    // The next turn went on in the same run and used the reference, never the value.
    expect(fake.called('act')[0]!.input).toMatchObject({ value: '{{secret:PAROLA}}' });
    expect(fake.called('beginCase')[0]!.runId).toBe(run.id);

    // Nowhere else: not in any message, event, provider input, run record, question or log.
    const everything = JSON.stringify([
      (await app.inject({ method: 'GET', url: `/api/conversations/${conversationId}` })).json(),
      events,
      provider.calls.map((call) => [call.prompt, call.history, call.profile?.systemPrompt]),
      provider.toolResults,
      app.studio.agents.runs.listByConversation(conversationId),
      app.studio.agents.questions.listByConversation(conversationId),
      lines,
    ]);
    expect(everything).not.toContain(SECRET);
    expect(everything).toContain('Gizli girdi verildi: PAROLA');
    const tables = app.studio.database.sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const rows = app.studio.database.sqlite.prepare(`SELECT * FROM "${name}"`).all();
      expect(JSON.stringify(rows), name).not.toContain(SECRET);
    }
    expect(ofType(events, 'question.answered')).toHaveLength(1);
  });

  it('an environment approval: asked after a refusal, registered by the engine, then the run starts', async () => {
    const built = await setup();
    const { app, provider, fake } = built;
    const url = 'http://shop.example.test';
    provider.script = byAgent(provider, {
      'ui-test-expert': (input) =>
        input.prompt.includes('başla')
          ? [
              { tool: 'run.start', args: { title: 'Mağaza', baseUrl: url } },
              {
                tool: 'user.ask',
                args: {
                  questions: [
                    {
                      text: 'Bu adresi test ortamı olarak kullanabilir miyim?',
                      kind: 'environment',
                      baseUrl: url,
                      wantsWrites: true,
                    },
                  ],
                },
              },
              { text: 'Onay bekliyorum.' },
            ]
          : [{ tool: 'run.start', args: { title: 'Mağaza', baseUrl: url } }, { text: 'başladı' }],
    });
    const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
    const conversationId = first.conversation.id;
    expect(resultsOf(provider, 'run.start')[0]!.text).toContain('[environment_unknown]');
    const question = await workspaceQuestion(app, conversationId);
    expect(question).toMatchObject({
      testRunId: null,
      questions: [{ kind: 'environment', environment: { baseUrl: url, wantsWrites: true } }],
    });
    expect(resultsOf(provider, 'user.ask')[0]!.text).toContain(
      'Ortam onayı gelmeden o adrese dokunma',
    );
    expect(fake.waiting).toEqual([]);

    await expect(
      app.studio.agents.runtime.answerQuestionDirect(question.id, [{ id: 'q1', value: 'evet' }]),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(fake.resumed).toEqual([]);

    const answered = await app.studio.agents.runtime.answerQuestionDirect(question.id, [
      { id: 'q1', value: 'allow_read_only' },
    ]);
    await idle(app, conversationId);
    expect(fake.resumed).toEqual([
      {
        questionId: question.id,
        answers: [{ id: 'q1', kind: 'environment', value: 'allow_read_only', baseUrl: url }],
      },
    ]);
    expect(textOf(await getMessage(app, conversationId, answered.userMessageId!))).toBe(
      `Ortam onaylandı: ${url} (yalnız okuma)`,
    );
    const started = resultsOf(provider, 'run.start')[1]!;
    expect(started.isError).toBeUndefined();
    expect(started.text).toContain('Koşu açıldı');
    expect(started.text).toContain('yazma izni YOK');
  });

  it('a denied environment is said plainly; "allow" grants writes', async () => {
    for (const [value, text] of [
      ['deny', 'Ortam onaylanmadı: http://shop.example.test'],
      ['allow', 'Ortam onaylandı: http://shop.example.test (veri değiştirmeye izin var)'],
    ] as const) {
      const built = await setup();
      const { app, provider } = built;
      provider.script = byAgent(provider, {
        'ui-test-expert': (input) =>
          input.prompt.includes('başla')
            ? [
                {
                  tool: 'user.ask',
                  args: {
                    questions: [
                      { text: 'Onay?', kind: 'environment', baseUrl: 'http://shop.example.test' },
                    ],
                  },
                },
              ]
            : [{ text: 'anladım' }],
      });
      const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
      const question = await workspaceQuestion(app, first.conversation.id);
      expect(question.questions[0]!.environment).toEqual({
        baseUrl: 'http://shop.example.test',
        wantsWrites: false,
      });
      const answered = await app.studio.agents.runtime.answerQuestionDirect(question.id, [
        { id: 'q1', value },
      ]);
      await idle(app, first.conversation.id);
      expect(textOf(await getMessage(app, first.conversation.id, answered.userMessageId!))).toBe(
        text,
      );
      expect(built.fake.resumed[0]!.answers[0]).toMatchObject({ kind: 'environment', value });
    }
  });

  it('refuses secret and environment questions it cannot honour, storing nothing', async () => {
    const built = await setup();
    const ask = (questions: unknown[]): AgentStep => ({ tool: 'user.ask', args: { questions } });
    const { of, conversationId } = await turn(built, [
      // No live run: nowhere to keep a secret.
      ask([{ text: 'Parola?', kind: 'secret', secretName: 'PAROLA' }]),
      START,
      ask([{ text: 'Parola?', kind: 'secret' }]),
      ask([{ text: 'Parola?', kind: 'secret', secretName: 'parola' }]),
      ask([{ text: 'Ortam?', kind: 'environment' }]),
      ask([{ text: 'Ortam?', kind: 'environment', baseUrl: 'shop' }]),
      ask([{ text: 'x', kind: 'password' }]),
      ask([
        { text: 'A?', kind: 'secret', secretName: 'ANAHTAR' },
        { text: 'B?', kind: 'secret', secretName: 'ANAHTAR' },
      ]),
    ]);
    const results = of('user.ask');
    expect(results.map((result) => result.isError)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(results[0]!.text).toContain('canlı koşu yok');
    expect(results[0]!.text).toContain('Önce `run.start`');
    expect(results[1]!.text).toContain('`secretName` zorunlu');
    expect(results[3]!.text).toContain('`baseUrl` zorunlu');
    expect(results[6]!.text).toContain('iki kez istenemez');
    expect(built.app.studio.agents.questions.listByConversation(conversationId)).toEqual([]);
    expect(built.fake.waiting).toEqual([]);
  });

  it('FAZ 8 fix #409: a plain-text question never asks for a credential; the secret kind does', async () => {
    const built = await setup();
    const ask = (questions: unknown[]): AgentStep => ({ tool: 'user.ask', args: { questions } });
    const { of, conversationId } = await turn(built, [
      ask([{ text: 'Test hesabının parolası nedir?' }]),
      ask([{ text: 'Hangisini kullanayım?', options: ['API anahtarı', 'Kullanıcı adı'] }]),
      ask([{ text: 'Erişim belirtecini yazar mısın?', kind: 'text' }]),
      ask([{ text: 'Hangi kullanıcıyla girilecek?' }]),
    ]);
    const results = of('user.ask');
    expect(results.map((result) => result.isError ?? false)).toEqual([true, true, true, false]);
    for (const refused of results.slice(0, 3)) {
      expect(refused.text).toContain('düz metin soruyla istenemez');
      expect(refused.text).toContain("`kind: 'secret'`");
    }
    // Only the innocent question was asked.
    const asked = built.app.studio.agents.questions.listByConversation(conversationId);
    expect(asked.map((q) => q.questions.map((item) => item.text))).toEqual([
      ['Hangi kullanıcıyla girilecek?'],
    ]);
  });

  it('an address that can never be an environment is refused at ask time: no question, and the agent is told not to ask again', async () => {
    const built = await setup();
    built.fake.forbidden.add('http://127.0.0.1:8901');
    const { of, conversationId } = await turn(built, [
      {
        tool: 'user.ask',
        args: {
          questions: [
            { text: 'Sıradaki adım?' },
            {
              text: 'Bu ortam test edilsin mi?',
              kind: 'environment',
              baseUrl: 'http://127.0.0.1:8901/',
            },
          ],
        },
      },
    ]);
    const [result] = of('user.ask');
    expect(result!.isError).toBe(true);
    expect(result!.text).toContain('Soru sorulmadı.');
    expect(result!.text).toContain('REDDEDİLDİ [environment_forbidden]');
    expect(result!.text).toContain('HİÇBİR ZAMAN test edilemez');
    expect(result!.text).toContain('Onay SORMA');
    expect(built.app.studio.agents.questions.listByConversation(conversationId)).toEqual([]);
    expect(built.fake.called('checkEnvironment').map((call) => call.input)).toEqual([
      'http://127.0.0.1:8901/',
    ]);
  });

  it('without an engine a secret question is refused and the agent is told not to ask in plain text', async () => {
    const built = await setup({ engine: false });
    const { of } = await turn(built, [
      {
        tool: 'user.ask',
        args: { questions: [{ text: 'Parola?', kind: 'secret', secretName: 'PAROLA' }] },
      },
      { tool: 'user.ask', args: { questions: [{ text: 'Hangi ortam?' }] } },
    ]);
    const [secret, plain] = of('user.ask');
    expect(secret!.isError).toBe(true);
    expect(secret!.text).toContain('düz metin olarak İSTEME');
    expect(plain!.isError).toBeUndefined();
  });

  it('answerQuestionDirect validates, answers text questions too, and refuses a second answer', async () => {
    const built = await setup();
    const { app, provider, fake } = built;
    provider.script = byAgent(provider, {
      'ui-test-expert': (input) =>
        input.prompt.includes('başla')
          ? [
              START,
              {
                tool: 'user.ask',
                args: {
                  questions: [
                    { text: 'Hangi tarayıcılar?', options: ['Chrome', 'Firefox'], multiple: true },
                  ],
                },
              },
            ]
          : [{ text: 'tamam' }],
    });
    const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
    const conversationId = first.conversation.id;
    const question = await workspaceQuestion(app, conversationId);
    const runtime = app.studio.agents.runtime;

    await expect(runtime.answerQuestionDirect('nope', [])).rejects.toMatchObject({
      statusCode: 404,
    });
    for (const bad of [
      [],
      [{ id: 'q9', value: 'x' }],
      [{ id: 'q1', value: '  ' }],
      [
        { id: 'q1', value: 'a' },
        { id: 'q1', value: 'b' },
      ],
    ])
      await expect(runtime.answerQuestionDirect(question.id, bad)).rejects.toMatchObject({
        statusCode: 400,
      });
    expect(fake.resumed).toEqual([]);
    expect(app.studio.agents.questions.get(question.id)!.status).toBe('open');

    const answered = await runtime.answerQuestionDirect(question.id, [
      { id: 'q1', value: '', values: ['Chrome', 'Firefox'] },
    ]);
    await idle(app, conversationId);
    expect(textOf(await getMessage(app, conversationId, answered.userMessageId!))).toBe(
      'Chrome, Firefox',
    );
    expect(fake.resumed).toEqual([
      { questionId: question.id, answers: [{ id: 'q1', kind: 'text', value: 'Chrome, Firefox' }] },
    ]);
    await expect(
      runtime.answerQuestionDirect(question.id, [{ id: 'q1', value: 'yine' }]),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(fake.resumed).toHaveLength(1);
  });

  it('a text question of a live run answered by a plain message, or dismissed, resumes the run', async () => {
    for (const how of ['message', 'dismiss'] as const) {
      const built = await setup();
      const { app, provider, fake } = built;
      provider.script = byAgent(provider, {
        'ui-test-expert': (input) =>
          input.prompt.includes('başla')
            ? [START, { tool: 'user.ask', args: { questions: [{ text: 'Hangi hesap?' }] } }]
            : [{ text: 'tamam' }],
      });
      const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
      const question = await workspaceQuestion(app, first.conversation.id);
      const run = [...fake.runs.values()][0]!;
      expect(run.state).toBe('waiting_for_input');
      if (how === 'message')
        await sendDone(app, first.conversation.id, 'ayse hesabı', { questionId: question.id });
      else expect((await post(app, `/api/questions/${question.id}/dismiss`)).statusCode).toBe(200);
      expect(fake.resumed, how).toEqual([{ questionId: question.id, answers: [] }]);
      expect(run.state, how).toBe('running');
    }
  });

  it('a busy conversation cannot be answered yet; nothing is passed on', async () => {
    const built = await setup();
    const { app, provider, fake } = built;
    let release = (): void => {};
    provider.script = (input, call) =>
      call === 1
        ? byAgent(provider, {
            'ui-test-expert': [
              START,
              {
                tool: 'user.ask',
                args: { questions: [{ text: 'Parola?', kind: 'secret', secretName: 'PAROLA' }] },
              },
            ],
          })(input, call)
        : (async function* () {
            yield { type: 'session' as const, sessionId: null, mode: 'new' as const };
            await new Promise<void>((resolve) => (release = resolve));
            yield { type: 'done' as const, stopReason: 'end_turn', usage: null };
          })();
    const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
    const question = await workspaceQuestion(app, first.conversation.id);
    // The user writes something else first; the agent is still answering it.
    await post(app, `/api/conversations/${first.conversation.id}/messages`, {
      text: 'bir dakika',
      clientRequestId: rid(),
    });
    await waitFor(() => provider.running === 1);
    await expect(
      app.studio.agents.runtime.answerQuestionDirect(question.id, [{ id: 'q1', value: SECRET }]),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(fake.resumed).toEqual([]);
    expect(app.studio.agents.questions.get(question.id)!.status).toBe('open');
    release();
    await idle(app, first.conversation.id);
  });
});
