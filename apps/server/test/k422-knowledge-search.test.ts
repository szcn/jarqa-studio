/**
 * K-422 – K-424 (#654 – #656): whose bank is searched next, the answer that grows bank by bank,
 * and the times of the last searches. Through the real app against the in-process fake Hindsight
 * (`knowledge-fakes.ts`, test-only). Synthetic documents only.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  KNOWLEDGE_EXPLORE_LINES,
  KnowledgeExploreLine,
  KnowledgeExploreResponse,
  KnowledgeSearchTimings,
} from '@studio/contracts';
import {
  hindsightHelper,
  SKILL_KNOWLEDGE_PATH,
  SKILL_TOKEN_HEADER,
} from '../src/agents/skill-workspace.ts';
import type { Config } from '../src/config.ts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import type { RecallInput, RecallResult } from '../src/knowledge/gateway.ts';
import { RECENT_SEARCHES_MAX } from '../src/knowledge/gateway.ts';
import { registerSkillKnowledgeRoutes } from '../src/routes/skill-knowledge.ts';
import { post } from './chat-helpers.ts';
import { startApp, waitFor } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

const BANKS = ['ext-a', 'ext-b', 'ext-c', 'ext-d'];
const ADMIN = 'sahip@example.test';

async function setup(
  options: {
    gateway?: Partial<NonNullable<NonNullable<Config['knowledge']>['gateway']>>;
    config?: Partial<Config>;
  } = {},
) {
  const hs = new FakeHindsight();
  for (const bank of BANKS) {
    const id = `jira/s0a1b2c3d/${bank}`;
    hs.banks.set(bank, {
      settings: {},
      docs: new Map([
        [
          id,
          {
            id,
            text: `Favoriler kuralı, ${bank} kaydı.`,
            context: null,
            metadata: { source_type: 'jira' },
            tags: [],
            timestamp: null,
          },
        ],
      ]),
    });
  }
  const { app } = await startApp({
    config: {
      ...options.config,
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off',
        gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'], ...options.gateway },
      },
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: new FakeProbe(),
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  const gateway = app.studio.knowledge!.gateway;
  const recall = (query: string, extra: Partial<RecallInput> = {}) =>
    gateway.recall({
      // The fake finds a document by any word of the question.
      query: `favoriler ${query}`,
      privacyMode: 'company_allowed',
      audience: 'agent',
      ...extra,
    });
  /** Which question asked which bank, in the order Hindsight was asked: "ajan bir:a". */
  const asked = () =>
    hs.recalls().map((c) => {
      const question = (c.body as { query: string }).query.replace('favoriler ', '');
      return `${question}:${/banks\/ext-([a-z])/.exec(c.path)?.[1] ?? '?'}`;
    });
  return { app, hs, gateway, recall, asked };
}

const who = (asked: string[]) => asked.map((a) => a.split(':')[0]);

/* ------------------------------------------------- K-422: whose turn it is */

describe('K-422 #654: whose bank is searched next', () => {
  it('a person at a screen goes before the agents that were there first', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 40;
    const agents = [w.recall('ajan bir'), w.recall('ajan iki')];
    await waitFor(() => w.hs.recallsInFlight === 1);
    const person = await w.recall('kişi sorusu', { audience: 'user' });
    // Only the bank already being searched came before the person's four.
    expect(who(w.asked()).slice(0, 5)).toEqual(['ajan bir', ...Array(4).fill('kişi sorusu')]);
    expect(person.status).toBe('ok');
    for (const r of await Promise.all(agents)) expect(r.status).toBe('ok');
  });

  it('a person is answered within the limit while a run asks one question after another', async () => {
    const w = await setup({ gateway: { recallTimeoutMs: 700 } });
    w.hs.recallDelayMs = 100;
    // Ten questions of four banks: four seconds of work in front of the person.
    const run = Array.from({ length: 10 }, (_, i) => w.recall(`ajan ${String(i)}`));
    await waitFor(() => w.hs.recallsInFlight === 1);
    const person = await w.recall('kişi sorusu', { audience: 'user' });
    expect(person.banks.map((b) => b.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    await Promise.all(run);
  });

  it('agents take turns bank by bank: a second question does not wait for all banks of the first', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 30;
    const first = w.recall('ajan bir');
    await waitFor(() => w.hs.recallsInFlight === 1);
    await Promise.all([first, w.recall('ajan iki')]);
    expect(who(w.asked())).toEqual([
      'ajan bir',
      'ajan iki',
      'ajan bir',
      'ajan iki',
      'ajan bir',
      'ajan iki',
      'ajan bir',
      'ajan iki',
    ]);
  });

  it('one that asks its banks one after another gets no larger share than one that brings all at once', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 30;
    const order: string[] = [];
    const hold = w.recall('ajan bir', { banks: ['ext-a'] });
    await waitFor(() => w.hs.recallsInFlight === 1);
    const all = w.recall('hepsi birden');
    const live = new AbortController().signal;
    const oneByOne = (async () => {
      for (let i = 0; i < 6; i += 1)
        await w.gateway.direct(
          { bank: `ext-${String(i)}`, budget: 'mid', limitMs: 1000, signal: live },
          async () => {
            order.push('tek tek');
            await new Promise((resolve) => setTimeout(resolve, 30));
            return { value: null, ok: true, hits: 0 };
          },
        );
    })();
    const seen = setInterval(() => {
      const n = who(w.asked()).filter((q) => q === 'hepsi birden').length;
      while (order.filter((o) => o === 'hepsi').length < n) order.push('hepsi');
    }, 2);
    await Promise.all([hold, all, oneByOne]);
    clearInterval(seen);
    // Alternating: the four banks brought at once are all done before the sixth of the others.
    expect(order.indexOf('hepsi')).toBeLessThan(2);
    expect(order.lastIndexOf('hepsi')).toBeLessThan(8);
    expect((await all).status).toBe('ok');
  });

  it('a person asking what an agent is waiting for brings that request forward and shares it', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 40;
    const ahead = w.recall('ajan bir');
    const same = w.recall('ortak soru', { banks: ['ext-d'] });
    await waitFor(() => w.hs.recallsInFlight === 1);
    const person = await w.recall('ortak soru', { audience: 'user', banks: ['ext-d'] });
    expect(w.asked().slice(0, 2)).toEqual([expect.stringMatching(/^ajan bir/), 'ortak soru:d']);
    expect(person.status).toBe('ok');
    await Promise.all([ahead, same]);
    expect(w.asked().filter((a) => a === 'ortak soru:d')).toHaveLength(1);
  });

  it('the skill helper’s own search takes its turn too: it does not pass a person', async () => {
    const w = await setup();
    // The helper's request is only forwarded, so it reaches the service over HTTP.
    const upstream = createServer((req, res) => {
      req.resume().on('end', () => {
        served.push('yardımcı');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ results: [{ text: 'gizli bulgu' }, { text: 'b' }] }));
      });
    });
    const served: string[] = [];
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const route = Fastify();
    registerSkillKnowledgeRoutes(route, {
      origin: `http://127.0.0.1:${String((upstream.address() as AddressInfo).port)}`,
      apiKey: async () => FAKE_KEY,
      tokenLive: (token) => token === 'live',
      gateway: () => w.gateway,
    });
    try {
      w.hs.recallDelayMs = 40;
      const agent = w.recall('ajan bir', { banks: ['ext-a'] });
      await waitFor(() => w.hs.recallsInFlight === 1);
      const helper = route.inject({
        method: 'POST',
        url: `${SKILL_KNOWLEDGE_PATH}/v1/default/banks/ext-b/memories/recall`,
        headers: { [SKILL_TOKEN_HEADER]: 'live' },
        payload: { query: 'gizli soru', budget: 'mid', max_tokens: 2048 },
      });
      await waitFor(() => w.gateway.searches().gate.waiting === 1);
      const person = w.recall('kişi sorusu', { audience: 'user' });
      await person;
      expect(served).toEqual([]);
      expect(who(w.asked())).toEqual(['ajan bir', ...Array(4).fill('kişi sorusu')]);
      const answer = await helper;
      expect(answer.statusCode).toBe(200);
      expect(answer.json().results).toHaveLength(2);
      await agent;
      // Its time stands with the others', without the question or what was found.
      const { items } = w.gateway.searches();
      expect(KnowledgeSearchTimings.parse(w.gateway.searches()).items).toHaveLength(3);
      expect(items[0]).toMatchObject({
        by: 'skill',
        budget: 'mid',
        status: 'ok',
        banks: [{ bank: 'ext-b', status: 'ok', hits: 2 }],
      });
      expect(items[0]!.banks[0]!.waitedMs).toBeGreaterThanOrEqual(150);
      expect(JSON.stringify(items)).not.toContain('gizli');
    } finally {
      await route.close();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it('a helper stopped while it waited asks nothing; one that fails gives its place back', async () => {
    const w = await setup();
    const input = { bank: 'ext-a', budget: 'mid' as const, limitMs: 1000 };
    const gone = new AbortController();
    gone.abort();
    let calls = 0;
    const search = async () => {
      calls += 1;
      throw new Error('kapalı');
    };
    await expect(w.gateway.direct({ ...input, signal: gone.signal }, search)).rejects.toThrow();
    expect(calls).toBe(0);
    const live = new AbortController().signal;
    await expect(w.gateway.direct({ ...input, signal: live }, search)).rejects.toThrow('kapalı');
    expect(calls).toBe(1);
    expect(w.gateway.searches().items.map((s) => [s.status, s.banks[0]!.status])).toEqual([
      ['unavailable', 'failed'],
      ['unavailable', 'skipped'],
    ]);
    expect((await w.recall('ajan bir')).status).toBe('ok');
  });

  it('asked again for a bank still in the queue, the question is answered, not skipped', async () => {
    const w = await setup({ gateway: { recallTimeoutMs: 200 } });
    let release = (): void => {};
    const busy = w.gateway.direct(
      { bank: 'ext-d', budget: 'mid', limitMs: 5000, signal: new AbortController().signal },
      async () => {
        await new Promise<void>((resolve) => (release = resolve));
        return { value: null, ok: true, hits: 0 };
      },
    );
    // Its time runs out while it waits for its turn; the request itself stays in the queue.
    const first = await w.recall('kuralı', { banks: ['ext-a'], audience: 'user' });
    expect(first.banks.map((b) => b.status)).toEqual(['skipped']);
    expect(w.gateway.searches().gate.waiting).toBe(1);
    const again = w.recall('kuralı', { banks: ['ext-a'], audience: 'user' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    expect((await again).documents).toHaveLength(1);
    expect((await again).status).toBe('ok');
    await busy;
  });

  it('the helper ends before the agent’s shell cuts it off, and says what was not answered', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'k422-helper-'));
    const file = path.join(dir, 'hindsight-ara.mjs');
    let answers = true;
    const studio = createServer((req, res) => {
      req.resume().on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'GET')
          return res.end(
            JSON.stringify({ banks: ['jqs-a', 'jqs-b'].map((bank_id) => ({ bank_id })) }),
          );
        if (answers)
          setTimeout(() => res.end(JSON.stringify({ results: [{ text: 'ilk bulgu' }] })), 500);
      });
    });
    await new Promise<void>((resolve) => studio.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${String((studio.address() as AddressInfo).port)}`;
    const script = hindsightHelper('http://unused.invalid', 'jqs', { url, token: 't' });
    expect(script).toContain('const TOTAL_MS = 110000;');
    // Through Studio the wait for a turn is part of the call; on a person's own computer a bank
    // is asked directly and has a minute.
    expect(script).toContain('const BANK_MS = TOTAL_MS;');
    expect(hindsightHelper('http://127.0.0.1:1', 'jqs')).toContain('const BANK_MS = 60000;');
    await writeFile(file, script.replace('const TOTAL_MS = 110000;', 'const TOTAL_MS = 2400;'));
    const ask = () =>
      new Promise<{ code: number; out: string; err: string }>((resolve) =>
        execFile(process.execPath, [file, 'soru'], (error, out, err) =>
          resolve({ code: typeof error?.code === 'number' ? error.code : 0, out, err }),
        ),
      );
    try {
      const some = await ask();
      expect(some.code, some.err).toBe(0);
      expect(some.out).toBe('## jqs-a\n- ilk bulgu\n');
      expect(some.err).toContain('EKSİK: yanıt alınamayan banka: jqs-b.');
      answers = false;
      const none = await ask();
      expect(none.code).toBe(1);
      expect(none.out).toBe('');
      expect(none.err).toContain('EKSİK: yanıt alınamayan banka: jqs-a, jqs-b.');
    } finally {
      studio.closeAllConnections();
      await new Promise((resolve) => studio.close(resolve));
      await rm(dir, { recursive: true });
    }
  });

  it('a failed bank and a cancelled question give their place back', async () => {
    const w = await setup();
    w.hs.fail('recall', 'network', 1, 'ext-a');
    expect((await w.recall('ajan bir')).status).toBe('partial');
    const gone = new AbortController();
    w.hs.recallDelayMs = 5000;
    const cancelled = w.recall('ajan iki', { signal: gone.signal });
    await waitFor(() => w.hs.recallsInFlight === 1);
    gone.abort();
    await cancelled;
    w.hs.recallDelayMs = 0;
    expect((await w.recall('ajan üç')).status).toBe('ok');
    expect(w.gateway.searches().gate).toEqual({ running: 0, waiting: 0, parallel: 1 });
  });
});

/* ------------------------------------------ K-423: the answer that grows */

describe('K-423 #655: the answer grows bank by bank', () => {
  it('each bank that answers adds to the answer; numbers stay; the whole one is only returned', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 25;
    const seen: RecallResult[] = [];
    const whole = await w.recall('kuralı', {
      audience: 'user',
      onPartial: (soFar) => seen.push(soFar),
    });
    expect(seen.map((r) => r.documents.length)).toEqual([1, 2, 3]);
    expect(seen.map((r) => r.banks.length)).toEqual([1, 2, 3]);
    for (const soFar of seen) {
      expect(soFar.status).toBe('partial');
      expect(soFar.queryId).toBe(whole.queryId);
      expect(soFar.applied.banks).toHaveLength(4);
      // A document keeps the number it was first shown with.
      for (const doc of soFar.documents)
        expect(whole.documents.find((d) => d.documentId === doc.documentId)?.label).toBe(doc.label);
    }
    expect(whole.status).toBe('ok');
    expect(whole.documents).toHaveLength(4);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen).toHaveLength(3);
  });

  it('what was filtered is counted once, however often the answer was told', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 15;
    const bank = w.hs.banks.get('ext-a')!;
    for (const doc of bank.docs.values()) doc.metadata.content_policy = 'local_only';
    const seen: RecallResult[] = [];
    const whole = await w.recall('kuralı', { onPartial: (soFar) => seen.push(soFar) });
    expect(whole.filtered).toEqual({ local_only: 1 });
    expect(seen.at(-1)!.filtered).toEqual({ local_only: 1 });
  });

  it('nothing is told for one bank, from the cache, or after the caller went away', async () => {
    const w = await setup();
    const seen: RecallResult[] = [];
    const onPartial = (soFar: RecallResult) => seen.push(soFar);
    await w.recall('kuralı', { banks: ['ext-a'], onPartial });
    await w.recall('kuralı');
    await w.recall('kuralı', { onPartial });
    expect(seen).toHaveLength(0);
    const gone = new AbortController();
    w.hs.recallDelayMs = 30;
    await w.recall('kaydı', {
      signal: gone.signal,
      onPartial: (soFar) => {
        seen.push(soFar);
        gone.abort();
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(seen).toHaveLength(1);
  });

  it('an answer so far that cannot be told is left out; the question is still answered', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 15;
    let told = 0;
    const whole = await w.recall('kuralı', {
      onPartial: () => {
        told += 1;
        throw new Error('yazılamadı');
      },
    });
    // Without the guard the error is nobody's: it would end the process (vitest reports it).
    expect(told).toBe(3);
    expect(whole.status).toBe('ok');
    expect(whole.documents).toHaveLength(4);
  });

  it('POST /api/knowledge/explore answers line by line when asked to; the last line is the plain answer', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 20;
    const res = await w.app.inject({
      method: 'POST',
      url: '/api/knowledge/explore',
      headers: { accept: `${KNOWLEDGE_EXPLORE_LINES}, application/json` },
      payload: { question: 'favoriler' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain(KNOWLEDGE_EXPLORE_LINES);
    expect(res.headers['x-accel-buffering']).toBe('no');
    const lines = res.body
      .trimEnd()
      .split('\n')
      .map((line) => KnowledgeExploreLine.parse(JSON.parse(line)));
    expect(lines.map((l) => l.type)).toEqual(['partial', 'partial', 'partial', 'done']);
    const last = lines.at(-1)!;
    const plain = KnowledgeExploreResponse.parse(
      (await post(w.app, '/api/knowledge/explore', { question: 'favoriler' })).json(),
    );
    expect(last.type === 'done' && last.response.recall.facts.map((f) => f.text).sort()).toEqual(
      plain.recall.facts.map((f) => f.text).sort(),
    );
  });

  it('a question that is refused is refused as before, not in a line', async () => {
    const w = await setup();
    const res = await w.app.inject({
      method: 'POST',
      url: '/api/knowledge/explore',
      headers: { accept: KNOWLEDGE_EXPLORE_LINES },
      payload: { question: 'f' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_failed');
  });
});

/* ------------------------------------------- K-424: the last searches' times */

describe('K-424 #656: how long the last searches took, and where', () => {
  it('names the banks, the wait and the search; never the question or what was found', async () => {
    const w = await setup();
    w.hs.recallDelayMs = 40;
    await w.recall('gizli soru metni', { audience: 'user' });
    await w.recall('gizli soru metni', { audience: 'user' });
    await w.recall('ajan sorusu', { banks: ['ext-a'], budget: 'low' });
    const res = await w.app.inject({ method: 'GET', url: '/api/knowledge/gateway/searches' });
    expect(res.statusCode, res.body).toBe(200);
    const { items } = KnowledgeSearchTimings.parse(res.json());
    // Newest first; the second question came wholly from the cache and asked nobody.
    expect(items.map((s) => [s.by, s.budget, s.banks.length])).toEqual([
      ['agent', 'low', 1],
      ['person', 'mid', 4],
    ]);
    const person = items[1]!;
    const waits = person.banks.map((b) => b.waitedMs!);
    expect(waits[0]).toBeLessThan(30);
    expect(waits[3]).toBeGreaterThanOrEqual(100);
    for (const bank of person.banks) {
      expect(bank.durationMs - bank.waitedMs!).toBeGreaterThanOrEqual(30);
      expect(bank.durationMs - bank.waitedMs!).toBeLessThan(150);
    }
    expect(res.body).not.toMatch(/gizli|soru|Favoriler|kaydı/);
  });

  it('repeats no text somebody sent: only a known bank’s id and a question’s own id', async () => {
    const w = await setup();
    await w.recall('kuralı', { banks: ['ext-a'], queryId: 'gizli kimlik' });
    let status = 404;
    const upstream = createServer((req, res) => {
      req.resume().on('end', () => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ results: [] }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const route = Fastify();
    registerSkillKnowledgeRoutes(route, {
      origin: `http://127.0.0.1:${String((upstream.address() as AddressInfo).port)}`,
      apiKey: async () => FAKE_KEY,
      tokenLive: () => true,
      gateway: () => w.gateway,
    });
    const search = (bank: string) =>
      route.inject({
        method: 'POST',
        url: `${SKILL_KNOWLEDGE_PATH}/v1/default/banks/${encodeURIComponent(bank)}/memories/recall`,
        headers: { [SKILL_TOKEN_HEADER]: 'live' },
        payload: { query: 'soru' },
      });
    try {
      expect((await search('gizli metin')).statusCode).not.toBe(200);
      expect((await search('gizli-banka')).statusCode).toBe(404);
      expect(w.gateway.searches().items).toHaveLength(1);
      status = 500;
      await search('ext-b');
      const { items } = KnowledgeSearchTimings.parse(w.gateway.searches());
      expect(items.map((s) => [s.by, s.banks[0]!.bank, s.banks[0]!.status])).toEqual([
        ['skill', 'ext-b', 'failed'],
        ['agent', 'ext-a', 'ok'],
      ]);
      expect(items[1]!.queryId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(JSON.stringify(items)).not.toContain('gizli');
    } finally {
      await route.close();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it('keeps only the last ones', async () => {
    const w = await setup();
    for (let i = 0; i < RECENT_SEARCHES_MAX + 3; i += 1)
      await w.recall(`soru ${String(i)}`, { banks: ['ext-a'] });
    expect(w.gateway.searches().items).toHaveLength(RECENT_SEARCHES_MAX);
  });

  it('a `runs:read` key reads it under its own address; nobody else does without the sign-in', async () => {
    const w = await setup({
      config: { deployment: 'pod', identityHeader: 'x-forwarded-email', admins: [ADMIN] },
    });
    await w.recall('kuralı', { banks: ['ext-a'] });
    const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string>) =>
      w.app.inject({
        method,
        url,
        headers,
        remoteAddress: '10.42.0.17',
        ...(method === 'POST' ? { payload: { scope: 'runs:read', days: 7 } } : {}),
      });
    const made = await call('POST', '/api/me/admin-keys', { 'x-forwarded-email': ADMIN });
    expect(made.statusCode, made.body).toBe(201);
    const key = { authorization: `Bearer ${made.json().key as string}` };
    const read = await call('GET', '/api/admin/read/knowledge/gateway/searches', key);
    expect(read.statusCode, read.body).toBe(200);
    expect(KnowledgeSearchTimings.parse(read.json()).items).toHaveLength(1);
    expect((await call('GET', '/api/knowledge/gateway/searches', key)).statusCode).toBe(401);
    expect((await call('GET', '/api/admin/read/knowledge/gateway/searches', {})).statusCode).toBe(
      401,
    );
  });
});
