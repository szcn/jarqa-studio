import { describe, expect, it } from 'vitest';
import { apiError, conflict, withFetch } from '../test/fetch';
import { ApiClientError } from './client';
import { CONFLICT_KINDS, conflictKind, isConflict } from './conflict';
import { createSkillsApi } from './skills';

const apiWith = withFetch(createSkillsApi);
const failure = async (response: () => Response) =>
  apiWith(response)
    .api.get('x')
    .catch((cause: unknown) => cause);

describe('conflictKind', () => {
  it('reads each known reason from the 409 details', async () => {
    for (const kind of CONFLICT_KINDS) {
      const error = await failure(() => conflict(kind));
      expect(error).toBeInstanceOf(ApiClientError);
      expect(error).toMatchObject({ status: 409, code: 'conflict' });
      expect(isConflict(error)).toBe(true);
      expect(conflictKind(error)).toBe(kind);
    }
  });

  it('knows the reasons a run start is refused with', async () => {
    expect(CONFLICT_KINDS).toContain('run_limit');
    expect(CONFLICT_KINDS).toContain('agent_unusable');
    expect(conflictKind(await failure(() => conflict('run_limit')))).toBe('run_limit');
    expect(conflictKind(await failure(() => conflict('agent_unusable')))).toBe('agent_unusable');
  });

  it('knows the stale iteration of a concurrently edited draft (FAZ 8)', async () => {
    expect(CONFLICT_KINDS).toContain('stale_iteration');
    expect(conflictKind(await failure(() => conflict('stale_iteration')))).toBe('stale_iteration');
  });

  it('knows a started graph and a used-up review round (FAZ 8)', async () => {
    expect(conflictKind(await failure(() => conflict('graph_started')))).toBe('graph_started');
    expect(conflictKind(await failure(() => conflict('review_round_limit')))).toBe(
      'review_round_limit',
    );
  });

  it('finds the reason even when it is not the first detail', async () => {
    const error = await failure(() =>
      apiError(409, 'conflict', [
        { path: 'body.name', message: 'taken' },
        { path: 'kind', message: 'name_conflict' },
      ]),
    );
    expect(conflictKind(error)).toBe('name_conflict');
  });

  it("answers 'other' for a conflict without a reason or with one this build does not know", async () => {
    expect(conflictKind(await failure(() => apiError(409, 'conflict')))).toBe('other');
    expect(conflictKind(await failure(() => conflict('something_new')))).toBe('other');
    expect(
      conflictKind(
        await failure(() =>
          apiError(409, 'conflict', [{ path: 'body', message: 'stale_revision' }]),
        ),
      ),
    ).toBe('other');
  });

  it('answers null for everything that is not a 409 conflict', async () => {
    const others = [
      await failure(() => apiError(409, 'conversation_busy')),
      await failure(() =>
        apiError(400, 'validation_failed', [{ path: 'kind', message: 'stale_revision' }]),
      ),
      await failure(() => apiError(404, 'not_found')),
      await failure(() => new Response('bad gateway', { status: 502 })),
      new Error('plain'),
      null,
      undefined,
      'conflict',
    ];
    for (const error of others) {
      expect(isConflict(error)).toBe(false);
      expect(conflictKind(error)).toBeNull();
    }
  });
});
