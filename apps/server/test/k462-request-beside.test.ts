/**
 * K-462: one run that passed does not pass what it was opened for. `GET /api/test-runs/:id` says
 * what the whole request came to where the run alone says something else (the rule of K-453), so
 * that a conversation and a report agree with the chat list.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { TestRunDetailResponse } from '@studio/contracts';
import { create, createDone, idle, sendDone } from './chat-helpers.ts';
import { untilAborted } from './fake-provider.ts';
import { failedCase, get, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';

const beside = async (w: World, id: string) => {
  const res = await get(w, `/api/test-runs/${id}`);
  expect(res.statusCode, res.body).toBe(200);
  return TestRunDetailResponse.parse(res.json()).request;
};

/** A run of the conversation with one test, which ends as `test` makes it. */
async function ran(w: World, conversationId: string, title: string, test = uiCase) {
  const caller = w.caller({ conversationId });
  const run = await start(w, caller, { title });
  await test(w, run.id, caller);
  await w.tools.finish(run.id, { summary: '' }, caller);
  await sleep(5);
  return run;
}

describe('K-462: what the whole request came to, beside one of its runs', () => {
  it('the run that passed names the one that did not; that one says enough itself', async () => {
    const w = await world();
    const { conversation } = await createDone(w.app, 'ABC-1 işini test et');
    const screens = await ran(w, conversation.id, 'Arayüz', failedCase);
    const api = await ran(w, conversation.id, 'API');
    expect(await beside(w, api.id)).toEqual({
      verdict: 'failed',
      verdictLabel: 'Başarısız',
      verdictReason: '1 testten 1 tanesi başarısız oldu.',
      run: { id: screens.id, title: 'Arayüz' },
    });
    expect(await beside(w, screens.id)).toBeNull();
  });

  it('it stays with the request the run was opened for, whatever is asked later', async () => {
    const w = await world();
    const { conversation } = await createDone(w.app, 'ABC-1 işini test et');
    const screens = await ran(w, conversation.id, 'Arayüz', failedCase);
    const api = await ran(w, conversation.id, 'API');
    await sendDone(w.app, conversation.id, 'Yorumları da test et');
    await sleep(5);
    const comments = await ran(w, conversation.id, 'Yorumlar');
    expect(await beside(w, api.id)).toMatchObject({ verdict: 'failed', run: { id: screens.id } });
    expect(await beside(w, comments.id)).toBeNull();
  });

  it('says nothing while more of the request may come, then says it', async () => {
    const w = await world();
    let finish = (): void => undefined;
    const answered = new Promise<void>((resolve) => (finish = resolve));
    w.provider.script = async function* (input) {
      await answered;
      yield* w.provider.echo(input);
    };
    const { conversation } = await create(w.app, 'ABC-1 işini test et');
    await ran(w, conversation.id, 'Arayüz', failedCase);
    const api = await ran(w, conversation.id, 'API');
    expect(await beside(w, api.id)).toBeNull();
    finish();
    await idle(w.app, conversation.id);
    expect(await beside(w, api.id)).toMatchObject({ verdict: 'failed', run: { title: 'Arayüz' } });
  });

  it('what had failed when the person stopped the request before: no other run to open, the reason names it', async () => {
    const w = await world();
    let calls = 0;
    w.provider.script = async function* (input) {
      calls += 1;
      if (calls > 1) return yield* w.provider.echo(input);
      await untilAborted(input.signal);
    };
    const { conversation } = await create(w.app, 'ABC-1 işini test et');
    await waitFor(() => calls === 1);
    const screens = await ran(w, conversation.id, 'Arayüz', failedCase);
    await w.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/cancel`,
      payload: {},
    });
    await idle(w.app, conversation.id);
    await sleep(5);
    await sendDone(w.app, conversation.id, 'Şimdi API’yi test et');
    await sleep(5);
    const api = await ran(w, conversation.id, 'API');
    expect(await beside(w, api.id)).toEqual({
      verdict: 'inconclusive',
      verdictLabel: 'Belirsiz',
      verdictReason:
        '"Arayüz" koşusu yarım kalan önceki istekte başarısızdı, aynı adla bir daha koşulmadı.',
      run: null,
    });
    expect(await beside(w, screens.id)).toBeNull();
  });

  it('a run alone, one still on, one made again and a replay say nothing', async () => {
    const w = await world();
    const { conversation } = await createDone(w.app, 'ABC-1 işini test et');
    const caller = w.caller({ conversationId: conversation.id });
    const broken = await start(w, caller, { title: 'Arayüz' });
    expect(await beside(w, broken.id)).toBeNull();
    await w.app.inject({
      method: 'POST',
      url: `/api/test-runs/${broken.id}/stop`,
      payload: {},
    });
    await waitFor(() => w.app.studio.execution.store.getRun(broken.id)?.state === 'cancelled');
    await sleep(5);
    const again = await ran(w, conversation.id, 'Arayüz');
    expect(await beside(w, broken.id)).toBeNull();
    expect(await beside(w, again.id)).toBeNull();
    const { sqlite } = w.app.studio.database;
    sqlite
      .prepare(
        `INSERT INTO test_runs (id, title, task, mode, state, environment_json, browser_json,
           limits_json, agents_json, conversation_id, created_at, finished_at)
         SELECT 'yineleme', title, task, 'replay', 'completed', environment_json, browser_json,
           limits_json, agents_json, conversation_id, @at, @at FROM test_runs WHERE id = @id`,
      )
      .run({ id: again.id, at: new Date().toISOString() });
    expect(await beside(w, 'yineleme')).toBeNull();
  });
});
