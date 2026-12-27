/**
 * FAZ 8 §8 (package C, K-248, K-254): collaborative skill authoring. The user's concurrent edit
 * is never overwritten: a stale `baseIteration` is a 409, an agent's write over the user's edit
 * becomes a proposal decided hunk by hunk (three-way merge on the current text).
 */
import { describe, expect, it } from 'vitest';
import {
  DraftMergeResult,
  DraftProposalListResponse,
  WorkspaceDraft,
  WorkspaceDraftRevisionsResponse,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { applyHunks, proposalHunks } from '../src/agents/proposals.ts';
import { agentChat, byAgent, resultsOf } from './agent-helpers.ts';
import { createDone, expectApiError, ofType, sendDone } from './chat-helpers.ts';
import { skillMd } from './skill-fixtures.ts';

/* -------------------------------------------------------------------- units */

describe('proposal hunks and the three-way merge', () => {
  const base = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n') + '\n';

  it('one hunk per changed region, 1-based, insertions after a line', () => {
    const proposed = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h'].join('\n') + '\n';
    const hunks = proposalHunks(base, proposed)!;
    expect(hunks.map((h) => [h.id, h.oldStart, h.oldLines, h.newStart, h.newLines])).toEqual([
      ['h1', 2, 1, 2, 1],
      ['h2', 7, 0, 8, 1],
    ]);
    expect(hunks[0]!.lines.map((l) => [l.kind, l.text])).toEqual([
      ['removed', 'b'],
      ['added', 'B'],
    ]);
  });

  it('accepted hunks apply where the user did not touch the same lines', () => {
    const proposed = base.replace('b\n', 'B\n').replace('f\n', 'F\n');
    const hunks = proposalHunks(base, proposed)!;
    // The user changed "d" and added a line before "a" meanwhile.
    const current = `top\n${base.replace('d\n', 'D (user)\n')}`;
    const merged = applyHunks(base, current, hunks);
    expect(merged.conflicts).toEqual([]);
    expect(merged.content).toBe('top\na\nB\nc\nD (user)\ne\nF\ng\n');
  });

  it('a hunk over a line the user changed is a conflict; the rest still applies', () => {
    const proposed = base.replace('d\n', 'DD\n').replace('g\n', 'G\n');
    const hunks = proposalHunks(base, proposed)!;
    const current = base.replace('d\n', 'D (user)\n');
    const merged = applyHunks(base, current, hunks);
    expect(merged.applied).toEqual(['h2']);
    expect(merged.conflicts).toEqual([{ hunkId: 'h1', reason: 'overlapping_user_edit' }]);
    expect(merged.content).toBe(base.replace('d\n', 'D (user)\n').replace('g\n', 'G\n'));
    // An insertion where the user inserted too is a conflict; a removed base line is base_changed
    // when the hunk was not computed on this base.
    const ins = proposalHunks(base, base.replace('c\n', 'c\nX\n'))!;
    expect(applyHunks(base, base.replace('c\n', 'c\nY\n'), ins).conflicts).toEqual([
      { hunkId: 'h1', reason: 'overlapping_user_edit' },
    ]);
    expect(applyHunks('other\n', base, hunks).conflicts.map((c) => c.reason)).toEqual([
      'base_changed',
      'base_changed',
    ]);
  });
});

/* ----------------------------------------------------------- through the app */

const text = (body: string) => skillMd('team-checks', { title: 'Team Checks', body });
const lines = (...items: string[]) => items.join('\n');

async function put(app: FastifyInstance, id: string, content: string, baseIteration?: number) {
  return app.inject({
    method: 'PUT',
    url: `/api/workspace-drafts/${id}`,
    payload: { content, ...(baseIteration !== undefined ? { baseIteration } : {}) },
  });
}

async function proposals(app: FastifyInstance, id: string) {
  const res = await app.inject({ method: 'GET', url: `/api/workspace-drafts/${id}/proposals` });
  expect(res.statusCode, res.body).toBe(200);
  return DraftProposalListResponse.parse(res.json()).items;
}

function decide(app: FastifyInstance, draftId: string, proposalId: string, payload: object) {
  return app.inject({
    method: 'POST',
    url: `/api/workspace-drafts/${draftId}/proposals/${proposalId}/decide`,
    payload,
  });
}

describe('collaborative skill authoring (§8)', () => {
  it('PUT with a stale baseIteration is 409 stale_iteration and changes nothing; the right one writes; revisions say who wrote', async () => {
    const { app } = await agentChat();
    const conversationId = (await createDone(app, 'bir')).conversation.id;
    const first = app.studio.agents.drafts.write({
      conversationId,
      kind: 'skill',
      name: 'team-checks',
      content: text('İlk.'),
      title: 'x',
    });
    expect(first.lastEditor).toBe('agent');
    const ok = await put(app, first.id, text('Kullanıcı 1.'), 1);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(WorkspaceDraft.parse(ok.json())).toMatchObject({ iteration: 2, lastEditor: 'user' });

    const stale = await put(app, first.id, text('Kullanıcı eski sekme.'), 1);
    expectApiError(stale, 409, 'conflict');
    expect(stale.json().error.details).toEqual([
      { path: 'kind', message: 'stale_iteration' },
      { path: 'currentIteration', message: '2' },
    ]);
    expect(app.studio.agents.drafts.get(first.id).content).toBe(text('Kullanıcı 1.'));
    // Without baseIteration the former behaviour stays (last writer wins).
    expect((await put(app, first.id, text('Kullanıcı 2.'))).statusCode).toBe(200);

    const revisions = WorkspaceDraftRevisionsResponse.parse(
      (
        await app.inject({ method: 'GET', url: `/api/workspace-drafts/${first.id}/revisions` })
      ).json(),
    ).items;
    expect(revisions.map((r) => [r.iteration, r.author])).toEqual([
      [3, 'user'],
      [2, 'user'],
      [1, 'agent'],
    ]);
  });

  it("an agent's write over the user's edit becomes a proposal; hunks are accepted or rejected; the user's lines stay", async () => {
    const built = await agentChat();
    const { app, provider, events } = built;
    const v1 = text(lines('Satır A.', '', 'Satır B.', '', 'Satır C.'));
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'skill.draft', args: { name: 'team-checks', markdown: v1 } },
        { text: 'taslak' },
      ],
    });
    const { conversation } = await createDone(app, 'skill yaz', { agentId: 'qa-orchestrator' });
    const draft = app.studio.agents.drafts.find(conversation.id, 'skill', 'team-checks')!;
    expect(draft).toMatchObject({ iteration: 1, lastEditor: 'agent' });

    // The user edits line B by hand.
    const userText = v1.replace('Satır B.', 'Satır B (kullanıcı).');
    expect((await put(app, draft.id, userText, 1)).statusCode).toBe(200);

    // The agent, unaware, changes A and C (and B) from what it wrote before.
    const agentText = v1
      .replace('Satır A.', 'Satır A (ajan).')
      .replace('Satır B.', 'Satır B (ajan).')
      .replace('Satır C.', 'Satır C (ajan).');
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        {
          tool: 'skill.draft',
          args: { name: 'team-checks', markdown: agentText, note: 'A, B, C' },
        },
        { text: 'öneri' },
      ],
    });
    await sendDone(app, conversation.id, 'güncelle');
    const result = resultsOf(provider, 'skill.draft').at(-1)!;
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain('Taslak DEĞİŞMEDİ');
    expect(result.text).toContain('baseIteration: 2');
    // The agent now sees the user's text, as untrusted data.
    expect(result.text).toContain('<draft_content trust="untrusted">');
    expect(result.text).toContain('Satır B (kullanıcı).');

    const kept = app.studio.agents.drafts.get(draft.id);
    expect(kept).toMatchObject({
      content: userText,
      iteration: 2,
      lastEditor: 'user',
      openProposals: 1,
    });
    const [proposal] = await proposals(app, draft.id);
    expect(proposal).toMatchObject({
      author: 'agent',
      agentId: 'qa-orchestrator',
      baseIteration: 1,
      status: 'open',
      summary: 'A, B, C',
      content: agentText,
    });
    expect(proposal!.hunks).toHaveLength(3);
    expect(proposal!.hunks.every((h) => h.status === 'pending' && h.sectionId === 'amac')).toBe(
      true,
    );
    const announced = ofType(events, 'workspace.draft.proposal.updated');
    expect(announced.at(-1)!.payload).toMatchObject({
      proposalId: proposal!.id,
      status: 'open',
      hunks: 3,
    });
    expect(JSON.stringify(announced.map((e) => e.payload))).not.toContain('Satır');

    const [hA, hB, hC] = proposal!.hunks;
    // The user decides on what they saw: an older iteration is 409 stale_iteration.
    const stale = await decide(app, draft.id, proposal!.id, {
      decisions: [{ hunkId: hA!.id, decision: 'accept' }],
      baseIteration: 1,
    });
    expectApiError(stale, 409, 'conflict');
    expect(stale.json().error.details[0]).toEqual({ path: 'kind', message: 'stale_iteration' });

    // Accept A, reject C: A is merged; B stays pending, the proposal stays open.
    const first = DraftMergeResult.parse(
      (
        await decide(app, draft.id, proposal!.id, {
          decisions: [
            { hunkId: hA!.id, decision: 'accept' },
            { hunkId: hC!.id, decision: 'reject' },
          ],
          baseIteration: 2,
        })
      ).json(),
    );
    expect(first.outcome).toBe('merged');
    expect(first.draft.content).toBe(userText.replace('Satır A.', 'Satır A (ajan).'));
    expect(first.draft).toMatchObject({ iteration: 3, lastEditor: 'user', openProposals: 1 });
    expect(first.proposal.status).toBe('open');
    expect(first.proposal.hunks.map((h) => h.status)).toEqual(['accepted', 'pending', 'rejected']);

    // B overlaps the user's own edit: accepting it is a conflict; nothing is overwritten.
    const second = DraftMergeResult.parse(
      (
        await decide(app, draft.id, proposal!.id, {
          decisions: [{ hunkId: hB!.id, decision: 'accept' }],
          baseIteration: 3,
        })
      ).json(),
    );
    expect(second.outcome).toBe('conflict');
    expect(second.conflicts).toEqual([{ hunkId: hB!.id, reason: 'overlapping_user_edit' }]);
    expect(second.draft.content).toContain('Satır B (kullanıcı).');
    expect(second.draft.iteration).toBe(3);
    expect(second.proposal.status).toBe('partially_accepted');
    expect(second.proposal.decidedAt).not.toBeNull();
    // A decided proposal takes no more decisions.
    expectApiError(
      await decide(app, draft.id, proposal!.id, {
        decisions: [{ hunkId: hB!.id, decision: 'reject' }],
        baseIteration: 3,
      }),
      409,
      'conflict',
    );
    expect(app.studio.agents.drafts.get(draft.id).openProposals).toBeUndefined();
  });

  it('an agent that states the iteration it wrote on writes directly; a newer agent proposal supersedes the open one', async () => {
    const built = await agentChat();
    const { app, provider } = built;
    const v1 = text('Bir.');
    provider.script = byAgent(provider, {
      'qa-orchestrator': [
        { tool: 'skill.draft', args: { name: 'team-checks', markdown: v1 } },
        { text: 't' },
      ],
    });
    const { conversation } = await createDone(app, 'yaz', { agentId: 'qa-orchestrator' });
    const draft = app.studio.agents.drafts.find(conversation.id, 'skill', 'team-checks')!;
    await put(app, draft.id, text('Bir (kullanıcı).'), 1);

    const say = async (markdown: string, baseIteration?: number) => {
      provider.script = byAgent(provider, {
        'qa-orchestrator': [
          {
            tool: 'skill.draft',
            args: { name: 'team-checks', markdown, ...(baseIteration ? { baseIteration } : {}) },
          },
          { text: 't' },
        ],
      });
      await sendDone(app, conversation.id, 'güncelle');
    };
    await say(text('İki.'));
    await say(text('Üç.'));
    const [newer, older] = await proposals(app, draft.id);
    expect([newer!.status, older!.status]).toEqual(['open', 'superseded']);
    expect(app.studio.agents.drafts.get(draft.id).content).toBe(text('Bir (kullanıcı).'));

    // Stated on top of the user's iteration: an ordinary write.
    await say(text('Bir (kullanıcı) ve ajan.'), 2);
    expect(app.studio.agents.drafts.get(draft.id)).toMatchObject({
      content: text('Bir (kullanıcı) ve ajan.'),
      iteration: 3,
      lastEditor: 'agent',
    });
    // #380 (K-301): the agent's ordinary write replaces its own open proposal (`superseded`):
    // the proposal's base is stale, deciding it would only conflict.
    const [after] = await proposals(app, draft.id);
    expect(after).toMatchObject({ id: newer!.id, status: 'superseded' });
    expect(after!.decidedAt).not.toBeNull();
    expectApiError(
      await decide(app, draft.id, newer!.id, {
        decisions: newer!.hunks.map((h) => ({ hunkId: h.id, decision: 'reject' as const })),
        baseIteration: 3,
      }),
      409,
      'conflict',
    );
    expect(
      ofType(built.events, 'workspace.draft.proposal.updated')
        .filter((e) => e.payload.proposalId === newer!.id)
        .map((e) => e.payload.status),
    ).toEqual(['open', 'superseded']);
    // The user's next edit and the agent's next proposal work as before.
    await put(app, draft.id, text('Bir (kullanıcı) ve ajan, yine kullanıcı.'), 3);
    await say(text('Dört.'));
    const [fresh] = await proposals(app, draft.id);
    expect(fresh).toMatchObject({ status: 'open', baseIteration: 3 });
    const merge = DraftMergeResult.parse(
      (
        await decide(app, draft.id, fresh!.id, {
          decisions: fresh!.hunks.map((h) => ({ hunkId: h.id, decision: 'reject' as const })),
          baseIteration: 4,
        })
      ).json(),
    );
    expect(merge).toMatchObject({ outcome: 'no_change', proposal: { status: 'rejected' } });
    // Unknown proposal / hunk.
    expectApiError(
      await decide(app, draft.id, 'yok', {
        decisions: [{ hunkId: 'h1', decision: 'accept' }],
        baseIteration: 4,
      }),
      404,
      'not_found',
    );
  });
});
