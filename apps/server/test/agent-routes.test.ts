import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgentDetail,
  AgentListResponse,
  DefinitionDiff,
  DefinitionRevisionContent,
  PreviewAgentResponse,
  SkillListResponse,
  ToolListResponse,
  ValidateAgentResponse,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { parseAgentFile } from '../src/agents/agent-file.ts';
import { agentChat, agentMd, FAZ8_PENDING_TOOLS, FAZ8_UNWIRED_TOOLS } from './agent-helpers.ts';
import { chat, expectApiError, ofType, post } from './chat-helpers.ts';
import { skillMd, snapshotTree } from './skill-fixtures.ts';

const base = '/api/agents';

async function getDetail(app: FastifyInstance, id: string): Promise<AgentDetail> {
  const res = await app.inject({ method: 'GET', url: `${base}/${id}` });
  expect(res.statusCode, res.body).toBe(200);
  return AgentDetail.parse(res.json());
}

function put(app: FastifyInstance, url: string, payload: object) {
  return app.inject({ method: 'PUT', url, payload });
}

describe('agent catalogue routes', () => {
  it('lists agents with the closed tool catalogue', async () => {
    const { app } = await agentChat();
    const res = await app.inject({ method: 'GET', url: base });
    expect(res.statusCode, res.body).toBe(200);
    const body = AgentListResponse.parse(res.json());
    expect(body.items.map((agent) => agent.id)).toEqual([
      'plain-writer',
      'qa-orchestrator',
      'skill-architect',
      'ui-test-expert',
    ]);
    const ui = body.items.find((agent) => agent.id === 'ui-test-expert')!;
    expect(ui).toMatchObject({
      source: 'builtin',
      valid: true,
      errorCount: 0,
      revision: 1,
      unavailableTools: [],
      missingSkills: [],
      skills: ['form-validation'],
    });
    expect(body.tools).toHaveLength(40);
    // The app wires an execution engine: every tool of the catalogue works, except the knowledge
    // tools, whose module is off here (`STUDIO_KNOWLEDGE_ENABLED`, FAZ 7.4), and the FAZ 8 tools,
    // whose modules are not registered yet (C0), and `review.reverify`, registered but not wired
    // to the engine yet (FAZ 8 F, K-257).
    const pending: readonly string[] = [...FAZ8_PENDING_TOOLS, ...FAZ8_UNWIRED_TOOLS];
    // Off without their definition files: `account.acquire` (K-333), `app.acquire` (mobile builds).
    const knowledgeOff = (id: string) =>
      id.startsWith('knowledge.') ||
      pending.includes(id) ||
      id === 'account.acquire' ||
      id === 'app.acquire' ||
      // K-390: off without the device bridge.
      id === 'device.use';
    expect(
      body.tools.every(
        (tool) => (tool.available || knowledgeOff(tool.id)) && tool.plannedPhase === null,
      ),
    ).toBe(true);
    expect(body.tools.filter((tool) => !tool.available).map((tool) => tool.id)).toEqual([
      'knowledge.recall',
      'knowledge.source',
      ...FAZ8_PENDING_TOOLS,
      ...FAZ8_UNWIRED_TOOLS,
      'account.acquire',
      'app.acquire',
      // K-390: off without the device bridge.
      'device.use',
    ]);
    // K-314: the knowledge tools are in this version, only off on this server: the catalogue
    // says so, and a working tool never carries the mark.
    expect(body.tools.filter((tool) => tool.turnedOff === true).map((tool) => tool.id)).toEqual([
      'knowledge.recall',
      'knowledge.source',
      'account.acquire',
      'app.acquire',
      'device.use',
    ]);

    const tools = ToolListResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/tools' })).json(),
    );
    expect(tools.items).toEqual(body.tools);
    // What a new conversation gets on the default provider right now.
    expect(body.defaultAgentId).toBe('qa-orchestrator');

    // Without the engine the execution tools are listed, but as unavailable.
    app.studio.agents.useExecution(null);
    const offline = AgentListResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/agents' })).json(),
    );
    expect(offline.items.find((agent) => agent.id === 'ui-test-expert')!.unavailableTools).toEqual([
      'browser.open',
    ]);
    for (const id of ['browser.open', 'browser.act', 'http.request', 'run.start', 'test.verify'])
      expect(offline.tools.find((tool) => tool.id === id)).toMatchObject({
        available: false,
        plannedPhase: null,
      });
    // 12 working tools + the three read-only Jira tools (the Jira module is not the engine)
    // + the two task graph tools (FAZ 8 package A, a module of its own) + `skill.compose`
    // (FAZ 8 composition module, always wired) + `run.read`, `review.submit` (they read recorded
    // runs) and `review.reverify` (the engine's replay, wired by the app; FAZ 8 F, K-265).
    expect(offline.tools.filter((tool) => tool.available)).toHaveLength(21);
    // Without the Jira module the Jira tools are unavailable too.
    app.studio.agents.useJira(null);
    const noJira = AgentListResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/agents' })).json(),
    );
    for (const id of ['jira.issue.get', 'jira.issue.related', 'jira.criteria.propose'])
      expect(noJira.tools.find((tool) => tool.id === id)).toMatchObject({ available: false });
    expect(noJira.tools.filter((tool) => tool.available)).toHaveLength(18);
  });

  it('defaultAgentId is null when a new conversation would be plain chat', async () => {
    const list = async (app: FastifyInstance): Promise<AgentListResponse> =>
      AgentListResponse.parse((await app.inject({ method: 'GET', url: base })).json());

    // The provider has no tool use (the plain test server): the orchestrator cannot run on it.
    const plain = await chat();
    expect((await list(plain.app)).defaultAgentId).toBeNull();

    const disabled = await agentChat({
      agents: { 'qa-orchestrator': agentMd('qa-orchestrator', { status: 'disabled' }) },
    });
    expect((await list(disabled.app)).defaultAgentId).toBeNull();

    const missing = await agentChat({ agents: { 'plain-writer': agentMd('plain-writer') } });
    expect((await list(missing.app)).defaultAgentId).toBeNull();
  });

  it('filters by status; archived agents are hidden by default', async () => {
    const { app } = await agentChat({
      agents: {
        on: agentMd('on'),
        off: agentMd('off', { status: 'disabled' }),
        old: agentMd('old', { status: 'archived' }),
      },
    });
    const ids = async (query: string) =>
      AgentListResponse.parse(
        (await app.inject({ method: 'GET', url: base + query })).json(),
      ).items.map((agent) => agent.id);
    expect(await ids('')).toEqual(['off', 'on']);
    expect(await ids('?status=archived')).toEqual(['old']);
    expect(await ids('?status=enabled')).toEqual(['on']);
    expectApiError(
      await app.inject({ method: 'GET', url: `${base}?status=nope` }),
      400,
      'validation_failed',
    );
  });

  it('shows a broken file as an invalid, disabled agent instead of hiding it', async () => {
    const { app } = await agentChat({
      agents: {
        broken: 'no frontmatter at all',
        'bad-tool': agentMd('bad-tool', { tools: ['Bash'] }),
      },
    });
    const list = AgentListResponse.parse((await app.inject({ method: 'GET', url: base })).json());
    expect(list.items.find((agent) => agent.id === 'broken')).toMatchObject({
      valid: false,
      status: 'disabled',
      errorCount: 1,
    });
    const detail = await getDetail(app, 'bad-tool');
    expect(detail.agent.valid).toBe(false);
    expect(detail.issues.map((issue) => issue.code)).toEqual(['tools.unknown']);
    expect(detail.definition.allowedTools).toEqual([]);
  });

  it('returns the detail with markdown, issues and revisions; 404 for unknown', async () => {
    const { app } = await agentChat();
    const detail = await getDetail(app, 'ui-test-expert');
    expect(detail.markdown).toContain('name: ui-test-expert');
    expect(detail.definition.instructions).toContain('Deneme yönergesi');
    expect(detail.revisions).toHaveLength(1);
    expect(detail.revisions[0]).toMatchObject({ revision: 1, origin: 'builtin', version: '1.0.0' });
    expectApiError(await app.inject({ method: 'GET', url: `${base}/nobody` }), 404, 'not_found');
    expectApiError(
      await app.inject({ method: 'GET', url: `${base}/Bad_Id` }),
      400,
      'validation_failed',
    );
  });

  it('validates without saving', async () => {
    const { app, dataDir } = await agentChat();
    const good = ValidateAgentResponse.parse(
      (
        await post(app, `${base}/validate`, { markdown: agentMd('new-one', { skills: ['ghost'] }) })
      ).json(),
    );
    expect(good.valid).toBe(true);
    expect(good.definition?.id).toBe('new-one');
    expect(good.issues.map((issue) => issue.code)).toEqual(['skills.missing']);
    const bad = ValidateAgentResponse.parse(
      (await post(app, `${base}/validate`, { markdown: agentMd('x', { tools: ['Bash'] }) })).json(),
    );
    expect(bad.valid).toBe(false);
    expect(existsSync(path.join(dataDir, 'agents', 'new-one'))).toBe(false);
    expectApiError(await post(app, `${base}/validate`, {}), 400, 'validation_failed');
  });

  it('creates from markdown; refuses invalid content and taken ids', async () => {
    const { app, dataDir, events } = await agentChat();
    const res = await post(app, base, {
      markdown: agentMd('helper', { tools: ['skill.read'] }),
      note: 'ilk',
    });
    expect(res.statusCode, res.body).toBe(201);
    const detail = AgentDetail.parse(res.json());
    expect(detail.agent).toMatchObject({ id: 'helper', source: 'user', revision: 1, valid: true });
    expect(detail.revisions[0]).toMatchObject({ origin: 'user', note: 'ilk' });
    expect(readFileSync(path.join(dataDir, 'agents', 'helper', 'AGENT.md'), 'utf8')).toBe(
      agentMd('helper', { tools: ['skill.read'] }),
    );
    expect(ofType(events, 'agent.changed').at(-1)!.payload).toEqual({
      agentId: 'helper',
      revision: 1,
    });

    expectApiError(await post(app, base, { markdown: agentMd('helper') }), 409, 'conflict');
    const invalid = expectApiError(
      await post(app, base, { markdown: agentMd('shell-user', { tools: ['Bash'] }) }),
      400,
      'validation_failed',
    );
    expect(invalid.details?.map((detail) => detail.path)).toContain('tools.unknown');
    expect(existsSync(path.join(dataDir, 'agents', 'shell-user'))).toBe(false);
    expectApiError(await post(app, base, {}), 400, 'validation_failed');
    expectApiError(
      await post(app, base, { markdown: agentMd('both'), definition: detail.definition }),
      400,
      'validation_failed',
    );
  });

  it('creates and updates from a structured definition, keeping unknown frontmatter keys', async () => {
    const { app } = await agentChat();
    const source = agentMd('custom', { extra: 'color: teal # elle yazıldı\n' });
    const created = AgentDetail.parse((await post(app, base, { markdown: source })).json());

    const preview = PreviewAgentResponse.parse(
      (
        await post(app, `${base}/preview`, {
          definition: { ...created.definition, role: 'Önizleme rolü' },
          baseMarkdown: source,
        })
      ).json(),
    );
    expect(preview.valid).toBe(true);
    expect(preview.markdown).toContain('color: teal # elle yazıldı');
    expect(preview.definition?.role).toBe('Önizleme rolü');
    // Preview saves nothing.
    expect((await getDetail(app, 'custom')).agent.revision).toBe(1);

    const res = await put(app, `${base}/custom`, {
      definition: { ...created.definition, role: 'Yeni rol', allowedTools: ['skill.read'] },
      baseRevision: 1,
    });
    expect(res.statusCode, res.body).toBe(200);
    const updated = AgentDetail.parse(res.json());
    expect(updated.definition).toMatchObject({ role: 'Yeni rol', allowedTools: ['skill.read'] });
    expect(updated.markdown).toContain('color: teal # elle yazıldı');
    expect(updated.agent.revision).toBe(2);

    const fresh = await post(app, base, {
      definition: { ...created.definition, id: 'from-form', name: 'From Form' },
    });
    expect(fresh.statusCode, fresh.body).toBe(201);
    expect(AgentDetail.parse(fresh.json()).definition).toEqual({
      ...created.definition,
      id: 'from-form',
      name: 'From Form',
    });
    // A structured definition whose id is not the path's id is refused.
    expectApiError(
      await put(app, `${base}/custom`, {
        definition: { ...created.definition, id: 'other' },
        baseRevision: 2,
      }),
      400,
      'validation_failed',
    );
  });

  it('updates with a new revision, bumps the patch version, refuses stale and invalid writes', async () => {
    const { app, dataDir, events } = await agentChat();
    await post(app, base, { markdown: agentMd('helper') });
    const file = path.join(dataDir, 'agents', 'helper', 'AGENT.md');

    const next = agentMd('helper', { body: 'Yeni yönerge.' });
    const res = await put(app, `${base}/helper`, {
      markdown: next,
      baseRevision: 1,
      note: 'gövde',
    });
    expect(res.statusCode, res.body).toBe(200);
    const detail = AgentDetail.parse(res.json());
    expect(detail.agent).toMatchObject({ revision: 2, version: '1.0.1' });
    expect(detail.definition.instructions).toBe('Yeni yönerge.');
    expect(detail.revisions.map((revision) => revision.version)).toEqual(['1.0.0', '1.0.1']);
    expect(ofType(events, 'agent.changed').at(-1)!.payload).toEqual({
      agentId: 'helper',
      revision: 2,
    });

    const before = readFileSync(file, 'utf8');
    const stale = expectApiError(
      await put(app, `${base}/helper`, {
        markdown: agentMd('helper', { body: 'x' }),
        baseRevision: 1,
      }),
      409,
      'conflict',
    );
    expect(stale.details?.[0]).toEqual({ path: 'kind', message: 'stale_revision' });
    expectApiError(
      await put(app, `${base}/helper`, {
        markdown: agentMd('helper', { tools: ['Bash'] }),
        baseRevision: 2,
      }),
      400,
      'validation_failed',
    );
    expectApiError(
      await put(app, `${base}/helper`, { markdown: agentMd('renamed'), baseRevision: 2 }),
      400,
      'validation_failed',
    );
    expect(readFileSync(file, 'utf8')).toBe(before);
    expectApiError(
      await put(app, `${base}/nobody`, { markdown: agentMd('nobody'), baseRevision: 1 }),
      404,
      'not_found',
    );
  });

  it('editing a builtin creates a user copy; the library is never written', async () => {
    const { app, dataDir, libraryDir } = await agentChat();
    const library = snapshotTree(libraryDir);
    const res = await put(app, `${base}/plain-writer`, {
      markdown: agentMd('plain-writer', { title: 'Plain Writer', body: 'Kullanıcı sürümü.' }),
      baseRevision: 1,
    });
    expect(res.statusCode, res.body).toBe(200);
    const detail = AgentDetail.parse(res.json());
    expect(detail.agent).toMatchObject({ source: 'user', revision: 2 });
    expect(detail.revisions.map((revision) => revision.origin)).toEqual(['builtin', 'user']);
    expect(existsSync(path.join(dataDir, 'agents', 'plain-writer', 'AGENT.md'))).toBe(true);
    expect(snapshotTree(libraryDir)).toEqual(library);

    // Deleting the copy shows the builtin again; the builtin itself cannot be deleted.
    expect((await app.inject({ method: 'DELETE', url: `${base}/plain-writer` })).statusCode).toBe(
      204,
    );
    expect((await getDetail(app, 'plain-writer')).agent).toMatchObject({
      source: 'builtin',
      revision: 1,
    });
    expectApiError(
      await app.inject({ method: 'DELETE', url: `${base}/plain-writer` }),
      409,
      'conflict',
    );
    expect(snapshotTree(libraryDir)).toEqual(library);
  });

  it('duplicates under a new id', async () => {
    const { app } = await agentChat();
    const res = await post(app, `${base}/ui-test-expert/duplicate`, { name: 'ui-copy' });
    expect(res.statusCode, res.body).toBe(201);
    const copy = AgentDetail.parse(res.json());
    expect(copy.agent).toMatchObject({ id: 'ui-copy', source: 'user', revision: 1, valid: true });
    expect(copy.definition.name).toBe('UI Test Expert (kopya)');
    expect(copy.definition.skills).toEqual(['form-validation']);
    expect(copy.revisions[0]!.origin).toBe('duplicate');
    expectApiError(
      await post(app, `${base}/ui-test-expert/duplicate`, { name: 'ui-copy' }),
      409,
      'conflict',
    );
    expectApiError(
      await post(app, `${base}/ui-test-expert/duplicate`, { name: 'Bad Name' }),
      400,
      'validation_failed',
    );
    expectApiError(await post(app, `${base}/nobody/duplicate`, { name: 'x' }), 404, 'not_found');
  });

  it('sets the status in the file and keeps the rest of it', async () => {
    const { app } = await agentChat();
    const before = await getDetail(app, 'plain-writer');
    const res = await post(app, `${base}/plain-writer/status`, { status: 'disabled' });
    expect(res.statusCode, res.body).toBe(200);
    const detail = AgentDetail.parse(res.json());
    expect(detail.agent).toMatchObject({ status: 'disabled', revision: 2, version: '1.0.0' });
    expect(detail.markdown).toBe(before.markdown.replace('status: enabled', 'status: disabled'));
    // Same status again: nothing is written.
    expect(
      AgentDetail.parse(
        (await post(app, `${base}/plain-writer/status`, { status: 'disabled' })).json(),
      ).agent.revision,
    ).toBe(2);
    const archived = AgentDetail.parse(
      (await post(app, `${base}/plain-writer/status`, { status: 'archived' })).json(),
    );
    expect(archived.agent.status).toBe('archived');
    expectApiError(
      await post(app, `${base}/plain-writer/status`, { status: 'asleep' }),
      400,
      'validation_failed',
    );
  });

  it('an invalid agent can be disabled but not enabled', async () => {
    const { app } = await agentChat({
      agents: { shaky: agentMd('shaky', { tools: ['Bash'], status: 'disabled' }) },
    });
    expectApiError(
      await post(app, `${base}/shaky/status`, { status: 'enabled' }),
      400,
      'validation_failed',
    );
    expect((await post(app, `${base}/shaky/status`, { status: 'archived' })).statusCode).toBe(200);
  });

  it('assigns skills; an unknown, invalid or archived skill is a 400 and nothing is written', async () => {
    const { app } = await agentChat({
      skills: {
        'form-validation': skillMd('form-validation'),
        'api-contract': skillMd('api-contract'),
        broken: skillMd('other-name'),
        shelved: skillMd('shelved'),
      },
    });
    expect((await post(app, '/api/skills/shelved/archive', { archived: true })).statusCode).toBe(
      200,
    );

    const res = await put(app, `${base}/plain-writer/skills`, {
      skills: ['api-contract', 'form-validation'],
      baseRevision: 1,
    });
    expect(res.statusCode, res.body).toBe(200);
    const detail = AgentDetail.parse(res.json());
    expect(detail.definition.skills).toEqual(['api-contract', 'form-validation']);
    expect(detail.agent).toMatchObject({ revision: 2, missingSkills: [], version: '1.0.1' });
    expect(parseAgentFile(detail.markdown).definition?.skills).toEqual([
      'api-contract',
      'form-validation',
    ]);

    for (const name of ['ghost', 'broken', 'shelved']) {
      const error = expectApiError(
        await put(app, `${base}/plain-writer/skills`, {
          skills: ['form-validation', name],
          baseRevision: 2,
        }),
        400,
        'validation_failed',
      );
      expect(error.details?.[0]?.path).toBe('body.skills.1');
    }
    expect((await getDetail(app, 'plain-writer')).agent.revision).toBe(2);
    expectApiError(
      await put(app, `${base}/plain-writer/skills`, { skills: [], baseRevision: 1 }),
      409,
      'conflict',
    );
    expectApiError(
      await put(app, `${base}/plain-writer/skills`, { skills: ['../x'], baseRevision: 2 }),
      400,
      'validation_failed',
    );
  });

  it('reports assigned agents on the skill side', async () => {
    const { app } = await agentChat();
    const skills = SkillListResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/skills' })).json(),
    );
    expect(skills.items.find((skill) => skill.name === 'form-validation')?.assignedAgents).toEqual([
      'ui-test-expert',
    ]);
    expect(skills.items.find((skill) => skill.name === 'api-contract')?.assignedAgents).toEqual([]);
  });

  it('a skill that disappears shows up as missing on the agent', async () => {
    const { app } = await agentChat({
      agents: { solo: agentMd('solo', { skills: ['form-validation', 'ghost'] }) },
    });
    const detail = await getDetail(app, 'solo');
    expect(detail.agent).toMatchObject({ valid: true, missingSkills: ['ghost'], warningCount: 1 });
  });

  it('reads revisions, diffs them and rolls back as a new revision', async () => {
    const { app } = await agentChat();
    await post(app, base, { markdown: agentMd('helper', { body: 'Birinci.' }) });
    await put(app, `${base}/helper`, {
      markdown: agentMd('helper', { body: 'İkinci.' }),
      baseRevision: 1,
    });

    const first = DefinitionRevisionContent.parse(
      (await app.inject({ method: 'GET', url: `${base}/helper/revisions/1` })).json(),
    );
    expect(first).toEqual({ revision: 1, markdown: agentMd('helper', { body: 'Birinci.' }) });
    expectApiError(
      await app.inject({ method: 'GET', url: `${base}/helper/revisions/9` }),
      404,
      'not_found',
    );

    const diff = DefinitionDiff.parse(
      (await app.inject({ method: 'GET', url: `${base}/helper/diff?from=1&to=2` })).json(),
    );
    expect(diff).toMatchObject({ from: 1, to: 2 });
    const changed = diff.hunks
      .flatMap((hunk) => hunk.lines)
      .filter((line) => line.kind !== 'context');
    expect(changed.map((line) => `${line.kind}:${line.text}`)).toEqual(
      expect.arrayContaining(['removed:Birinci.', 'added:İkinci.']),
    );
    expectApiError(
      await app.inject({ method: 'GET', url: `${base}/helper/diff?from=0&to=2` }),
      400,
      'validation_failed',
    );

    const rolled = AgentDetail.parse(
      (await post(app, `${base}/helper/rollback`, { revision: 1 })).json(),
    );
    expect(rolled.agent.revision).toBe(3);
    expect(rolled.definition.instructions).toBe('Birinci.');
    expect(rolled.revisions.map((revision) => revision.origin)).toEqual([
      'user',
      'user',
      'rollback',
    ]);
    expectApiError(await post(app, `${base}/helper/rollback`, { revision: 99 }), 404, 'not_found');
  });

  it('deletes a user agent', async () => {
    const { app, events } = await agentChat();
    await post(app, base, { markdown: agentMd('helper') });
    expect((await app.inject({ method: 'DELETE', url: `${base}/helper` })).statusCode).toBe(204);
    expectApiError(await app.inject({ method: 'GET', url: `${base}/helper` }), 404, 'not_found');
    expect(ofType(events, 'agent.changed').at(-1)!.payload).toEqual({
      agentId: 'helper',
      revision: null,
    });
    expectApiError(await app.inject({ method: 'DELETE', url: `${base}/helper` }), 404, 'not_found');
  });

  it('an agent file edited outside Studio is adopted as a new revision', async () => {
    const { app, dataDir } = await agentChat();
    await post(app, base, { markdown: agentMd('helper') });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      path.join(dataDir, 'agents', 'helper', 'AGENT.md'),
      agentMd('helper', { body: 'Elle.' }),
    );
    const detail = await getDetail(app, 'helper');
    expect(detail.agent.revision).toBe(2);
    expect(detail.definition.instructions).toBe('Elle.');
  });
});
