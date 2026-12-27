import { describe, expect, it } from 'vitest';
import { TaskSelection } from '@studio/contracts';
import { AGENT_LIST_FIELDS, parseAgentFile } from '../src/agents/agent-file.ts';
import {
  SELECTION_LIMITS,
  SELECTION_OUTPUT_SCHEMA,
  type SelectionOutput,
} from '../src/agents/orchestration.ts';
import { HANDOFF_CONTINUE_MAX } from '../src/agents/ports.ts';
import { handoffPrompt } from '../src/conversations/engine.ts';
import {
  agentChat,
  agentMd,
  agentOf,
  ALL_WORKING_TOOLS,
  byAgent,
  FIXTURE_SKILLS,
  fixtureAgents,
  resultsOf,
  runOf,
} from './agent-helpers.ts';
import { FakeRunTools } from './agent-run-fake.ts';
import {
  create,
  createDone,
  detail,
  getMessage,
  idle,
  ofType,
  post,
  rid,
  sendDone,
  textOf,
} from './chat-helpers.ts';
import { agentScript, stall } from './fake-provider.ts';
import { waitFor } from './helpers.ts';

/* The fixes found by the real-Claude acceptance runs of phase 4 (KNOWN_ISSUES #48–#50 and the
 * handoff / run-scoped skill notes). Each `describe` is one of them. */

const withModel = (markdown: string, model: string): string =>
  markdown.replace('model: null', `model: ${model}`);

const SELECTION: SelectionOutput = {
  taskType: 'general',
  domain: null,
  summary: 'Özet.',
  agents: [{ id: 'plain-writer', reason: 'Yazım işi', responsibility: 'Yazar' }],
  skills: [],
  missingCapabilities: [],
  missingSkills: [],
  steps: [],
  requiredInformation: [],
};

describe('1 · a delegated run never falls back to the provider default silently', () => {
  const delegate = (agentId: string) => ({
    tool: 'agent.run',
    args: { agentId, task: 'Şu metni gözden geçir.' },
  });

  it("uses the delegate's own model when usable, else the conversation's model", async () => {
    const { app, provider } = await agentChat({
      agents: {
        ...fixtureAgents(),
        'own-model': withModel(agentMd('own-model'), 'alpha'),
        'gone-model': withModel(agentMd('gone-model'), 'gamma'),
      },
    });
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        delegate('plain-writer'),
        delegate('own-model'),
        delegate('gone-model'),
        { text: 'bitti' },
      ],
    });
    // The conversation runs on `beta`; the provider's default is `alpha`.
    const result = await createDone(app, 'incele', { model: 'beta' });
    const modelOf = (agentId: string): string | null | undefined =>
      provider.calls.find((call) => agentOf(call) === agentId)?.model;
    expect(modelOf('qa-orchestrator')).toBe('beta');
    // No preference of its own: the parent's model, not the provider default.
    expect(modelOf('plain-writer')).toBe('beta');
    // Its own preference wins when the provider offers it.
    expect(modelOf('own-model')).toBe('alpha');
    // A preference the provider does not offer is not used; the parent's model is.
    expect(modelOf('gone-model')).toBe('beta');

    const runs = app.studio.agents.runs
      .listByConversation(result.conversation.id)
      .filter((run) => run.parentRunId !== null);
    expect(Object.fromEntries(runs.map((run) => [run.agentId, run.model]))).toEqual({
      'plain-writer': 'beta',
      'own-model': 'alpha',
      'gone-model': 'beta',
    });
  });

  it('a conversation without a model still lets the provider default decide', async () => {
    const { app, provider } = await agentChat();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [delegate('plain-writer'), { text: 'bitti' }],
    });
    await createDone(app, 'incele');
    expect(provider.calls.find((call) => agentOf(call) === 'plain-writer')!.model).toBeNull();
  });

  it("the selection call of a conversation runs on that conversation's model", async () => {
    const { app, provider } = await agentChat();
    const conversation = (await createDone(app, 'merhaba', { model: 'beta' })).conversation;
    provider.script = (input, call) =>
      input.profile?.outputSchema === undefined
        ? provider.echo(input)
        : agentScript(provider, [{ structured: SELECTION }])(input, call);
    const res = await post(app, '/api/orchestration/select', {
      task: 'Bir metin yaz',
      conversationId: conversation.id,
    });
    expect(res.statusCode, res.body).toBe(200);
    TaskSelection.parse(res.json());
    const selectionCall = provider.calls.find((call) => call.profile?.outputSchema !== undefined)!;
    expect(selectionCall.model).toBe('beta');

    // Without a conversation there is no model to inherit.
    await post(app, '/api/orchestration/select', { task: 'Bir metin yaz' });
    expect(provider.calls.at(-1)!.model).toBeNull();
  });
});

describe('2 · agent.draft says which frontmatter fields are lists', () => {
  it('the tool and its input name every list field', async () => {
    const { app, provider } = await agentChat();
    await createDone(app, 'merhaba');
    void app;
    const tools = provider.calls[0]!.profile!.tools;
    const draft = tools.find((tool) => tool.id === 'agent.draft')!;
    for (const field of AGENT_LIST_FIELDS) expect(draft.description).toContain(`\`${field}\``);
    expect(draft.description).toContain('YAML LİSTESİDİR');
    expect(draft.input.markdown!.description).toContain('output-format: [');
    const skillDraft = tools.find((tool) => tool.id === 'skill.draft')!;
    expect(skillDraft.description).toContain('metadata.non_string');
    expect(skillDraft.description).toContain('studio-task-types: "ui_test, api_test"');
  });

  it('a list field written as text is refused with the expected shape and an example', async () => {
    const { app, provider } = await agentChat();
    const markdown = agentMd('yeni-ajan').replace(
      'output-format: [Özet, Açık sorular]',
      'output-format: Özet ve açık sorular',
    );
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'agent.draft', args: { name: 'yeni-ajan', markdown } },
        { text: 'x' },
      ],
    });
    await createDone(app, 'ajan yaz');
    const result = resultsOf(provider, 'agent.draft')[0]!;
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      '"studio.output-format" bir YAML metin listesi olmalı; düz metin (dizge) verildi. Beklenen biçim, ör.: output-format: [Kısa özet, Bulgular tablosu]',
    );
  });

  it('every list field reports its own shape; an item YAML turned into a map is explained', () => {
    const broken = agentMd('a')
      .replace('tools: []', 'tools: 5')
      .replace('capabilities: []', 'capabilities: test_design')
      .replace('supported-tasks: []', 'supported-tasks: ui_test')
      .replace('skills: []', 'skills: professional-qa')
      .replace('inputs: [Görev metni]', 'inputs: [Girdi: görev metni]');
    const messages = parseAgentFile(broken).issues.map((issue) => issue.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"tools" bir YAML metin listesi olmalı'),
        expect.stringContaining('ör.: capabilities: [test_design, ui_testing]'),
        expect.stringContaining('ör.: supported-tasks: [ui_test, api_test]'),
        expect.stringContaining('ör.: skills: [professional-qa]'),
        expect.stringContaining(
          '"studio.inputs" bir YAML metin listesi olmalı; listenin bir öğesi',
        ),
      ]),
    );
    for (const message of messages) expect(message.length).toBeLessThanOrEqual(500);
  });
});

describe('3 · the selection limits are stated to the model', () => {
  it('the structured-output schema and the prompt carry every limit', async () => {
    const properties = SELECTION_OUTPUT_SCHEMA.properties as Record<
      string,
      { description?: string; items?: { properties: Record<string, { description?: string }> } }
    >;
    expect(properties.summary!.description).toContain(`EN ÇOK ${SELECTION_LIMITS.summary}`);
    expect(properties.agents!.items!.properties.reason!.description).toContain(
      `EN ÇOK ${SELECTION_LIMITS.reason}`,
    );
    expect(properties.agents!.items!.properties.responsibility!.description).toContain(
      `EN ÇOK ${SELECTION_LIMITS.responsibility}`,
    );
    expect(properties.skills!.items!.properties.reason!.description).toContain(
      `EN ÇOK ${SELECTION_LIMITS.reason}`,
    );
    expect(properties.steps!.items!.properties.title!.description).toContain(
      `EN ÇOK ${SELECTION_LIMITS.stepTitle}`,
    );
    // Stated, not demanded: an overrun is still clipped, never a schema failure.
    expect(JSON.stringify(SELECTION_OUTPUT_SCHEMA)).not.toContain('maxLength');
    // The limits are the contract's.
    expect(TaskSelection.shape.summary.maxLength).toBe(SELECTION_LIMITS.summary);

    const { app, provider } = await agentChat();
    provider.script = agentScript(provider, [{ structured: SELECTION }]);
    await post(app, '/api/orchestration/select', { task: 'Bir metin yaz' });
    const prompt = provider.calls[0]!.prompt;
    expect(prompt).toContain('UZUNLUK SINIRLARI');
    expect(prompt).toContain(`\`summary\` en çok ${SELECTION_LIMITS.summary}`);
    expect(prompt).toContain(
      `\`agents[].reason\` ve \`skills[].reason\` en çok ${SELECTION_LIMITS.reason}`,
    );
  });
});

describe('4 · a handoff with a task starts the new agent by itself', () => {
  const TASK = 'Form doğrulama için bir skill taslağı yaz; kapsam: giriş formu.';
  const handoff = (agentId: string, continueWith?: string) => ({
    tool: 'conversation.handoff',
    args: { agentId, reason: 'Skill yazımı', ...(continueWith ? { continueWith } : {}) },
  });

  it('records the task as a system message and answers it as the new agent', async () => {
    const { app, provider, events } = await agentChat();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [handoff('skill-architect', TASK), { text: 'Devrediyorum.' }],
      'skill-architect': [{ text: 'Taslağa başladım.' }],
    });
    const first = await create(app, 'bir skill yazalım');
    const id = first.conversation.id;
    await waitFor(() => provider.calls.length === 2);
    await idle(app, id);
    expect(resultsOf(provider, 'conversation.handoff')[0]!.text).toContain('kendiliğinden başlar');

    const { messages, conversation } = await detail(app, id);
    expect(conversation.agentId).toBe('skill-architect');
    expect(messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'system',
      'assistant',
    ]);
    // Not a fake user message: the instruction is a system message, the only user message is
    // the one the user wrote.
    const [, , instruction, answer] = messages;
    expect(textOf(instruction!)).toBe(TASK);
    expect(answer).toMatchObject({
      agentId: 'skill-architect',
      replyTo: instruction!.id,
      status: 'completed',
    });
    expect(textOf(answer!)).toBe('Taslağa başladım.');

    // The new agent: its own prompt, a new session, the visible history, the framed task.
    const input = provider.calls[1]!;
    expect(agentOf(input)).toBe('skill-architect');
    expect(input.session).toEqual({ id: null, resumeAt: null });
    expect(input.prompt).toBe(handoffPrompt(TASK));
    expect(input.history).toEqual([
      { role: 'user', text: 'bir skill yazalım' },
      { role: 'assistant', text: 'Devrediyorum.' },
    ]);
    const run = runOf(app, answer!.agentRunId!);
    expect(run).toMatchObject({ agentId: 'skill-architect', status: 'completed' });

    const created = ofType(events, 'message.created').filter((event) => event.sessionId === id);
    expect(created.map((event) => event.payload.role)).toEqual(['user', 'system']);
    const types = events.filter((event) => event.sessionId === id).map((event) => event.type);
    expect(types.indexOf('conversation.handoff')).toBeLessThan(
      types.lastIndexOf('message.started'),
    );

    // Later turns still see the instruction where it happened.
    await sendDone(app, id, 'devam');
    expect(provider.calls[2]!.history).toEqual([
      { role: 'user', text: 'bir skill yazalım' },
      { role: 'assistant', text: 'Devrediyorum.' },
      { role: 'user', text: handoffPrompt(TASK) },
      { role: 'assistant', text: 'Taslağa başladım.' },
    ]);
  });

  it('continues at most once per user message: no ping-pong between agents', async () => {
    const tools = [...ALL_WORKING_TOOLS];
    const { app, provider } = await agentChat({
      agents: {
        ...fixtureAgents(),
        ping: agentMd('ping', { tools }),
        pong: agentMd('pong', { tools }),
      },
    });
    provider.script = byAgent(provider, {
      ping: [handoff('pong', 'Sıra sende.'), { text: 'ping bitti' }],
      pong: [handoff('ping', 'Sıra yine sende.'), { text: 'pong bitti' }],
    });
    const first = await create(app, 'başla', { agentId: 'ping' });
    const id = first.conversation.id;
    await waitFor(() => provider.calls.length === 2);
    await idle(app, id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // ping → pong started by itself; pong's handoff is applied but starts nothing.
    expect(provider.calls.map(agentOf)).toEqual(['ping', 'pong']);
    const results = resultsOf(provider, 'conversation.handoff');
    expect(results[0]!.text).toContain('kendiliğinden başlar');
    expect(results[1]!.text).toContain('Otomatik devam UYGULANMADI');
    const after = await detail(app, id);
    expect(after.conversation.agentId).toBe('ping');
    expect(after.conversation.activeMessageId).toBeNull();
    expect(after.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'system',
      'assistant',
    ]);
    // Retrying the answer a handoff started is still not a user message: it cannot chain either.
    provider.script = byAgent(provider, {
      ping: [handoff('pong', 'Bir daha.'), { text: 'ping yine' }],
      pong: [{ text: 'pong' }],
    });
    await sendDone(app, id, 'devam');
    await waitFor(() => provider.calls.length === 4);
    await idle(app, id);
    const last = (await detail(app, id)).messages.at(-1)!;
    const retried = await post(app, `/api/conversations/${id}/messages/${last.id}/retry`, {
      clientRequestId: rid(),
    });
    expect(retried.statusCode, retried.body).toBe(202);
    await idle(app, id);
    expect(provider.calls.at(-1)!.prompt).toBe(handoffPrompt('Bir daha.'));
    expect(agentOf(provider.calls.at(-1)!)).toBe('pong');
  });

  it('nothing starts when the handing-off answer is stopped', async () => {
    const { app, provider } = await agentChat();
    provider.script = async function* (input) {
      const tool = input.profile!.tools.find((spec) => spec.id === 'conversation.handoff')!;
      await tool.run({ agentId: 'skill-architect', reason: 'x', continueWith: TASK });
      yield* stall(['yazıyorum'])(input, 1);
    };
    const first = await create(app, 'bir skill yazalım');
    const id = first.conversation.id;
    await waitFor(() => provider.calls.length === 1);
    expect((await post(app, `/api/conversations/${id}/cancel`)).statusCode).toBe(200);
    await idle(app, id);
    const after = await detail(app, id);
    expect(after.conversation.agentId).toBe('qa-orchestrator');
    expect(after.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(provider.calls).toHaveLength(1);
  });

  it('without a task the new agent waits; an overlong task is refused; a question waits', async () => {
    const { app, provider } = await agentChat();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        handoff('skill-architect', 'x'.repeat(HANDOFF_CONTINUE_MAX + 1)),
        handoff('skill-architect'),
        { text: 'Devrediyorum.' },
      ],
    });
    const first = await createDone(app, 'bir skill yazalım');
    const results = resultsOf(provider, 'conversation.handoff');
    expect(results[0]).toMatchObject({
      isError: true,
      text: expect.stringContaining(`en çok ${HANDOFF_CONTINUE_MAX} karakter`),
    });
    expect(results[1]!.text).toContain('SONRAKİ iletisini yanıtlar');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(provider.calls).toHaveLength(1);
    expect((await detail(app, first.conversation.id)).messages).toHaveLength(2);

    // A question asked in the same answer waits for the user: no automatic start.
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'user.ask', args: { questions: [{ text: 'Hangi form?' }] } },
        handoff('skill-architect', TASK),
        { text: 'Sordum ve devrettim.' },
      ],
    });
    const second = await createDone(app, 'bir skill daha');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = await detail(app, second.conversation.id);
    expect(after.conversation.agentId).toBe('skill-architect');
    expect(after.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    const answer = await getMessage(app, second.conversation.id, second.assistantMessage.id);
    expect(answer.parts.some((part) => part.type === 'handoff')).toBe(true);
  });
});

describe('5 · a saved skill reaches a run: the answer says how, run.start can carry it', () => {
  const BASE = 'http://127.0.0.1:8930';
  const UI_TOOLS = ['run.case', 'browser.open', 'browser.act', 'browser.assert'];

  async function setup() {
    const built = await agentChat({
      agents: {
        ...fixtureAgents(),
        'qa-orchestrator': agentMd('qa-orchestrator', {
          tools: [...ALL_WORKING_TOOLS, 'run.start', 'run.finish'],
          skills: ['form-validation'],
        }),
        'ui-test-expert': agentMd('ui-test-expert', { tools: UI_TOOLS }),
      },
    });
    const fake = new FakeRunTools();
    built.app.studio.agents.useExecution(fake);
    return { ...built, fake };
  }

  it('skill.save tells both ways to get the skill used', async () => {
    const { app, provider } = await agentChat();
    const markdown = FIXTURE_SKILLS['form-validation']!.replace(
      'name: form-validation',
      'name: yeni-skill',
    );
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'skill.draft', args: { name: 'yeni-skill', markdown } },
        { tool: 'skill.save', args: { name: 'yeni-skill' } },
        { text: 'kaydettim' },
      ],
    });
    await createDone(app, 'skill yaz ve kaydet');
    const saved = resultsOf(provider, 'skill.save')[0]!;
    expect(saved.isError).toBeUndefined();
    expect(saved.text).toContain('Kaydedildi: "yeni-skill" revizyon 1.');
    expect(saved.text).toContain('"Atanmış skill\'ler"');
    expect(saved.text).toContain('`skills: ["yeni-skill"]`');
    expect(saved.text).toContain('KULLANILMAZ');
  });

  it('run.start `skills` gives the skill to the executing experts of that run only', async () => {
    const { app, provider, fake } = await setup();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'run.start', args: { title: 'Giriş', baseUrl: BASE, skills: ['api-contract'] } },
        { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'Girişi sına.' } },
        { tool: 'agent.run', args: { agentId: 'plain-writer', task: 'Özet yaz.' } },
        { text: 'bitti' },
      ],
    });
    const result = await createDone(app, 'api-contract skill ile testi çalıştır');
    const started = resultsOf(provider, 'run.start')[0]!;
    expect(started.isError).toBeUndefined();
    expect(started.text).toContain("Koşuya özel skill'ler: api-contract (revizyon 1)");
    expect(started.text).toContain('Kalıcı atama YAPILMADI');

    // The run record: the opener's own skill is its own, the run-scoped one belongs to no agent.
    const run = fake.active(result.conversation.id)!;
    expect(run.skills.map((skill) => [skill.name, skill.agentId])).toEqual([
      ['form-validation', 'qa-orchestrator'],
      ['api-contract', null],
    ]);

    // The executing expert really got the text, without any assignment.
    const expert = provider.calls.find((call) => agentOf(call) === 'ui-test-expert')!;
    expect(expert.profile!.systemPrompt).toContain('API-SKILL-GÖVDESİ');
    const runs = app.studio.agents.runs
      .listByConversation(result.conversation.id)
      .filter((item) => item.parentRunId !== null);
    expect(runs.find((item) => item.agentId === 'ui-test-expert')!.skills).toEqual([
      { name: 'api-contract', revision: 1 },
    ]);
    expect(app.studio.agents.service.load('ui-test-expert')!.definition.skills).toEqual([]);
    // An agent that cannot execute does not get it, and the result says so.
    const writer = provider.calls.find((call) => agentOf(call) === 'plain-writer')!;
    expect(writer.profile!.systemPrompt).not.toContain('API-SKILL-GÖVDESİ');
    const [toExpert, toWriter] = resultsOf(provider, 'agent.run');
    expect(toExpert!.text).toContain(
      'koşuya özel skill bu ajana tam metniyle verildi: api-contract',
    );
    expect(toWriter!.text).toContain('koşuya özel skill bu ajana VERİLMEDİ: api-contract');

    // A later turn of the same live run still carries it; a second start cannot add skills.
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'run.start',
          args: { title: 'Giriş', baseUrl: BASE, skills: ['form-validation'] },
        },
        { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'Sürdür.' } },
        { text: 'bitti' },
      ],
    });
    await sendDone(app, result.conversation.id, 'devam et');
    expect(resultsOf(provider, 'run.start')[1]!.text).toContain('bu koşuya EKLENMEDİ');
    const again = provider.calls.filter((call) => agentOf(call) === 'ui-test-expert')[1]!;
    expect(again.profile!.systemPrompt).toContain('API-SKILL-GÖVDESİ');
    expect(again.profile!.systemPrompt).not.toContain('FORM-SKILL-GÖVDESİ');
  });

  it('a skill that is not saved, valid and unarchived opens no run', async () => {
    const { app, provider, fake } = await setup();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'run.start', args: { title: 'Giriş', baseUrl: BASE, skills: ['taslak-skill'] } },
        { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'Girişi sına.' } },
        { text: 'açılamadı' },
      ],
    });
    const result = await createDone(app, 'taslak-skill ile çalıştır');
    const refused = resultsOf(provider, 'run.start')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Koşu AÇILMADI');
    expect(refused.text).toContain('"taslak-skill": bu adla KAYITLI bir skill yok');
    expect(fake.calls.filter((call) => call.method === 'start')).toHaveLength(0);
    expect(fake.active(result.conversation.id)).toBeNull();
    expect(resultsOf(provider, 'agent.run')[0]!.text).not.toContain('koşuya özel');
  });

  it('the run.start tool documents the list', async () => {
    const { app, provider } = await setup();
    await createDone(app, 'merhaba');
    const start = provider.calls[0]!.profile!.tools.find((tool) => tool.id === 'run.start')!;
    expect(start.description).toContain('YALNIZ BU KOŞU');
    expect(start.input.skills!.description).toContain('["form-validation"]');
  });
});
