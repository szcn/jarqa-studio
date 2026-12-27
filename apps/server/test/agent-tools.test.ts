import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { ConversationWorkspace, SkillDetail, TestPlan, WorkspaceDraft } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import {
  agentChat,
  agentMd,
  agentOf,
  byAgent,
  FIXTURE_SKILLS,
  fixtureAgents,
  resultsOf,
  runOf,
} from './agent-helpers.ts';
import type { AgentChat } from './agent-helpers.ts';
import { createDone, expectApiError, getMessage, ofType, post, sendDone } from './chat-helpers.ts';
import type { AgentStep } from './fake-provider.ts';
import { skillMd, snapshotTree } from './skill-fixtures.ts';

/** One orchestrator turn that plays `steps`; returns the conversation and the answer. */
async function turn(
  built: AgentChat & { scripts: Record<string, AgentStep[]> },
  steps: AgentStep[],
  agentId = 'qa-orchestrator',
  text = 'iş',
) {
  built.provider.script = byAgent(built.provider, { ...built.scripts, [agentId]: steps });
  const result = await createDone(built.app, text, { agentId });
  const message = await getMessage(built.app, result.conversation.id, result.assistantMessage.id);
  return { conversationId: result.conversation.id, message };
}

async function workspace(
  app: FastifyInstance,
  conversationId: string,
): Promise<ConversationWorkspace> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/workspace`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return ConversationWorkspace.parse(res.json());
}

async function setup(options: Parameters<typeof agentChat>[0] = {}) {
  const built = await agentChat(options);
  return { ...built, scripts: {} as Record<string, AgentStep[]> };
}

/** A user skill (agents may save new revisions of these; builtins only the user can). */
const USER_SKILL = skillMd('team-checks', { title: 'Team Checks', body: 'TAKIM-SKILL-GÖVDESİ' });

async function createUserSkill(app: FastifyInstance): Promise<void> {
  const res = await post(app, '/api/skills', { markdown: USER_SKILL });
  expect(res.statusCode, res.body).toBe(201);
}

const NEW_SKILL = skillMd('login-checks', { title: 'Login Checks', body: 'Girişi sına.' });
const INVALID_SKILL = '---\nname: login-checks\n---\n\n# Açıklaması olmayan skill\n';

// The plan as a model writes it: without the per-scenario fields FAZ 5 added.
type PlanInput = z.input<typeof TestPlan>;
const validPlan = (): PlanInput => ({
  taskUnderstanding: 'Giriş formunun doğrulaması sınanacak.',
  requirements: [{ id: 'R1', text: 'E-posta zorunlu', testable: true, ambiguity: null }],
  scope: { inScope: ['Giriş formu'], outOfScope: ['Kayıt'] },
  assumptions: ['Parola kuralı bilinmiyor'],
  requiredInformation: [],
  selectedAgents: ['ui-test-expert'],
  selectedSkills: ['form-validation'],
  scenarios: [
    {
      id: 'S1',
      title: 'Boş e-posta',
      type: 'negative',
      priority: 'high',
      covers: ['R1'],
      preconditions: [],
      steps: ['Formu boş gönder'],
      expectedResult: 'Hata iletisi görünür',
      state: 'designed',
      stateReason: null,
    },
  ],
  preconditions: [],
  dependencies: [],
  verificationStrategy: 'Elle doğrulama',
  evidenceRequirements: ['Ekran görüntüsü'],
  risks: [{ text: 'Kural belirsiz', level: 'medium' }],
});

describe('skill.list and skill.read', () => {
  it('lists the active skills and reads their content through the safe reader', async () => {
    const built = await setup({
      skills: { ...FIXTURE_SKILLS, shelved: skillMd('shelved') },
    });
    const { app, provider, libraryDir } = built;
    const { writeFileSync, mkdirSync } = await import('node:fs');
    mkdirSync(path.join(libraryDir, 'skills', 'form-validation', 'references'));
    writeFileSync(
      path.join(libraryDir, 'skills', 'form-validation', 'references', 'limits.md'),
      'SINIR-TABLOSU',
    );
    await post(app, '/api/skills/shelved/archive', { archived: true });

    const { message } = await turn(built, [
      { tool: 'skill.list' },
      { tool: 'skill.read', args: { name: 'form-validation' } },
      { tool: 'skill.read', args: { name: 'form-validation', file: 'references/limits.md' } },
      { tool: 'skill.read', args: { name: 'ghost' } },
      {
        tool: 'skill.read',
        args: { name: 'form-validation', file: '../../agents/qa-orchestrator/AGENT.md' },
      },
      { tool: 'skill.read', args: { name: 'form-validation', file: 'references/none.md' } },
      { text: 'okudum' },
    ]);
    const listed = JSON.parse(resultsOf(provider, 'skill.list')[0]!.text) as Array<
      Record<string, unknown>
    >;
    expect(listed).toEqual([
      {
        name: 'api-contract',
        title: 'API Contract',
        description: expect.any(String),
        domain: 'api',
        tags: [],
        taskTypes: ['api_test'],
        valid: true,
      },
      {
        name: 'form-validation',
        title: 'Form Validation',
        description: expect.any(String),
        domain: 'web-ui',
        tags: ['form', 'doğrulama'],
        taskTypes: ['ui_test'],
        valid: true,
      },
    ]);
    const reads = resultsOf(provider, 'skill.read');
    expect(reads[0]!.text).toContain('[skill form-validation · revizyon 1]');
    expect(reads[0]!.text).toContain(FIXTURE_SKILLS['form-validation']!);
    expect(reads[1]).toEqual({ text: 'SINIR-TABLOSU' });
    expect(reads.slice(2).map((result) => result.isError)).toEqual([true, true, true]);
    expect(reads[3]!.text).not.toContain('qa-orchestrator deneme');
    // Activity summaries are short and carry no content.
    const summaries = runOf(app, message.agentRunId!).toolCalls.map((call) => call.summary);
    expect(summaries[1]).toBe('skill: form-validation');
    expect(summaries[2]).toBe('skill: form-validation · references/limits.md');
    expect(runOf(app, message.agentRunId!).toolCalls.map((call) => call.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'failed',
      'failed',
      'failed',
    ]);
  });
});

describe('skill.draft and skill.save', () => {
  it('a draft never touches the saved skill; each update keeps the previous content', async () => {
    const built = await setup();
    const { app, provider, events, dataDir, libraryDir } = built;
    const library = snapshotTree(libraryDir);
    const edited = FIXTURE_SKILLS['form-validation']!.replace('FORM-SKILL-GÖVDESİ', 'DÜZENLENMİŞ');
    const { conversationId, message } = await turn(built, [
      { tool: 'skill.draft', args: { name: 'form-validation', markdown: edited } },
      { text: 'ilk taslak ' },
      {
        tool: 'skill.draft',
        args: { name: 'form-validation', markdown: `${edited}\n## Kurallar\n- Yeni kural\n` },
      },
      { text: 'ikinci taslak' },
    ]);
    expect(snapshotTree(libraryDir)).toEqual(library);
    expect(snapshotTree(path.join(dataDir, 'skills'))).toEqual({});

    const { drafts } = await workspace(app, conversationId);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      conversationId,
      kind: 'skill',
      name: 'form-validation',
      title: 'Form Validation',
      content: `${edited}\n## Kurallar\n- Yeni kural\n`,
      previousContent: edited,
      baseRevision: 1,
      valid: true,
      status: 'draft',
      iteration: 2,
      savedRevision: null,
      // Anchored to the answer whose tool call wrote it.
      messageId: message.id,
    });
    const results = resultsOf(provider, 'skill.draft');
    expect(results[0]!.isError).toBeUndefined();
    expect(results[0]!.text).toContain('DOKUNULMADI');
    expect(results[0]!.text).toContain('Taslak geçerli');
    // One reference part per draft, showing the latest iteration.
    expect(message.parts.filter((part) => part.type === 'draft_ref')).toEqual([
      { type: 'draft_ref', draftId: drafts[0]!.id, kind: 'skill', iteration: 2 },
    ]);
    expect(ofType(events, 'workspace.draft.updated').map((event) => event.payload)).toEqual([
      {
        draftId: drafts[0]!.id,
        conversationId,
        kind: 'skill',
        iteration: 1,
        status: 'draft',
        messageId: message.id,
      },
      {
        draftId: drafts[0]!.id,
        conversationId,
        kind: 'skill',
        iteration: 2,
        status: 'draft',
        messageId: message.id,
      },
    ]);
    // Summaries name the draft, never its content.
    expect(runOf(app, message.agentRunId!).toolCalls[0]!.summary).toBe(
      'skill taslağı: form-validation',
    );
    // The user's own edit is not an answer: the draft stays anchored where the agent wrote it.
    const byUser = app.studio.agents.drafts.updateContent(drafts[0]!.id, `${edited}\n`);
    expect(byUser).toMatchObject({ iteration: 3, messageId: message.id });
    expect(app.studio.agents.drafts.get(drafts[0]!.id).messageId).toBe(message.id);
  });

  it('an invalid draft is stored with its issues, returned to the model, and cannot be saved', async () => {
    const built = await setup();
    const { app, provider, events, libraryDir, dataDir } = built;
    const { conversationId } = await turn(built, [
      { tool: 'skill.draft', args: { name: 'form-validation', markdown: INVALID_SKILL } },
      { tool: 'skill.save', args: { name: 'form-validation' } },
      { text: 'kaydedemedim' },
    ]);
    const draft = (await workspace(app, conversationId)).drafts[0]!;
    expect(draft).toMatchObject({
      valid: false,
      status: 'draft',
      iteration: 1,
      savedRevision: null,
    });
    const codes = draft.issues
      .filter((issue) => issue.severity === 'error')
      .map((issue) => issue.code);
    expect(codes).toEqual(expect.arrayContaining(['name.mismatch', 'description.missing']));
    const drafted = resultsOf(provider, 'skill.draft')[0]!;
    expect(drafted.isError).toBe(true);
    expect(drafted.text).toContain('GEÇERSİZ');
    expect(drafted.text).toContain('description.missing');
    const saved = resultsOf(provider, 'skill.save')[0]!;
    expect(saved.isError).toBe(true);
    expect(saved.text).toContain('kayıtlı dosya değişmedi');

    // The existing valid file is byte-identical and no user copy appeared.
    expect(
      readFileSync(path.join(libraryDir, 'skills', 'form-validation', 'SKILL.md'), 'utf8'),
    ).toBe(FIXTURE_SKILLS['form-validation']);
    expect(snapshotTree(path.join(dataDir, 'skills'))).toEqual({});
    expect(ofType(events, 'skill.changed')).toHaveLength(0);

    // The REST save refuses it the same way.
    const error = expectApiError(
      await post(app, `/api/workspace-drafts/${draft.id}/save`, {}),
      400,
      'validation_failed',
    );
    expect(error.details?.map((detail) => detail.path)).toContain('description.missing');
    expect(snapshotTree(path.join(dataDir, 'skills'))).toEqual({});
  });

  it('saving a valid draft writes a new revision with origin agent', async () => {
    const built = await setup();
    const { app, provider, events } = built;
    await createUserSkill(app);
    const edited = USER_SKILL.replace('TAKIM-SKILL-GÖVDESİ', 'DÜZENLENMİŞ');
    const { conversationId, message } = await turn(
      built,
      [
        { tool: 'skill.draft', args: { name: 'team-checks', markdown: edited } },
        { tool: 'skill.save', args: { name: 'team-checks' } },
        { text: 'kaydettim' },
      ],
      undefined,
      'düzenle ve kaydet',
    );
    const savedText = resultsOf(provider, 'skill.save')[0]!;
    expect(savedText.isError).toBeUndefined();
    expect(savedText.text.split('\n')[0]).toBe('Kaydedildi: "team-checks" revizyon 2.');
    const detail = SkillDetail.parse(
      (await app.inject({ method: 'GET', url: '/api/skills/team-checks' })).json(),
    );
    expect(detail.skill).toMatchObject({ revision: 2, source: 'user', version: '1.0.1' });
    expect(detail.markdown).toContain('DÜZENLENMİŞ');
    expect(detail.revisions.map((revision) => revision.origin)).toEqual(['user', 'agent']);
    expect(ofType(events, 'skill.changed').at(-1)!.payload).toEqual({
      name: 'team-checks',
      revision: 2,
    });

    const draft = (await workspace(app, conversationId)).drafts[0]!;
    expect(draft).toMatchObject({ status: 'saved', savedRevision: 2, iteration: 1 });
    expect(ofType(events, 'workspace.draft.updated').at(-1)!.payload.status).toBe('saved');
    expect(message.parts.filter((part) => part.type === 'draft_ref')).toHaveLength(1);

    // Saving twice is refused; a new draft of the same skill starts from the new revision.
    built.provider.script = byAgent(built.provider, {
      'qa-orchestrator': [
        { tool: 'skill.save', args: { name: 'team-checks' } },
        {
          tool: 'skill.draft',
          args: {
            name: 'team-checks',
            markdown: detail.markdown.replace('DÜZENLENMİŞ', 'ÜÇÜNCÜ'),
          },
        },
        { text: 'x' },
      ],
    });
    await sendDone(app, conversationId, 'yine');
    expect(resultsOf(provider, 'skill.save')[1]!.isError).toBe(true);
    expect((await workspace(app, conversationId)).drafts[0]).toMatchObject({
      status: 'draft',
      iteration: 2,
      baseRevision: 2,
      savedRevision: null,
    });
  });

  it('a base revision stated for a skill that does not exist is ignored: the draft stays a new skill', async () => {
    const built = await setup();
    const { app } = built;
    const { conversationId } = await turn(built, [
      { tool: 'skill.draft', args: { name: 'login-checks', markdown: NEW_SKILL } },
      // The follow-up names a revision of its own unsaved draft, as a real model has done.
      {
        tool: 'skill.draft',
        args: {
          name: 'login-checks',
          markdown: NEW_SKILL.replace('Girişi sına.', 'Girişi ve çıkışı sına.'),
          baseRevision: 1,
        },
      },
      { text: 'x' },
    ]);
    const draft = (await workspace(app, conversationId)).drafts[0]!;
    expect(draft).toMatchObject({ iteration: 2, baseRevision: null, status: 'draft' });
    // Someone creates the skill meanwhile: saving the draft is a name conflict, not an update.
    expect((await post(app, '/api/skills', { markdown: NEW_SKILL })).statusCode).toBe(201);
    expectApiError(await post(app, `/api/workspace-drafts/${draft.id}/save`, {}), 409, 'conflict');
    const detail = SkillDetail.parse(
      (await app.inject({ method: 'GET', url: '/api/skills/login-checks' })).json(),
    );
    expect(detail.skill.revision).toBe(1);
    expect(detail.markdown).toBe(NEW_SKILL);
  });

  it('creates a new skill, also under another name; a taken name is refused', async () => {
    const built = await setup();
    const { app, provider } = built;
    await turn(
      built,
      [
        { tool: 'skill.draft', args: { name: 'login-checks', markdown: NEW_SKILL } },
        { tool: 'skill.save', args: { name: 'login-checks', newName: 'form-validation' } },
        { tool: 'skill.save', args: { name: 'login-checks', newName: 'signin-checks' } },
        { tool: 'skill.save', args: { name: 'nothing-drafted' } },
        { text: 'x' },
      ],
      undefined,
      'yaz ve kaydet',
    );
    const saves = resultsOf(provider, 'skill.save');
    expect(saves[0]!.isError).toBe(true);
    expect(saves[1]!.isError).toBeUndefined();
    expect(saves[1]!.text.split('\n')[0]).toBe('Kaydedildi: "signin-checks" revizyon 1.');
    expect(saves[2]!.isError).toBe(true);
    const detail = SkillDetail.parse(
      (await app.inject({ method: 'GET', url: '/api/skills/signin-checks' })).json(),
    );
    expect(detail.skill).toMatchObject({ name: 'signin-checks', revision: 1, valid: true });
    expect(detail.revisions[0]!.origin).toBe('agent');
    expect((await app.inject({ method: 'GET', url: '/api/skills/login-checks' })).statusCode).toBe(
      404,
    );
  });

  it('a save based on a revision that is no longer current is refused', async () => {
    const built = await setup();
    const { app, provider } = built;
    await createUserSkill(app);
    const edited = USER_SKILL.replace('TAKIM-SKILL-GÖVDESİ', 'AJAN');
    const { conversationId } = await turn(built, [
      { tool: 'skill.draft', args: { name: 'team-checks', markdown: edited } },
      { text: 'taslak' },
    ]);
    // The user saves something else in the meantime.
    const put = await app.inject({
      method: 'PUT',
      url: '/api/skills/team-checks',
      payload: {
        markdown: USER_SKILL.replace('TAKIM-SKILL-GÖVDESİ', 'KULLANICI'),
        baseRevision: 1,
      },
    });
    expect(put.statusCode, put.body).toBe(200);
    built.provider.script = byAgent(built.provider, {
      'qa-orchestrator': [{ tool: 'skill.save', args: { name: 'team-checks' } }, { text: 'x' }],
    });
    await sendDone(app, conversationId, 'kaydet');
    const result = resultsOf(provider, 'skill.save')[0]!;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('güncel revizyon 2');
    expect(result.text).toContain('`skill.read`');
    expect(result.text).toContain('baseRevision: 2');
    const detail = SkillDetail.parse(
      (await app.inject({ method: 'GET', url: '/api/skills/team-checks' })).json(),
    );
    expect(detail.markdown).toContain('KULLANICI');
    expect(detail.skill.revision).toBe(2);
  });
});

describe('agent.list, agent.read, agent.draft, agent.save', () => {
  it('reads the catalogue', async () => {
    const built = await setup();
    const { provider } = built;
    await turn(built, [
      { tool: 'agent.list' },
      { tool: 'agent.read', args: { agentId: 'ui-test-expert' } },
      { tool: 'agent.read', args: { agentId: 'ghost' } },
      { text: 'x' },
    ]);
    const listed = JSON.parse(resultsOf(provider, 'agent.list')[0]!.text) as Array<
      Record<string, unknown>
    >;
    expect(listed.map((agent) => agent.id)).toEqual([
      'plain-writer',
      'qa-orchestrator',
      'skill-architect',
      'ui-test-expert',
    ]);
    expect(listed[3]).toMatchObject({
      skills: ['form-validation'],
      unavailableTools: [],
      status: 'enabled',
      valid: true,
    });
    const reads = resultsOf(provider, 'agent.read');
    expect(reads[0]!.text).toContain(fixtureAgents()['ui-test-expert']);
    expect(reads[1]!.isError).toBe(true);
  });

  it('drafts and saves an agent; a draft naming a non-catalogue tool is invalid and cannot be saved', async () => {
    const built = await setup();
    const { app, provider, events, dataDir } = built;
    const { conversationId } = await turn(built, [
      {
        tool: 'agent.draft',
        args: {
          name: 'perf-expert',
          markdown: agentMd('perf-expert', { tools: ['skill.read', 'Bash'] }),
        },
      },
      { tool: 'agent.save', args: { name: 'perf-expert' } },
      {
        tool: 'agent.draft',
        args: {
          name: 'perf-expert',
          markdown: agentMd('perf-expert', { tools: ['skill.read'], skills: ['ghost'] }),
        },
      },
      { text: 'x' },
    ]);
    // A new agent gains the tools it lists: saved on the user's word after the draft (E-04).
    built.provider.script = byAgent(built.provider, {
      'qa-orchestrator': [{ tool: 'agent.save', args: { name: 'perf-expert' } }, { text: 'x' }],
    });
    await sendDone(app, conversationId, 'uygun, kaydet');
    const drafts = resultsOf(provider, 'agent.draft');
    expect(drafts[0]!.isError).toBe(true);
    expect(drafts[0]!.text).toContain('tools.unknown');
    expect(drafts[1]!.isError).toBeUndefined();
    expect(drafts[1]!.text).toContain('skills.missing');
    const saves = resultsOf(provider, 'agent.save');
    expect(saves[0]!.isError).toBe(true);
    expect(saves[1]).toEqual({ text: 'Kaydedildi: "perf-expert" revizyon 1.' });

    const detail = app.studio.agents.service.get('perf-expert');
    expect(detail.agent).toMatchObject({
      source: 'user',
      valid: true,
      allowedTools: ['skill.read'],
    });
    expect(detail.revisions[0]!.origin).toBe('agent');
    expect(readFileSync(path.join(dataDir, 'agents', 'perf-expert', 'AGENT.md'), 'utf8')).toBe(
      agentMd('perf-expert', { tools: ['skill.read'], skills: ['ghost'] }),
    );
    expect(ofType(events, 'agent.changed').at(-1)!.payload).toEqual({
      agentId: 'perf-expert',
      revision: 1,
    });
    const draft = (await workspace(app, conversationId)).drafts[0]!;
    expect(draft).toMatchObject({
      kind: 'agent',
      status: 'saved',
      savedRevision: 1,
      iteration: 2,
      baseRevision: null,
    });
  });

  it('an agent draft of an existing agent saves as its next revision', async () => {
    const built = await setup();
    const { app, provider, libraryDir } = built;
    const library = snapshotTree(libraryDir);
    expect(
      (await post(app, '/api/agents', { markdown: agentMd('team-writer', { body: 'İlk.' }) }))
        .statusCode,
    ).toBe(201);
    await turn(
      built,
      [
        {
          tool: 'agent.draft',
          args: {
            name: 'team-writer',
            markdown: agentMd('team-writer', { body: 'Yeni yönerge.' }),
          },
        },
        { tool: 'agent.save', args: { name: 'team-writer' } },
        { text: 'x' },
      ],
      undefined,
      'yönergeyi değiştir ve kaydet',
    );
    expect(resultsOf(provider, 'agent.save')[0]).toEqual({
      text: 'Kaydedildi: "team-writer" revizyon 2.',
    });
    const detail = app.studio.agents.service.get('team-writer');
    expect(detail.definition.instructions).toBe('Yeni yönerge.');
    expect(detail.revisions.map((revision) => revision.origin)).toEqual(['user', 'agent']);
    expect(snapshotTree(libraryDir)).toEqual(library);
  });
});

describe('agent.run', () => {
  it('runs another agent in an independent context and returns its answer', async () => {
    const built = await setup();
    const { app, provider, events } = built;
    built.scripts['ui-test-expert'] = [{ tool: 'skill.list' }, { text: 'UZMAN-YANITI' }];
    const first = await createDone(app, 'GİZLİ-GEÇMİŞ: önceki konuşma', {
      agentId: 'plain-writer',
    });
    await post(app, `/api/conversations/${first.conversation.id}/agent`);
    await app.inject({
      method: 'PUT',
      url: `/api/conversations/${first.conversation.id}/agent`,
      payload: { agentId: 'qa-orchestrator' },
    });
    provider.script = byAgent(provider, {
      ...built.scripts,
      'qa-orchestrator': [
        { text: 'uzmana soruyorum ' },
        {
          tool: 'agent.run',
          args: {
            agentId: 'ui-test-expert',
            task: 'Giriş formu için senaryo yaz',
            taskType: 'ui_test',
          },
        },
        { text: 'bitti' },
      ],
    });
    const second = await sendDone(app, first.conversation.id, 'ÜST-AJAN-METNİ: uzmana sor');
    const conversationId = first.conversation.id;

    const result = resultsOf(provider, 'agent.run')[0]!;
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('UZMAN-YANITI');

    // Isolation: the delegated agent got the task text and nothing else.
    const delegated = provider.calls.find((call) => agentOf(call) === 'ui-test-expert')!;
    expect(delegated.prompt).toBe('Giriş formu için senaryo yaz');
    expect(delegated.history).toEqual([]);
    expect(delegated.session).toEqual({ id: null, resumeAt: null });
    expect(delegated.ephemeral).toBe(true);
    const everything = JSON.stringify([
      delegated.prompt,
      delegated.history,
      delegated.profile!.systemPrompt,
    ]);
    expect(everything).not.toContain('GİZLİ-GEÇMİŞ');
    expect(everything).not.toContain('ÜST-AJAN-METNİ');
    // Its own prompt and skills; no way to delegate further, hand off or ask the user.
    expect(delegated.profile!.systemPrompt).toContain('FORM-SKILL-GÖVDESİ');
    expect(delegated.profile!.systemPrompt).toContain('Bu işi sana başka bir ajan verdi');
    expect(delegated.profile!.tools.map((tool) => tool.id)).toEqual([
      'skill.list',
      'skill.read',
      'plan.submit',
      'browser.open',
    ]);

    const message = await getMessage(app, conversationId, second.assistantMessage.id);
    const runs = (await workspace(app, conversationId)).runs;
    const child = runs.find((run) => run.agentId === 'ui-test-expert')!;
    expect(child).toMatchObject({
      status: 'completed',
      parentRunId: message.agentRunId,
      conversationId,
      messageId: message.id,
      taskType: 'ui_test',
      input: 'Giriş formu için senaryo yaz',
      output: 'UZMAN-YANITI',
      skills: [{ name: 'form-validation', revision: 1 }],
    });
    expect(child.toolCalls.map((call) => call.tool)).toEqual(['skill.list']);
    expect(message.parts).toContainEqual({
      type: 'agent_run',
      runId: child.id,
      agentId: 'ui-test-expert',
    });
    // The parent's record shows the delegation, not the delegate's own calls.
    expect(runOf(app, message.agentRunId!).toolCalls).toEqual([
      expect.objectContaining({
        tool: 'agent.run',
        status: 'completed',
        summary: 'ajana iş: ui-test-expert',
      }),
    ]);
    // The delegate's tool events belong to its run, not to the parent's message.
    const childTool = ofType(events, 'tool.started').find(
      (event) => event.payload.tool === 'skill.list',
    )!;
    expect(childTool.payload).toMatchObject({
      conversationId: null,
      messageId: null,
      runId: child.id,
    });
    expect(ofType(events, 'agent.run.started').at(-1)!.payload).toMatchObject({
      runId: child.id,
      parentRunId: message.agentRunId,
    });
  });

  it('refuses nesting: a delegated agent that asks for agent.run is denied', async () => {
    const built = await setup();
    const { app, provider } = built;
    built.scripts['ui-test-expert'] = [
      { tool: 'agent.run', args: { agentId: 'plain-writer', task: 'iç içe' } },
      { text: 'devredemedim' },
    ];
    const { conversationId } = await turn(built, [
      { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'işi başkasına ver' } },
      { text: 'x' },
    ]);
    expect(provider.calls.some((call) => agentOf(call) === 'plain-writer')).toBe(false);
    const child = (await workspace(app, conversationId)).runs.find(
      (run) => run.agentId === 'ui-test-expert',
    )!;
    expect(child.tools).not.toContain('agent.run');
    expect(child.toolCalls).toEqual([
      expect.objectContaining({ tool: 'agent.run', status: 'denied' }),
    ]);
    expect(
      provider.toolResults.filter((entry) => entry.tool === 'agent.run' && entry.result === null),
    ).toHaveLength(1);
  });

  it('answers with an error for itself, an unknown agent, a disabled agent and a failed run', async () => {
    const built = await setup({
      agents: { ...fixtureAgents(), off: agentMd('off', { status: 'disabled' }) },
    });
    const { provider } = built;
    provider.script = (input, call) => {
      if (agentOf(input) === 'plain-writer')
        return (async function* () {
          yield { type: 'text' as const, text: 'yarım' };
          yield {
            type: 'error' as const,
            error: { code: 'network' as const, message: 'ağ koptu', retryable: true },
          };
        })();
      return byAgent(provider, {
        'qa-orchestrator': [
          { tool: 'agent.run', args: { agentId: 'qa-orchestrator', task: 'x' } },
          { tool: 'agent.run', args: { agentId: 'ghost', task: 'x' } },
          { tool: 'agent.run', args: { agentId: 'off', task: 'x' } },
          { tool: 'agent.run', args: { agentId: 'plain-writer', task: 'x' } },
          { text: 'olmadı' },
        ],
      })(input, call);
    };
    await createDone(built.app, 'x');
    const results = resultsOf(provider, 'agent.run');
    expect(results.map((result) => result.isError)).toEqual([true, true, true, true]);
    expect(results[2]!.text).toContain('devre dışı');
    expect(results[3]!.text).toContain('failed');
    expect(results[3]!.text).toContain('ağ koptu');
    expect(results[3]!.text).not.toContain('yarım');
  });

  it('stopping the answer stops the delegated run too', async () => {
    const built = await setup();
    const { app, provider } = built;
    provider.script = (input, call) => {
      if (agentOf(input) === 'ui-test-expert')
        return (async function* () {
          yield { type: 'text' as const, text: 'uzun iş' };
          await new Promise<void>((resolve) =>
            input.signal.addEventListener('abort', () => resolve()),
          );
        })();
      return byAgent(provider, {
        'qa-orchestrator': [
          { tool: 'agent.run', args: { agentId: 'ui-test-expert', task: 'uzun' } },
          { text: 'x' },
        ],
      })(input, call);
    };
    const { create, idle } = await import('./chat-helpers.ts');
    const { waitFor } = await import('./helpers.ts');
    const started = await create(app, 'x');
    await waitFor(() => provider.running === 2);
    await post(app, `/api/conversations/${started.conversation.id}/cancel`);
    await idle(app, started.conversation.id);
    await waitFor(() => provider.running === 0);
    await waitFor(() => app.studio.agents.runtime.activeCount === 0);
    const runs = (await workspace(app, started.conversation.id)).runs;
    expect(runs.map((run) => [run.agentId, run.status])).toEqual([
      ['qa-orchestrator', 'cancelled'],
      ['ui-test-expert', 'cancelled'],
    ]);
  });
});

describe('plan.submit', () => {
  it('stores a valid plan as the conversation plan draft', async () => {
    const built = await setup();
    const { app, provider, events } = built;
    const { conversationId, message } = await turn(built, [
      { tool: 'plan.submit', args: { plan: validPlan() } },
      { text: 'plan hazır' },
    ]);
    const result = resultsOf(provider, 'plan.submit')[0]!;
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Hiçbiri yürütülmedi');
    const draft = (await workspace(app, conversationId)).drafts[0]!;
    expect(draft).toMatchObject({
      kind: 'plan',
      name: null,
      valid: true,
      status: 'draft',
      iteration: 1,
      messageId: message.id,
    });
    // The stored plan is the submitted one; the per-scenario fields it did not give are null.
    const stored = TestPlan.parse(JSON.parse(draft.content));
    expect(stored).toMatchObject(validPlan());
    expect(stored.scenarios[0]).toMatchObject({ agentId: null, skillRef: null });
    expect(message.parts).toContainEqual({
      type: 'draft_ref',
      draftId: draft.id,
      kind: 'plan',
      iteration: 1,
    });
    expect(ofType(events, 'workspace.draft.updated')[0]!.payload.kind).toBe('plan');
    // The schema is part of the tool description, so the model knows what to send.
    const spec = provider.calls[0]!.profile!.tools.find((tool) => tool.id === 'plan.submit')!;
    expect(spec.description).toContain('taskUnderstanding');
    expect(spec.description).toContain('designed');
  });

  it('a scenario may name its own agent and skill revision; both are checked against the catalogue', async () => {
    const built = await setup();
    const { app, provider } = built;
    const base = validPlan().scenarios[0]!;
    const bad = {
      ...validPlan(),
      scenarios: [
        { ...base, id: 'S1', agentId: 'ghost' },
        { ...base, id: 'S2', skillRef: { name: 'no-such-skill', revision: 1 } },
        { ...base, id: 'S3', skillRef: { name: 'form-validation', revision: 99 } },
        { ...base, id: 'S4', skillRef: { name: 'form-validation' } },
      ],
    };
    const good = {
      ...validPlan(),
      scenarios: [
        {
          ...base,
          id: 'S1',
          agentId: 'ui-test-expert',
          skillRef: { name: 'form-validation', revision: 1 },
        },
        { ...base, id: 'S2', agentId: null, skillRef: null },
        { ...base, id: 'S3' },
      ],
    };
    const { conversationId } = await turn(built, [
      { tool: 'plan.submit', args: { plan: bad } },
      { tool: 'plan.submit', args: { plan: { ...bad, scenarios: bad.scenarios.slice(0, 3) } } },
      { tool: 'plan.submit', args: { plan: good } },
      { text: 'x' },
    ]);
    const [shape, references, saved] = resultsOf(provider, 'plan.submit');
    // A reference without a revision is a shape error.
    expect(shape!.isError).toBe(true);
    expect(shape!.text).toContain('scenarios.3.skillRef.revision');
    expect(references!.isError).toBe(true);
    expect(references!.text).toContain('scenarios.0.agentId: "ghost"');
    expect(references!.text).toContain('scenarios.1.skillRef: "no-such-skill"');
    expect(references!.text).toContain('scenarios.2.skillRef');
    expect(references!.text).toContain('güncel revizyon 1');
    expect(saved!.isError).toBeUndefined();
    const drafts = (await workspace(app, conversationId)).drafts;
    expect(drafts).toHaveLength(1);
    expect(
      TestPlan.parse(JSON.parse(drafts[0]!.content)).scenarios.map((s) => [s.agentId, s.skillRef]),
    ).toEqual([
      ['ui-test-expert', { name: 'form-validation', revision: 1 }],
      [null, null],
      [null, null],
    ]);
    const spec = provider.calls[0]!.profile!.tools.find((tool) => tool.id === 'plan.submit')!;
    expect(spec.description).toContain('skillRef');
    expect(spec.description).toContain('agentId');
  });

  it('rejects a scenario marked passed and lists what is wrong', async () => {
    const built = await setup();
    const { app, provider } = built;
    const plan = validPlan() as unknown as { scenarios: Array<Record<string, unknown>> };
    plan.scenarios[0]!.state = 'passed';
    const { conversationId } = await turn(built, [
      { tool: 'plan.submit', args: { plan } },
      { text: 'x' },
    ]);
    const result = resultsOf(provider, 'plan.submit')[0]!;
    expect(result.isError).toBe(true);
    expect(result.text).toContain('scenarios.0.state');
    expect(result.text).toContain('kalan deneme: 2');
    expect((await workspace(app, conversationId)).drafts).toEqual([]);
  });

  it('stops accepting plans after three invalid attempts in one run', async () => {
    const built = await setup();
    const { app, provider } = built;
    const { conversationId } = await turn(built, [
      { tool: 'plan.submit', args: { plan: {} } },
      { tool: 'plan.submit', args: { plan: { taskUnderstanding: 'x' } } },
      { tool: 'plan.submit', args: { plan: 'not json' } },
      { tool: 'plan.submit', args: { plan: validPlan() } },
      { text: 'gönderemedim' },
    ]);
    const results = resultsOf(provider, 'plan.submit');
    expect(results.map((result) => result.isError)).toEqual([true, true, true, true]);
    expect(results[2]!.text).toContain('Başka deneme kabul edilmeyecek');
    expect(results[3]!.text).toContain('başka deneme kabul edilmiyor');
    expect((await workspace(app, conversationId)).drafts).toEqual([]);

    // The limit is per run: the next answer may submit again.
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'plan.submit', args: { plan: JSON.stringify(validPlan()) } },
        { text: 'x' },
      ],
    });
    await sendDone(app, conversationId, 'yeniden');
    expect(resultsOf(provider, 'plan.submit')[4]!.isError).toBeUndefined();
    expect((await workspace(app, conversationId)).drafts).toHaveLength(1);
  });
});

describe('workspace draft routes', () => {
  async function drafted() {
    const built = await setup();
    const { conversationId } = await turn(built, [
      { tool: 'skill.draft', args: { name: 'login-checks', markdown: NEW_SKILL } },
      { text: 'taslak' },
    ]);
    const draft = (await workspace(built.app, conversationId)).drafts[0]!;
    return { ...built, conversationId, draft };
  }

  it('reads a draft; 404 for unknown drafts and conversations', async () => {
    const { app, draft } = await drafted();
    const res = await app.inject({ method: 'GET', url: `/api/workspace-drafts/${draft.id}` });
    expect(WorkspaceDraft.parse(res.json())).toEqual(draft);
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/workspace-drafts/nope' }),
      404,
      'not_found',
    );
    expectApiError(
      await app.inject({ method: 'GET', url: '/api/conversations/nope/workspace' }),
      404,
      'not_found',
    );
  });

  it('the user edits a draft by hand: validated again, previous content kept', async () => {
    const { app, draft, events } = await drafted();
    const res = await app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: { content: INVALID_SKILL },
    });
    expect(res.statusCode, res.body).toBe(200);
    const edited = WorkspaceDraft.parse(res.json());
    expect(edited).toMatchObject({
      id: draft.id,
      valid: false,
      iteration: 2,
      previousContent: NEW_SKILL,
    });
    expect(ofType(events, 'workspace.draft.updated').at(-1)!.payload).toMatchObject({
      iteration: 2,
    });
    expectApiError(
      await app.inject({ method: 'PUT', url: `/api/workspace-drafts/${draft.id}`, payload: {} }),
      400,
      'validation_failed',
    );
    expectApiError(
      await app.inject({
        method: 'PUT',
        url: '/api/workspace-drafts/nope',
        payload: { content: 'x' },
      }),
      404,
      'not_found',
    );
  });

  it('writing the same content again (the "Doğrula" button) is not a new iteration', async () => {
    const { app, draft } = await drafted();
    const put = async (content: string) => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/workspace-drafts/${draft.id}`,
        payload: { content },
      });
      expect(res.statusCode, res.body).toBe(200);
      return WorkspaceDraft.parse(res.json());
    };
    // Same content as the draft already holds: counter and previous content stay.
    const same = await put(draft.content);
    expect(same.iteration).toBe(draft.iteration);
    expect(same.previousContent).toBe(draft.previousContent);
    expect(same.content).toBe(draft.content);
    // A real edit moves on, and re-validating that edit keeps the diff base.
    const edited = await put(INVALID_SKILL);
    expect(edited).toMatchObject({
      iteration: draft.iteration + 1,
      previousContent: draft.content,
    });
    const again = await put(INVALID_SKILL);
    expect(again).toMatchObject({
      iteration: draft.iteration + 1,
      previousContent: draft.content,
      valid: false,
    });
  });

  it('saves a draft as the user, also under another name', async () => {
    const { app, draft, events } = await drafted();
    const res = await post(app, `/api/workspace-drafts/${draft.id}/save`, {
      name: 'signin-checks',
    });
    expect(res.statusCode, res.body).toBe(200);
    const saved = WorkspaceDraft.parse(res.json());
    expect(saved).toMatchObject({ status: 'saved', savedRevision: 1, name: 'signin-checks' });
    const detail = SkillDetail.parse(
      (await app.inject({ method: 'GET', url: '/api/skills/signin-checks' })).json(),
    );
    expect(detail.revisions[0]!.origin).toBe('user');
    expect(ofType(events, 'skill.changed').at(-1)!.payload).toEqual({
      name: 'signin-checks',
      revision: 1,
    });
    expectApiError(await post(app, `/api/workspace-drafts/${draft.id}/save`, {}), 409, 'conflict');
    expectApiError(await post(app, '/api/workspace-drafts/nope/save', {}), 404, 'not_found');
  });

  it('discards a draft; a discarded draft cannot be saved or edited', async () => {
    const { app, draft, dataDir } = await drafted();
    const res = await post(app, `/api/workspace-drafts/${draft.id}/discard`);
    expect(WorkspaceDraft.parse(res.json()).status).toBe('discarded');
    expectApiError(await post(app, `/api/workspace-drafts/${draft.id}/save`, {}), 409, 'conflict');
    expectApiError(
      await app.inject({
        method: 'PUT',
        url: `/api/workspace-drafts/${draft.id}`,
        payload: { content: NEW_SKILL },
      }),
      409,
      'conflict',
    );
    expect(snapshotTree(path.join(dataDir, 'skills'))).toEqual({});
  });

  it('plans and selections are not saved as definitions', async () => {
    const built = await setup();
    const { conversationId } = await turn(built, [
      { tool: 'plan.submit', args: { plan: validPlan() } },
      { text: 'x' },
    ]);
    const draft = (await workspace(built.app, conversationId)).drafts[0]!;
    expectApiError(
      await post(built.app, `/api/workspace-drafts/${draft.id}/save`, {}),
      400,
      'bad_request',
    );
    // An edited plan is validated against the plan schema.
    const res = await built.app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: { content: JSON.stringify({ ...validPlan(), scenarios: [] }) },
    });
    expect(WorkspaceDraft.parse(res.json())).toMatchObject({ valid: false, iteration: 2 });
  });
});
