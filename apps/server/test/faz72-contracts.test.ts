/**
 * FAZ 7.2 contract gaps (server side):
 *  - K-178: a delegated usage split by agent (`DelegatedUsage.byAgent`).
 *  - K-179: the save approval question carries the revisions and the tool/skill names, and its
 *    answer stores a structured `decision` the save gate reads.
 * K-180 (Jira answers superseded by an edit) is covered in jira-service.test.ts and
 * migrations.test.ts.
 */
import { cpSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentQuestion, DelegatedUsage, MessageUsage } from '@studio/contracts';
import { approvalChoice } from '../src/agents/save-approval.ts';
import { agentChat, agentMd, byAgent, resultsOf } from './agent-helpers.ts';
import { FakeRunTools } from './agent-run-fake.ts';
import { createDone, getMessage, idle, post, sendDone } from './chat-helpers.ts';
import { tempDir } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';

const REPO_LIBRARY = path.resolve(import.meta.dirname, '../../../library');

async function setup() {
  const libraryDir = tempDir('studio-library-');
  cpSync(REPO_LIBRARY, libraryDir, { recursive: true });
  const built = await agentChat({ libraryDir });
  built.app.studio.agents.useExecution(new FakeRunTools());
  return built;
}

type App = Awaited<ReturnType<typeof setup>>['app'];

describe('K-178: delegated usage by agent', () => {
  it('splits the delegated total by agent, in first-run order, with versions and durations', async () => {
    const { app, provider } = await setup();
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'agent.run', args: { agentId: 'requirement-analyst', task: 'Gereksinim' } },
        { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'Arayüz' } },
        { tool: 'agent.run', args: { agentId: 'requirement-analyst', task: 'Yine' } },
        { text: 'özet' },
      ],
      'requirement-analyst': [{ text: 'gereksinimler' }],
      'ui-test-expert': [{ text: 'senaryolar' }],
    });
    const accepted = await createDone(app, 'Planla');
    const message = await getMessage(app, accepted.conversation.id, accepted.assistantMessage.id);
    const delegated = DelegatedUsage.parse(message.usage!.delegated);
    expect(delegated).toMatchObject({
      runs: 3,
      unreportedRuns: 0,
      inputTokens: 3,
      outputTokens: 3,
    });
    expect(delegated.byAgent).toEqual([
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
      {
        agentId: 'ui-test-expert',
        agentName: 'UI Test Expert',
        agentVersion: '2.6.1',
        runs: 1,
        unreportedRuns: 0,
        inputTokens: 1,
        outputTokens: 1,
        durationMs: expect.any(Number),
      },
    ]);
    // The rows add up to the total; no price anywhere.
    const sum = (key: 'runs' | 'inputTokens' | 'outputTokens') =>
      delegated.byAgent!.reduce((n, row) => n + row[key], 0);
    expect([sum('runs'), sum('inputTokens'), sum('outputTokens')]).toEqual([3, 3, 3]);
    expect(JSON.stringify(message.usage)).not.toMatch(/cost|usd|price/i);
    expect(MessageUsage.parse(message.usage)).toEqual(message.usage);
  });

  it('counts unreported runs and cache reads per agent, nested runs included; version only for the saved revision', async () => {
    const { app } = await setup();
    const sqlite = app.studio.database.sqlite;
    const insert = sqlite.prepare(
      `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, parent_run_id, task_type,
         input, status, provider_kind, usage_json, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, 'general', 'x', ?, 'claude-local', ?, ?, ?)`,
    );
    const at = (s: number) => new Date(Date.UTC(2026, 11, 20, 10, 0, s)).toISOString();
    insert.run('root', 'qa-orchestrator', 'QA', 1, null, 'completed', null, at(0), at(9));
    insert.run(
      'a',
      'requirement-analyst',
      'Requirement Analyst',
      1,
      'root',
      'completed',
      JSON.stringify({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 80 }),
      at(1),
      at(3),
    );
    // A grandchild (delegated by `a`), and a failed run that reported nothing.
    insert.run(
      'b',
      'ui-test-expert',
      'UI Test Expert',
      99,
      'a',
      'completed',
      JSON.stringify({ inputTokens: 50, outputTokens: 5 }),
      at(2),
      at(3),
    );
    insert.run(
      'c',
      'requirement-analyst',
      'Requirement Analyst',
      1,
      'root',
      'failed',
      null,
      at(4),
      at(5),
    );
    const usage = app.studio.agents.runs.delegatedUsage('root', (agentId, revision) =>
      agentId === 'requirement-analyst' && revision === 1 ? '1.0.0' : undefined,
    );
    expect(usage).toEqual({
      runs: 3,
      unreportedRuns: 1,
      inputTokens: 150,
      outputTokens: 15,
      cacheReadTokens: 80,
      byAgent: [
        {
          agentId: 'requirement-analyst',
          agentName: 'Requirement Analyst',
          agentVersion: '1.0.0',
          runs: 2,
          unreportedRuns: 1,
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 80,
          durationMs: 3000,
        },
        {
          agentId: 'ui-test-expert',
          agentName: 'UI Test Expert',
          runs: 1,
          unreportedRuns: 0,
          inputTokens: 50,
          outputTokens: 5,
          durationMs: 1000,
        },
      ],
    });
    expect(DelegatedUsage.parse(usage)).toEqual(usage);
    expect(app.studio.agents.runs.delegatedUsage('a')).toMatchObject({ runs: 1 });
    expect(app.studio.agents.runs.delegatedUsage('b')).toBeNull();
  });

  it('an older message without byAgent still parses', () => {
    const old = { runs: 1, unreportedRuns: 0, inputTokens: 1, outputTokens: 1 };
    expect(DelegatedUsage.parse(old)).toEqual(old);
  });
});

describe('K-179: the save approval question and its structured decision', () => {
  const SKILL = skillMd('login-checks', {
    title: 'Login Checks',
    body: 'Girişi sına.',
    extra: 'allowed-tools: [browser.act, browser.assert]\n',
  });
  const architect = { agentId: 'skill-architect' };
  const askSkill = {
    tool: 'user.ask',
    args: {
      questions: [
        { text: 'Kaydedeyim mi?', approvesSave: { kind: 'skill', name: 'login-checks' } },
      ],
    },
  };

  function openQuestion(app: App, conversationId: string): AgentQuestion {
    const open = app.studio.agents.questions
      .listByConversation(conversationId)
      .filter((question) => question.status === 'open');
    expect(open).toHaveLength(1);
    return AgentQuestion.parse(open[0]);
  }

  async function asked(app: App, provider: Awaited<ReturnType<typeof setup>>['provider']) {
    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.draft', args: { name: 'login-checks', markdown: SKILL } },
        askSkill,
        { text: 'Bekliyorum.' },
      ],
    });
    const { conversation } = await createDone(app, 'Bir skill yaz', architect);
    return { conversationId: conversation.id, question: openQuestion(app, conversation.id) };
  }

  it('shows the revision it would create and the tool names; a "Kaydet" message stores approve and saves that revision', async () => {
    const { app, provider } = await setup();
    const { conversationId, question } = await asked(app, provider);
    expect(question.questions[0]!.approval).toEqual({
      kind: 'skill',
      draftId: expect.any(String),
      name: 'login-checks',
      iteration: 1,
      targetRevision: 1,
      currentRevision: null,
      tools: ['browser.act', 'browser.assert'],
      skills: [],
    });

    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.save', args: { name: 'login-checks' } },
        { text: 'Tamam.' },
      ],
    });
    // The card's message answer: the option itself (case and spaces aside).
    await sendDone(app, conversationId, '  kaydet ', { questionId: question.id });
    const answered = AgentQuestion.parse(app.studio.agents.questions.get(question.id));
    expect(answered.status).toBe('answered');
    expect(answered.questions[0]!.approval!.decision).toBe('approve');
    expect(resultsOf(provider, 'skill.save')[0]!.text.split('\n')[0]).toBe(
      'Kaydedildi: "login-checks" revizyon 1.',
    );
  });

  it('a message that is not one of the options is refused (400); the question stays open', async () => {
    const { app, provider } = await setup();
    const { conversationId, question } = await asked(app, provider);
    for (const text of ['evet, kaydet', 'Kaydet lütfen', 'tamam']) {
      const res = await post(app, `/api/conversations/${conversationId}/messages`, {
        text,
        clientRequestId: crypto.randomUUID(),
        questionId: question.id,
      });
      expect(res.statusCode, text).toBe(400);
    }
    const direct = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: 'q1', value: 'Evet' }],
    });
    expect(direct.statusCode).toBe(400);
    expect(app.studio.agents.questions.get(question.id)!.status).toBe('open');
  });

  it('"Kaydetme" through the answer endpoint stores reject; the save is refused', async () => {
    const { app, provider } = await setup();
    const { conversationId, question } = await asked(app, provider);
    provider.script = byAgent(provider, {
      'skill-architect': [{ tool: 'skill.save', args: { name: 'login-checks' } }, { text: 'x' }],
    });
    const res = await post(app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: 'q1', value: 'Kaydetme' }],
    });
    expect(res.statusCode, res.body).toBe(200);
    await idle(app, conversationId);
    expect(app.studio.agents.questions.get(question.id)!.questions[0]!.approval!.decision).toBe(
      'reject',
    );
    const refused = resultsOf(provider, 'skill.save')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('kullanıcı kaydı onaylamadı');
  });

  it('an approval whose answer message was edited away no longer decides', async () => {
    const { app, provider } = await setup();
    const { conversationId, question } = await asked(app, provider);
    provider.script = byAgent(provider, { 'skill-architect': [{ text: 'Tamam.' }] });
    const answer = await sendDone(app, conversationId, 'Kaydet', { questionId: question.id });
    expect(app.studio.agents.questions.get(question.id)!.questions[0]!.approval!.decision).toBe(
      'approve',
    );
    provider.script = byAgent(provider, {
      'skill-architect': [{ tool: 'skill.save', args: { name: 'login-checks' } }, { text: 'x' }],
    });
    const edited = await post(
      app,
      `/api/conversations/${conversationId}/messages/${answer.userMessage.id}/edit`,
      { text: 'Biraz daha düşüneyim', clientRequestId: crypto.randomUUID() },
    );
    expect(edited.statusCode, edited.body).toBe(202);
    await idle(app, conversationId);
    // FAZ 7.3: the stored decision says it was superseded, and when.
    const stored = AgentQuestion.parse(app.studio.agents.questions.get(question.id));
    expect(stored.questions[0]!.approval!.decision).toBe('approve');
    expect(stored.questions[0]!.approval!.decisionSupersededAt).toEqual(expect.any(String));
    const refused = resultsOf(provider, 'skill.save')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('kullanıcı bu taslağın kaydını istemedi');
  });

  it('an agent draft shows the saved revision it replaces and its tool and skill names', async () => {
    const { app, provider } = await setup();
    const first = agentMd('perf-expert', { tools: ['skill.read'], skills: ['form-validation'] });
    const created = await post(app, '/api/agents', { markdown: first });
    expect(created.statusCode, created.body).toBe(201);
    const second = agentMd('perf-expert', {
      tools: ['skill.read', 'skill.list'],
      skills: ['form-validation'],
      body: '# perf-expert\n\nYeni yönerge.',
    });
    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'agent.draft', args: { name: 'perf-expert', markdown: second, baseRevision: 1 } },
        {
          tool: 'user.ask',
          args: {
            questions: [
              { text: 'Kaydedeyim mi?', approvesSave: { kind: 'agent', name: 'perf-expert' } },
            ],
          },
        },
        { text: 'x' },
      ],
    });
    const { conversation } = await createDone(app, 'perf-expert ajanını güncelle', architect);
    const question = openQuestion(app, conversation.id);
    expect(question.questions[0]!.approval).toMatchObject({
      kind: 'agent',
      name: 'perf-expert',
      currentRevision: 1,
      targetRevision: 2,
      tools: ['skill.read', 'skill.list'],
      skills: ['form-validation'],
    });
    provider.script = byAgent(provider, {
      'skill-architect': [{ tool: 'agent.save', args: { name: 'perf-expert' } }, { text: 'x' }],
    });
    await sendDone(app, conversation.id, 'Kaydet', { questionId: question.id });
    expect(resultsOf(provider, 'agent.save')[0]!.text.split('\n')[0]).toBe(
      'Kaydedildi: "perf-expert" revizyon 2.',
    );
  });

  it('the approval is the only question of its user.ask call', async () => {
    const { app, provider } = await setup();
    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.draft', args: { name: 'login-checks', markdown: SKILL } },
        {
          tool: 'user.ask',
          args: {
            questions: [
              { text: 'Kaydedeyim mi?', approvesSave: { kind: 'skill', name: 'login-checks' } },
              { text: 'Başka not?' },
            ],
          },
        },
        { text: 'x' },
      ],
    });
    const { conversation } = await createDone(app, 'Bir skill yaz', architect);
    const refused = resultsOf(provider, 'user.ask')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('TEK sorusu');
    expect(app.studio.agents.questions.listByConversation(conversation.id)).toEqual([]);
  });

  it('choosing "Kaydet" for one draft never approves another draft by the answer\'s wording', async () => {
    const { app, provider } = await setup();
    const { conversationId, question } = await asked(app, provider);
    const other = skillMd('other-checks', { title: 'Other', body: 'Başka.' });
    provider.script = byAgent(provider, {
      'skill-architect': [
        { tool: 'skill.draft', args: { name: 'other-checks', markdown: other } },
        { tool: 'skill.save', args: { name: 'other-checks' } },
        { text: 'x' },
      ],
    });
    await sendDone(app, conversationId, 'Kaydet', { questionId: question.id });
    const refused = resultsOf(provider, 'skill.save')[0]!;
    expect(refused.isError).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/skills/other-checks' })).statusCode).toBe(
      404,
    );
  });

  it('approvalChoice reads only the two options', () => {
    expect(approvalChoice('Kaydet')).toBe('approve');
    expect(approvalChoice(' KAYDET ')).toBe('approve');
    expect(approvalChoice('kaydetme')).toBe('reject');
    for (const text of ['evet', 'kaydet lütfen', 'kaydetmeyelim', '', 'save'])
      expect(approvalChoice(text), text).toBeNull();
  });
});
