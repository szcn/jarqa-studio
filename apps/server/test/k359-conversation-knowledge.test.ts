/**
 * K-359: a conversation's own knowledge settings, given when it is created
 * (`POST /api/conversations` `knowledge`). They are in force before the first turn, leave the
 * global settings alone, and the run record says which settings a run started with. In-process
 * fake Hindsight; synthetic "Favoriler" documents, no company content.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConversationKnowledge, TestRun } from '@studio/contracts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import { agentChat, agentMd, ALL_WORKING_TOOLS } from './agent-helpers.ts';
import { create, createDone, idle, rid } from './chat-helpers.ts';
import { rig } from './execution-fakes.ts';
import { startApp } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';

const JIRA = 'ext-jira-company';
const CODE = 'ext-portal-code-local';
const J1 = 'jira/s0a1b2c3d/10001';
const README = 'git/favorites-service/README.md';
const TEXT = 'Favoriler kuralını test et ve servis davranışını kontrol et.';

const doc = (id: string, text: string, metadata: Record<string, string>) =>
  [id, { id, text, context: null, metadata, tags: [], timestamp: null }] as [string, FakeDoc];

function fakeHindsight(): FakeHindsight {
  const hs = new FakeHindsight();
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

const knowledgeConfig = () => ({
  enabled: true,
  url: 'http://127.0.0.1:8928',
  timeoutMs: 2000,
  roots: [],
  bankPrefix: 'tst',
  concurrency: 1,
  maxDocsPerRun: 50,
  retainTimeoutMs: 60_000,
  profileProbe: 'off' as const,
  gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'] },
});
const knowledgeOptions = (hs: FakeHindsight) => ({
  config: { knowledge: knowledgeConfig() },
  knowledge: {
    apiKey: async () => FAKE_KEY,
    fetch: hs.fetch,
    profileProbe: new FakeProbe(),
    retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    sleep: async () => {},
  },
});

const AGENTS = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: [...ALL_WORKING_TOOLS, 'knowledge.recall', 'knowledge.source'],
    capabilities: ['orchestration', 'task_understanding'],
    tasks: ['general'],
  }),
};

describe('K-359: knowledge settings given with the conversation', () => {
  it('two conversations at once read only their own bank; one without settings reads the global selection', async () => {
    const hs = fakeHindsight();
    const { app } = await agentChat({ agents: AGENTS, ...knowledgeOptions(hs) });
    const gateway = app.studio.knowledge!.gateway;
    const before = gateway.store.globalSettings();

    const [a, b, c] = await Promise.all([
      create(app, TEXT, { knowledge: { banks: [JIRA] } }),
      create(app, TEXT, { knowledge: { banks: [CODE] } }),
      create(app, TEXT),
    ]);
    await Promise.all([a, b, c].map((x) => idle(app, x.conversation.id)));
    const banksOf = (id: string) =>
      [...new Set(gateway.store.labels(id).map((l) => l.bank))].sort();
    const usedBanks = (id: string) =>
      [...new Set(gateway.store.usage({ conversationId: id }).map((u) => u.bank))].sort();

    expect(banksOf(a.conversation.id)).toEqual([JIRA]);
    expect(banksOf(b.conversation.id)).toEqual([CODE]);
    expect(banksOf(c.conversation.id)).toEqual([JIRA, CODE]);
    for (const [id, banks] of [
      [a.conversation.id, [JIRA]],
      [b.conversation.id, [CODE]],
    ] as const)
      for (const bank of usedBanks(id)) expect(banks).toContain(bank);

    // The global settings were not touched.
    expect(gateway.store.globalSettings()).toEqual(before);
    const view = async (id: string) =>
      ConversationKnowledge.parse(
        (await app.inject({ method: 'GET', url: `/api/knowledge/conversations/${id}` })).json(),
      );
    expect(await view(a.conversation.id)).toMatchObject({
      inherited: false,
      overrides: { banks: [JIRA] },
      settings: { banks: [JIRA], enabled: true },
    });
    expect(await view(c.conversation.id)).toMatchObject({ inherited: true, overrides: {} });
  });

  it('a partial setting keeps the rest of the global one; a repeated request changes nothing', async () => {
    const hs = fakeHindsight();
    const { app } = await agentChat({ agents: AGENTS, ...knowledgeOptions(hs) });
    const gateway = app.studio.knowledge!.gateway;
    const clientRequestId = rid();
    const first = await createDone(app, TEXT, {
      clientRequestId,
      knowledge: { privacyMode: 'company_allowed' },
    });
    const id = first.conversation.id;
    expect(gateway.effective(id)).toMatchObject({
      inherited: false,
      overrides: { privacyMode: 'company_allowed' },
      settings: { privacyMode: 'company_allowed', banks: [], enabled: true },
    });
    // The same request again (a retry) is the same conversation with the same settings.
    const again = await create(app, TEXT, { clientRequestId, knowledge: { banks: [CODE] } });
    expect(again.conversation.id).toBe(id);
    expect(gateway.effective(id).overrides).toEqual({ privacyMode: 'company_allowed' });
  });

  it('refuses an empty or malformed setting, and any setting while company knowledge is off', async () => {
    const hs = fakeHindsight();
    const { app } = await agentChat({ agents: AGENTS, ...knowledgeOptions(hs) });
    const post = (target: typeof app, knowledge: unknown) =>
      target.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { 'content-type': 'application/json' },
        payload: { text: TEXT, clientRequestId: rid(), knowledge },
      });
    expect((await post(app, {})).statusCode).toBe(400);
    expect((await post(app, { privacyMode: 'her-sey' })).statusCode).toBe(400);
    expect((await post(app, { banks: 'hepsi' })).statusCode).toBe(400);

    const off = await startApp();
    const refused = await post(off.app, { banks: [JIRA] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('knowledge_disabled');
    expect(
      off.app.studio.stores.conversations.listConversations({ archived: false, limit: 5 }),
    ).toEqual([]);
  });
});

describe('K-359: the run record says which knowledge settings the run started with', () => {
  it('the conversation’s own settings, the global ones (inherited), nothing without knowledge', async () => {
    const hs = fakeHindsight();
    const r = await rig(knowledgeOptions(hs));
    const gateway = r.app.studio.knowledge!.gateway;
    const conversation = (): string => {
      const id = randomUUID();
      r.app.studio.stores.conversations.insertConversation({
        id,
        title: 'deneme',
        providerKind: 'claude-local',
        model: null,
        agentId: null,
        now: new Date().toISOString(),
      });
      return id;
    };
    const own = conversation();
    gateway.store.setConversationOverrides(own, { banks: [JIRA] }, new Date().toISOString());
    const plain = conversation();
    const read = async (runId: string) =>
      TestRun.parse(
        (await r.app.inject({ method: 'GET', url: `/api/test-runs/${runId}` })).json().run,
      );

    const ownRun = await read(await r.startRun({ conversationId: own }));
    expect(ownRun.knowledge).toMatchObject({ inherited: false, settings: { banks: [JIRA] } });
    const plainRun = await read(await r.startRun({ conversationId: plain }));
    expect(plainRun.knowledge).toEqual({
      inherited: true,
      settings: gateway.store.globalSettings(),
    });
    // A later change of the conversation's settings does not rewrite the record.
    gateway.store.setConversationOverrides(own, { banks: [CODE] }, new Date().toISOString());
    expect((await read(ownRun.id)).knowledge!.settings.banks).toEqual([JIRA]);

    const bare = await rig();
    const bareRun = await bare.app.inject({
      method: 'GET',
      url: `/api/test-runs/${await bare.startRun()}`,
    });
    expect(bareRun.json().run.knowledge).toBeUndefined();
  });
});
