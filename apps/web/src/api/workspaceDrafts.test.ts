import { describe, expect, it } from 'vitest';
import {
  agentQuestion,
  agentRun,
  conversationWorkspace,
  planDraft,
  skillDraft,
} from '../test/definitions';
import { draftProposal } from '../test/composition';
import { apiError, call, conflict, json, withFetch } from '../test/fetch';
import { conflictKind, conflictNumber } from './conflict';
import { createWorkspaceDraftsApi } from './workspaceDrafts';

const apiWith = withFetch(createWorkspaceDraftsApi);

describe('workspace drafts api', () => {
  it("reads a conversation's drafts, questions and runs", async () => {
    const workspace = conversationWorkspace({
      drafts: [skillDraft(), planDraft()],
      questions: [agentQuestion('q1', { status: 'answered', answerMessageId: 'm2' })],
      runs: [agentRun('run-1', { conversationId: 'c1', messageId: 'm1' })],
    });
    const { api, fetch } = apiWith(() => json(workspace));
    await expect(api.forConversation('c1')).resolves.toEqual(workspace);
    expect(call(fetch)).toMatchObject({ url: '/api/conversations/c1/workspace', method: 'GET' });
  });

  it('rejects a workspace whose draft does not match the contract', async () => {
    const { api } = apiWith(() =>
      json({ drafts: [{ ...skillDraft(), kind: 'report' }], questions: [], runs: [] }),
    );
    await expect(api.forConversation('c1')).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('reads, edits, saves and discards a draft', async () => {
    const draft = skillDraft('d 1');
    const saved = skillDraft('d 1', { status: 'saved', savedRevision: 1 });
    const { api, fetch } = apiWith((url) => json(url.endsWith('/save') ? saved : draft));
    await expect(api.get('d 1')).resolves.toEqual(draft);
    await api.update('d 1', 'yeni içerik');
    await expect(api.save('d 1')).resolves.toEqual(saved);
    await api.save('d 1', { name: 'baska-ad' });
    await api.discard('d 1');
    expect([0, 1, 2, 3, 4].map((index) => call(fetch, index))).toEqual([
      { url: '/api/workspace-drafts/d%201', method: 'GET', body: undefined },
      { url: '/api/workspace-drafts/d%201', method: 'PUT', body: { content: 'yeni içerik' } },
      { url: '/api/workspace-drafts/d%201/save', method: 'POST', body: {} },
      { url: '/api/workspace-drafts/d%201/save', method: 'POST', body: { name: 'baska-ad' } },
      { url: '/api/workspace-drafts/d%201/discard', method: 'POST', body: undefined },
    ]);
  });

  it('tells a save refused for a conflict from one refused as invalid', async () => {
    const taken = apiWith(() => conflict('name_conflict'));
    const invalid = apiWith(() => apiError(400, 'validation_failed'));
    expect(conflictKind(await taken.api.save('d1').catch((cause: unknown) => cause))).toBe(
      'name_conflict',
    );
    const error = await invalid.api.save('d1').catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'validation_failed' });
    expect(conflictKind(error)).toBeNull();
  });

  it('sends the iteration a hand edit was made on, and only when it is known', async () => {
    const { api, fetch } = apiWith(() => json(skillDraft('d1', { iteration: 4 })));
    await api.update('d1', 'yeni', 3);
    await api.update('d1', 'yeni');
    expect(call(fetch, 0).body).toEqual({ content: 'yeni', baseIteration: 3 });
    expect(call(fetch, 1).body).toEqual({ content: 'yeni' });
  });

  it('reads a stale iteration refusal with the current iteration', async () => {
    const { api } = apiWith(() =>
      apiError(409, 'conflict', [
        { path: 'kind', message: 'stale_iteration' },
        { path: 'currentIteration', message: '5' },
      ]),
    );
    const error = await api.update('d1', 'x', 3).catch((cause: unknown) => cause);
    expect(conflictKind(error)).toBe('stale_iteration');
    expect(conflictNumber(error, 'currentIteration')).toBe(5);
    expect(conflictNumber(error, 'currentRevision')).toBeNull();
  });

  it('lists proposals and decides hunks with the iteration the user saw', async () => {
    const proposal = draftProposal();
    const result = {
      outcome: 'merged',
      draft: skillDraft('draft-skill', { iteration: 3 }),
      proposal: { ...proposal, status: 'partially_accepted' },
      conflicts: [],
    };
    const { api, fetch } = apiWith((url) =>
      json(url.endsWith('/decide') ? result : { items: [proposal] }),
    );
    await expect(api.proposals('draft-skill')).resolves.toEqual({ items: [proposal] });
    await expect(
      api.decideProposal('draft-skill', 'prop 1', {
        decisions: [{ hunkId: 'h1', decision: 'accept' }],
        baseIteration: 2,
      }),
    ).resolves.toMatchObject({ outcome: 'merged' });
    expect(call(fetch, 0)).toMatchObject({
      url: '/api/workspace-drafts/draft-skill/proposals',
      method: 'GET',
    });
    expect(call(fetch, 1)).toEqual({
      url: '/api/workspace-drafts/draft-skill/proposals/prop%201/decide',
      method: 'POST',
      body: { decisions: [{ hunkId: 'h1', decision: 'accept' }], baseIteration: 2 },
    });
  });

  it('rejects a proposal list that does not match the contract', async () => {
    const { api } = apiWith(() => json({ items: [{ ...draftProposal(), hunks: [] }] }));
    await expect(api.proposals('d1')).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});
