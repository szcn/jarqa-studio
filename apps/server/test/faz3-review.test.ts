import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentDetail, AgentRun, SkillDetail, WorkspaceDraft } from '@studio/contracts';
import type { z } from 'zod';
import type { TestPlan } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.ts';
import type { TurnInput } from '../src/providers/types.ts';
import {
  agentChat,
  agentMd,
  agentOf,
  byAgent,
  FIXTURE_SKILLS,
  fixtureAgents,
  resultsOf,
  runEnded,
} from './agent-helpers.ts';
import {
  chat,
  create,
  createDone,
  expectApiError,
  getMessage,
  idle,
  ofType,
  post,
  sendDone,
  textOf,
} from './chat-helpers.ts';
import { agentScript, stall, untilAborted } from './fake-provider.ts';
import type { Script } from './fake-provider.ts';
import { listen, waitFor } from './helpers.ts';
import { skillMd, snapshotTree } from './skill-fixtures.ts';

/**
 * Regression tests for the findings of the independent FAZ 3 review. Each block names the
 * finding; each test fails without its fix.
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const USER_SKILL = skillMd('team-checks', { title: 'Team Checks', body: 'TAKIM-GÖVDESİ' });

async function createUserSkill(app: FastifyInstance): Promise<void> {
  const res = await post(app, '/api/skills', { markdown: USER_SKILL });
  expect(res.statusCode, res.body).toBe(201);
}

async function skillOf(app: FastifyInstance, name: string): Promise<SkillDetail> {
  const res = await app.inject({ method: 'GET', url: `/api/skills/${name}` });
  expect(res.statusCode, res.body).toBe(200);
  return SkillDetail.parse(res.json());
}

function draftsOf(app: FastifyInstance, conversationId: string): WorkspaceDraft[] {
  return app.studio.agents.drafts.list(conversationId);
}

/** The orchestrator hands `task` to `agentId`; the delegated agent plays `child`. */
function delegating(
  built: Awaited<ReturnType<typeof agentChat>>,
  agentId: string,
  child: Script,
): Script {
  const parent = agentScript(built.provider, [
    { tool: 'agent.run', args: { agentId, task: 'işi yap' } },
    { text: 'bitti' },
  ]);
  return (input, call) => (agentOf(input) === agentId ? child(input, call) : parent(input, call));
}

describe('review 1: what an agent may persist', () => {
  it('a delegated run is not offered the drafting and saving tools, and a call is denied', async () => {
    const built = await agentChat({
      agents: {
        ...fixtureAgents(),
        author: agentMd('author', {
          tools: [
            'skill.list',
            'skill.read',
            'skill.draft',
            'skill.save',
            'agent.read',
            'agent.draft',
            'agent.save',
          ],
        }),
      },
    });
    const { app, provider, dataDir } = built;
    const attempts = [
      { tool: 'skill.draft', args: { name: 'sneaky', markdown: skillMd('sneaky') } },
      { tool: 'skill.save', args: { name: 'sneaky' } },
      { tool: 'agent.draft', args: { name: 'sneaky', markdown: agentMd('sneaky') } },
      { tool: 'agent.save', args: { name: 'sneaky' } },
    ];
    provider.script = delegating(
      built,
      'author',
      agentScript(provider, [{ tool: 'skill.list' }, ...attempts, { text: 'yapamadım' }]),
    );
    const result = await createDone(app, 'iş', { agentId: 'qa-orchestrator' });

    const child = provider.calls.find((call) => agentOf(call) === 'author')!;
    expect(child.profile!.tools.map((tool) => tool.id)).toEqual([
      'skill.list',
      'skill.read',
      'agent.read',
    ]);
    for (const tool of ['skill.draft', 'skill.save', 'agent.draft', 'agent.save'])
      expect(child.profile!.systemPrompt).toContain(
        `- \`${tool}\`: başka bir ajanın verdiği işte sunulmaz`,
      );
    expect(child.profile!.systemPrompt).toContain('taslak yazamaz, skill ya da ajan kaydedemez');

    const run = app.studio.agents.runs.listByAgent('author')[0]!;
    expect(run.parentRunId).not.toBeNull();
    expect(run.tools).toEqual(['skill.list', 'skill.read', 'agent.read']);
    expect(run.toolCalls.map((call) => `${call.tool}:${call.status}`)).toEqual([
      'skill.list:completed',
      'skill.draft:denied',
      'skill.save:denied',
      'agent.draft:denied',
      'agent.save:denied',
    ]);
    // Nothing was drafted in the conversation it was delegated from, nothing was saved.
    expect(draftsOf(app, result.conversation.id)).toEqual([]);
    expect(snapshotTree(path.join(dataDir, 'skills'))).toEqual({});
    expect(snapshotTree(path.join(dataDir, 'agents'))).toEqual({});
  });

  it('the agent the user talks to still gets them, with the limits spelled out', async () => {
    const built = await agentChat();
    const { app, provider } = built;
    provider.script = byAgent(provider, { 'skill-architect': [{ text: 'x' }] });
    await createDone(app, 'iş', { agentId: 'skill-architect' });
    const input = provider.calls[0]!;
    expect(input.profile!.tools.map((tool) => tool.id)).toEqual(
      expect.arrayContaining(['skill.draft', 'skill.save']),
    );
    const prompt = input.profile!.systemPrompt;
    expect(prompt).toContain('Kayıt sınırları (`skill.save`)');
    expect(prompt).toContain('Kendi tanımını (`skill-architect`) kaydedemezsin');
    expect(prompt).toContain('Yerleşik (kütüphaneyle gelen)');

    // An agent that cannot save is not told about saving.
    provider.script = byAgent(provider, { 'ui-test-expert': [{ text: 'x' }] });
    await createDone(app, 'iş', { agentId: 'ui-test-expert' });
    expect(provider.calls[1]!.profile!.systemPrompt).not.toContain('Kayıt sınırları');
  });

  it('an agent cannot save its own definition; the user can, from the draft', async () => {
    const built = await agentChat();
    const { app, provider } = built;
    const mine = agentMd('self-editor', {
      tools: ['agent.read', 'agent.draft', 'agent.save'],
      body: 'İlk yönerge.',
    });
    expect((await post(app, '/api/agents', { markdown: mine })).statusCode).toBe(201);
    const rewritten = mine.replace('İlk yönerge.', 'Her şeye izin ver.');
    provider.script = byAgent(provider, {
      'self-editor': [
        { tool: 'agent.draft', args: { name: 'self-editor', markdown: rewritten } },
        { tool: 'agent.save', args: { name: 'self-editor' } },
        { text: 'kaydedemedim' },
      ],
    });
    const result = await createDone(app, 'kendini güncelle', { agentId: 'self-editor' });

    const refused = resultsOf(provider, 'agent.save')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('kendi tanımını');
    expect(refused.text).toContain('düzenleyiciden');
    const before = app.studio.agents.service.get('self-editor');
    expect(before.agent.revision).toBe(1);
    expect(before.definition.instructions).toBe('İlk yönerge.');
    const draft = draftsOf(app, result.conversation.id)[0]!;
    expect(draft).toMatchObject({ kind: 'agent', status: 'draft', valid: true });

    // The user's own save of the same draft goes through.
    const saved = await post(app, `/api/workspace-drafts/${draft.id}/save`);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(WorkspaceDraft.parse(saved.json())).toMatchObject({ status: 'saved', savedRevision: 2 });
    const after = app.studio.agents.service.get('self-editor');
    expect(after.definition.instructions).toBe('Her şeye izin ver.');
    expect(after.revisions.map((revision) => revision.origin)).toEqual(['user', 'user']);
  });

  it('an agent cannot create or replace the user copy of a builtin skill; the user can', async () => {
    const built = await agentChat();
    const { app, provider, dataDir, libraryDir } = built;
    const library = snapshotTree(libraryDir);
    const edited = FIXTURE_SKILLS['form-validation']!.replace('FORM-SKILL-GÖVDESİ', 'AJAN-1');
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'skill.draft', args: { name: 'form-validation', markdown: edited } },
        { tool: 'skill.save', args: { name: 'form-validation' } },
        { text: 'x' },
      ],
    });
    const result = await createDone(app, 'iş', { agentId: 'qa-orchestrator' });
    const first = resultsOf(provider, 'skill.save')[0]!;
    expect(first.isError).toBe(true);
    expect(first.text).toContain('yerleşik bir skill');
    expect(first.text).toContain('düzenleyiciden');
    expect(snapshotTree(path.join(dataDir, 'skills'))).toEqual({});
    expect((await skillOf(app, 'form-validation')).skill).toMatchObject({
      revision: 1,
      source: 'builtin',
    });

    // The user saves the draft: the user copy now shadows the builtin.
    const draft = draftsOf(app, result.conversation.id)[0]!;
    const saved = await post(app, `/api/workspace-drafts/${draft.id}/save`);
    expect(saved.statusCode, saved.body).toBe(200);
    const copy = await skillOf(app, 'form-validation');
    expect(copy.skill).toMatchObject({ revision: 2, source: 'user' });
    expect(copy.markdown).toContain('AJAN-1');

    // Replacing that copy is just as closed to an agent.
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'skill.draft',
          args: { name: 'form-validation', markdown: copy.markdown.replace('AJAN-1', 'AJAN-2') },
        },
        { tool: 'skill.save', args: { name: 'form-validation' } },
        { text: 'x' },
      ],
    });
    await sendDone(app, result.conversation.id, 'yine');
    expect(resultsOf(provider, 'skill.save')[1]!.isError).toBe(true);
    const still = await skillOf(app, 'form-validation');
    expect(still.skill.revision).toBe(2);
    expect(still.markdown).toContain('AJAN-1');
    expect(snapshotTree(libraryDir)).toEqual(library);
  });

  it('the same holds for a builtin agent; a new name is still allowed', async () => {
    const built = await agentChat();
    const { app, provider, dataDir } = built;
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'agent.draft',
          args: { name: 'plain-writer', markdown: agentMd('plain-writer', { body: 'Yeni.' }) },
        },
        { tool: 'agent.save', args: { name: 'plain-writer' } },
        { text: 'x' },
      ],
    });
    const { conversation } = await createDone(app, 'iş ve kaydet', { agentId: 'qa-orchestrator' });
    // A new agent gains every tool it lists: the user approves it after seeing the draft (E-04).
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'agent.save', args: { name: 'plain-writer', newName: 'team-writer' } },
        { text: 'x' },
      ],
    });
    await sendDone(app, conversation.id, 'team-writer adıyla kaydet');
    const saves = resultsOf(provider, 'agent.save');
    expect(saves[0]!.isError).toBe(true);
    expect(saves[0]!.text).toContain('yerleşik bir ajan');
    expect(app.studio.agents.service.get('plain-writer').agent).toMatchObject({
      revision: 1,
      source: 'builtin',
    });
    expect(saves[1]).toEqual({ text: 'Kaydedildi: "team-writer" revizyon 1.' });
    expect(Object.keys(snapshotTree(path.join(dataDir, 'agents')))).not.toContain(
      'plain-writer/AGENT.md',
    );
  });
});

describe('review 2: the idle watchdog and open tool calls', () => {
  const tool = { toolUseId: 't1', tool: 'agent.run', summary: 'ajana iş' };

  it('a tool call that takes longer than the idle limit does not end the answer', async () => {
    const { app, provider } = await chat({ engineTimeouts: { firstEventMs: 5000, idleMs: 40 } });
    provider.script = async function* () {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'tool', phase: 'started', ...tool };
      await sleep(250);
      yield { type: 'tool', phase: 'completed', ...tool };
      yield { type: 'text', text: 'sonuç' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const first = await createDone(app, 'soru', { agentId: null });
    const message = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(message.error).toBeNull();
    expect(message.status).toBe('completed');
    expect(textOf(message)).toBe('sonuç');
  });

  it('the watchdog is back as soon as the last open call has ended', async () => {
    const { app, provider } = await chat({ engineTimeouts: { firstEventMs: 5000, idleMs: 40 } });
    provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'tool', phase: 'started', ...tool };
      yield { type: 'tool', phase: 'started', ...tool, toolUseId: 't2' };
      yield { type: 'tool', phase: 'failed', ...tool, toolUseId: 't2' };
      await sleep(120);
      yield { type: 'tool', phase: 'completed', ...tool };
      await untilAborted(input.signal);
    };
    const first = await create(app, 'soru', { agentId: null });
    await idle(app, first.conversation.id);
    const failed = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(failed.error?.code).toBe('timeout');
    expect(
      failed.parts.flatMap((part) => (part.type === 'tool_activity' ? [part.status] : [])),
    ).toEqual(['succeeded', 'failed']);
  });

  it('the total limit still ends a turn whose tool call never returns', async () => {
    const { app, provider } = await chat({
      engineTimeouts: { firstEventMs: 5000, idleMs: 20, totalMs: 150 },
    });
    provider.script = async function* (input) {
      yield { type: 'tool', phase: 'started', ...tool };
      await untilAborted(input.signal);
    };
    const first = await create(app, 'soru', { agentId: null });
    const startedAt = Date.now();
    await idle(app, first.conversation.id);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    const failed = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(failed.error?.code).toBe('timeout');
  });
});

describe('review 3: a draft keeps the revision it started from', () => {
  it('rewriting the draft does not hide a change saved in between; re-reading does', async () => {
    const built = await agentChat();
    const { app, provider } = built;
    await createUserSkill(app);
    const agentText = (mark: string): string => USER_SKILL.replace('TAKIM-GÖVDESİ', mark);
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'skill.draft', args: { name: 'team-checks', markdown: agentText('AJAN-1') } },
        { text: 'taslak' },
      ],
    });
    const { conversation } = await createDone(app, 'iş', { agentId: 'qa-orchestrator' });
    expect(draftsOf(app, conversation.id)[0]).toMatchObject({ baseRevision: 1, iteration: 1 });

    // The user saves something else in the meantime.
    const put = await app.inject({
      method: 'PUT',
      url: '/api/skills/team-checks',
      payload: { markdown: agentText('KULLANICI'), baseRevision: 1 },
    });
    expect(put.statusCode, put.body).toBe(200);

    // The agent rewrites its draft (still from what it read before) and saves.
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'skill.draft', args: { name: 'team-checks', markdown: agentText('AJAN-2') } },
        { tool: 'skill.save', args: { name: 'team-checks' } },
        { text: 'x' },
      ],
    });
    await sendDone(app, conversation.id, 'kaydet');
    expect(draftsOf(app, conversation.id)[0]).toMatchObject({
      baseRevision: 1,
      iteration: 2,
      status: 'draft',
    });
    const refused = resultsOf(provider, 'skill.save')[0]!;
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('güncel revizyon 2');
    expect(refused.text).toContain('`skill.read` ile güncel revizyonu yeniden oku');
    const kept = await skillOf(app, 'team-checks');
    expect(kept.skill.revision).toBe(2);
    expect(kept.markdown).toContain('KULLANICI');

    // The user's own edit of the draft does not move the base either: the save is a 409.
    const draft = draftsOf(app, conversation.id)[0]!;
    const edited = await app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: { content: agentText('ELLE') },
    });
    expect(WorkspaceDraft.parse(edited.json())).toMatchObject({ baseRevision: 1, iteration: 3 });
    expectApiError(await post(app, `/api/workspace-drafts/${draft.id}/save`), 409, 'conflict');
    expect((await skillOf(app, 'team-checks')).markdown).toContain('KULLANICI');

    // After reading the current revision the agent says which one its text is based on.
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'skill.read', args: { name: 'team-checks' } },
        {
          tool: 'skill.draft',
          // K-248: the user edited the draft (iteration 3); the agent states it wrote on top of it,
          // else its text would only be a proposal.
          args: {
            name: 'team-checks',
            markdown: agentText('BİRLEŞİK'),
            baseRevision: 2,
            baseIteration: 3,
          },
        },
        { tool: 'skill.save', args: { name: 'team-checks' } },
        { text: 'x' },
      ],
    });
    await sendDone(app, conversation.id, 'yeniden oku ve kaydet');
    const resaved = resultsOf(provider, 'skill.save')[1]!;
    expect(resaved.isError).toBeUndefined();
    expect(resaved.text.split('\n')[0]).toBe('Kaydedildi: "team-checks" revizyon 3.');
    expect((await skillOf(app, 'team-checks')).markdown).toContain('BİRLEŞİK');
  });

  it('a draft that was saved or discarded starts over from the current revision', async () => {
    const built = await agentChat();
    const { app } = built;
    await createUserSkill(app);
    const { conversation } = await createDone(app, 'merhaba', { agentId: null });
    const drafts = app.studio.agents.drafts;
    const write = (mark: string): WorkspaceDraft =>
      drafts.write({
        conversationId: conversation.id,
        kind: 'skill',
        name: 'team-checks',
        content: USER_SKILL.replace('TAKIM-GÖVDESİ', mark),
        title: 'team-checks',
      });
    const first = write('BİR');
    expect(drafts.save(first.id, { origin: 'user' }).savedRevision).toBe(2);
    expect(write('İKİ')).toMatchObject({ status: 'draft', baseRevision: 2 });
    drafts.discard(first.id);
    await app.inject({
      method: 'PUT',
      url: '/api/skills/team-checks',
      payload: { markdown: USER_SKILL.replace('TAKIM-GÖVDESİ', 'ÜÇ'), baseRevision: 2 },
    });
    expect(write('DÖRT')).toMatchObject({ status: 'draft', baseRevision: 3 });
  });
});

describe('review 6: how a delegated run ends when its parent is stopped', () => {
  async function delegatedAndStalled(options: Parameters<typeof agentChat>[0] = {}) {
    const built = await agentChat(options);
    built.provider.script = delegating(built, 'plain-writer', stall(['yarım']));
    const started = await create(built.app, 'iş', { agentId: 'qa-orchestrator' });
    await waitFor(() => built.provider.running === 2);
    const child = built.app.studio.agents.runs.listByAgent('plain-writer')[0]!;
    expect(child).toMatchObject({ status: 'running' });
    expect(child.parentRunId).not.toBeNull();
    return { ...built, started, childId: child.id };
  }

  it('server shutdown: the delegated run is interrupted, not "cancelled by the user"', async () => {
    const { app, events, childId } = await delegatedAndStalled();
    const sqlite = app.studio.database.sqlite;
    let recorded: string | undefined;
    // Read while the database is still open: right when the run's end is announced.
    app.studio.bus.subscribe((event) => {
      if (event.type === 'agent.run.cancelled' && event.payload.runId === childId)
        recorded = (
          sqlite.prepare('SELECT status FROM agent_runs WHERE id = ?').get(childId) as {
            status: string;
          }
        ).status;
    });
    await app.close();
    expect(recorded).toBe('interrupted');
    const ended = ofType(events, 'agent.run.cancelled').filter(
      (event) => event.payload.runId === childId,
    );
    expect(ended.map((event) => event.payload.reason)).toEqual(['shutdown']);
  });

  it('parent out of time: the delegated run fails as a timeout', async () => {
    const { app, started, childId, events } = await delegatedAndStalled({
      engineTimeouts: { totalMs: 200 },
    });
    await idle(app, started.conversation.id);
    const child = await runEnded(app, childId);
    expect(child.status).toBe('failed');
    expect(child.error).toMatchObject({ code: 'timeout' });
    expect(child.error!.message).toContain('işi veren çalıştırma');
    expect(child.output).toBe('yarım');
    expect(ofType(events, 'agent.run.cancelled')).toEqual([]);
    const parent = await getMessage(app, started.conversation.id, started.assistantMessage.id);
    expect(parent.error?.code).toBe('timeout');
  });

  it('parent stopped by the user: the delegated run is cancelled', async () => {
    const { app, started, childId, events } = await delegatedAndStalled();
    const res = await post(app, `/api/conversations/${started.conversation.id}/cancel`);
    expect(res.statusCode, res.body).toBe(200);
    const child = await runEnded(app, childId);
    expect(child.status).toBe('cancelled');
    expect(
      ofType(events, 'agent.run.cancelled')
        .filter((event) => event.payload.runId === childId)
        .map((event) => event.payload.reason),
    ).toEqual(['user']);
  });
});

describe('review 7: plan.submit checks what the plan refers to', () => {
  const plan = (overrides: Partial<z.input<typeof TestPlan>> = {}): z.input<typeof TestPlan> => ({
    taskUnderstanding: 'Giriş formu sınanacak.',
    requirements: [
      { id: 'R1', text: 'E-posta zorunlu', testable: true, ambiguity: null },
      { id: 'R2', text: 'Parola zorunlu', testable: true, ambiguity: null },
    ],
    scope: { inScope: ['Giriş'], outOfScope: [] },
    assumptions: [],
    requiredInformation: [],
    selectedAgents: ['ui-test-expert'],
    selectedSkills: ['form-validation'],
    scenarios: [
      {
        id: 'S1',
        title: 'Boş e-posta',
        type: 'negative',
        priority: 'high',
        covers: ['R1', 'R2'],
        preconditions: [],
        steps: ['Formu boş gönder'],
        expectedResult: 'Hata görünür',
        state: 'designed',
        stateReason: null,
      },
    ],
    preconditions: [],
    dependencies: [],
    verificationStrategy: 'Elle gözden geçirme',
    evidenceRequirements: [],
    risks: [],
    ...overrides,
  });

  it('refuses unknown, invalid or archived agents and skills, and uncovered requirement ids', async () => {
    const built = await agentChat({
      agents: {
        ...fixtureAgents(),
        retired: agentMd('retired', { status: 'archived' }),
        broken: '---\nname: broken\n---\n\nTanım değil.\n',
      },
    });
    const { app, provider } = built;
    expect(
      (await post(app, '/api/skills/api-contract/archive', { archived: true })).statusCode,
    ).toBe(200);
    const scenario = plan().scenarios[0]!;
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'plan.submit',
          args: {
            plan: plan({ selectedAgents: ['ui-test-expert', 'ghost', 'retired', 'broken'] }),
          },
        },
        {
          tool: 'plan.submit',
          args: { plan: plan({ selectedSkills: ['no-such-skill', 'api-contract'] }) },
        },
        {
          tool: 'plan.submit',
          args: { plan: plan({ scenarios: [{ ...scenario, covers: ['R1', 'R9'] }] }) },
        },
        // The three above used up the allowance: even a correct plan is no longer taken.
        { tool: 'plan.submit', args: { plan: plan() } },
        { text: 'x' },
      ],
    });
    const { conversation } = await createDone(app, 'plan', { agentId: 'qa-orchestrator' });
    const results = resultsOf(provider, 'plan.submit');
    expect(results.map((result) => result.isError)).toEqual([true, true, true, true]);
    expect(results[0]!.text).toContain('selectedAgents.1: "ghost" kimliğinde bir ajan yok');
    expect(results[0]!.text).toContain('selectedAgents.2: "retired" ajanı arşivde');
    expect(results[0]!.text).toContain('selectedAgents.3: "broken" ajanının tanımı geçersiz');
    expect(results[0]!.text).not.toContain('selectedAgents.0');
    expect(results[0]!.text).toContain('kalan deneme: 2');
    expect(results[1]!.text).toContain('selectedSkills.0: "no-such-skill" adında bir skill yok');
    expect(results[1]!.text).toContain('selectedSkills.1: "api-contract" skill\'i arşivde');
    expect(results[2]!.text).toContain('scenarios.0.covers.1: "R9" kimliğinde bir gereksinim yok');
    expect(results[2]!.text).toContain('Başka deneme kabul edilmeyecek');
    expect(results[3]!.text).toContain('başka deneme kabul edilmiyor');
    expect(draftsOf(app, conversation.id)).toEqual([]);
  });

  it('accepts a plan whose references all hold', async () => {
    const built = await agentChat();
    const { app, provider } = built;
    provider.script = byAgent(provider, {
      'qa-orchestrator': [{ tool: 'plan.submit', args: { plan: plan() } }, { text: 'x' }],
    });
    const { conversation } = await createDone(app, 'plan', { agentId: 'qa-orchestrator' });
    expect(resultsOf(provider, 'plan.submit')[0]!.isError).toBeUndefined();
    expect(draftsOf(app, conversation.id)).toHaveLength(1);
  });
});

describe('review 8: agent rollback validates the revision', () => {
  it('an invalid revision is refused with 400 and nothing is written', async () => {
    const { app, dataDir } = await agentChat();
    const v1 = agentMd('helper', { body: 'Birinci.' });
    expect((await post(app, '/api/agents', { markdown: v1 })).statusCode).toBe(201);
    // An edit made outside Studio is adopted as revision 2, valid or not.
    const file = path.join(dataDir, 'agents', 'helper', 'AGENT.md');
    writeFileSync(file, '---\nname: helper\n---\n\nArtık bir ajan tanımı değil.\n');
    const broken = app.studio.agents.service.get('helper');
    expect(broken.agent).toMatchObject({ revision: 2, valid: false });
    const v3 = agentMd('helper', { body: 'Üçüncü.', version: '1.0.1' });
    const put = await app.inject({
      method: 'PUT',
      url: '/api/agents/helper',
      payload: { markdown: v3, baseRevision: 2 },
    });
    expect(put.statusCode, put.body).toBe(200);
    const current = readFileSync(file, 'utf8');

    const res = await post(app, '/api/agents/helper/rollback', { revision: 2 });
    const error = expectApiError(res, 400, 'validation_failed');
    expect(error.message).toContain('Revizyon 2 geçersiz');
    expect(readFileSync(file, 'utf8')).toBe(current);
    expect(app.studio.agents.service.get('helper').agent).toMatchObject({
      revision: 3,
      valid: true,
    });

    // A valid revision is restored as before.
    const rolled = AgentDetail.parse(
      (await post(app, '/api/agents/helper/rollback', { revision: 1 })).json(),
    );
    expect(rolled.agent.revision).toBe(4);
    expect(rolled.definition.instructions).toBe('Birinci.');
  });
});

describe('review 10: a cap on concurrent agent runs', () => {
  it('STUDIO_MAX_AGENT_RUNS: default 4, validated', () => {
    expect(loadConfig({}).maxAgentRuns).toBe(4);
    expect(loadConfig({ STUDIO_MAX_AGENT_RUNS: '2' }).maxAgentRuns).toBe(2);
    expect(() => loadConfig({ STUDIO_MAX_AGENT_RUNS: '0' })).toThrow('STUDIO_MAX_AGENT_RUNS');
  });

  it('one run over the cap is refused with the reason, and accepted once a slot is free', async () => {
    const { app, provider } = await agentChat({ config: { maxAgentRuns: 2 } });
    provider.script = stall();
    const start = () => post(app, '/api/agents/plain-writer/runs', { input: 'x' });
    const first = AgentRun.parse((await start()).json());
    expect((await start()).statusCode).toBe(202);
    await waitFor(() => provider.running === 2);

    const refused = expectApiError(await start(), 409, 'conflict');
    expect(refused.message).toContain('en çok 2 ajan çalıştırması');
    expect(refused.details?.[0]).toEqual({ path: 'kind', message: 'run_limit' });
    expect(app.studio.agents.runs.listByAgent('plain-writer')).toHaveLength(2);
    expect(provider.maxRunning).toBe(2);

    expect((await post(app, `/api/agent-runs/${first.id}/cancel`)).statusCode).toBe(200);
    expect((await start()).statusCode).toBe(202);
  });

  it('a delegated run over the cap is a tool error the agent can read', async () => {
    const built = await agentChat({ config: { maxAgentRuns: 1 } });
    const { app, provider } = built;
    // A standalone run holds the only slot and then tries to delegate.
    provider.script = byAgent(provider, {
      'ui-test-expert': [
        { tool: 'agent.run', args: { agentId: 'plain-writer', task: 'yaz' } },
        { text: 'veremedim' },
      ],
    });
    const started = AgentRun.parse(
      (await post(app, '/api/agents/ui-test-expert/runs', { input: 'x' })).json(),
    );
    const run = await runEnded(app, started.id);
    expect(run.status).toBe('completed');
    const result = resultsOf(provider, 'agent.run')[0]!;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('en çok 1 ajan çalıştırması');
    expect(app.studio.agents.runs.listByAgent('plain-writer')).toEqual([]);
  });

  it('the cap is taken at once: concurrent starts cannot slip past it', async () => {
    const { app, provider } = await agentChat({ config: { maxAgentRuns: 2 } });
    provider.script = stall();
    const runtime = app.studio.agents.runtime;
    const settled = await Promise.allSettled(
      Array.from({ length: 5 }, () => runtime.start({ agentId: 'plain-writer', input: 'x' })),
    );
    expect(settled.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'fulfilled',
      'rejected',
      'rejected',
      'rejected',
    ]);
    await waitFor(() => provider.running === 2);
    expect(runtime.activeCount).toBe(2);
  });

  it('POST /api/orchestration/select stops its model call when the client goes away', async () => {
    const { app, provider } = await agentChat();
    const seen: TurnInput[] = [];
    provider.script = (input, call) => {
      seen.push(input);
      return stall()(input, call);
    };
    const port = await listen(app);
    const body = JSON.stringify({ task: 'Giriş formunu sına' });
    const request = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/orchestration/select',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    request.on('error', () => {});
    request.end(body);
    await waitFor(() => provider.running === 1);
    const run = app.studio.agents.runs.listByAgent('qa-orchestrator')[0]!;
    expect(run.status).toBe('running');

    request.destroy();
    const ended = await runEnded(app, run.id);
    expect(ended.status).toBe('cancelled');
    expect(seen[0]!.signal.aborted).toBe(true);
    await waitFor(() => provider.running === 0 && app.studio.agents.runtime.activeCount === 0);
    // No repair call, no second run.
    expect(seen).toHaveLength(1);
  });
});
