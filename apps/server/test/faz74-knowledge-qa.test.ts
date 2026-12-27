/**
 * FAZ 7.4 Agent G: independent QA of the knowledge gateway (K-232 – K-234, #334 – #339). Each
 * test pins one finding of the review. In-process fake Hindsight only; synthetic "Favoriler"
 * documents, no company content.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { KnowledgeFact } from '@studio/contracts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import { ContextContributors, contextSection } from '../src/agents/context-contributors.ts';
import type { CitedDoc, RecallResult } from '../src/knowledge/gateway.ts';
import type { FetchLike } from '../src/knowledge/hindsight.ts';
import { agentChat, agentMd, ALL_WORKING_TOOLS, byAgent, resultsOf } from './agent-helpers.ts';
import { createDone, sendDone } from './chat-helpers.ts';
import { startApp } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';

const JIRA = 'ext-jira-company';
const CODE = 'ext-portal-code-local';
const J1 = 'jira/s0a1b2c3d/10001';
const J2 = 'jira/s0a1b2c3d/10002';
const README = 'git/favorites-service/README.md';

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
      // An external bank holding one document marked local_only in its own metadata.
      doc(J2, 'Favoriler geçmiş hatası: yerel kayıt, dışarı gitmez.', {
        source_type: 'jira',
        content_policy: 'local_only',
      }),
    ]),
  });
  hs.banks.set(CODE, {
    settings: {},
    docs: new Map([doc(README, 'Favoriler servisi davranışı.', { source_type: 'git' })]),
  });
  return hs;
}

const knowledgeConfig = (gateway: Record<string, unknown> = {}) => ({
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
});

async function gatewayApp(hs: FakeHindsight, fetch: FetchLike = hs.fetch) {
  const { app } = await startApp({
    config: { knowledge: knowledgeConfig() },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch,
      profileProbe: new FakeProbe(),
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  return { app, gateway: app.studio.knowledge!.gateway, flow: app.studio.knowledge!.flow };
}

/* ------------------------------------------------------------ 1. privacy */

describe('QA: privacy and authorization', () => {
  it('knowledge.source path: a local_only document in an external bank is not handed to an agent under company_allowed', async () => {
    const hs = fakeHindsight();
    const { gateway } = await gatewayApp(hs);
    const denied = await gateway.document({
      bank: JIRA,
      documentId: J2,
      audience: 'agent',
      privacyMode: 'company_allowed',
    });
    expect(denied).toEqual({ ok: false, reason: 'local_only' });
    // The recall path already dropped it; both paths agree now.
    const recall = await gateway.recall({
      query: 'favoriler geçmiş',
      privacyMode: 'company_allowed',
      audience: 'agent',
    });
    expect(recall.documents.map((d) => d.documentId)).not.toContain(J2);
    const allowed = await gateway.document({
      bank: JIRA,
      documentId: J2,
      audience: 'agent',
      privacyMode: 'company_and_code_derived',
    });
    expect(allowed.ok).toBe(true);
  });

  it('full_local: an agent document request asks Hindsight nothing', async () => {
    const hs = fakeHindsight();
    const { gateway } = await gatewayApp(hs);
    const before = hs.calls.length;
    const denied = await gateway.document({
      bank: JIRA,
      documentId: J1,
      audience: 'agent',
      privacyMode: 'full_local',
    });
    expect(denied).toEqual({ ok: false, reason: 'privacy_mode' });
    expect(hs.calls).toHaveLength(before);
  });

  it('skill modes: the strictest skill wins whatever the default (a code-derived skill cannot outvote a company_allowed one)', async () => {
    const hs = fakeHindsight();
    const { app, gateway } = await gatewayApp(hs);
    const at = new Date().toISOString();
    for (const mode of ['company_allowed', 'full_local'] as const) {
      const put = await app.inject({
        method: 'PUT',
        url: '/api/knowledge/settings',
        payload: { privacyMode: mode },
      });
      expect(put.statusCode).toBe(200);
      gateway.store.setSkillMode('skill-strict', 'company_allowed', at);
      gateway.store.setSkillMode('skill-loose', 'company_and_code_derived', at);
      const effective = gateway.effective(null, ['skill-strict', 'skill-loose']);
      expect(effective.privacy).toMatchObject({
        mode: 'company_allowed',
        source: 'skill',
        skills: ['skill-strict'],
        codeDerivedActive: false,
      });
      gateway.store.setSkillMode('skill-local', 'full_local', at);
      expect(gateway.effective(null, ['skill-strict', 'skill-local']).privacy.mode).toBe(
        'full_local',
      );
      gateway.store.setSkillMode('skill-local', null, at);
    }
  });
});

/* --------------------------------------------- knowledge.source and selection */

const AGENTS = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: [...ALL_WORKING_TOOLS, 'knowledge.recall', 'knowledge.source'],
    capabilities: ['orchestration', 'task_understanding'],
    tasks: ['general'],
  }),
};

describe('QA: knowledge.source honours the conversation selection', () => {
  it('a label from a bank the conversation no longer selects is refused', async () => {
    const hs = fakeHindsight();
    const built = await agentChat({
      agents: AGENTS,
      config: { knowledge: knowledgeConfig() },
      knowledge: {
        apiKey: async () => FAKE_KEY,
        fetch: hs.fetch,
        profileProbe: new FakeProbe(),
        retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
        sleep: async () => {},
      },
    });
    const { app } = built;
    const first = await createDone(
      app,
      'Favoriler kuralını test et ve servis davranışını kontrol et.',
    );
    const id = first.conversation.id;
    const labels = app.studio.knowledge!.gateway.store.labels(id);
    const kJira = `K${labels.find((l) => l.documentId === J1)!.label}`;
    const kCode = `K${labels.find((l) => l.documentId === README)!.label}`;
    const put = await app.inject({
      method: 'PUT',
      url: `/api/knowledge/conversations/${id}`,
      payload: { banks: [CODE] },
    });
    expect(put.statusCode, put.body).toBe(200);
    built.provider.script = byAgent(built.provider, {
      'qa-orchestrator': [
        { tool: 'knowledge.source', args: { ref: kJira } },
        { tool: 'knowledge.source', args: { ref: kCode } },
        { text: 'tamam' },
      ],
    });
    await sendDone(app, id, 'kaynakları oku');
    const [jira, code] = resultsOf(built.provider, 'knowledge.source');
    expect(jira!.isError).toBe(true);
    expect(jira!.text).not.toContain('500 ilan');
    expect(code!.isError).toBeUndefined();
    expect(code!.text).toContain('Favoriler servisi');
  });
});

/* ------------------------------------------------------------- 2. the flow */

describe('QA: flow correctness', () => {
  it('Hindsight unreachable with attached banks only: unavailable, not denied', async () => {
    const hs = fakeHindsight();
    let down = true;
    const fetch: FetchLike = async (input, init) => {
      if (down) throw new TypeError('fetch failed');
      return hs.fetch(input, init);
    };
    const { gateway } = await gatewayApp(hs, fetch);
    const r = await gateway.recall({
      query: 'favoriler kuralı',
      privacyMode: 'company_allowed',
      audience: 'agent',
    });
    expect(r.status).toBe('unavailable');
    down = false;
    const ok = await gateway.recall({
      query: 'favoriler kuralı',
      privacyMode: 'company_allowed',
      audience: 'agent',
    });
    expect(ok.status).toBe('ok');
  });

  it('one bank failing while the others find nothing is partial, not empty', async () => {
    const hs = fakeHindsight();
    const { gateway } = await gatewayApp(hs);
    hs.fail('recall', 'network', 1, JIRA);
    const r = await gateway.recall({
      query: 'ilanı favoriye',
      privacyMode: 'company_and_code_derived',
      audience: 'agent',
    });
    expect(r.facts).toEqual([]);
    expect(r.banks.find((b) => b.bank === JIRA)!.status).toBe('failed');
    expect(r.status).toBe('partial');
  });
});

/* ------------------------------------------- context block and usage log */

function syntheticResult(docCount: number, factText: string, factCount: number): RecallResult {
  const documents: CitedDoc[] = Array.from({ length: docCount }, (_, i) => ({
    documentId: `jira/s0a1b2c3d/${20000 + i}`,
    bank: JIRA,
    sourceId: null,
    sourceType: 'jira',
    docKind: 'document',
    title: `Favori kaydı ${i + 1}`,
    sourceUrl: null,
    version: null,
    updatedAt: null,
    area: null,
    project: null,
    domain: null,
    contentPolicy: 'external_model_allowed',
    verification: 'source',
    codeDerived: false,
    known: false,
    label: `K${i + 1}`,
    n: i + 1,
    section: null,
  }));
  const facts: KnowledgeFact[] = Array.from({ length: factCount }, (_, i) => ({
    id: `f-${i}`,
    text: factText,
    type: 'observation',
    verification: 'derived',
    // Every fact cites its share of the documents (an observation blends several).
    refs: documents.filter((_, d) => d % factCount === i).map((d) => d.label),
    score: 0.9,
  }));
  return {
    queryId: randomUUID(),
    status: 'ok',
    facts,
    documents,
    banks: [],
    filtered: {},
    cached: false,
    durationMs: 1,
    applied: {
      user: 'local',
      audience: 'agent',
      agentId: 'qa-orchestrator',
      projects: [],
      areas: [],
      sourceIds: [],
      banks: [JIRA],
      privacyMode: 'company_allowed',
    },
    budgetLeft: 7,
  };
}

const privacy = {
  mode: 'company_allowed' as const,
  source: 'default' as const,
  skills: [],
  codeDerivedActive: false,
};

describe('QA: context block and usage log', () => {
  it('the K-226 rules survive the context block cap', async () => {
    const hs = fakeHindsight();
    const { flow } = await gatewayApp(hs);
    const result = syntheticResult(12, 'Favoriler gözlemi. '.repeat(78), 12);
    const runId = randomUUID();
    const ctx = { conversationId: null, agentRunId: runId, rootRunId: runId, agentId: 'qa' };
    const blocks = flow.blocks(result, ctx, privacy, 'context');
    const contributors = new ContextContributors({ budget: 100_000 });
    contributors.register({ id: 'company-knowledge', contribute: async () => blocks });
    const assembled = await contributors.assemble(
      {
        runId,
        agentId: 'qa',
        conversationId: null,
        taskType: 'general',
        task: 'x',
        depth: 0,
        providerKind: 'claude-local',
        externalModel: true,
      },
      new AbortController().signal,
    );
    const section = contextSection(assembled.blocks);
    expect(section).toContain('kesildi');
    expect(section).toContain('Şirket bilgisi kuralları:');
    expect(section).toContain('iş kuralı DEĞİLDİR');
  });

  it('every document cited in the context is logged, not only the first 20', async () => {
    const hs = fakeHindsight();
    const { flow, gateway } = await gatewayApp(hs);
    const result = syntheticResult(26, 'Favoriler gözlemi.', 2);
    const runId = randomUUID();
    const ctx = { conversationId: null, agentRunId: runId, rootRunId: runId, agentId: 'qa' };
    const [block] = flow.blocks(result, ctx, privacy, 'context');
    expect(block!.text).toContain('[K26]');
    expect(block!.sources.length).toBeLessThanOrEqual(20);
    const logged = gateway.store.usage({ agentRunId: runId }).map((u) => u.label);
    expect(new Set(logged).size).toBe(26);
  });
});
