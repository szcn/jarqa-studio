import { cpSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_DRAFT_REVISIONS_MAX,
  WorkspaceDraft,
  WorkspaceDraftRevisionsResponse,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { openDatabase } from '../src/db/connection.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';
import { chat, count, createDone, expectApiError, ofType } from './chat-helpers.ts';
import { get } from './faz5-helpers.ts';
import { tempDir } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';

const revisions = async (app: FastifyInstance, id: string) =>
  WorkspaceDraftRevisionsResponse.parse(
    (await get(app, `/api/workspace-drafts/${id}/revisions`)).json(),
  ).items;

const skill = (body: string) => skillMd('login-checks', { title: 'Login Checks', body });

describe('workspace draft revisions', () => {
  it('every write that changes the content is a revision, newest first', async () => {
    const { app, events } = await chat();
    const conversationId = (await createDone(app, 'bir')).conversation.id;
    const { drafts } = app.studio.agents;
    const write = (content: string) =>
      drafts.write({ conversationId, kind: 'skill', name: 'login-checks', content, title: 'x' });

    const first = write(skill('Girişi sına.'));
    expect(await revisions(app, first.id)).toEqual([
      {
        draftId: first.id,
        iteration: 1,
        content: first.content,
        valid: true,
        issueCount: first.issues.length,
        updatedAt: first.updatedAt,
        // FAZ 8 (K-248): who wrote the revision.
        author: 'agent',
      },
    ]);
    // Writing the same text again (a "validate") is not a revision.
    expect(write(first.content).iteration).toBe(1);
    expect(await revisions(app, first.id)).toHaveLength(1);

    // An invalid version is kept too, with its issue count.
    const invalid = write('---\nname: login-checks\n---\n\n# Açıklaması yok\n');
    expect(invalid.valid).toBe(false);
    // The user's own edit goes through the same path.
    const edited = WorkspaceDraft.parse(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/workspace-drafts/${first.id}`,
          payload: { content: skill('Girişi ve çıkışı sına.') },
        })
      ).json(),
    );
    expect(edited.iteration).toBe(3);
    const history = await revisions(app, first.id);
    expect(history.map((r) => [r.iteration, r.valid, r.issueCount > 0])).toEqual([
      [3, true, edited.issues.length > 0],
      [2, false, true],
      [1, true, first.issues.length > 0],
    ]);
    expect(history[0]!.content).toBe(edited.content);
    expect(history[1]).toMatchObject({
      content: invalid.content,
      issueCount: invalid.issues.length,
      updatedAt: invalid.updatedAt,
    });
    // The draft's "what changed" pair is the two newest revisions.
    expect(edited.previousContent).toBe(history[1]!.content);

    // Discarding changes the status, not the content: no revision. Writing again starts a new one.
    await app.inject({ method: 'POST', url: `/api/workspace-drafts/${first.id}/discard` });
    expect(await revisions(app, first.id)).toHaveLength(3);
    const again = write(edited.content);
    expect(again).toMatchObject({ id: first.id, iteration: 4, status: 'draft' });
    expect((await revisions(app, first.id)).map((r) => r.iteration)).toEqual([4, 3, 2, 1]);

    // Reading the history says nothing and writes nothing.
    const sequence = app.studio.bus.lastSequence;
    const announced = ofType(events, 'workspace.draft.updated').length;
    await revisions(app, first.id);
    expect(app.studio.bus.lastSequence).toBe(sequence);
    expect(ofType(events, 'workspace.draft.updated')).toHaveLength(announced);
    expectApiError(await get(app, '/api/workspace-drafts/nope/revisions'), 404, 'not_found');
  });

  it(`keeps the newest ${WORKSPACE_DRAFT_REVISIONS_MAX} revisions of each draft`, async () => {
    const { app } = await chat();
    const conversationId = (await createDone(app, 'bir')).conversation.id;
    const { drafts } = app.studio.agents;
    const plan = drafts.write({
      conversationId,
      kind: 'plan',
      name: null,
      content: '{"taslak":0}',
      title: 'Test planı',
    });
    let id = '';
    for (let n = 1; n <= WORKSPACE_DRAFT_REVISIONS_MAX + 7; n += 1)
      id = drafts.write({
        conversationId,
        kind: 'skill',
        name: 'login-checks',
        content: skill(`Kural ${n}`),
        title: 'x',
      }).id;
    const kept = await revisions(app, id);
    expect(kept).toHaveLength(WORKSPACE_DRAFT_REVISIONS_MAX);
    expect(kept[0]!.iteration).toBe(WORKSPACE_DRAFT_REVISIONS_MAX + 7);
    expect(kept.at(-1)!.iteration).toBe(8);
    expect(kept[0]!.content).toContain(`Kural ${WORKSPACE_DRAFT_REVISIONS_MAX + 7}`);
    // The cap is per draft: the other draft of the conversation keeps its own.
    expect((await revisions(app, plan.id)).map((r) => r.iteration)).toEqual([1]);
    expect(count(app, 'workspace_draft_revisions')).toBe(WORKSPACE_DRAFT_REVISIONS_MAX + 1);
  });

  it('a deleted conversation takes its drafts and their revisions with it', async () => {
    const { app } = await chat();
    const gone = (await createDone(app, 'bir')).conversation.id;
    const stays = (await createDone(app, 'iki')).conversation.id;
    const { drafts } = app.studio.agents;
    const ids: Record<string, string> = {};
    for (const conversationId of [gone, stays])
      for (const body of ['a', 'b'])
        ids[conversationId] = drafts.write({
          conversationId,
          kind: 'skill',
          name: 'login-checks',
          content: skill(body),
          title: 'x',
        }).id;
    expect(count(app, 'workspace_draft_revisions')).toBe(4);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/conversations/${gone}` })).statusCode,
    ).toBe(204);
    expect(count(app, 'workspace_draft_revisions')).toBe(2);
    expect(await revisions(app, ids[stays]!)).toHaveLength(2);
    expectApiError(
      await get(app, `/api/workspace-drafts/${ids[gone]}/revisions`),
      404,
      'not_found',
    );
  });

  it('migration 0007 records the current content of existing drafts as their first revision', async () => {
    const dataDir = tempDir();
    const upTo6 = path.join(tempDir(), 'migrations');
    cpSync(MIGRATIONS_DIR, upTo6, { recursive: true });
    for (const file of readdirSync(upTo6)) if (file >= '0007') rmSync(path.join(upTo6, file));
    const before = openDatabase(dataDir, upTo6);
    before.sqlite
      .prepare(
        `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
         VALUES ('c1', 'x', 'auto', 'claude-local', 'now', 'now')`,
      )
      .run();
    before.sqlite
      .prepare(
        `INSERT INTO workspace_drafts (id, conversation_id, kind, name, title, content, previous_content,
           issues_json, valid, status, iteration, updated_at)
         VALUES ('d1', 'c1', 'skill', 'login-checks', 'Login', 'ÜÇÜNCÜ', 'İKİNCİ',
           '[{"severity":"warning","code":"x","message":"y"},{"severity":"error","code":"z","message":"w"}]',
           0, 'draft', 3, '2026-12-01T10:00:00.000Z')`,
      )
      .run();
    await before.close();

    const after = openDatabase(dataDir, MIGRATIONS_DIR);
    expect(after.migration.applied.map((m) => m.name)).toEqual([
      'draft_revisions',
      'run_history',
      'jira',
      'jira_scoped_token',
      'jira_updated_prompt',
      'jira_question_answers',
      'jira_answer_supersede',
      'knowledge',
      'knowledge_gateway',
      'task_graph',
      'composition',
      'review',
      'test_run_graph',
      'environment_proxy',
      'environment_auth_origins',
      'verdict_source',
      'mcp_connections',
      'account_acquisitions',
      'users',
      'graph_criteria',
      'test_run_knowledge',
      'test_case_tags',
      'agent_run_owner',
      'case_report_fields',
      'run_devices',
      'test_apps',
      'app_builds',
      'slack',
      'run_sources',
      'fix_requests',
      'external_door',
    ]);
    expect(after.sqlite.prepare('SELECT * FROM workspace_draft_revisions').all()).toEqual([
      {
        draft_id: 'd1',
        iteration: 3,
        content: 'ÜÇÜNCÜ',
        valid: 0,
        issue_count: 2,
        updated_at: '2026-12-01T10:00:00.000Z',
        // FAZ 8 (0017): a revision written before the column has no author.
        author: null,
      },
    ]);
    await after.close();
  });
});
