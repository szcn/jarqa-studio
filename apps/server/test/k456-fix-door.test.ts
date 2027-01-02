/**
 * K-456: whose a fix request is. Reading findings and answering for a fix is another job than
 * starting tests, so it has a key of its own; and a request stays with the key that took it, for
 * as long as that key works. Synthetic data only.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { adminKeysFile } from '../src/http/security.ts';
import { AdminKeys } from '../src/identity/admin-keys.ts';
import { ADMIN, AYSE, bearer, FIXES, fixWorld, web } from './fix-helpers.ts';
import type { FixWorld } from './fix-helpers.ts';

const idsOf = (fixes: { id: string }[]): string[] => fixes.map((fix) => fix.id);

/** Two development agents, each with its own key, and a request the person has just sent. */
async function two(w: FixWorld) {
  const run = await w.run(await w.conversation(AYSE));
  const first = w.agentOf(await w.issue());
  const [{ id: firstKey }] = (await w.call('GET', '/api/me/admin-keys', web(ADMIN))).json()
    .items as [{ id: string }];
  const second = w.agentOf(await w.issue());
  await first.list();
  const sent = await w.send(run.id);
  expect(sent.statusCode, sent.body).toBe(201);
  return { run, first, firstKey, second, id: sent.json().id as string };
}

describe('K-456: the key', () => {
  it('one that only starts tests reads and writes no fix request', async () => {
    const w = await fixWorld();
    const { run, id } = await two(w);
    const starter = { ...bearer(await w.issue('tests:run')), 'x-studio-person': AYSE };
    for (const [method, path, body] of [
      ['GET', ''],
      ['POST', '', { runId: run.id }],
      ['GET', `/${id}`],
      ['POST', `/${id}`, { state: 'declined' }],
      ['GET', `/${id}/brief`],
      ['GET', `/${id}/evidence/x`],
    ] as const) {
      const answer = await w.call(method, FIXES + path, starter, body);
      expect(answer.statusCode, `${method} ${path}`).toBe(403);
      expect(answer.json().error.message).toContain('geliştirme ajanı');
    }
    expect(w.fixOf(id)).toMatchObject({ state: 'waiting', message: null });
  });

  it('a request is anybody’s until one takes it; then no other reads or answers it', async () => {
    const w = await fixWorld();
    const { first, second, id } = await two(w);
    // Waiting, it is seen by all of them, and its findings by none.
    for (const agent of [first, second]) {
      expect(idsOf(await agent.list('?state=waiting'))).toEqual([id]);
      expect((await agent.get(id)).statusCode).toBe(200);
      for (const path of ['brief', 'evidence/x']) {
        const early = await agent.get(`${id}/${path}`);
        expect(early.statusCode, path).toBe(409);
        expect(early.json().error.message).toBe(
          'Önce isteği al ("taken"): bulgular ondan sonra okunur.',
        );
      }
    }
    expect((await first.say(id, { state: 'taken' })).statusCode).toBe(200);
    const [shot] = (await first.get(`${id}/brief`)).json().evidence as { id: string }[];

    expect(await second.list()).toEqual([]);
    expect(await second.list('?state=waiting,taken')).toEqual([]);
    for (const path of [id, `${id}/brief`, `${id}/evidence/${shot!.id}`]) {
      const answer = await second.get(path);
      expect(answer.statusCode, path).toBe(404);
      expect(answer.json().error.message).toBe('Düzeltme isteği bulunamadı');
    }
    for (const state of ['taken', 'ready', 'deployed', 'declined']) {
      const answer = await second.say(id, { state, message: 'Benim' });
      expect(answer.statusCode, state).toBe(409);
      expect(answer.json().error.message).toBe('İstek başka bir geliştirme ajanında.');
    }
    expect(w.fixOf(id)).toMatchObject({ state: 'taken', message: null });
    // Whoever has it goes on.
    expect(idsOf(await first.list())).toEqual([id]);
    expect((await first.get(`${id}/evidence/${shot!.id}`)).statusCode).toBe(200);
    expect((await first.say(id, { state: 'ready' })).statusCode).toBe(200);
  });

  it('one the agent opens itself is its own from the start', async () => {
    const w = await fixWorld();
    const run = await w.run(await w.conversation(AYSE));
    const first = w.agentOf(await w.issue());
    const second = w.agentOf(await w.issue());
    const { id } = (await first.open({ runId: run.id }, AYSE)).json();
    expect(await second.list()).toEqual([]);
    expect((await second.say(id, { state: 'declined' })).statusCode).toBe(409);
    expect((await second.open({ runId: run.id }, AYSE)).statusCode).toBe(409);
    expect((await first.say(id, { state: 'ready' })).statusCode).toBe(200);
  });

  it('when that key ends, the next one goes on where it stopped', async () => {
    const w = await fixWorld();
    const { first, firstKey, second, id } = await two(w);
    await first.say(id, { state: 'ready', message: 'PR hazır' });
    const ended = await w.call('DELETE', `/api/me/admin-keys/${firstKey}`, web(ADMIN));
    expect(ended.statusCode).toBe(204);
    expect(await second.list()).toMatchObject([{ id, state: 'ready', message: 'PR hazır' }]);
    expect((await second.get(`${id}/brief`)).statusCode).toBe(200);
    expect((await second.say(id, { state: 'taken' })).statusCode).toBe(200);
    // It is the second one's now.
    const third = w.agentOf(await w.issue());
    expect((await third.say(id, { state: 'taken' })).statusCode).toBe(409);
  });

  it('a key works while it is not revoked, not past its date and its owner is an administrator', async () => {
    const w = await fixWorld();
    await w.issue();
    const [{ id }] = (await w.call('GET', '/api/me/admin-keys', web(ADMIN))).json().items as [
      { id: string },
    ];
    const file = adminKeysFile(w.dataDir);
    const at = (days: number) =>
      new AdminKeys({ file, now: () => new Date(Date.now() + days * 86_400_000) });
    const admins = new Set([ADMIN]);
    expect(at(0).works(id, admins)).toBe(true);
    expect(at(0).works(id, new Set([AYSE]))).toBe(false);
    expect(at(0).works('baska', admins)).toBe(false);
    expect(at(8).works(id, admins)).toBe(false);
    at(0).revoke(ADMIN, id);
    expect(at(0).works(id, admins)).toBe(false);
  });

  it('while the keys cannot be read nobody’s request changes hands', async () => {
    const w = await fixWorld();
    const { first, second, id } = await two(w);
    await first.say(id, { state: 'taken' });
    const file = adminKeysFile(w.dataDir);
    const kept = readFileSync(file);
    try {
      writeFileSync(file, '{ yarım');
      expect(new AdminKeys({ file }).works('baska', new Set([ADMIN]))).toBe(true);
      expect(() => w.app.studio.fixes.report(id, { state: 'taken' }, 'baska')).toThrow(
        'İstek başka bir geliştirme ajanında.',
      );
      expect(w.app.studio.fixes.list(null, 'baska')).toEqual([]);
    } finally {
      writeFileSync(file, kept);
    }
    expect((await second.say(id, { state: 'taken' })).statusCode).toBe(409);
  });
});
