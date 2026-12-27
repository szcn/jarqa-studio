/**
 * FAZ 7.1 medium findings around agents (scripted provider, real library):
 *  - D-04 (K-145): an answer's usage includes the runs it delegated, with the split.
 *  - E-04 (K-146): `skill.save` / `agent.save` need the user's approval, as stored.
 */
import { cpSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentQuestion, MessageUsage } from '@studio/contracts';
import type { WorkspaceDraft } from '@studio/contracts';
import { asksToSave, saveApproval } from '../src/agents/save-approval.ts';
import { withDelegated } from '../src/conversations/engine.ts';
import { agentChat, agentMd, byAgent, resultsOf, runOf } from './agent-helpers.ts';
import { FakeRunTools } from './agent-run-fake.ts';
import { createDone, getMessage, idle, post, sendDone } from './chat-helpers.ts';
import { tempDir } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';

const REPO_LIBRARY = path.resolve(import.meta.dirname, '../../../library');

async function setup() {
  const libraryDir = tempDir('studio-library-');
  cpSync(REPO_LIBRARY, libraryDir, { recursive: true });
  const built = await agentChat({ libraryDir });
  const fake = new FakeRunTools();
  built.app.studio.agents.useExecution(fake);
  return { ...built, fake };
}

describe('D-04 (K-145): usage of an answer includes its delegated runs', () => {
  it('the answer sums its own turn and every delegated run; the run keeps its own', async () => {
    const { app, provider } = await setup();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'agent.run', args: { agentId: 'requirement-analyst', task: 'Tasarla' } },
        { tool: 'agent.run', args: { agentId: 'requirement-analyst', task: 'Bir daha tasarla' } },
        { text: 'özet' },
      ],
      'requirement-analyst': [{ text: 'tasarım' }],
    });
    const accepted = await createDone(app, 'Planla');
    const message = await getMessage(app, accepted.conversation.id, accepted.assistantMessage.id);
    // Each scripted turn reports 1 input / 1 output token.
    expect(message.usage).toEqual({
      inputTokens: 3,
      outputTokens: 3,
      delegated: {
        runs: 2,
        unreportedRuns: 0,
        inputTokens: 2,
        outputTokens: 2,
        // K-178: the same split by agent.
        byAgent: [
          {
            agentId: 'requirement-analyst',
            agentName: 'Requirement Analyst',
            agentVersion: '1.0.1',
            runs: 2,
            unreportedRuns: 0,
            inputTokens: 2,
            outputTokens: 2,
            durationMs: expect.any(Number),
          },
        ],
      },
    });
    expect(MessageUsage.parse(message.usage)).toEqual(message.usage);
    expect(runOf(app, message.agentRunId!).usage).toEqual({ inputTokens: 1, outputTokens: 1 });
  });

  it('an answer that delegated nothing keeps its own usage, without a split', async () => {
    const { app, provider } = await setup();
    provider.script = byAgent(provider, { 'qa-orchestrator': [{ text: 'merhaba' }] });
    const accepted = await createDone(app, 'Selam');
    const message = await getMessage(app, accepted.conversation.id, accepted.assistantMessage.id);
    expect(message.usage).toEqual({ inputTokens: 1, outputTokens: 1 });
  });

  it('withDelegated adds cache reads and counts runs that reported nothing', () => {
    const own = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80 };
    expect(
      withDelegated(own, {
        delegatedUsage: () => ({
          runs: 3,
          unreportedRuns: 1,
          inputTokens: 500,
          outputTokens: 50,
          cacheReadTokens: 400,
        }),
      }),
    ).toEqual({
      inputTokens: 600,
      outputTokens: 60,
      cacheReadTokens: 480,
      delegated: {
        runs: 3,
        unreportedRuns: 1,
        inputTokens: 500,
        outputTokens: 50,
        cacheReadTokens: 400,
      },
    });
    expect(withDelegated(own, { delegatedUsage: () => null })).toBe(own);
    expect(withDelegated(null, { delegatedUsage: () => null })).toBeNull();
    expect(
      withDelegated(own, {
        delegatedUsage: () => {
          throw new Error('db');
        },
      }),
    ).toBe(own);
  });
});

describe('E-04 (K-146): an agent saves only what the user approved', () => {
  const SKILL = skillMd('login-checks', { title: 'Login Checks', body: 'Girişi sına.' });
  const architect = { agentId: 'skill-architect' };

  async function answer(
    app: Awaited<ReturnType<typeof setup>>['app'],
    conversationId: string,
    value: string,
  ): Promise<AgentQuestion> {
    const open = app.studio.agents.questions
      .listByConversation(conversationId)
      .filter((question) => question.status === 'open');
    expect(open).toHaveLength(1);
    const res = await post(app, `/api/questions/${open[0]!.id}/answer`, {
      answers: [{ id: 'q1', value }],
    });
    expect(res.statusCode, res.body).toBe(200);
    await idle(app, conversationId);
    return AgentQuestion.parse(app.studio.agents.questions.get(open[0]!.id));
  }

  it('J7: without a request the save is refused; the approval question saves that version', async () => {
    const { app, provider } = await setup();
    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.draft', args: { name: 'login-checks', markdown: SKILL } },
        { tool: 'skill.save', args: { name: 'login-checks' } },
        {
          tool: 'user.ask',
          args: {
            questions: [
              {
                text: 'Taslağı kaydedeyim mi?',
                options: ['Evet'],
                approvesSave: { kind: 'skill', name: 'login-checks' },
              },
            ],
          },
        },
        { text: 'Onayını bekliyorum.' },
      ],
    });
    const { conversation } = await createDone(app, 'Giriş ekranı için bir skill yaz', architect);
    const refused = resultsOf(provider, 'skill.save')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Kaydedilmedi: kullanıcı bu taslağın kaydını istemedi');
    expect(refused.text).toContain("approvesSave: { kind: 'skill', name: 'login-checks' }");
    expect((await app.inject({ method: 'GET', url: '/api/skills/login-checks' })).statusCode).toBe(
      404,
    );
    const asked = app.studio.agents.questions.listByConversation(conversation.id)[0]!;
    const draft = app.studio.agents.drafts.list(conversation.id)[0]!;
    // The server, not the agent, sets the options and ties the question to this version.
    expect(asked.questions[0]).toMatchObject({
      options: ['Kaydet', 'Kaydetme'],
      multiple: false,
      approval: { kind: 'skill', draftId: draft.id, name: 'login-checks', iteration: 1 },
    });

    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.save', args: { name: 'login-checks' } },
        { text: 'Kaydedildi.' },
      ],
    });
    expect((await answer(app, conversation.id, 'Kaydet')).status).toBe('answered');
    const saved = resultsOf(provider, 'skill.save')[1]!;
    expect(saved.isError).toBeUndefined();
    expect(saved.text.split('\n')[0]).toBe('Kaydedildi: "login-checks" revizyon 1.');
    expect(app.studio.agents.drafts.get(draft.id)).toMatchObject({ status: 'saved' });
  });

  it('a "Kaydetme" answer refuses; an approval of an earlier version does not cover a rewrite', async () => {
    const { app, provider } = await setup();
    const ask = {
      tool: 'user.ask',
      args: {
        questions: [
          { text: 'Kaydedeyim mi?', approvesSave: { kind: 'skill', name: 'login-checks' } },
        ],
      },
    };
    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.draft', args: { name: 'login-checks', markdown: SKILL } },
        ask,
        { text: 'Bekliyorum.' },
      ],
    });
    const { conversation } = await createDone(app, 'Bir skill yaz', architect);

    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.save', args: { name: 'login-checks' } },
        ask,
        { text: 'Peki.' },
      ],
    });
    await answer(app, conversation.id, 'Kaydetme');
    const declined = resultsOf(provider, 'skill.save')[0]!;
    expect(declined.isError).toBe(true);
    expect(declined.text).toContain('kullanıcı kaydı onaylamadı');

    // Approved version 1, but the agent rewrites the draft before saving: version 2 is unseen.
    provider.script = byAgent(provider, {
      'skill-architect': [
        {
          tool: 'skill.draft',
          args: { name: 'login-checks', markdown: SKILL.replace('Girişi sına.', 'BAŞKA METİN') },
        },
        { tool: 'skill.save', args: { name: 'login-checks' } },
        { text: 'x' },
      ],
    });
    await answer(app, conversation.id, 'Kaydet');
    const stale = resultsOf(provider, 'skill.save')[1]!;
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain('onaydan sonra taslak yeniden yazıldı');
    expect((await app.inject({ method: 'GET', url: '/api/skills/login-checks' })).statusCode).toBe(
      404,
    );
  });

  it('an agent draft that adds tools is saved only on a word given after the draft', async () => {
    const { app, provider } = await setup();
    const markdown = agentMd('perf-expert', { tools: ['skill.read', 'skill.list'] });
    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'agent.draft', args: { name: 'perf-expert', markdown } },
        { tool: 'agent.save', args: { name: 'perf-expert' } },
        { text: 'x' },
      ],
    });
    const { conversation } = await createDone(app, 'Bir performans ajanı yaz ve kaydet', architect);
    const early = resultsOf(provider, 'agent.save')[0]!;
    expect(early.isError).toBe(true);
    expect(early.text).toContain('taslak ajana yeni araç (yetki) veriyor');
    expect(() => app.studio.agents.service.get('perf-expert')).toThrow();

    provider.script = byAgent(provider, {
      'skill-architect': [{ tool: 'agent.save', args: { name: 'perf-expert' } }, { text: 'x' }],
    });
    await sendDone(app, conversation.id, 'Araçlar uygun, kaydet');
    expect(resultsOf(provider, 'agent.save')[1]).toEqual({
      text: 'Kaydedildi: "perf-expert" revizyon 1.',
    });
    expect(app.studio.agents.service.get('perf-expert').agent.allowedTools).toEqual([
      'skill.read',
      'skill.list',
    ]);
  });

  it("reads the user's words, never the agent's question text", () => {
    for (const text of ['kaydet', 'Uygun, kaydedebilirsin', 'KAYDET lütfen', 'please save it'])
      expect(asksToSave(text), text).toBe(true);
    for (const text of [
      'iş',
      'kaydetme',
      'henüz kaydetme',
      'Kaydedildi mi?',
      'hayır, kaydetmeyelim',
      "don't save",
      'kayıt defteri',
    ])
      expect(asksToSave(text), text).toBe(false);

    const draft = {
      id: 'd1',
      iteration: 1,
      updatedAt: '2026-01-01T00:00:01.000Z',
    } as WorkspaceDraft;
    const question = {
      id: 'q',
      status: 'answered',
      answerMessageId: 'm1',
      questions: [
        { id: 'q1', text: 'Kaydedeyim mi?', options: [], multiple: false, kind: 'text' },
        { id: 'q2', text: 'Ad?', options: [], multiple: false, kind: 'text' },
      ],
    } as unknown as AgentQuestion;
    const request = {
      messageId: 'm1',
      role: 'user' as const,
      text: 'Kaydedeyim mi?\n→ evet\nAd?\n→ giriş',
      createdAt: '2026-01-01T00:00:02.000Z',
    };
    const base = { draft, questions: [question], isCurrent: () => true, afterDraft: false };
    // "evet" to a free-text question naming a save is not an approval: the question is the agent's.
    expect(saveApproval({ ...base, request })).toEqual({ approved: false, reason: 'none' });
    expect(
      saveApproval({
        ...base,
        request: { ...request, text: 'Kaydedeyim mi?\n→ kaydet\nAd?\n→ x' },
      }),
    ).toEqual({ approved: true, via: 'request' });
    // Not the user's message (a handoff, a system note): never an approval.
    expect(
      saveApproval({
        ...base,
        questions: [],
        request: { ...request, role: 'system', text: 'kaydet' },
      }),
    ).toEqual({ approved: false, reason: 'none' });
    // A word given before the draft does not approve the tools the draft adds.
    expect(
      saveApproval({
        ...base,
        questions: [],
        afterDraft: true,
        request: { ...request, text: 'kaydet', createdAt: '2026-01-01T00:00:00.000Z' },
      }),
    ).toEqual({ approved: false, reason: 'before_draft' });
  });
});
