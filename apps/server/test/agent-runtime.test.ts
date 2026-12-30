import { describe, expect, it } from 'vitest';
import {
  AgentQuestion,
  AgentRun,
  AgentRunListResponse,
  Conversation,
  ConversationWorkspace,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import {
  agentChat,
  agentMd,
  agentOf,
  byAgent,
  FIXTURE_SKILLS,
  fixtureAgents,
  resultsOf,
  runEnded,
  runOf,
  writeLibrary,
} from './agent-helpers.ts';
import {
  accepted,
  chat,
  connect,
  count,
  create,
  createDone,
  detail,
  expectApiError,
  getMessage,
  idle,
  ofType,
  post,
  rid,
  send,
  sendDone,
  textOf,
} from './chat-helpers.ts';
import { agentScript, ScriptedProvider, stall } from './fake-provider.ts';
import { listen, tempDir, waitFor } from './helpers.ts';

function setAgent(app: FastifyInstance, conversationId: string, agentId: string | null) {
  return app.inject({
    method: 'PUT',
    url: `/api/conversations/${conversationId}/agent`,
    payload: { agentId },
  });
}

describe('conversations with an agent', () => {
  it('a new conversation gets the default orchestrator when it can run', async () => {
    const { app, provider, events } = await agentChat();
    const result = await createDone(app, 'merhaba');
    expect(result.conversation.agentId).toBe('qa-orchestrator');
    expect(result.assistantMessage).toMatchObject({ agentId: 'qa-orchestrator' });
    const runId = result.assistantMessage.agentRunId!;
    expect(runId).toBeTruthy();

    const input = provider.calls[0]!;
    expect(agentOf(input)).toBe('qa-orchestrator');
    expect(input.profile!.maxTurns).toBe(12);
    expect(input.ephemeral).toBe(false);

    const message = await getMessage(app, result.conversation.id, result.assistantMessage.id);
    const run = runOf(app, runId);
    expect(run).toMatchObject({
      agentId: 'qa-orchestrator',
      agentName: 'QA Orchestrator',
      agentRevision: 1,
      conversationId: result.conversation.id,
      messageId: message.id,
      parentRunId: null,
      taskType: 'general',
      input: 'merhaba',
      status: 'completed',
      providerKind: 'claude-local',
      model: 'alpha',
      output: textOf(message),
      error: null,
      toolCalls: [],
    });
    expect(run.usage).toEqual(message.usage);
    expect(run.finishedAt).not.toBeNull();
    expect(ofType(events, 'agent.run.started')[0]!.payload).toEqual({
      runId,
      agentId: 'qa-orchestrator',
      conversationId: result.conversation.id,
      messageId: message.id,
      parentRunId: null,
      testRunId: null,
    });
    expect(ofType(events, 'agent.run.completed')).toHaveLength(1);
    // The run ends before the message does.
    const types = events.map((event) => event.type);
    expect(types.indexOf('agent.run.completed')).toBeLessThan(types.indexOf('message.completed'));
  });

  it('agentId null is a plain chat: no profile, no run', async () => {
    const { app, provider } = await agentChat();
    const result = await createDone(app, 'düz', { agentId: null });
    expect(result.conversation.agentId).toBeNull();
    expect(result.assistantMessage).toMatchObject({ agentId: null, agentRunId: null });
    expect(provider.calls[0]!.profile).toBeUndefined();
    expect(count(app, 'agent_runs')).toBe(0);
  });

  it('without a runnable orchestrator the default is a plain chat', async () => {
    const without = await agentChat({ agents: { 'plain-writer': agentMd('plain-writer') } });
    expect((await createDone(without.app, 'a')).conversation.agentId).toBeNull();

    const disabled = await agentChat({
      agents: { 'qa-orchestrator': agentMd('qa-orchestrator', { status: 'disabled' }) },
    });
    expect((await createDone(disabled.app, 'a')).conversation.agentId).toBeNull();

    // A provider that cannot call tools cannot run the orchestrator: plain chat, as before FAZ 3.
    const toolless = await chat({ config: { libraryDir: writeLibrary(fixtureAgents(), {}) } });
    expect((await createDone(toolless.app, 'a')).conversation.agentId).toBeNull();
    expect(toolless.provider.calls[0]!.profile).toBeUndefined();
  });

  it('gives the agent the full text of its assigned skills and records exactly those', async () => {
    const { app, provider } = await agentChat();
    const result = await createDone(app, 'giriş formunu sına', { agentId: 'ui-test-expert' });
    const prompt = provider.calls[0]!.profile!.systemPrompt;
    expect(prompt).toContain(FIXTURE_SKILLS['form-validation']!.trimEnd());
    expect(prompt).toContain('<skill name="form-validation" revision="1">');
    expect(prompt).not.toContain('API-SKILL-GÖVDESİ');

    const run = runOf(app, result.assistantMessage.agentRunId!);
    expect(run.skills).toEqual([{ name: 'form-validation', revision: 1 }]);
    expect(run.skippedSkills).toBeUndefined();
    // Offered = definition ∩ working on this server (the app wires an execution engine).
    expect(run.tools).toEqual([
      'skill.list',
      'skill.read',
      'plan.submit',
      'user.ask',
      'agent.run',
      'browser.open',
    ]);
    expect(provider.calls[0]!.profile!.tools.map((tool) => tool.id)).toEqual(run.tools);
    expect(prompt).toContain('`browser.open`');
    expect(prompt).not.toContain('ÇALIŞMAYAN araçlar');

    // Without an engine the browser tool is not offered, and the prompt says so.
    app.studio.agents.useExecution(null);
    const offline = await createDone(app, 'yeniden', { agentId: 'ui-test-expert' });
    const offlineRun = runOf(app, offline.assistantMessage.agentRunId!);
    expect(offlineRun.tools).toEqual([
      'skill.list',
      'skill.read',
      'plan.submit',
      'user.ask',
      'agent.run',
    ]);
    expect(provider.calls[1]!.profile!.tools.map((tool) => tool.id)).toEqual(offlineRun.tools);
    expect(provider.calls[1]!.profile!.systemPrompt).toContain(
      '`browser.open`: Sayfa aç (yürütme motoru bağlı değil)',
    );
  });

  it('records the skills actually used: the current revision, and why others were left out', async () => {
    const { app, provider } = await agentChat({
      agents: {
        solo: agentMd('solo', { skills: ['form-validation', 'ghost', 'shelved', 'broken'] }),
      },
      skills: {
        ...FIXTURE_SKILLS,
        shelved: FIXTURE_SKILLS['api-contract']!.replace('name: api-contract', 'name: shelved'),
        broken: 'no frontmatter',
      },
    });
    expect((await post(app, '/api/skills/shelved/archive', { archived: true })).statusCode).toBe(
      200,
    );
    const edited = FIXTURE_SKILLS['form-validation']!.replace(
      'FORM-SKILL-GÖVDESİ',
      'FORM-SKILL-V2',
    );
    const put = await app.inject({
      method: 'PUT',
      url: '/api/skills/form-validation',
      payload: { markdown: edited, baseRevision: 1 },
    });
    expect(put.statusCode, put.body).toBe(200);

    const result = await createDone(app, 'iş', { agentId: 'solo' });
    const run = runOf(app, result.assistantMessage.agentRunId!);
    expect(run.skills).toEqual([{ name: 'form-validation', revision: 2 }]);
    expect(run.skippedSkills).toEqual([
      { name: 'ghost', reason: 'missing' },
      { name: 'shelved', reason: 'archived' },
      { name: 'broken', reason: 'invalid' },
    ]);
    const prompt = provider.calls[0]!.profile!.systemPrompt;
    expect(prompt).toContain('FORM-SKILL-V2');
    expect(prompt).not.toContain('API-SKILL-GÖVDESİ');
  });

  it('refuses an agent that cannot run, and stores nothing', async () => {
    const { app, provider } = await agentChat({
      agents: {
        off: agentMd('off', { status: 'disabled' }),
        old: agentMd('old', { status: 'archived' }),
        // Names a tool outside the catalogue: the definition is invalid and never runnable.
        shell: agentMd('shell', { tools: ['skill.read', 'Bash'] }),
      },
    });
    for (const agentId of ['off', 'old', 'shell', 'nobody']) {
      const error = expectApiError(
        await post(app, '/api/conversations', { text: 'x', clientRequestId: rid(), agentId }),
        409,
        'conflict',
      );
      expect(error.message).toContain(agentId === 'off' || agentId === 'old' ? agentId : agentId);
    }
    expect(() => app.studio.agents.runtime.prepare('shell', 'claude-local')).toThrow(/geçersiz/);
    expect(count(app, 'conversations')).toBe(0);
    expect(count(app, 'messages')).toBe(0);
    expect(count(app, 'agent_runs')).toBe(0);
    expect(provider.calls).toHaveLength(0);
  });

  it('an agent that stops being runnable refuses the next message with the reason', async () => {
    const { app } = await agentChat();
    const first = await createDone(app, 'bir', { agentId: 'plain-writer' });
    expect(
      (await post(app, '/api/agents/plain-writer/status', { status: 'disabled' })).statusCode,
    ).toBe(200);
    const error = expectApiError(
      await post(app, `/api/conversations/${first.conversation.id}/messages`, {
        text: 'iki',
        clientRequestId: rid(),
      }),
      409,
      'conflict',
    );
    expect(error.message).toContain('devre dışı');
    expect(error.details?.[0]).toEqual({ path: 'kind', message: 'agent_unusable' });
    expect((await detail(app, first.conversation.id)).messages).toHaveLength(2);
  });

  it('the API-key provider (no tool use) refuses agents with tools and runs agents without', async () => {
    const provider = new ScriptedProvider('anthropic-api');
    const { app } = await chat({
      provider,
      config: { libraryDir: writeLibrary(fixtureAgents(), FIXTURE_SKILLS) },
    });
    const refused = expectApiError(
      await post(app, '/api/conversations', {
        text: 'x',
        clientRequestId: rid(),
        providerKind: 'anthropic-api',
        agentId: 'ui-test-expert',
      }),
      409,
      'conflict',
    );
    expect(refused.message).toContain('araç kullanımı yok');
    expect(count(app, 'conversations')).toBe(0);

    const ok = await createDone(app, 'yaz', {
      providerKind: 'anthropic-api',
      agentId: 'plain-writer',
    });
    expect(ok.conversation.agentId).toBe('plain-writer');
    expect(provider.calls[0]!.profile!.tools).toEqual([]);
    expect(runOf(app, ok.assistantMessage.agentRunId!).status).toBe('completed');
  });

  it('a denied tool call is not run, and is reported everywhere', async () => {
    const { app, provider, events } = await agentChat();
    provider.script = agentScript(provider, [
      { text: 'deniyorum ' },
      { tool: 'Bash', args: { command: 'ls' } },
      { text: 'yapamadım' },
    ]);
    const result = await createDone(app, 'dosyaları listele', { agentId: 'ui-test-expert' });
    const message = await getMessage(app, result.conversation.id, result.assistantMessage.id);
    expect(message.parts).toEqual([
      { type: 'text', text: 'deniyorum ' },
      {
        type: 'tool_activity',
        toolUseId: expect.any(String),
        tool: 'Bash',
        summary: 'izin verilmeyen araç',
        status: 'denied',
      },
      { type: 'text', text: 'yapamadım' },
    ]);
    const denied = ofType(events, 'tool.denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]!.payload).toMatchObject({
      conversationId: result.conversation.id,
      messageId: message.id,
      runId: message.agentRunId,
      tool: 'Bash',
    });
    expect(denied[0]!.payload.reason).toContain('çalıştırılmadı');
    expect(ofType(events, 'tool.completed')).toHaveLength(0);
    const run = runOf(app, message.agentRunId!);
    expect(run.toolCalls).toHaveLength(1);
    expect(run.toolCalls[0]).toMatchObject({ tool: 'Bash', status: 'denied' });
    expect(run.toolCalls[0]!.finishedAt).not.toBeNull();
    expect(provider.toolResults).toEqual([{ tool: 'Bash', result: null }]);
  });

  it('builds the answer as a list of parts and streams each text part with its own index', async () => {
    const { app, provider, events } = await agentChat();
    const port = await listen(app);
    const client = await connect(port);
    provider.script = agentScript(provider, [
      { text: 'önce ' },
      { text: 'bakıyorum' },
      { tool: 'skill.list' },
      { text: 'sonra ' },
      { text: 'yazıyorum' },
    ]);
    const result = await createDone(app, 'listele', { agentId: 'ui-test-expert' });
    const message = await getMessage(app, result.conversation.id, result.assistantMessage.id);
    expect(message.parts).toEqual([
      { type: 'text', text: 'önce bakıyorum' },
      {
        type: 'tool_activity',
        toolUseId: expect.any(String),
        tool: 'skill.list',
        summary: 'skill listesi',
        status: 'succeeded',
      },
      { type: 'text', text: 'sonra yazıyorum' },
    ]);
    expect(textOf(message)).toBe('önce bakıyorumsonra yazıyorum');

    await waitFor(() => client.events().some((event) => event.type === 'message.completed'));
    const deltas = client.deltas(message.id);
    const rebuilt = new Map<number, string>();
    for (const delta of deltas) {
      expect(delta.offset).toBe((rebuilt.get(delta.partIndex) ?? '').length);
      rebuilt.set(delta.partIndex, (rebuilt.get(delta.partIndex) ?? '') + delta.text);
    }
    expect([...rebuilt.entries()]).toEqual([
      [0, 'önce bakıyorum'],
      [2, 'sonra yazıyorum'],
    ]);
    // Text written before the tool call reached the clients before the tool event did.
    const frames = client.messages;
    const firstDelta = frames.findIndex((frame) => frame.kind === 'delta');
    const toolStarted = frames.findIndex(
      (frame) => frame.kind === 'event' && frame.event.type === 'tool.started',
    );
    expect(firstDelta).toBeGreaterThanOrEqual(0);
    expect(firstDelta).toBeLessThan(toolStarted);

    expect(ofType(events, 'tool.started')[0]!.payload).toMatchObject({
      tool: 'skill.list',
      summary: 'skill listesi',
      messageId: message.id,
    });
    expect(ofType(events, 'tool.completed')).toHaveLength(1);
    expect(runOf(app, message.agentRunId!).toolCalls[0]).toMatchObject({
      tool: 'skill.list',
      status: 'completed',
      summary: 'skill listesi',
    });
  });

  it('shows the parts of a streaming answer and closes a call that never ended as failed', async () => {
    const { app, provider, events } = await agentChat();
    provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'başladı ' };
      yield {
        type: 'tool',
        phase: 'started',
        toolUseId: 'hung-1',
        tool: 'skill.read',
        summary: 'skill: x',
      };
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve()));
    };
    const result = await create(app, 'takıl', { agentId: 'ui-test-expert' });
    const id = result.conversation.id;
    await waitFor(() => ofType(events, 'tool.started').length === 1);
    const live = await getMessage(app, id, result.assistantMessage.id);
    expect(live.status).toBe('streaming');
    expect(live.parts).toEqual([
      { type: 'text', text: 'başladı ' },
      {
        type: 'tool_activity',
        toolUseId: 'hung-1',
        tool: 'skill.read',
        summary: 'skill: x',
        status: 'running',
      },
    ]);
    expect(runOf(app, result.assistantMessage.agentRunId!).toolCalls[0]!.status).toBe('running');

    await post(app, `/api/conversations/${id}/cancel`);
    await idle(app, id);
    const done = await getMessage(app, id, result.assistantMessage.id);
    expect(done.status).toBe('cancelled');
    expect(done.parts[1]).toMatchObject({ type: 'tool_activity', status: 'failed' });
    const run = runOf(app, done.agentRunId!);
    expect(run.status).toBe('cancelled');
    expect(run.toolCalls[0]).toMatchObject({ status: 'failed' });
    expect(ofType(events, 'tool.failed')).toHaveLength(1);
    expect(ofType(events, 'agent.run.cancelled')[0]!.payload).toMatchObject({ reason: 'user' });
  });

  it('a failed answer fails the run with the same error', async () => {
    const { app, provider, events } = await agentChat();
    provider.script = async function* () {
      yield { type: 'text', text: 'yarım' };
      yield { type: 'error', error: { code: 'network', message: 'ağ koptu', retryable: true } };
    };
    const result = await createDone(app, 'x', { agentId: 'plain-writer' });
    const run = runOf(app, result.assistantMessage.agentRunId!);
    expect(run).toMatchObject({
      status: 'failed',
      output: 'yarım',
      error: { code: 'network', message: 'ağ koptu', retryable: true },
    });
    expect(ofType(events, 'agent.run.failed')[0]!.payload.error.code).toBe('network');
  });

  it('retry and edit start a new run for the new answer', async () => {
    const { app } = await agentChat();
    const first = await createDone(app, 'bir', { agentId: 'plain-writer' });
    const id = first.conversation.id;
    const retried = accepted(
      await post(app, `/api/conversations/${id}/messages/${first.assistantMessage.id}/retry`, {
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    expect(retried.assistantMessage.agentRunId).not.toBe(first.assistantMessage.agentRunId);
    expect(runOf(app, retried.assistantMessage.agentRunId!)).toMatchObject({
      status: 'completed',
      input: 'bir',
    });
    const edited = accepted(
      await post(app, `/api/conversations/${id}/messages/${first.userMessage.id}/edit`, {
        text: 'bir (düzeltildi)',
        clientRequestId: rid(),
      }),
    );
    await idle(app, id);
    expect(runOf(app, edited.assistantMessage.agentRunId!).input).toBe('bir (düzeltildi)');
    const runs = AgentRunListResponse.parse(
      (await app.inject({ method: 'GET', url: `/api/agent-runs?conversationId=${id}` })).json(),
    );
    expect(runs.items.map((run) => run.status)).toEqual(['completed', 'completed', 'completed']);
    expect((await detail(app, id)).messages).toHaveLength(2);
  });

  it('continues the provider session across turns of the same agent', async () => {
    const { app, provider } = await agentChat();
    const first = await createDone(app, 'bir', { agentId: 'plain-writer' });
    await sendDone(app, first.conversation.id, 'iki');
    expect(provider.calls[1]!.session.id).toBe('s1');
    expect(agentOf(provider.calls[1]!)).toBe('plain-writer');
  });
});

describe('handoff and agent switch', () => {
  it('conversation.handoff moves the conversation when the answer completes', async () => {
    const { app, provider, events } = await agentChat();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'conversation.handoff',
          args: { agentId: 'skill-architect', reason: 'Skill yazımı gerekiyor' },
        },
        { text: 'Sizi skill mimarına devrediyorum.' },
      ],
    });
    const first = await create(app, 'bir skill yazalım');
    const id = first.conversation.id;
    await idle(app, id);
    expect(resultsOf(provider, 'conversation.handoff')[0]).toMatchObject({
      text: expect.stringContaining('skill-architect'),
    });
    const after = (await detail(app, id)).conversation;
    expect(after.agentId).toBe('skill-architect');
    const handoff = ofType(events, 'conversation.handoff');
    expect(handoff).toHaveLength(1);
    expect(handoff[0]!.payload).toEqual({
      conversationId: id,
      fromAgentId: 'qa-orchestrator',
      toAgentId: 'skill-architect',
      reason: 'Skill yazımı gerekiyor',
    });
    const types = events.filter((event) => event.sessionId === id).map((event) => event.type);
    expect(types.indexOf('message.completed')).toBeLessThan(types.indexOf('conversation.handoff'));
    expect(types.at(-1)).toBe('conversation.updated');
    // The answer that handed over still belongs to the agent that wrote it, and it keeps the
    // reason: the live event is gone after a reload, the stored part is not.
    const answer = await getMessage(app, id, first.assistantMessage.id);
    expect(answer.agentId).toBe('qa-orchestrator');
    expect(answer.parts.filter((part) => part.type === 'handoff')).toEqual([
      {
        type: 'handoff',
        fromAgentId: 'qa-orchestrator',
        toAgentId: 'skill-architect',
        reason: 'Skill yazımı gerekiyor',
      },
    ]);
    expect(answer.parts.at(-1)!.type).toBe('handoff');

    // The next turn is the new agent's: its own prompt, a new provider session, visible history only.
    const second = await sendDone(app, id, "form doğrulama skill'i");
    expect(second.assistantMessage.agentId).toBe('skill-architect');
    const input = provider.calls[1]!;
    expect(agentOf(input)).toBe('skill-architect');
    expect(input.session).toEqual({ id: null, resumeAt: null });
    expect(input.history).toEqual([
      { role: 'user', text: 'bir skill yazalım' },
      { role: 'assistant', text: 'Sizi skill mimarına devrediyorum.' },
    ]);
  });

  it('refuses a handoff to itself, to an unknown or to a disabled agent; nothing changes', async () => {
    const { app, provider, events } = await agentChat({
      agents: { ...fixtureAgents(), off: agentMd('off', { status: 'disabled' }) },
    });
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'conversation.handoff', args: { agentId: 'qa-orchestrator', reason: 'x' } },
        { tool: 'conversation.handoff', args: { agentId: 'ghost', reason: 'x' } },
        { tool: 'conversation.handoff', args: { agentId: 'off', reason: 'x' } },
        { text: 'devredemedim' },
      ],
    });
    const first = await createDone(app, 'devret');
    expect(resultsOf(provider, 'conversation.handoff').map((result) => result.isError)).toEqual([
      true,
      true,
      true,
    ]);
    expect((await detail(app, first.conversation.id)).conversation.agentId).toBe('qa-orchestrator');
    expect(ofType(events, 'conversation.handoff')).toHaveLength(0);
  });

  it('a handoff asked for in an answer that did not complete is not applied', async () => {
    const { app, provider } = await agentChat();
    provider.script = async function* (input) {
      const tool = input.profile!.tools.find((spec) => spec.id === 'conversation.handoff')!;
      await tool.run({ agentId: 'skill-architect', reason: 'x' });
      yield { type: 'error', error: { code: 'network', message: 'koptu', retryable: true } };
    };
    const first = await createDone(app, 'devret');
    expect((await detail(app, first.conversation.id)).conversation.agentId).toBe('qa-orchestrator');
    // No handoff happened, so the stored answer does not claim one.
    const answer = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(answer.parts.some((part) => part.type === 'handoff')).toBe(false);
  });

  it('PUT /agent switches the agent, drops the provider session and announces it', async () => {
    const { app, provider, events } = await agentChat();
    const first = await createDone(app, 'bir', { agentId: 'plain-writer' });
    const id = first.conversation.id;
    expect(app.studio.stores.conversations.getConversation(id)!.providerSessionId).toBe('s1');

    const res = await setAgent(app, id, 'ui-test-expert');
    expect(res.statusCode, res.body).toBe(200);
    expect(Conversation.parse(res.json()).agentId).toBe('ui-test-expert');
    expect(app.studio.stores.conversations.getConversation(id)!.providerSessionId).toBeNull();
    expect(provider.forgotten).toEqual(['s1']);
    expect(ofType(events, 'conversation.handoff').at(-1)!.payload).toEqual({
      conversationId: id,
      fromAgentId: 'plain-writer',
      toAgentId: 'ui-test-expert',
      reason: null,
    });
    expect(events.at(-1)!.type).toBe('conversation.updated');

    await sendDone(app, id, 'iki');
    const input = provider.calls[1]!;
    expect(agentOf(input)).toBe('ui-test-expert');
    expect(input.session.id).toBeNull();
    expect(input.history.map((item) => item.text)).toEqual(['bir', 'yanıt: bir']);

    // To plain chat and back; the same agent again is a no-op.
    expect(Conversation.parse((await setAgent(app, id, null)).json()).agentId).toBeNull();
    await sendDone(app, id, 'üç');
    expect(provider.calls[2]!.profile).toBeUndefined();
    const before = events.length;
    expect((await setAgent(app, id, null)).statusCode).toBe(200);
    expect(events.length).toBe(before);
  });

  it('PUT /agent: 409 while an answer runs, 409 for an agent that cannot run, 404 for no conversation', async () => {
    const { app, provider } = await agentChat({
      agents: { ...fixtureAgents(), off: agentMd('off', { status: 'disabled' }) },
    });
    provider.script = stall(['bekle']);
    const first = await create(app, 'bir', { agentId: null });
    const id = first.conversation.id;
    expectApiError(await setAgent(app, id, 'plain-writer'), 409, 'conversation_busy');
    await post(app, `/api/conversations/${id}/cancel`);
    await idle(app, id);
    expectApiError(await setAgent(app, id, 'off'), 409, 'conflict');
    expectApiError(await setAgent(app, id, 'ghost'), 409, 'conflict');
    expectApiError(await setAgent(app, id, 'Bad Id'), 400, 'validation_failed');
    expectApiError(await setAgent(app, 'nope', 'plain-writer'), 404, 'not_found');
    expect((await detail(app, id)).conversation.agentId).toBeNull();
  });
});

describe('standalone agent runs', () => {
  it('POST /api/agents/:id/runs runs the agent in isolation and records it', async () => {
    const { app, provider, events } = await agentChat();
    provider.script = agentScript(provider, [{ tool: 'skill.list' }, { text: 'bağımsız yanıt' }]);
    const res = await post(app, '/api/agents/skill-architect/runs', {
      input: 'skill kütüphanesini özetle',
      taskType: 'skill_review',
    });
    expect(res.statusCode, res.body).toBe(202);
    const started = AgentRun.parse(res.json());
    expect(started).toMatchObject({
      agentId: 'skill-architect',
      status: 'running',
      conversationId: null,
      messageId: null,
      parentRunId: null,
      taskType: 'skill_review',
      // Tools that need a conversation are not offered outside one.
      tools: ['skill.list', 'skill.read'],
    });
    const run = await runEnded(app, started.id);
    expect(run).toMatchObject({ status: 'completed', output: 'bağımsız yanıt' });
    expect(run.toolCalls).toEqual([
      expect.objectContaining({ tool: 'skill.list', status: 'completed' }),
    ]);

    const input = provider.calls[0]!;
    expect(input).toMatchObject({
      prompt: 'skill kütüphanesini özetle',
      history: [],
      ephemeral: true,
      session: { id: null, resumeAt: null },
    });
    expect(input.profile!.systemPrompt).toContain('yalnız sohbet içinde kullanılabilir');

    // Tool events of a run outside a conversation carry the run, not a message.
    expect(ofType(events, 'tool.started')[0]!.payload).toMatchObject({
      conversationId: null,
      messageId: null,
      runId: started.id,
      tool: 'skill.list',
    });
    expect(ofType(events, 'agent.run.completed')[0]!.payload.runId).toBe(started.id);

    const fetched = AgentRun.parse(
      (await app.inject({ method: 'GET', url: `/api/agent-runs/${started.id}` })).json(),
    );
    expect(fetched).toEqual(run);
    const listed = AgentRunListResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/agents/skill-architect/runs' })).json(),
    );
    expect(listed.items.map((item) => item.id)).toEqual([started.id]);
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/agent-runs/nope' }),
      404,
      'not_found',
    );
  });

  it('Düzeltme 8: what the agent said before and after a tool call is two paragraphs of the output', async () => {
    const { app, provider } = await agentChat();
    provider.script = agentScript(provider, [
      { text: 'Listeye ' },
      { text: 'bakıyorum.' },
      { tool: 'skill.list' },
      { text: '**Geçti:** ' },
      { text: '3 skill var.' },
    ]);
    const res = await post(app, '/api/agents/skill-architect/runs', {
      input: 'skill kütüphanesini özetle',
      taskType: 'skill_review',
    });
    const run = await runEnded(app, AgentRun.parse(res.json()).id);
    // Pieces of one text stay as they came; a tool call between two texts is a break.
    expect(run.output).toBe('Listeye bakıyorum.\n\n**Geçti:** 3 skill var.');
  });

  it('refuses runs that cannot start', async () => {
    const { app } = await agentChat({
      agents: { ...fixtureAgents(), off: agentMd('off', { status: 'disabled' }) },
    });
    expectApiError(await post(app, '/api/agents/ghost/runs', { input: 'x' }), 404, 'not_found');
    expectApiError(await post(app, '/api/agents/off/runs', { input: 'x' }), 409, 'conflict');
    expectApiError(
      await post(app, '/api/agents/plain-writer/runs', { input: '  ' }),
      400,
      'validation_failed',
    );
    expectApiError(
      await post(app, '/api/agents/plain-writer/runs', { input: 'x', taskType: 'cooking' }),
      400,
      'validation_failed',
    );
    expect(count(app, 'agent_runs')).toBe(0);
  });

  it('a provider that is not connected refuses the run', async () => {
    const provider = new ScriptedProvider();
    provider.discovery = {
      ...provider.discovery,
      state: 'authentication_required',
      authenticated: false,
    };
    const { app } = await agentChat({ provider });
    expectApiError(
      await post(app, '/api/agents/plain-writer/runs', { input: 'x' }),
      503,
      'provider_unavailable',
    );
    expect(count(app, 'agent_runs')).toBe(0);
  });

  it('uses the skills named in the request instead of the assignment', async () => {
    const { app, provider } = await agentChat();
    const res = await post(app, '/api/agents/ui-test-expert/runs', {
      input: 'x',
      skills: ['api-contract'],
    });
    const run = await runEnded(app, AgentRun.parse(res.json()).id);
    expect(run.skills).toEqual([{ name: 'api-contract', revision: 1 }]);
    const prompt = provider.calls[0]!.profile!.systemPrompt;
    expect(prompt).toContain('API-SKILL-GÖVDESİ');
    expect(prompt).not.toContain('FORM-SKILL-GÖVDESİ');
  });

  it('cancels a running run; cancelling again changes nothing', async () => {
    const { app, provider, events } = await agentChat();
    provider.script = stall(['düşünüyor']);
    const started = AgentRun.parse(
      (await post(app, '/api/agents/plain-writer/runs', { input: 'x' })).json(),
    );
    await waitFor(() => provider.running === 1);
    const res = await post(app, `/api/agent-runs/${started.id}/cancel`);
    expect(res.statusCode, res.body).toBe(200);
    const run = AgentRun.parse(res.json());
    expect(run).toMatchObject({ status: 'cancelled', output: 'düşünüyor' });
    expect(provider.running).toBe(0);
    expect(ofType(events, 'agent.run.cancelled')[0]!.payload).toMatchObject({
      runId: started.id,
      reason: 'user',
    });
    expect(
      AgentRun.parse((await post(app, `/api/agent-runs/${started.id}/cancel`)).json()).status,
    ).toBe('cancelled');
    expect(ofType(events, 'agent.run.cancelled')).toHaveLength(1);
    expectApiError(await post(app, '/api/agent-runs/nope/cancel'), 404, 'not_found');
  });

  it('a run still going when the server stops is recorded as interrupted', async () => {
    const { app, provider } = await agentChat();
    provider.script = stall(['yarım']);
    const started = AgentRun.parse(
      (await post(app, '/api/agents/plain-writer/runs', { input: 'x' })).json(),
    );
    await waitFor(() => provider.running === 1);
    const sqlite = app.studio.database.sqlite;
    const statusBeforeClose = () =>
      (
        sqlite.prepare('SELECT status FROM agent_runs WHERE id = ?').get(started.id) as {
          status: string;
        }
      ).status;
    expect(statusBeforeClose()).toBe('running');
    await app.studio.agents.runtime.shutdown();
    expect(statusBeforeClose()).toBe('interrupted');
  });

  it('runs an unsaved agent draft without touching the saved agent', async () => {
    const { app, provider } = await agentChat();
    const conversation = await createDone(app, 'x', { agentId: null });
    const draft = app.studio.agents.drafts.write({
      conversationId: conversation.conversation.id,
      kind: 'agent',
      name: 'plain-writer',
      content: agentMd('plain-writer', { title: 'Plain Writer', body: 'TASLAK-YÖNERGESİ' }),
      title: 'plain-writer',
    });
    const res = await post(app, '/api/agents/plain-writer/runs', {
      input: 'dene',
      draftId: draft.id,
    });
    expect(res.statusCode, res.body).toBe(202);
    const run = await runEnded(app, AgentRun.parse(res.json()).id);
    expect(run.status).toBe('completed');
    expect(run.agentName).toBe('Plain Writer (taslak 1)');
    expect(provider.calls.at(-1)!.profile!.systemPrompt).toContain('TASLAK-YÖNERGESİ');
    expect(app.studio.agents.service.get('plain-writer').definition.instructions).not.toContain(
      'TASLAK',
    );

    // A draft of another agent, an invalid draft, an unknown draft.
    expectApiError(
      await post(app, '/api/agents/ui-test-expert/runs', { input: 'x', draftId: draft.id }),
      409,
      'conflict',
    );
    app.studio.agents.drafts.updateContent(draft.id, agentMd('plain-writer', { tools: ['Bash'] }));
    expectApiError(
      await post(app, '/api/agents/plain-writer/runs', { input: 'x', draftId: draft.id }),
      409,
      'conflict',
    );
    expectApiError(
      await post(app, '/api/agents/plain-writer/runs', { input: 'x', draftId: 'nope' }),
      404,
      'not_found',
    );
  });
});

describe('questions', () => {
  async function asked(options: Parameters<typeof agentChat>[0] = {}) {
    const built = await agentChat(options);
    built.provider.script = byAgent(built.provider, {
      'qa-orchestrator': (input) =>
        input.prompt.includes('sor')
          ? [
              {
                tool: 'user.ask',
                args: {
                  questions: [
                    { text: 'Hangi ortam?', options: ['test', 'canlı'] },
                    { text: 'Kapsam nedir?' },
                  ],
                },
              },
              { text: 'Yanıtınızı bekliyorum.' },
            ]
          : [{ text: 'teşekkürler' }],
    });
    const first = await createDone(built.app, 'sor bakalım');
    const workspace = ConversationWorkspace.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/conversations/${first.conversation.id}/workspace`,
        })
      ).json(),
    );
    return { ...built, first, question: workspace.questions[0]! };
  }

  it('user.ask stores the question, adds a part and announces it', async () => {
    const { app, provider, events, first, question } = await asked();
    expect(question).toMatchObject({
      conversationId: first.conversation.id,
      messageId: first.assistantMessage.id,
      agentId: 'qa-orchestrator',
      status: 'open',
      answerMessageId: null,
      questions: [
        { id: 'q1', text: 'Hangi ortam?', options: ['test', 'canlı'], multiple: false },
        { id: 'q2', text: 'Kapsam nedir?', options: [], multiple: false },
      ],
    });
    expect(resultsOf(provider, 'user.ask')[0]!.text).toContain('DUR');
    const message = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(message.parts).toContainEqual({ type: 'question', questionId: question.id });
    expect(ofType(events, 'question.asked')[0]!.payload).toEqual({
      questionId: question.id,
      conversationId: first.conversation.id,
      messageId: first.assistantMessage.id,
      testRunId: null,
    });
    const fetched = AgentQuestion.parse(
      (await app.inject({ method: 'GET', url: `/api/questions/${question.id}` })).json(),
    );
    expect(fetched).toEqual(question);
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/questions/nope' }),
      404,
      'not_found',
    );
  });

  it('a message carrying questionId answers it', async () => {
    const { app, events, first, question } = await asked();
    const id = first.conversation.id;
    const answer = await sendDone(app, id, 'test ortamı; yalnız giriş', {
      questionId: question.id,
    });
    const stored = app.studio.agents.questions.get(question.id)!;
    expect(stored).toMatchObject({ status: 'answered', answerMessageId: answer.userMessage.id });
    expect(ofType(events, 'question.answered')).toHaveLength(1);
    expect(ofType(events, 'question.answered')[0]!.payload).toEqual({
      questionId: question.id,
      conversationId: id,
      status: 'answered',
      testRunId: null,
      messageId: question.messageId,
      answerMessageId: answer.userMessage.id,
    });
    // Answered questions stay in the workspace.
    const workspace = ConversationWorkspace.parse(
      (await app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` })).json(),
    );
    expect(workspace.questions.map((q) => q.status)).toEqual(['answered']);

    // Answering it again, a question of another conversation, an unknown question.
    expectApiError(
      await post(app, `/api/conversations/${id}/messages`, {
        text: 'yine',
        clientRequestId: rid(),
        questionId: question.id,
      }),
      409,
      'conflict',
    );
    const other = await createDone(app, 'başka', { agentId: null });
    expectApiError(
      await post(app, `/api/conversations/${other.conversation.id}/messages`, {
        text: 'x',
        clientRequestId: rid(),
        questionId: question.id,
      }),
      404,
      'not_found',
    );
    expectApiError(
      await post(app, `/api/conversations/${id}/messages`, {
        text: 'x',
        clientRequestId: rid(),
        questionId: 'nope',
      }),
      404,
      'not_found',
    );
    expect((await detail(app, id)).messages).toHaveLength(4);
  });

  it('repeating the answering request does not fail on the already answered question', async () => {
    const { app, first, question } = await asked();
    const payload = { text: 'yanıt', clientRequestId: rid(), questionId: question.id };
    const one = accepted(
      await post(app, `/api/conversations/${first.conversation.id}/messages`, payload),
    );
    await idle(app, first.conversation.id);
    const two = accepted(
      await post(app, `/api/conversations/${first.conversation.id}/messages`, payload),
    );
    expect(two.userMessage.id).toBe(one.userMessage.id);
  });

  it('a question can be dismissed; a message without questionId leaves it open', async () => {
    const { app, events, first, question } = await asked();
    await sendDone(app, first.conversation.id, 'başka bir şey');
    expect(app.studio.agents.questions.get(question.id)!.status).toBe('open');
    const res = await post(app, `/api/questions/${question.id}/dismiss`);
    expect(res.statusCode, res.body).toBe(200);
    expect(AgentQuestion.parse(res.json())).toMatchObject({
      status: 'dismissed',
      answerMessageId: null,
    });
    expect(ofType(events, 'question.answered').at(-1)!.payload.status).toBe('dismissed');
    // Idempotent, and no second event.
    expect((await post(app, `/api/questions/${question.id}/dismiss`)).statusCode).toBe(200);
    expect(ofType(events, 'question.answered')).toHaveLength(1);
    expectApiError(await post(app, '/api/questions/nope/dismiss'), 404, 'not_found');
  });

  it('refuses malformed questions without storing anything', async () => {
    const { app, provider } = await agentChat();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'user.ask', args: { questions: [] } },
        { tool: 'user.ask', args: { questions: [{ text: '' }] } },
        { text: 'soramadım' },
      ],
    });
    await createDone(app, 'x');
    expect(resultsOf(provider, 'user.ask').map((result) => result.isError)).toEqual([true, true]);
    expect(count(app, 'agent_questions')).toBe(0);
  });
});

describe('persistence and recovery', () => {
  it('drafts, runs, questions and the conversation agent survive a restart', async () => {
    const dataDir = tempDir();
    const libraryDir = writeLibrary(fixtureAgents(), FIXTURE_SKILLS);
    const one = await agentChat({ dataDir, libraryDir });
    one.provider.script = byAgent(one.provider, {
      'skill-architect': [
        {
          tool: 'skill.draft',
          args: {
            name: 'login-checks',
            markdown: FIXTURE_SKILLS['form-validation']!.replace(
              'name: form-validation',
              'name: login-checks',
            ),
          },
        },
        { tool: 'user.ask', args: { questions: [{ text: 'Kaydedeyim mi?' }] } },
        { text: 'Taslak hazır.' },
      ],
    });
    const first = await createDone(one.app, 'skill yaz', { agentId: 'skill-architect' });
    const id = first.conversation.id;
    const before = ConversationWorkspace.parse(
      (await one.app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` })).json(),
    );
    expect(before.drafts).toHaveLength(1);
    expect(before.questions).toHaveLength(1);
    expect(before.runs).toHaveLength(1);
    await one.app.close();

    const two = await agentChat({ dataDir, libraryDir });
    const after = ConversationWorkspace.parse(
      (await two.app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` })).json(),
    );
    expect(after).toEqual(before);
    expect((await detail(two.app, id)).conversation.agentId).toBe('skill-architect');
    const message = await getMessage(two.app, id, first.assistantMessage.id);
    expect(message.parts.map((part) => part.type)).toEqual([
      'text',
      'tool_activity',
      'draft_ref',
      'tool_activity',
      'question',
      'text',
    ]);
    expect(message).toMatchObject({ agentId: 'skill-architect', agentRunId: before.runs[0]!.id });
    // And the conversation goes on with the same agent.
    await sendDone(two.app, id, 'devam');
    expect(agentOf(two.provider.calls[0]!)).toBe('skill-architect');
  });

  it('a run left running by a crash becomes interrupted at startup', async () => {
    const dataDir = tempDir();
    const libraryDir = writeLibrary(fixtureAgents(), FIXTURE_SKILLS);
    const one = await agentChat({ dataDir, libraryDir });
    const done = await createDone(one.app, 'x', { agentId: 'plain-writer' });
    // What a crash in the middle of a run leaves behind.
    one.app.studio.database.sqlite
      .prepare(
        `UPDATE agent_runs SET status = 'running', finished_at = NULL,
           tool_calls_json = '[{"id":"t1","tool":"skill.read","status":"running","summary":"skill: x","detail":null,"startedAt":"2026-12-19T07:00:00.000Z","finishedAt":null}]'`,
      )
      .run();
    await one.app.close();

    const two = await agentChat({ dataDir, libraryDir });
    await two.app.ready();
    const run = runOf(two.app, done.assistantMessage.agentRunId!);
    expect(run.status).toBe('interrupted');
    expect(run.finishedAt).not.toBeNull();
    expect(run.toolCalls[0]).toMatchObject({ status: 'failed' });
    const cancelled = ofType(two.events, 'agent.run.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.payload).toMatchObject({ runId: run.id, reason: 'shutdown' });
  });

  it('an answer interrupted by a crash also closes its run', async () => {
    const dataDir = tempDir();
    const libraryDir = writeLibrary(fixtureAgents(), FIXTURE_SKILLS);
    const one = await agentChat({ dataDir, libraryDir });
    one.provider.script = stall(['yarım']);
    const started = await create(one.app, 'x', { agentId: 'plain-writer' });
    await waitFor(() => one.provider.running === 1);
    // Copy the database as it is mid-answer: that is what the next process would find.
    const { cpSync } = await import('node:fs');
    const crashed = tempDir();
    one.app.studio.database.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    cpSync(dataDir, crashed, { recursive: true });

    const two = await agentChat({ dataDir: crashed, libraryDir });
    await two.app.ready();
    const message = await getMessage(two.app, started.conversation.id, started.assistantMessage.id);
    expect(message.status).toBe('interrupted');
    expect(runOf(two.app, message.agentRunId!).status).toBe('interrupted');
    expect(
      (await detail(two.app, started.conversation.id)).conversation.activeMessageId,
    ).toBeNull();
  });

  it('deleting a conversation removes its runs, drafts and questions', async () => {
    const { app, provider } = await agentChat();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'user.ask', args: { questions: [{ text: 'Soru?' }] } },
        { text: 'x' },
      ],
    });
    const first = await createDone(app, 'x');
    app.studio.agents.drafts.write({
      conversationId: first.conversation.id,
      kind: 'plan',
      name: null,
      content: '{}',
      title: 'Plan',
    });
    expect([
      count(app, 'agent_runs'),
      count(app, 'workspace_drafts'),
      count(app, 'agent_questions'),
    ]).toEqual([1, 1, 1]);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/conversations/${first.conversation.id}` }))
        .statusCode,
    ).toBe(204);
    expect([
      count(app, 'agent_runs'),
      count(app, 'workspace_drafts'),
      count(app, 'agent_questions'),
    ]).toEqual([0, 0, 0]);
  });

  it('send is unaffected for plain conversations when an agent runtime exists', async () => {
    const { app, provider } = await agentChat();
    const first = await createDone(app, 'bir', { agentId: null });
    const second = await send(app, first.conversation.id, 'iki');
    await idle(app, first.conversation.id);
    expect(second.assistantMessage.agentRunId).toBeNull();
    expect(provider.calls[1]!.profile).toBeUndefined();
  });
});
