/**
 * K-349: what every UI / API test task of a graph owes whatever the manager wrote:
 * at least one invalid-input or boundary test (its run does not close without one or a reason),
 * the expectation checked against the front-end code, and a contradiction between company
 * knowledge and the code written down. Scripted provider and fake engine parts only.
 */
import { describe, expect, it } from 'vitest';
import { parseSkillResult } from '../src/agents/skill-workspace.ts';
import {
  boundaryTestMet,
  boundaryTestRequired,
  requiredCheckInput,
} from '../src/orchestrator/criteria.ts';
import type { RuntimeEvent, ToolResult, TurnInput } from '../src/providers/types.ts';
import {
  agentChat,
  agentMd,
  agentOf,
  FIXTURE_SKILLS,
  resultsOf,
  writeLibrary,
} from './agent-helpers.ts';
import { create, idle } from './chat-helpers.ts';
import { BASE_URL, CASE, FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { agentScript, callTool, ScriptedProvider } from './fake-provider.ts';

describe('K-349: which task owes what (pure)', () => {
  const executing = ['run.start', 'run.case', 'run.finish'] as const;

  it('UI and API test tasks that execute owe a boundary test; the others do not', () => {
    expect(boundaryTestRequired({ taskType: 'ui_test', grantedTools: [...executing] })).toBe(true);
    expect(boundaryTestRequired({ taskType: 'api_test', grantedTools: ['run.case'] })).toBe(true);
    expect(
      boundaryTestRequired({ taskType: 'ui_api_consistency', grantedTools: [...executing] }),
    ).toBe(true);
    // A design task of the same type runs nothing; a report task is another type.
    expect(boundaryTestRequired({ taskType: 'ui_test', grantedTools: ['skill.read'] })).toBe(false);
    expect(boundaryTestRequired({ taskType: 'general', grantedTools: [...executing] })).toBe(false);
  });

  it('the fixed lines: boundary test for both, the front-end code for the UI, the contradiction rule', () => {
    const ui = requiredCheckInput({ taskType: 'ui_test', grantedTools: [...executing] }).join('\n');
    expect(ui).toContain('En az bir GEÇERSİZ GİRDİ ya da SINIR DEĞERİ testi yap');
    expect(ui).toContain('ön yüz kodundan da doğrula');
    expect(ui).toContain('çelişkiyi iki kaynağıyla yaz');
    expect(ui).toContain('`run.finish` koşuyu KAPATMAZ');
    const api = requiredCheckInput({ taskType: 'api_test', grantedTools: [...executing] }).join(
      '\n',
    );
    expect(api).toContain('En az bir GEÇERSİZ GİRDİ ya da SINIR DEĞERİ testi yap');
    expect(api).not.toContain('ön yüz kodundan');
    expect(api).toContain('çelişkiyi iki kaynağıyla yaz');
    expect(requiredCheckInput({ taskType: 'general', grantedTools: [...executing] })).toEqual([]);
  });

  it('the duty is met by a recorded technique, a named test or a reason of some length', () => {
    const none = { techniques: ['positive', 'other'], named: [], reason: undefined };
    expect(boundaryTestMet(none)).toBe(false);
    expect(boundaryTestMet({ ...none, techniques: ['positive', 'boundary'] })).toBe(true);
    expect(boundaryTestMet({ ...none, techniques: ['negative'] })).toBe(true);
    expect(boundaryTestMet({ ...none, named: ['F8 Ad boşken Kaydet'] })).toBe(true);
    expect(boundaryTestMet({ ...none, reason: 'yok' })).toBe(false);
    expect(boundaryTestMet({ ...none, reason: 'Ortam yazmaya kapalı; form gönderilemiyor.' })).toBe(
      true,
    );
  });

  it("sonuc.json scenarios carry their technique in the team's words", () => {
    const parsed = parseSkillResult(
      'QA-1/sonuc.json',
      JSON.stringify({
        verdict: 'GEÇTİ',
        scenarios: [
          { id: 'F8', title: 'Ad boşken Kaydet', result: 'GEÇTİ', teknik: 'Negatif' },
          { id: 'F9', title: '201. karakter', result: 'GEÇTİ', technique: 'sınır' },
          { id: 'F1', title: 'Ekleme', result: 'GEÇTİ', teknik: 'pozitif' },
        ],
      }),
    );
    expect(parsed!.cases.map((c) => c.technique ?? null)).toEqual(['negative', 'boundary', null]);
  });
});

const executor = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: ['run.start', 'run.case', 'run.finish', 'browser.open'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
});

async function rig(guards: 'off' | 'on', provider = new ScriptedProvider()) {
  const built = await agentChat({
    provider,
    libraryDir: writeLibrary(
      {
        'qa-orchestrator': agentMd('qa-orchestrator', {
          title: 'QA Orchestrator',
          tools: ['agent.run', 'graph.submit'],
          capabilities: ['orchestration'],
          tasks: ['general'],
        }),
        'ui-test-expert': executor,
        reader: agentMd('reader', { title: 'Reader', tools: ['skill.list', 'skill.read'] }),
      },
      FIXTURE_SKILLS,
    ),
    config: { guards },
    skillModePlaywright: () => null,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
  });
  await built.app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: BASE_URL,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  return built;
}

describe('K-349: the scheduler adds the fixed lines to a UI test task only', () => {
  it('a UI test task of an executor reads them; a plain task does not', async () => {
    const provider = new ScriptedProvider();
    const inputs = new Map<string, string>();
    const task = (id: string, agentId: string, taskType: string) => ({
      id,
      title: `Görev ${id}`,
      kind: 'other',
      taskType,
      agentId,
      expectedOutput: 'Kısa özet',
      completionCriteria: ['Özet yazıldı'],
    });
    provider.script = (input, call) => {
      if (agentOf(input) === 'qa-orchestrator')
        return agentScript(provider, [
          {
            tool: 'graph.submit',
            args: {
              graph: {
                title: 'Sonuç kodları',
                goal: 'QA-1 işini sına',
                tasks: [task('ui', 'ui-test-expert', 'ui_test'), task('ozet', 'reader', 'general')],
              },
            },
          },
          { text: 'bitti' },
        ])(input, call);
      const id = /# Görev grafiği görevi: ([a-z0-9_-]+)/.exec(input.prompt)?.[1];
      if (id === undefined) return provider.echo(input);
      inputs.set(id, input.prompt);
      return (async function* (): AsyncGenerator<RuntimeEvent> {
        yield { type: 'session', sessionId: null, mode: 'new' };
        yield { type: 'text', text: `${id} çıktısı` };
        yield { type: 'done', stopReason: 'end_turn', usage: null };
      })();
    };
    const { app } = await rig('on', provider);
    const sent = await create(app, 'QA-1 işini sına');
    await idle(app, sent.conversation.id);
    expect(resultsOf(provider, 'graph.submit')[0]!.isError).toBeFalsy();
    expect(inputs.get('ui')).toContain('Zorunlu denetimler');
    expect(inputs.get('ui')).toContain('ön yüz kodundan da doğrula');
    expect(inputs.get('ozet')).not.toContain('Zorunlu denetimler');
  });
});

describe('K-349: run.finish does not close a UI / API test task run without a boundary test', () => {
  const { requirement: _none, ...begin } = CASE;

  async function finishing(
    guards: 'off' | 'on',
    steps: (input: TurnInput, out: Array<ToolResult | null>) => AsyncGenerator<RuntimeEvent>,
    required = true,
  ) {
    const { app, provider } = await rig(guards);
    const results: Array<ToolResult | null> = [];
    provider.script = async function* (input: TurnInput): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield* callTool(input, 'run.start', { title: 'Koşu', baseUrl: BASE_URL });
      yield* steps(input, results);
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const run = await app.studio.agents.runtime.run({
      agentId: 'ui-test-expert',
      input: 'QA-1 arayüz boyutunu sına',
      depth: 1,
      rootRunId: 'root-k349',
      graph: { graphId: 'g349', taskId: 'ui' },
      graphTask: {
        graphId: 'g349',
        graphTaskId: 'ui',
        dataScope: null,
        ...(required ? { boundaryTestRequired: true } : {}),
      },
    });
    expect(run.status).toBe('completed');
    return { app, results };
  }

  it.each(['off', 'on'] as const)(
    'guards %s: no boundary test → refused; a boundary test closes it',
    async (guards) => {
      const { results } = await finishing(guards, async function* (input, out) {
        out.push(yield* callTool(input, 'run.finish', { summary: 'Bitti.' }));
        // "yok" is not a reason.
        out.push(
          yield* callTool(input, 'run.finish', { summary: 'Bitti.', noBoundaryTest: 'yok' }),
        );
        yield* callTool(input, 'run.case', {
          action: 'begin',
          ...begin,
          title: 'Ad boşken Kaydet',
          technique: 'boundary',
        });
        out.push(yield* callTool(input, 'run.finish', { summary: 'Bitti.' }));
      });
      expect(results[0]!.isError).toBe(true);
      expect(results[0]!.code).toBe('boundary_test_missing');
      expect(results[0]!.text).toContain('hiç geçersiz girdi ya da sınır değeri testi yok');
      expect(results[1]!.isError).toBe(true);
      expect(results[2]!.isError, results[2]!.text).toBeFalsy();
      expect(results[2]!.text).toContain('Koşu kapandı');
    },
  );

  it('a named test or a reason closes it too; the reason goes into the run summary', async () => {
    const named = await finishing('off', async function* (input, out) {
      out.push(
        yield* callTool(input, 'run.finish', {
          summary: 'Bitti.',
          boundaryTests: ['F8 Ad boşken Kaydet'],
        }),
      );
    });
    expect(named.results[0]!.isError).toBeFalsy();
    const reasoned = await finishing('off', async function* (input, out) {
      out.push(
        yield* callTool(input, 'run.finish', {
          summary: 'Bitti.',
          noBoundaryTest: 'Ortam yazmaya kapalı; form gönderilemiyor.',
        }),
      );
    });
    expect(reasoned.results[0]!.isError).toBeFalsy();
    const runs = reasoned.app.studio.execution.runs.graphRuns('g349', 'ui');
    expect(runs[0]!.summary ?? '').toContain(
      'Geçersiz girdi / sınır testi yapılamadı: Ortam yazmaya kapalı',
    );
  });

  it('a task that owes none closes as before', async () => {
    const { results } = await finishing(
      'off',
      async function* (input, out) {
        out.push(yield* callTool(input, 'run.finish', { summary: 'Bitti.' }));
      },
      false,
    );
    expect(results[0]!.isError).toBeFalsy();
  });
});
