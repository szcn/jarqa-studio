/**
 * FAZ 7.4 gateway gaps reported by the UI (K-240 – K-244, #340 – #345): a cancelled query stops
 * Hindsight's work, the Knowledge screen's own query id and stages, a bank preview for an unsaved
 * mode, every skill in the mode list, the term count of domain identification, and an announced
 * change of Hindsight's reachability. Through the real app against the fake Hindsight
 * (`knowledge-fakes.ts`, test-only); synthetic "Favoriler" documents only.
 */
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  ConversationKnowledge,
  KnowledgeBankListResponse,
  KnowledgeExploreResponse,
  KnowledgeRecallResponse,
  KnowledgeSkillSettingList,
} from '@studio/contracts';
import type { KnowledgeActivity } from '@studio/contracts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import type { RecallInput } from '../src/knowledge/gateway.ts';
import type { FetchLike } from '../src/knowledge/hindsight.ts';
import { agentChat, agentMd, ALL_WORKING_TOOLS, FIXTURE_SKILLS } from './agent-helpers.ts';
import type { AgentChat } from './agent-helpers.ts';
import { createDone, expectApiError, ofType, post } from './chat-helpers.ts';
import { captureLogger, listen, waitFor } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';

const JIRA = 'ext-jira-company';
const CODE = 'ext-portal-code-local';
const J1 = 'jira/s0a1b2c3d/10001';
const README = 'git/favorites-service/README.md';
const TASK = 'Favoriler kuralını test et ve servis davranışını kontrol et.';

function fakeHindsight(): FakeHindsight {
  const hs = new FakeHindsight();
  const doc = (id: string, text: string, metadata: Record<string, string>) =>
    [id, { id, text, context: null, metadata, tags: [], timestamp: null }] as [string, FakeDoc];
  hs.banks.set(JIRA, {
    settings: {},
    docs: new Map([
      doc(J1, 'Favoriler kuralı: bir kullanıcı en fazla 500 ilanı favoriye ekleyebilir.', {
        source_type: 'jira',
        area: 'business_rules',
      }),
    ]),
  });
  hs.banks.set(CODE, {
    settings: {},
    docs: new Map([doc(README, 'Favoriler servisi davranışı.', { source_type: 'git' })]),
  });
  return hs;
}

type Built = AgentChat & { hs: FakeHindsight };

async function setup(
  gateway: Partial<typeof DEFAULT_KNOWLEDGE_GATEWAY> = {},
  logger?: Awaited<ReturnType<typeof captureLogger>>['logger'],
  wrap: (fetch: FetchLike) => FetchLike = (fetch) => fetch,
): Promise<Built> {
  const hs = fakeHindsight();
  const built = await agentChat({
    agents: {
      'qa-orchestrator': agentMd('qa-orchestrator', {
        title: 'QA Orchestrator',
        tools: [...ALL_WORKING_TOOLS, 'knowledge.recall', 'knowledge.source'],
        capabilities: ['orchestration', 'task_understanding'],
        tasks: ['general'],
      }),
    },
    skills: FIXTURE_SKILLS,
    ...(logger ? { logger } : {}),
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off' as const,
        gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'], ...gateway },
      },
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: wrap(hs.fetch),
      profileProbe: new FakeProbe(),
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  return { ...built, hs };
}

const userRecall = (built: Built, extra: Partial<RecallInput> = {}) =>
  built.app.studio.knowledge!.gateway.recall({
    query: 'favoriler kuralı',
    privacyMode: 'company_allowed',
    audience: 'user',
    // One bank: one Hindsight request per question.
    banks: [JIRA],
    ...extra,
  });

const availabilityEvents = (built: Built) => ofType(built.events, 'knowledge.profile.changed');

/* ------------------------------------------------- #340 / K-240: cancel */

describe('#340 K-240: a cancelled query stops Hindsight work', () => {
  it('the only caller going away stops the Hindsight request; nothing cached, no failure, budget given back', async () => {
    const { logger, lines } = await captureLogger('debug');
    const built = await setup({}, logger);
    const gateway = built.app.studio.knowledge!.gateway;
    built.hs.recallDelayMs = 5000;
    const cancel = new AbortController();
    const started = Date.now();
    const pending = userRecall(built, { signal: cancel.signal, budgetKey: 'root-1' });
    await waitFor(() => built.hs.recallsInFlight === 1);
    cancel.abort();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    // Hindsight's request was aborted (the fake stops waiting on the abort).
    await waitFor(() => built.hs.recallsInFlight === 0);
    expect(result.banks).toEqual([
      expect.objectContaining({ bank: JIRA, status: 'skipped', code: 'cancelled' }),
    ]);
    expect(result.facts).toEqual([]);
    // The query is given back; no failure was logged; Hindsight is not marked unavailable.
    expect(gateway.budgetLeft('root-1')).toBe(gateway.limits.queryBudget);
    expect(JSON.stringify(lines)).not.toContain('knowledge recall failed');
    expect(availabilityEvents(built)).toHaveLength(0);
    // Not cached: the same question asks Hindsight again.
    built.hs.recallDelayMs = 0;
    const again = await userRecall(built);
    expect(again.cached).toBe(false);
    expect(again.banks[0]!.status).toBe('ok');
    expect(built.hs.recalls(JIRA)).toHaveLength(2);
  });

  it('a shared request (K-239) goes on for the caller still waiting; the cancelled one returns at once', async () => {
    const built = await setup();
    built.hs.recallDelayMs = 300;
    const cancel = new AbortController();
    const a = userRecall(built, { signal: cancel.signal });
    const b = userRecall(built, { query: 'Favoriler  KURALI' });
    await waitFor(() => built.hs.recallsInFlight === 1);
    cancel.abort();
    const first = await a;
    expect(first.banks[0]).toMatchObject({ status: 'skipped', code: 'cancelled' });
    expect(built.hs.recallsInFlight).toBe(1);
    const second = await b;
    expect(second.status).toBe('ok');
    expect(second.documents.map((d) => d.documentId)).toEqual([J1]);
    expect(built.hs.recalls(JIRA)).toHaveLength(1);
    // The full answer of the request that went on is cached.
    expect((await userRecall(built)).cached).toBe(true);
  });

  it('the last of two sharing callers going away stops the request', async () => {
    const built = await setup();
    built.hs.recallDelayMs = 5000;
    const one = new AbortController();
    const two = new AbortController();
    const a = userRecall(built, { signal: one.signal });
    const b = userRecall(built, { signal: two.signal });
    await waitFor(() => built.hs.recallsInFlight === 1);
    one.abort();
    await a;
    expect(built.hs.recallsInFlight).toBe(1);
    two.abort();
    await b;
    await waitFor(() => built.hs.recallsInFlight === 0);
    // A new caller does not join the stopped request.
    built.hs.recallDelayMs = 0;
    expect((await userRecall(built)).banks[0]!.status).toBe('ok');
  });

  it('POST /api/knowledge/explore: the client going away aborts the Hindsight recall', async () => {
    const built = await setup();
    built.hs.recallDelayMs = 10_000;
    const port = await listen(built.app);
    const body = JSON.stringify({ question: 'favoriler kuralı', queryId: 'q-cancel-1' });
    const request = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/knowledge/explore',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    request.on('error', () => {});
    request.end(body);
    await waitFor(() => built.hs.recallsInFlight === 1);
    const started = Date.now();
    request.destroy();
    await waitFor(() => built.hs.recallsInFlight === 0);
    expect(Date.now() - started).toBeLessThan(2000);
    // The stages of the cancelled query say so; no failure stage.
    await waitFor(() =>
      ofType(built.events, 'knowledge.activity').some((e) => e.payload.code === 'cancelled'),
    );
    const stages = ofType(built.events, 'knowledge.activity').map((e) => e.payload);
    expect(stages.some((s) => s.status === 'failed')).toBe(false);
    expect(availabilityEvents(built)).toHaveLength(0);
  });

  it('POST /api/knowledge/recall passes the client abort too', async () => {
    const built = await setup();
    built.hs.recallDelayMs = 10_000;
    const port = await listen(built.app);
    const body = JSON.stringify({ query: 'favoriler kuralı' });
    const request = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/api/knowledge/recall',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    request.on('error', () => {});
    request.end(body);
    await waitFor(() => built.hs.recallsInFlight === 1);
    request.destroy();
    await waitFor(() => built.hs.recallsInFlight === 0);
  });
});

/* ------------------------------------- #341 / K-241: explorer stages */

describe('#341 K-241: the Knowledge screen query id and its stages', () => {
  it('explore with queryId: the answer carries it, the real stages are published under it without a conversation, and not stored', async () => {
    const built = await setup();
    const res = await post(built.app, '/api/knowledge/explore', {
      question: 'favoriler kuralı',
      queryId: 'explorer-q-1',
    });
    expect(res.statusCode, res.body).toBe(200);
    const answer = KnowledgeExploreResponse.parse(res.json());
    expect(answer.recall.queryId).toBe('explorer-q-1');
    const activities = ofType(built.events, 'knowledge.activity').map(
      (e) => e.payload as KnowledgeActivity,
    );
    expect(activities.length).toBeGreaterThan(3);
    for (const a of activities)
      expect(a).toMatchObject({ queryId: 'explorer-q-1', conversationId: null, agentRunId: null });
    expect(activities.map((a) => `${a.stage}:${a.status}`)).toEqual(
      expect.arrayContaining([
        'permission_filtering:started',
        'permission_filtering:completed',
        'jira_records:completed',
        'technical_docs:completed',
        'source_verification:completed',
      ]),
    );
    // Only stages really done: no task-flow decision steps for a screen question.
    expect(activities.some((a) => a.stage === 'task_understanding')).toBe(false);
    for (const e of ofType(built.events, 'knowledge.activity')) {
      expect(e.sessionId).toBeNull();
      expect(JSON.stringify(e.payload)).not.toMatch(/Favoriler kuralı|500 ilan/);
    }
    // The privacy state is the effective one (no mode given).
    expect(activities[0]!.privacy).toMatchObject({ mode: 'company_and_code_derived' });
  });

  it('recall with queryId publishes too; a mode given in the request carries no privacy state; no queryId, no stages', async () => {
    const built = await setup();
    const res = await post(built.app, '/api/knowledge/recall', {
      query: 'favoriler kuralı',
      privacyMode: 'company_allowed',
      queryId: 'recall-q-1',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(KnowledgeRecallResponse.parse(res.json()).queryId).toBe('recall-q-1');
    const mine = ofType(built.events, 'knowledge.activity').filter(
      (e) => e.payload.queryId === 'recall-q-1',
    );
    expect(mine.length).toBeGreaterThan(3);
    expect(mine.every((e) => e.payload.privacy === null)).toBe(true);

    const before = ofType(built.events, 'knowledge.activity').length;
    const plain = await post(built.app, '/api/knowledge/explore', { question: 'favoriler' });
    expect(plain.statusCode).toBe(200);
    expect(ofType(built.events, 'knowledge.activity')).toHaveLength(before);
  });

  it('a bad queryId is refused', async () => {
    const built = await setup();
    expectApiError(
      await post(built.app, '/api/knowledge/explore', { question: 'favoriler', queryId: '' }),
      400,
      'validation_failed',
    );
    expectApiError(
      await post(built.app, '/api/knowledge/recall', {
        query: 'favoriler',
        queryId: 'x'.repeat(129),
      }),
      400,
      'validation_failed',
    );
  });
});

/* ------------------------------------------ #342 / K-242: bank preview */

describe('#342 K-242: banks for an unsaved mode', () => {
  it('?privacyMode= answers for that mode; with a conversation it replaces the mode only', async () => {
    const built = await setup();
    const { app } = built;
    const banks = async (qs: string) => {
      const res = await app.inject({ method: 'GET', url: `/api/knowledge/gateway/banks${qs}` });
      expect(res.statusCode, res.body).toBe(200);
      return KnowledgeBankListResponse.parse(res.json());
    };
    const access = (list: KnowledgeBankListResponse) =>
      Object.fromEntries(list.items.map((b) => [b.bank, b.agentAccess]));

    const saved = await banks('');
    expect(saved.privacyMode).toBe('company_and_code_derived');
    expect(access(saved)).toEqual({ [CODE]: 'code_derived_only', [JIRA]: 'allowed' });

    const local = await banks('?privacyMode=full_local');
    expect(local.privacyMode).toBe('full_local');
    expect(access(local)).toEqual({ [CODE]: 'denied', [JIRA]: 'denied' });
    // Nothing was saved.
    expect((await banks('')).privacyMode).toBe('company_and_code_derived');

    const first = await createDone(app, 'merhaba');
    const id = first.conversation.id;
    const put = await app.inject({
      method: 'PUT',
      url: `/api/knowledge/conversations/${id}`,
      payload: { privacyMode: 'company_allowed', banks: [JIRA] },
    });
    expect(put.statusCode, put.body).toBe(200);
    expect((await banks(`?conversationId=${id}`)).privacyMode).toBe('company_allowed');
    const preview = await banks(`?conversationId=${id}&privacyMode=company_and_code_derived`);
    expect(preview.privacyMode).toBe('company_and_code_derived');
    expect(access(preview)).toEqual({ [CODE]: 'code_derived_only', [JIRA]: 'allowed' });
    // The conversation's own selection is untouched.
    const view = ConversationKnowledge.parse(
      (await app.inject({ method: 'GET', url: `/api/knowledge/conversations/${id}` })).json(),
    );
    expect(view.settings).toMatchObject({ privacyMode: 'company_allowed', banks: [JIRA] });

    expectApiError(
      await app.inject({ method: 'GET', url: '/api/knowledge/gateway/banks?privacyMode=open' }),
      400,
      'validation_failed',
    );
    expectApiError(
      await app.inject({
        method: 'GET',
        url: '/api/knowledge/gateway/banks?conversationId=yok&privacyMode=full_local',
      }),
      404,
      'not_found',
    );
  });
});

/* -------------------------------------------- #343 / K-243: all skills */

describe('#343 K-243: every skill in the mode list', () => {
  it('skills without a saved mode are listed with privacyMode null and updatedAt null', async () => {
    const built = await setup();
    const { app } = built;
    const list = async () =>
      KnowledgeSkillSettingList.parse(
        (await app.inject({ method: 'GET', url: '/api/knowledge/skills' })).json(),
      ).items;
    expect(await list()).toEqual([
      { skill: 'api-contract', privacyMode: null, updatedAt: null },
      { skill: 'form-validation', privacyMode: null, updatedAt: null },
    ]);
    const put = await app.inject({
      method: 'PUT',
      url: '/api/knowledge/skills/form-validation',
      payload: { privacyMode: 'full_local' },
    });
    expect(put.statusCode, put.body).toBe(200);
    const items = await list();
    expect(items[0]).toEqual({ skill: 'api-contract', privacyMode: null, updatedAt: null });
    expect(items[1]).toMatchObject({ skill: 'form-validation', privacyMode: 'full_local' });
    expect(items[1]!.updatedAt).not.toBeNull();
    // Cleared again: still listed, with no mode.
    await app.inject({
      method: 'PUT',
      url: '/api/knowledge/skills/form-validation',
      payload: { privacyMode: null },
    });
    expect((await list())[1]).toEqual({
      skill: 'form-validation',
      privacyMode: null,
      updatedAt: null,
    });
  });
});

/* ---------------------------------------------- #344: term count */

describe('#344: domain identification counts terms, not documents', () => {
  it('counts.terms carries the term count; counts.documents is 0', async () => {
    const built = await setup();
    await createDone(built.app, TASK);
    const domain = ofType(built.events, 'knowledge.activity')
      .map((e) => e.payload)
      .find((a) => a.stage === 'domain_identification');
    expect(domain?.counts).toMatchObject({ documents: 0, facts: 0, filtered: 0 });
    expect(domain!.counts!.terms).toBeGreaterThan(0);
    // Other stages carry no term count.
    const verification = ofType(built.events, 'knowledge.activity')
      .map((e) => e.payload)
      .find((a) => a.stage === 'source_verification' && a.status === 'completed');
    expect(verification!.counts!.terms).toBeUndefined();
  });
});

/* -------------------------------------- #345 / K-244: reachability */

describe('#345 K-244: a recall that finds Hindsight down announces it', () => {
  it('a connection failure announces once; a later answer announces again; a slow bank does not', async () => {
    const built = await setup({ recallTimeoutMs: 200 });
    built.hs.fail('recall', 'network', 2);
    expect((await userRecall(built)).status).toBe('unavailable');
    expect(availabilityEvents(built)).toHaveLength(1);
    expect(ofType(built.events, 'knowledge.settings.changed')).toHaveLength(0);
    // Still down: nothing new to announce.
    await userRecall(built, { query: 'favoriler listesi' });
    expect(availabilityEvents(built)).toHaveLength(1);
    // Back: announced once.
    expect((await userRecall(built, { query: 'favoriler sınırı' })).status).toBe('ok');
    expect(availabilityEvents(built)).toHaveLength(2);
    await userRecall(built, { query: 'favoriler servisi' });
    expect(availabilityEvents(built)).toHaveLength(2);
    // A slow bank (timeout) is not "unreachable".
    built.hs.recallDelayMs = 2000;
    expect((await userRecall(built, { query: 'favoriler yavaş' })).banks[0]!.status).toBe(
      'timeout',
    );
    expect(availabilityEvents(built)).toHaveLength(2);
  });

  it('attached banks that cannot be listed (Hindsight down) announce it too', async () => {
    // No connection at all: the bank list (`ext-*`) fails before any recall.
    const built = await setup({}, undefined, () => async () => {
      throw new TypeError('fetch failed');
    });
    const result = await userRecall(built);
    expect(result.status).toBe('unavailable');
    expect(availabilityEvents(built)).toHaveLength(1);
  });

  it('the status read sets the known state: no announcement for what the reader just saw', async () => {
    const built = await setup();
    built.hs.fail('recall', 'network', 1);
    await userRecall(built);
    expect(availabilityEvents(built)).toHaveLength(1);
    const status = await built.app.inject({ method: 'GET', url: '/api/knowledge/gateway/status' });
    expect(status.statusCode).toBe(200);
    // Health is up (the fake's /health answers): the next answer changes nothing announced.
    await userRecall(built, { query: 'favoriler sınırı' });
    expect(availabilityEvents(built)).toHaveLength(1);
  });
});
