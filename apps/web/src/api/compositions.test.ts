import { describe, expect, it } from 'vitest';
import { composedSkill } from '../test/composition';
import { apiError, call, conflict, json, withFetch } from '../test/fetch';
import { createCompositionsApi } from './compositions';
import { conflictKind } from './conflict';

const apiWith = withFetch(createCompositionsApi);

describe('compositions api', () => {
  it('reads a composition and the compositions of a conversation', async () => {
    const composition = composedSkill('comp 1');
    const { api, fetch } = apiWith((url) =>
      json(url.endsWith('/compositions') ? { items: [composition] } : composition),
    );
    await expect(api.get('comp 1')).resolves.toEqual(composition);
    await expect(api.forConversation('c1')).resolves.toEqual({ items: [composition] });
    expect([0, 1].map((index) => call(fetch, index).url)).toEqual([
      '/api/compositions/comp%201',
      '/api/conversations/c1/compositions',
    ]);
  });

  it('starts a composition and standard proposals with POST (202)', async () => {
    const started = apiWith(() => json(composedSkill('comp-2', { status: 'running' }), 202));
    await expect(started.api.start({ conversationId: 'c1', task: 'Görev' })).resolves.toMatchObject(
      {
        id: 'comp-2',
        status: 'running',
      },
    );
    expect(call(started.fetch)).toEqual({
      url: '/api/compositions',
      method: 'POST',
      body: { conversationId: 'c1', task: 'Görev' },
    });
    const standard = apiWith(() =>
      json({ items: [{ skill: 'form-validation', draftId: 'd-1', reason: null }] }, 202),
    );
    await standard.api.standardProposals({
      conversationId: 'c1',
      skills: ['form-validation'],
      instruction: 'Standart yap',
      compositionId: 'comp-2',
    });
    expect(call(standard.fetch)).toMatchObject({
      url: '/api/skills/standard-proposals',
      method: 'POST',
    });
  });

  it('sends a conflict decision with the revision it was made on', async () => {
    const { api, fetch } = apiWith(() => json(composedSkill()));
    await api.resolveConflict('comp-1', 'C1', {
      choice: 'keep_one',
      keptRuleId: 'R2',
      baseRevision: 4,
    });
    expect(call(fetch)).toEqual({
      url: '/api/compositions/comp-1/conflicts/C1/resolve',
      method: 'POST',
      body: { choice: 'keep_one', keptRuleId: 'R2', baseRevision: 4 },
    });
  });

  it('surfaces a stale revision and a protected mandatory rule', async () => {
    const stale = apiWith(() => conflict('stale_revision'));
    const protectedRule = apiWith(() => apiError(409, 'mandatory_rule_protected'));
    const body = { choice: 'drop_all', baseRevision: 4 } as const;
    expect(
      conflictKind(await stale.api.resolveConflict('c', 'C1', body).catch((e: unknown) => e)),
    ).toBe('stale_revision');
    await expect(protectedRule.api.resolveConflict('c', 'C1', body)).rejects.toMatchObject({
      status: 409,
      code: 'mandatory_rule_protected',
    });
  });

  it('rejects a composition that does not match the contract', async () => {
    const { api } = apiWith(() => json({ ...composedSkill(), rules: [{ id: 'X1' }] }));
    await expect(api.get('comp-1')).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});
