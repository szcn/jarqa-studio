import { describe, expect, it } from 'vitest';
import { ConversationWorkspace, TaskSelection } from '@studio/contracts';
import type { AgentSummary } from '@studio/contracts';
import {
  checkSelection,
  computeSignals,
  SELECTION_OUTPUT_SCHEMA,
} from '../src/agents/orchestration.ts';
import type { SelectionCatalog, SelectionOutput } from '../src/agents/orchestration.ts';
import type { TurnInput } from '../src/providers/types.ts';
import { agentChat, agentMd, agentOf, fixtureAgents } from './agent-helpers.ts';
import { FakeRunTools } from './agent-run-fake.ts';
import { count, createDone, expectApiError, ofType, post } from './chat-helpers.ts';
import { agentScript } from './fake-provider.ts';
import type { ScriptedProvider } from './fake-provider.ts';

const TASK = 'Giriş formunun doğrulama kurallarını test et ve API yanıtlarıyla karşılaştır';

function output(overrides: Partial<SelectionOutput> = {}): SelectionOutput {
  return {
    taskType: 'ui_test',
    domain: 'web-ui',
    summary: 'Giriş formu doğrulaması tasarlanacak.',
    agents: [
      {
        id: 'ui-test-expert',
        reason: 'Form testleri onun işi',
        responsibility: 'Senaryoları tasarlar',
      },
    ],
    skills: [{ name: 'form-validation', reason: 'Form kuralları', agents: ['ui-test-expert'] }],
    missingCapabilities: [{ capability: 'api_testing', impact: 'API karşılaştırması yapılamaz' }],
    missingSkills: [{ name: 'Login Akışı', purpose: 'Oturum akışını sınar' }],
    steps: [
      {
        title: 'Senaryoları tasarla',
        agentId: 'ui-test-expert',
        executability: 'ready',
        execution: 'none',
        note: null,
      },
      {
        title: 'Formu tarayıcıda dene',
        agentId: 'ui-test-expert',
        executability: 'ready',
        execution: 'browser',
        note: 'Gerçek ekran',
      },
      {
        title: 'API yanıtını al',
        agentId: null,
        executability: 'ready',
        execution: 'http',
        note: null,
      },
      {
        title: 'Parola kuralını öğren',
        agentId: null,
        executability: 'pending',
        execution: 'none',
        note: null,
      },
    ],
    requiredInformation: ['Parola kuralı nedir?'],
    ...overrides,
  };
}

/** The orchestrator answers its selection runs with the given outputs, one per call. */
function scriptSelections(provider: ScriptedProvider, outputs: unknown[]): TurnInput[] {
  const calls: TurnInput[] = [];
  provider.script = (input, call) => {
    if (input.profile?.outputSchema === undefined) return provider.echo(input);
    calls.push(input);
    const value = outputs[calls.length - 1];
    return agentScript(
      provider,
      value === undefined ? [{ text: 'yapı yok' }] : [{ structured: value }],
    )(input, call);
  };
  return calls;
}

describe('computeSignals', () => {
  it('matches task types, capabilities, tools, domains and tags; it never scores', async () => {
    const { app } = await agentChat();
    const catalog = app.studio.agents.orchestrator.catalog(TASK);
    expect(catalog.signals.taskTypes).toEqual([
      { type: 'ui_test', keyword: 'form' },
      { type: 'api_test', keyword: 'api' },
    ]);
    expect(catalog.signals.agents.get('ui-test-expert')).toEqual([
      { criterion: 'task_type', value: 'ui_test' },
      { criterion: 'capability', value: 'ui_testing' },
      { criterion: 'tool', value: 'browser.open' },
    ]);
    expect(catalog.signals.agents.get('plain-writer')).toEqual([]);
    expect(catalog.signals.skills.get('form-validation')).toEqual([
      { criterion: 'task_type', value: 'ui_test' },
      { criterion: 'domain', value: 'web-ui' },
      { criterion: 'tag', value: 'form' },
      { criterion: 'tag', value: 'doğrulama' },
    ]);
    expect(catalog.signals.skills.get('api-contract')).toEqual([
      { criterion: 'task_type', value: 'api_test' },
      { criterion: 'domain', value: 'api' },
    ]);
    // Deterministic.
    expect(app.studio.agents.orchestrator.catalog(TASK).signals).toEqual(catalog.signals);
  });

  it('matches whole word starts only and understands Turkish capitals', () => {
    const agent = {
      id: 'a',
      name: 'A',
      expertise: ['İstek doğrulama'],
      supportedTasks: ['api_test'],
      capabilities: [],
      allowedTools: [],
    } as unknown as AgentSummary;
    expect(computeSignals('Kapiler basıncı ölç', [agent], []).taskTypes).toEqual([]);
    const signals = computeSignals("İSTEK DOĞRULAMA yapılacak, API'yi sına", [agent], []);
    expect(signals.taskTypes.map((entry) => entry.type)).toContain('api_test');
    expect(signals.agents.get('a')).toEqual([
      { criterion: 'task_type', value: 'api_test' },
      { criterion: 'keyword', value: 'İstek doğrulama' },
    ]);
  });
});

describe('checkSelection', () => {
  async function catalog(): Promise<SelectionCatalog> {
    const { app } = await agentChat();
    // Most of these checks are about a server without an execution engine.
    app.studio.agents.useExecution(null);
    return app.studio.agents.orchestrator.catalog(TASK);
  }

  it('accepts a selection that matches the catalogue and attaches the signals', async () => {
    const checked = checkSelection(output(), await catalog());
    expect(checked.errors).toEqual([]);
    if (!('selection' in checked)) throw new Error('no selection');
    expect(checked.selection.agents).toEqual([
      {
        agentId: 'ui-test-expert',
        name: 'UI Test Expert',
        reason: 'Form testleri onun işi',
        responsibility: 'Senaryoları tasarlar',
        signals: [
          { criterion: 'task_type', value: 'ui_test' },
          { criterion: 'capability', value: 'ui_testing' },
          { criterion: 'tool', value: 'browser.open' },
        ],
      },
    ]);
    expect(checked.selection.skills[0]).toMatchObject({
      skill: 'form-validation',
      title: 'Form Validation',
      agents: ['ui-test-expert'],
    });
    expect(checked.selection.missingSkills).toEqual([
      { name: 'login-akisi', purpose: 'Oturum akışını sınar', draftId: null },
    ]);
  });

  it('without an execution engine, steps that need a browser or HTTP are blocked whatever the model said', async () => {
    const checked = checkSelection(output(), await catalog());
    if (!('selection' in checked)) throw new Error('no selection');
    expect(checked.selection.steps.map((step) => step.executability)).toEqual([
      'ready',
      'blocked',
      'blocked',
      'pending',
    ]);
    expect(checked.selection.steps[1]!.note).toBe(
      'Gerçek ekran — Tarayıcı yürütmesi bu sunucuda yok (yürütme motoru bağlı değil).',
    );
    expect(checked.selection.steps[2]!.note).toBe(
      'HTTP yürütmesi bu sunucuda yok (yürütme motoru bağlı değil).',
    );
  });

  it('with an execution engine, those steps keep what the model said unless their agent has no tool for them', async () => {
    const { app } = await agentChat({
      agents: {
        ...fixtureAgents(),
        'ui-test-expert': agentMd('ui-test-expert', {
          title: 'UI Test Expert',
          tools: ['skill.read', 'run.case', 'browser.open', 'browser.act', 'browser.assert'],
          skills: ['form-validation'],
          capabilities: ['ui_testing', 'test_design'],
          tasks: ['ui_test'],
        }),
      },
    });
    app.studio.agents.useExecution(new FakeRunTools());
    const live = app.studio.agents.orchestrator.catalog(TASK);
    expect(live.execution).toBe(true);

    const checked = checkSelection(
      output({
        steps: [
          {
            title: 'Tarayıcıda dene',
            agentId: 'ui-test-expert',
            executability: 'ready',
            execution: 'browser',
            note: 'Gerçek ekran',
          },
          {
            title: 'Hesap bilgisi',
            agentId: 'ui-test-expert',
            executability: 'pending',
            execution: 'browser',
            note: null,
          },
          {
            title: 'API yanıtını al',
            agentId: 'ui-test-expert',
            executability: 'ready',
            execution: 'http',
            note: null,
          },
          {
            title: 'Atanmamış istek',
            agentId: null,
            executability: 'ready',
            execution: 'http',
            note: null,
          },
          {
            title: 'Yönlendirici devreder',
            agentId: 'qa-orchestrator',
            executability: 'ready',
            execution: 'http',
            note: null,
          },
        ],
      }),
      live,
    );
    if (!('selection' in checked)) throw new Error('no selection');
    expect(checked.selection.steps.map((step) => step.executability)).toEqual([
      'ready',
      'pending',
      'blocked',
      'ready',
      'ready',
    ]);
    expect(checked.selection.steps[0]!.note).toBe('Gerçek ekran');
    expect(checked.selection.steps[2]!.note).toBe(
      '"ui-test-expert" ajanının HTTP yürütme aracı yok.',
    );
  });

  it('removes unknown agents and skills and reports each of them', async () => {
    const checked = checkSelection(
      output({
        agents: [
          { id: 'ui-test-expert', reason: 'r', responsibility: 'x' },
          { id: 'made-up-agent', reason: 'r', responsibility: 'x' },
        ],
        skills: [
          { name: 'form-validation', reason: 'r', agents: ['ui-test-expert', 'ghost-agent'] },
          { name: 'made-up-skill', reason: 'r', agents: [] },
        ],
        steps: [
          {
            title: 't',
            agentId: 'made-up-agent',
            executability: 'ready',
            execution: 'none',
            note: null,
          },
        ],
      }),
      await catalog(),
    );
    if (!('selection' in checked)) throw new Error('no selection');
    expect(checked.selection.agents.map((agent) => agent.agentId)).toEqual(['ui-test-expert']);
    expect(checked.selection.skills).toHaveLength(1);
    expect(checked.selection.skills[0]!.agents).toEqual(['ui-test-expert']);
    expect(checked.selection.steps[0]!.agentId).toBeNull();
    expect(checked.errors).toHaveLength(4);
    expect(checked.errors.join('\n')).toContain('made-up-agent');
    expect(checked.errors.join('\n')).toContain('made-up-skill');
  });

  it('rejects output that does not match the schema, clips long text, drops "missing" skills that exist', async () => {
    expect(checkSelection({ taskType: 'cooking' }, await catalog()).errors.length).toBeGreaterThan(
      0,
    );
    expect(checkSelection(null, await catalog()).errors.length).toBeGreaterThan(0);
    const checked = checkSelection(
      output({
        summary: 'x'.repeat(5000),
        missingSkills: [
          { name: 'form-validation', purpose: 'var' },
          { name: '!!!', purpose: 'ad yok' },
        ],
      }),
      await catalog(),
    );
    if (!('selection' in checked)) throw new Error('no selection');
    expect(checked.errors).toEqual([]);
    expect(checked.selection.summary).toHaveLength(1200);
    // A cut text says that it was cut.
    expect(checked.selection.summary.endsWith('…')).toBe(true);
    expect(checked.selection.missingSkills).toEqual([]);
  });

  it('offers a JSON schema for the structured run', () => {
    expect(SELECTION_OUTPUT_SCHEMA).toMatchObject({ type: 'object' });
    expect(Object.keys(SELECTION_OUTPUT_SCHEMA.properties as object)).toEqual(
      expect.arrayContaining([
        'taskType',
        'agents',
        'skills',
        'steps',
        'missingSkills',
        'requiredInformation',
      ]),
    );
  });
});

describe('POST /api/orchestration/select', () => {
  it('makes one structured orchestrator run and returns the checked selection', async () => {
    const { app, provider } = await agentChat();
    app.studio.agents.useExecution(null);
    const calls = scriptSelections(provider, [output()]);
    const res = await post(app, '/api/orchestration/select', { task: TASK });
    expect(res.statusCode, res.body).toBe(200);
    const selection = TaskSelection.parse(res.json());
    expect(selection).toMatchObject({
      task: TASK,
      conversationId: null,
      taskType: 'ui_test',
      domain: 'web-ui',
    });
    expect(selection.agents.map((agent) => agent.agentId)).toEqual(['ui-test-expert']);
    expect(selection.steps.map((step) => step.executability)).toEqual([
      'ready',
      'blocked',
      'blocked',
      'pending',
    ]);
    expect(calls[0]!.prompt).toContain('yürütme motoru YOK');

    expect(calls).toHaveLength(1);
    const input = calls[0]!;
    expect(agentOf(input)).toBe('qa-orchestrator');
    expect(input.profile!.outputSchema).toEqual(SELECTION_OUTPUT_SCHEMA);
    // Selecting runs nothing: the orchestrator gets no tools for this call.
    expect(input.profile!.tools).toEqual([]);
    expect(input.history).toEqual([]);
    expect(input.prompt).toContain(TASK);
    expect(input.prompt).toContain('"id": "ui-test-expert"');
    expect(input.prompt).toContain('"name": "form-validation"');
    expect(input.prompt).toContain('"criterion": "task_type"');

    const run = app.studio.agents.runs.listByAgent('qa-orchestrator')[0]!;
    expect(run).toMatchObject({ status: 'completed', tools: [], conversationId: null });
    expect(run.structuredOutput).toEqual(output());
    // Without a conversation nothing is stored as a draft.
    expect(count(app, 'workspace_drafts')).toBe(0);
  });

  it('with a conversation, stores the selection as its draft under the same id', async () => {
    const { app, provider, events } = await agentChat();
    scriptSelections(provider, [output(), output({ summary: 'İkinci seçim' })]);
    const conversation = await createDone(app, 'merhaba', { agentId: null });
    const id = conversation.conversation.id;
    const selection = TaskSelection.parse(
      (await post(app, '/api/orchestration/select', { task: TASK, conversationId: id })).json(),
    );
    expect(selection.conversationId).toBe(id);
    const workspace = ConversationWorkspace.parse(
      (await app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` })).json(),
    );
    expect(workspace.drafts).toHaveLength(1);
    expect(workspace.drafts[0]).toMatchObject({
      id: selection.id,
      kind: 'selection',
      name: null,
      valid: true,
      iteration: 1,
      // Written by the REST call, not by an answer.
      messageId: null,
    });
    expect(TaskSelection.parse(JSON.parse(workspace.drafts[0]!.content))).toEqual(selection);
    expect(workspace.runs.map((run) => run.agentId)).toEqual(['qa-orchestrator']);
    expect(ofType(events, 'workspace.draft.updated').at(-1)!.payload).toMatchObject({
      draftId: selection.id,
      kind: 'selection',
    });

    // Selecting again updates the same draft and keeps its id.
    const again = TaskSelection.parse(
      (await post(app, '/api/orchestration/select', { task: TASK, conversationId: id })).json(),
    );
    expect(again.id).toBe(selection.id);
    expect(again.summary).toBe('İkinci seçim');
    expect(count(app, 'workspace_drafts')).toBe(1);
  });

  it('makes exactly one repair call with the validation errors, then accepts a correct answer', async () => {
    const { app, provider } = await agentChat();
    const calls = scriptSelections(provider, [
      output({ agents: [{ id: 'made-up-agent', reason: 'r', responsibility: 'x' }] }),
      output(),
    ]);
    const res = await post(app, '/api/orchestration/select', { task: TASK });
    expect(res.statusCode, res.body).toBe(200);
    expect(TaskSelection.parse(res.json()).agents.map((agent) => agent.agentId)).toEqual([
      'ui-test-expert',
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.prompt).toContain('ÖNCEKİ YANITIN KATALOGLA DOĞRULANAMADI');
    expect(calls[1]!.prompt).toContain('made-up-agent');
    expect(calls[1]!.prompt).toContain(TASK);
  });

  it('fails clearly after the single repair instead of looping', async () => {
    const { app, provider } = await agentChat();
    const bad = output({ skills: [{ name: 'made-up-skill', reason: 'r', agents: [] }] });
    const calls = scriptSelections(provider, [bad, bad, output(), output()]);
    const error = expectApiError(
      await post(app, '/api/orchestration/select', { task: TASK }),
      502,
      'internal_error',
    );
    expect(error.message).toContain('made-up-skill');
    expect(calls).toHaveLength(2);
    expect(count(app, 'workspace_drafts')).toBe(0);
  });

  it('repairs an answer without a structured result the same way', async () => {
    const { app, provider } = await agentChat();
    const calls = scriptSelections(provider, [undefined, undefined]);
    expectApiError(
      await post(app, '/api/orchestration/select', { task: TASK }),
      502,
      'internal_error',
    );
    expect(calls).toHaveLength(2);
  });

  it('says why when the orchestrator is missing or disabled, without calling the model', async () => {
    const without = await agentChat({ agents: { 'plain-writer': agentMd('plain-writer') } });
    const missing = expectApiError(
      await post(without.app, '/api/orchestration/select', { task: TASK }),
      409,
      'conflict',
    );
    expect(missing.message).toContain('qa-orchestrator');
    const disabled = await agentChat({
      agents: {
        ...fixtureAgents(),
        'qa-orchestrator': agentMd('qa-orchestrator', { status: 'disabled' }),
      },
    });
    const off = expectApiError(
      await post(disabled.app, '/api/orchestration/select', { task: TASK }),
      409,
      'conflict',
    );
    expect(off.message).toContain('devre dışı');
    expect(without.provider.calls).toHaveLength(0);
    expect(disabled.provider.calls).toHaveLength(0);
  });

  it('reports a provider failure as such, and validates the request', async () => {
    const { app, provider } = await agentChat();
    provider.script = async function* () {
      yield {
        type: 'error',
        error: { code: 'rate_limited', message: 'sınır doldu', retryable: true },
      };
    };
    const error = expectApiError(
      await post(app, '/api/orchestration/select', { task: TASK }),
      503,
      'provider_unavailable',
    );
    expect(error.message).toContain('sınır doldu');
    expectApiError(
      await post(app, '/api/orchestration/select', { task: '  ' }),
      400,
      'validation_failed',
    );
    expectApiError(
      await post(app, '/api/orchestration/select', { task: TASK, conversationId: 'nope' }),
      404,
      'not_found',
    );
  });

  it('offers only enabled, valid agents and usable skills as candidates', async () => {
    const { app, provider } = await agentChat({
      agents: {
        ...fixtureAgents(),
        off: agentMd('off', { status: 'disabled' }),
        shell: agentMd('shell', { tools: ['Bash'] }),
      },
    });
    const calls = scriptSelections(provider, [
      output({ agents: [{ id: 'off', reason: 'r', responsibility: 'x' }] }),
      output({ agents: [{ id: 'shell', reason: 'r', responsibility: 'x' }] }),
    ]);
    expectApiError(
      await post(app, '/api/orchestration/select', { task: TASK }),
      502,
      'internal_error',
    );
    expect(calls[0]!.prompt).not.toContain('"id": "off"');
    expect(calls[0]!.prompt).not.toContain('"id": "shell"');
  });
});
