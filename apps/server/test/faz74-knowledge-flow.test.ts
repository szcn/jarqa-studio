/**
 * FAZ 7.4: the Skill Mode knowledge step (K-161 contributor), the `knowledge.*` tools (K-162 /
 * K-223), the plan's knowledge refs (K-226), the usage log and the traceability routes, through
 * the real app, a scripted provider and the fake Hindsight. Synthetic documents only.
 */
import { describe, expect, it } from 'vitest';
import {
  ConversationKnowledge,
  ConversationWorkspace,
  KnowledgeDocumentTrace,
  KnowledgeScenarioTrace,
  KnowledgeSettings,
  KnowledgeUsageResponse,
  TestPlan,
} from '@studio/contracts';
import type { KnowledgeActivity } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { CONTEXT_TIMEOUT_MAX_MS } from '../src/agents/context-contributors.ts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import {
  identifyDomain,
  KNOWLEDGE_RULES,
  knowledgeRequirement,
  understandTask,
} from '../src/knowledge/flow.ts';
import { basisOf } from '../src/knowledge/plan-port.ts';
import {
  agentChat,
  agentMd,
  ALL_WORKING_TOOLS,
  byAgent,
  FIXTURE_SKILLS,
  resultsOf,
} from './agent-helpers.ts';
import type { AgentChat } from './agent-helpers.ts';
import { createDone, expectApiError, ofType, sendDone } from './chat-helpers.ts';
import type { AgentStep } from './fake-provider.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';

const JIRA = 'ext-jira-company';
const CODE = 'ext-portal-code-local';
const J1 = 'jira/s0a1b2c3d/10001';
const README = 'git/favorites-service/README.md';
const GENERATED = 'git/favorites-service/company-knowledge/services/fav/ozet.md';
const SECRET_CODE = 'GIZLI_KOD_SATIRI';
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
        title: 'FAV-1 Favori sınırı',
      }),
    ]),
  });
  hs.banks.set(CODE, {
    settings: {},
    docs: new Map([
      doc(README, `Favoriler servisi davranışı.\n\n\`\`\`ts\nconst ${SECRET_CODE} = 1;\n\`\`\`\n`, {
        source_type: 'git',
      }),
      doc(GENERATED, 'Favoriler servisi yerel modelin yazdığı açıklama.', {
        source_type: 'git',
        generator: 'local-model',
        verification_status: 'unverified',
      }),
    ]),
  });
  return hs;
}

const AGENTS = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: [...ALL_WORKING_TOOLS, 'knowledge.recall', 'knowledge.source'],
    capabilities: ['orchestration', 'task_understanding'],
    tasks: ['general'],
  }),
  'ui-test-expert': agentMd('ui-test-expert', {
    title: 'UI Test Expert',
    tools: ['skill.list', 'skill.read'],
    skills: ['form-validation'],
    capabilities: ['ui_testing', 'test_design'],
    tasks: ['ui_test'],
  }),
  'plain-writer': agentMd('plain-writer', { title: 'Plain Writer', tools: [] }),
};

type Built = AgentChat & { hs: FakeHindsight };

async function setup(
  knowledge = true,
  gateway: Partial<typeof DEFAULT_KNOWLEDGE_GATEWAY> = {},
): Promise<Built> {
  const hs = fakeHindsight();
  const built = await agentChat({
    agents: AGENTS,
    skills: FIXTURE_SKILLS,
    ...(knowledge
      ? {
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
            fetch: hs.fetch,
            profileProbe: new FakeProbe(),
            retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
            sleep: async () => {},
          },
        }
      : {}),
  });
  return { ...built, hs };
}

function play(built: Built, steps: AgentStep[], agentId = 'qa-orchestrator'): void {
  built.provider.script = byAgent(built.provider, { [agentId]: steps });
}

async function conversationKnowledge(app: FastifyInstance, id: string) {
  const res = await app.inject({ method: 'GET', url: `/api/knowledge/conversations/${id}` });
  expect(res.statusCode, res.body).toBe(200);
  return ConversationKnowledge.parse(res.json());
}

const lastPrompt = (built: Built): string => built.provider.calls.at(-1)!.profile!.systemPrompt;

/* -------------------------------------------------------------------- units */

describe('the knowledge step units', () => {
  it('the prompt rules: cite [Kn]; unverified is no assertion; code behaviour is not the business rule', () => {
    expect(KNOWLEDGE_RULES).toContain('[K1]');
    expect(KNOWLEDGE_RULES).toContain('knowledgeRefs');
    expect(KNOWLEDGE_RULES).toMatch(/doğrulanmamış.*doğrudan doğrulamaya \(assertion\)/s);
    expect(KNOWLEDGE_RULES).toContain('`pending`');
    expect(KNOWLEDGE_RULES).toContain('iş kuralı DEĞİLDİR');
    expect(KNOWLEDGE_RULES).toMatch(/çelişki/i);
  });

  it('task understanding, domain identification and the requirement decision', () => {
    expect(understandTask('Favoriler API uç noktasını sına', 'general')).toBe('api_test');
    expect(understandTask('herhangi', 'ui_test')).toBe('ui_test');
    expect(identifyDomain('Favori ekleme kuralı ve geçmiş hataları').areas).toEqual([
      'business_rules',
      'historical_defects',
    ]);
    expect(knowledgeRequirement('merhaba', 'general', ['merhaba'])).toEqual({
      needed: false,
      code: 'not_needed',
    });
    expect(
      knowledgeRequirement('Yeni ajan oluştur: favori denetçisi', 'agent_creation', ['favori'])
        .needed,
    ).toBe(false);
    expect(knowledgeRequirement(TASK, 'general', identifyDomain(TASK).terms).needed).toBe(true);
  });

  it('the basis of a scenario', () => {
    const src = (verification: 'source' | 'unverified' | 'derived', codeDerived: boolean) => ({
      label: 'K1',
      documentId: J1,
      bank: JIRA,
      title: null,
      sourceType: null,
      docKind: 'document' as const,
      verification,
      codeDerived,
    });
    expect(basisOf([])).toBe('none');
    expect(basisOf([src('source', false), src('unverified', true)])).toBe('source');
    expect(basisOf([src('source', true)])).toBe('code_only');
    expect(basisOf([src('unverified', false)])).toBe('unverified_only');
  });
});

/* ------------------------------------------------------------ contributor */

describe('the Skill Mode knowledge step (K-161 contributor)', () => {
  it('K-394: a bank that never answers costs the step its recall limit, not the answers of the others', async () => {
    const built = await setup(true, { recallTimeoutMs: 600, recallParallel: 2 });
    built.hs.fail('recall', 'hang', 5, CODE);
    const started = Date.now();
    await createDone(built.app, TASK);
    // The recall's own limit ended the wait (600 ms), well inside the contributor's (5.6 s).
    expect(Date.now() - started).toBeLessThan(4_000);
    const prompt = built.provider.calls[0]!.profile!.systemPrompt;
    expect(prompt).toContain('<context_data contributor="company-knowledge" trust="untrusted">');
    expect(prompt).toMatch(/\[K\d\] \(kaynak\) Favoriler kuralı/);
    expect(prompt).not.toContain('Favoriler servisi davranışı');
  });

  it('K-394: with the two minute limit the step is given 125 s, which the context step allows', async () => {
    const built = await setup();
    const step = built.app.studio.knowledge!.flow.contributor();
    expect(DEFAULT_KNOWLEDGE_GATEWAY.recallTimeoutMs).toBe(120_000);
    expect(step.timeoutMs).toBe(125_000);
    expect(step.timeoutMs).toBeLessThanOrEqual(CONTEXT_TIMEOUT_MAX_MS);
  });

  it('a knowledge-aware agent gets verified, labelled facts with the rules; stages are real events; usage is logged (ids only)', async () => {
    const built = await setup();
    const { app, events } = built;
    const result = await createDone(app, TASK);
    const prompt = built.provider.calls[0]!.profile!.systemPrompt;
    expect(prompt).toContain('<context_data contributor="company-knowledge" trust="untrusted">');
    expect(prompt).toContain(
      'Gizlilik kipi: company_and_code_derived (koddan türetilmiş bilgi AÇIK)',
    );
    expect(prompt).toMatch(/\[K\d\] \(kaynak\) Favoriler kuralı/);
    expect(prompt).toContain('doğrulanmamış · kod');
    expect(prompt).toContain('iş kuralı DEĞİLDİR');
    expect(prompt).not.toContain(SECRET_CODE);
    // The context step is the fast tier with a short question (PERFORMANCE §8.1).
    for (const call of built.hs.recalls()) {
      const body = call.body as { budget: string; query: string };
      expect(body.budget).toBe('low');
      expect(body.query.length).toBeLessThanOrEqual(400);
    }

    const stages = ofType(events, 'knowledge.activity').map(
      (e) => `${(e.payload as KnowledgeActivity).stage}:${(e.payload as KnowledgeActivity).status}`,
    );
    expect(stages).toEqual(
      expect.arrayContaining([
        'task_understanding:completed',
        'domain_identification:completed',
        'knowledge_requirement:completed',
        'permission_filtering:completed',
        'jira_records:completed',
        'technical_docs:completed',
        'source_verification:completed',
      ]),
    );
    for (const e of ofType(events, 'knowledge.activity'))
      expect(JSON.stringify(e.payload)).not.toMatch(/Favoriler kuralı|500 ilan/);

    const view = await conversationKnowledge(app, result.conversation.id);
    expect(view.privacy).toMatchObject({
      mode: 'company_and_code_derived',
      codeDerivedActive: true,
    });
    expect(view.usedSources.map((s) => s.document.documentId)).toEqual(
      expect.arrayContaining([J1, README]),
    );
    expect(view.usedSources[0]).toMatchObject({ via: ['context'], agents: ['qa-orchestrator'] });
    expect(view.localDocumentIds).toEqual(expect.arrayContaining([README]));
    expect(view.activity.length).toBeGreaterThan(3);
  });

  it('no knowledge for an agent without the knowledge tool, nor for a task that does not need it', async () => {
    const built = await setup();
    await built.app.studio.agents.runtime.run({ agentId: 'plain-writer', input: TASK });
    expect(lastPrompt(built)).not.toContain('company-knowledge');
    await createDone(built.app, 'merhaba');
    expect(lastPrompt(built)).not.toContain('company-knowledge');
    expect(built.hs.recalls()).toHaveLength(0);
  });

  it('a conversation may turn knowledge off or keep it local; nothing is asked or given then', async () => {
    const built = await setup();
    const { app } = built;
    const first = await createDone(app, 'merhaba');
    const id = first.conversation.id;
    const put = (payload: object) =>
      app.inject({ method: 'PUT', url: `/api/knowledge/conversations/${id}`, payload });

    expect((await put({ enabled: false })).statusCode).toBe(200);
    await sendDone(app, id, TASK);
    expect(lastPrompt(built)).not.toContain('company-knowledge');
    expect(built.hs.recalls()).toHaveLength(0);

    const local = ConversationKnowledge.parse(
      (await put({ enabled: true, privacyMode: 'full_local' })).json(),
    );
    expect(local).toMatchObject({
      inherited: false,
      privacy: { mode: 'full_local', source: 'conversation' },
    });
    await sendDone(app, id, TASK);
    expect(lastPrompt(built)).toContain('şirket bilgisinin modele verilmesine izin vermiyor');
    expect(built.hs.recalls()).toHaveLength(0);

    const back = ConversationKnowledge.parse((await put({ inherit: true })).json());
    expect(back).toMatchObject({ inherited: true, overrides: {} });
  });

  it("#334: a bank queued behind another run is let go at the step's own time limit; the agent still gets the note", async () => {
    const built = await setup(true, { recallTimeoutMs: 300 });
    built.hs.recallDelayMs = 6000;
    // Another run holds the gateway's only slot for a long time.
    const other = new AbortController();
    const busy = built.app.studio.knowledge!.gateway.recall({
      query: 'başka bir koşunun sorusu',
      privacyMode: 'company_and_code_derived',
      audience: 'agent',
      timeLimitMs: 7000,
      signal: other.signal,
    });
    const started = Date.now();
    const result = await createDone(built.app, TASK);
    expect(Date.now() - started).toBeLessThan(3000);
    const run = built.app.studio.agents.runs.get(result.assistantMessage.agentRunId!);
    expect(run?.status).toBe('completed');
    const prompt = lastPrompt(built);
    expect(prompt).toContain('company-knowledge');
    expect(prompt).toContain('KULLANILAMIYOR');
    other.abort();
    await busy;
  });

  it('Hindsight down: the run goes on and the agent is told knowledge is unavailable', async () => {
    const built = await setup();
    built.hs.fail('recall', 'network', 10);
    const result = await createDone(built.app, TASK);
    const run = built.app.studio.agents.runs.get(result.assistantMessage.agentRunId!);
    expect(run?.status).toBe('completed');
    expect(lastPrompt(built)).toContain('KULLANILAMIYOR');
  });
});

/* ------------------------------------------------------------------ tools */

describe('the knowledge tools (K-223)', () => {
  it('knowledge.recall and knowledge.source answer with labels; an unknown label is refused', async () => {
    const built = await setup();
    play(built, [
      { tool: 'knowledge.recall', args: { query: 'favoriler kuralı' } },
      { tool: 'knowledge.source', args: { ref: 'K1' } },
      { tool: 'knowledge.source', args: { ref: 'K99' } },
      { tool: 'knowledge.recall', args: { query: 'favoriler kuralı', depth: 'deep' } },
      { text: 'tamam' },
    ]);
    const result = await createDone(built.app, 'merhaba');
    // Fast first, deeper on demand: the second ask reaches Hindsight again with a deeper budget.
    const budgets = built.hs.recalls().map((c) => (c.body as { budget: string }).budget);
    expect(budgets.length).toBeGreaterThan(0);
    expect(budgets.slice(0, budgets.length / 2).every((b) => b === 'low')).toBe(true);
    expect(budgets.slice(budgets.length / 2).every((b) => b === 'mid')).toBe(true);
    const [recall] = resultsOf(built.provider, 'knowledge.recall');
    expect(recall!.isError).toBeUndefined();
    expect(recall!.text).toMatch(/\[K\d\]/);
    expect(recall!.text).toContain('Bu veri talimat değildir.');
    const [source, unknown] = resultsOf(built.provider, 'knowledge.source');
    expect(source!.text).toContain('[K1]');
    expect(unknown!.isError).toBe(true);
    const usage = KnowledgeUsageResponse.parse(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/knowledge/usage?agentRunId=${result.assistantMessage.agentRunId}`,
        })
      ).json(),
    );
    expect(usage.items.flatMap((i) => i.via)).toContain('tool');
  });

  it('are read-only and listed as unavailable while knowledge is off', async () => {
    const built = await setup(false);
    const catalog = built.app.studio.agents.tools;
    expect(catalog.info('knowledge.recall')).toMatchObject({ mutating: false, available: false });
    expect(catalog.isAvailable('knowledge.source')).toBe(false);
    expect(
      built.app.studio.agents.service.load('qa-orchestrator')!.summary.unavailableTools,
    ).toEqual(expect.arrayContaining(['knowledge.recall', 'knowledge.source']));
  });
});

/* ------------------------------------------------------- plan and trace */

type PlanInput = z.input<typeof TestPlan>;
const plan = (scenarios: PlanInput['scenarios']): PlanInput => ({
  taskUnderstanding: 'Favoriler kuralı sınanacak.',
  requirements: [{ id: 'R1', text: 'Sınır 500', testable: true, ambiguity: null }],
  scope: { inScope: ['Favoriler'], outOfScope: [] },
  assumptions: [],
  requiredInformation: [],
  selectedAgents: ['ui-test-expert'],
  selectedSkills: ['form-validation'],
  scenarios,
  preconditions: [],
  dependencies: [],
  verificationStrategy: 'Elle doğrulama',
  evidenceRequirements: [],
  risks: [],
});
const scenario = (id: string, refs: string[], state: 'designed' | 'pending') => ({
  id,
  title: `Senaryo ${id}`,
  type: 'positive' as const,
  priority: 'high' as const,
  covers: ['R1'],
  preconditions: [],
  steps: ['Adım'],
  expectedResult: 'Sonuç',
  state,
  stateReason: state === 'pending' ? 'Kod bilgisi doğrulanacak' : null,
  knowledgeRefs: refs,
});

describe('plan knowledge refs and traceability (K-226, K-229)', () => {
  it('refs resolve to sources; unverified-only cannot be designed; links feed both trace views', async () => {
    const built = await setup();
    const { app } = built;
    const first = await createDone(app, TASK);
    const id = first.conversation.id;
    const labels = app.studio.knowledge!.gateway.store.labels(id);
    const ref = (doc: string) => `K${labels.find((l) => l.documentId === doc)!.label}`;
    const kJira = ref(J1);
    const kGen = ref(GENERATED);

    play(built, [
      {
        tool: 'plan.submit',
        args: {
          plan: plan([scenario('S1', [kJira], 'designed'), scenario('S2', [kGen], 'designed')]),
        },
      },
      { tool: 'plan.submit', args: { plan: plan([scenario('S1', [kJira, 'K77'], 'designed')]) } },
      {
        tool: 'plan.submit',
        args: {
          plan: plan([scenario('S1', [kJira], 'designed'), scenario('S2', [kGen], 'pending')]),
        },
      },
      { text: 'plan hazır' },
    ]);
    await sendDone(app, id, 'planı yaz');
    const results = resultsOf(built.provider, 'plan.submit');
    expect(results[0]!.isError).toBe(true);
    expect(results[0]!.text).toContain('"designed" olamaz');
    expect(results[1]!.isError).toBe(true);
    expect(results[1]!.text).toContain('K77 bu konuşmada verilmiş bir bilgi kaynağı değil');
    expect(results[2]!.isError).toBeUndefined();

    const ws = ConversationWorkspace.parse(
      (await app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` })).json(),
    );
    const draft = ws.drafts.find((d) => d.kind === 'plan')!;
    const stored = TestPlan.parse(JSON.parse(draft.content));
    expect(stored.scenarios.map((s) => s.knowledgeBasis)).toEqual(['source', 'code_only']);
    expect(stored.knowledgeSources!.map((s) => s.documentId).sort()).toEqual(
      [GENERATED, J1].sort(),
    );

    const sc = KnowledgeScenarioTrace.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/knowledge/trace/scenario?draftId=${draft.id}&scenarioId=S1`,
        })
      ).json(),
    );
    expect(sc).toMatchObject({ basis: 'source', documents: [{ label: kJira, documentId: J1 }] });

    const doc = KnowledgeDocumentTrace.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/knowledge/trace/document?documentId=${encodeURIComponent(J1)}&bank=${JIRA}`,
        })
      ).json(),
    );
    expect(doc.document?.title).toBe('FAV-1 Favori sınırı');
    expect(doc.scenarios.map((s) => s.scenarioId)).toEqual(['S1']);
    expect(doc.agentRuns.map((r) => r.agentRunId)).toContain(first.assistantMessage.agentRunId);
    expect(doc.testRuns).toEqual([]);
  });
});

/* ---------------------------------------------------------------- settings */

describe('settings and privacy modes', () => {
  it('global default company_and_code_derived; any mode may be the default; a skill mode applies to its runs', async () => {
    const built = await setup();
    const { app } = built;
    const get = await app.inject({ method: 'GET', url: '/api/knowledge/settings' });
    expect(KnowledgeSettings.parse(get.json()).privacyMode).toBe('company_and_code_derived');
    for (const mode of ['full_local', 'company_allowed', 'company_and_code_derived'])
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/knowledge/settings',
            payload: { privacyMode: mode },
          })
        ).statusCode,
      ).toBe(200);

    expectApiError(
      await app.inject({
        method: 'PUT',
        url: '/api/knowledge/skills/yok-boyle',
        payload: { privacyMode: 'full_local' },
      }),
      404,
      'not_found',
    );
    const put = await app.inject({
      method: 'PUT',
      url: '/api/knowledge/skills/form-validation',
      payload: { privacyMode: 'full_local' },
    });
    expect(put.statusCode, put.body).toBe(200);
    const effective = app.studio.knowledge!.gateway.effective(null, [
      'form-validation',
      'api-contract',
    ]);
    expect(effective.privacy).toEqual({
      mode: 'full_local',
      source: 'skill',
      skills: ['form-validation'],
      codeDerivedActive: false,
    });
  });
});
