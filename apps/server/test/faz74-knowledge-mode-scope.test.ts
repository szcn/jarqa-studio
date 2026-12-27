/**
 * FAZ 7.4 fixes #337 and #339 (K-235, K-236): one skill set decides a run's knowledge privacy
 * mode for the context step and the knowledge tools alike; a delegated run is never more
 * permissive than the run that delegated it; with knowledge off `plan.submit` drops the agent's
 * knowledge refs. In-process fake Hindsight, scripted provider, synthetic documents only.
 */
import { describe, expect, it } from 'vitest';
import { ConversationWorkspace, TestPlan } from '@studio/contracts';
import type { KnowledgePrivacyMode } from '@studio/contracts';
import type { z } from 'zod';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import { SKILL_TEXT_BUDGET } from '../src/agents/prompt.ts';
import {
  agentChat,
  agentMd,
  agentOf,
  ALL_WORKING_TOOLS,
  byAgent,
  FIXTURE_SKILLS,
  resultsOf,
  runOf,
} from './agent-helpers.ts';
import type { AgentChat } from './agent-helpers.ts';
import { createDone, sendDone } from './chat-helpers.ts';
import type { AgentStep } from './fake-provider.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';
import { skillMd } from './skill-fixtures.ts';

const JIRA = 'ext-jira-company';
const J1 = 'jira/s0a1b2c3d/10001';
const TASK = 'Favoriler kuralını test et ve servis davranışını kontrol et.';
const CHILD_TASK = 'Favoriler servisinin ekleme kuralını API üzerinden sına.';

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
  return hs;
}

/** Two skills that together exceed the prompt's skill budget: the second is dropped. */
const bigSkill = (name: string) =>
  skillMd(name, {
    title: name,
    body: `${name} gövdesi.\n${'Bu satır skill metnini büyütmek için yazıldı.\n'.repeat(Math.ceil((SKILL_TEXT_BUDGET * 0.6) / 46))}`,
  });

const SKILLS = {
  ...FIXTURE_SKILLS,
  'big-first': bigSkill('big-first'),
  'big-second': bigSkill('big-second'),
};

const AGENTS = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: [...ALL_WORKING_TOOLS, 'knowledge.recall', 'knowledge.source'],
    skills: ['form-validation'],
    capabilities: ['orchestration', 'task_understanding'],
    tasks: ['general'],
  }),
  'api-test-expert': agentMd('api-test-expert', {
    title: 'API Test Expert',
    tools: ['knowledge.recall', 'knowledge.source'],
    skills: ['api-contract'],
    capabilities: ['api_testing', 'test_design'],
    tasks: ['api_test'],
  }),
  'big-reader': agentMd('big-reader', {
    title: 'Big Reader',
    tools: ['knowledge.recall'],
    skills: ['big-first', 'big-second'],
    capabilities: ['test_design'],
    tasks: ['general'],
  }),
  'ui-test-expert': agentMd('ui-test-expert', {
    title: 'UI Test Expert',
    tools: ['skill.list', 'skill.read'],
    skills: ['form-validation'],
    capabilities: ['ui_testing', 'test_design'],
    tasks: ['ui_test'],
  }),
};

async function setup(knowledge = true): Promise<AgentChat & { hs: FakeHindsight }> {
  const hs = fakeHindsight();
  const built = await agentChat({
    agents: AGENTS,
    skills: SKILLS,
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
              gateway: { ...DEFAULT_KNOWLEDGE_GATEWAY, attachedBanks: ['ext-*'] },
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

type Mode = KnowledgePrivacyMode;

/** The mode named in a run's context block and in its `knowledge.recall` result. */
const modeIn = (text: string): string | undefined => /Gizlilik kipi: ([a-z_]+)/.exec(text)?.[1];

describe('#337 a delegated run is never more permissive than its parent (K-235)', () => {
  it('gateway: the strictest of the run’s own mode and every mode above it', async () => {
    const { app } = await setup();
    const gateway = app.studio.knowledge!.gateway;
    const at = new Date().toISOString();
    gateway.store.setSkillMode('s-local', 'full_local', at);
    gateway.store.setSkillMode('s-company', 'company_allowed', at);
    gateway.store.setSkillMode('s-code', 'company_and_code_derived', at);
    const cases: Array<[string[], string[][], Mode]> = [
      // own stricter than the parent: own holds
      [['s-local'], [['s-company']], 'full_local'],
      // parent stricter than own: the parent's caps the child
      [['s-code'], [['s-local']], 'full_local'],
      [['s-code'], [['s-company']], 'company_allowed'],
      // both strict: the stricter wins
      [['s-company'], [['s-local']], 'full_local'],
      [['s-local'], [['s-local']], 'full_local'],
      // a grandparent counts as well
      [['s-code'], [['s-code'], ['s-company']], 'company_allowed'],
      // a parent without a skill mode runs on the default (company_and_code_derived): no cap
      [['s-company'], [[]], 'company_allowed'],
    ];
    for (const [own, inherited, mode] of cases)
      expect(
        gateway.effective(null, own, inherited).privacy.mode,
        JSON.stringify([own, inherited]),
      ).toBe(mode);

    // A stricter default holds for a parent without skills: the child's looser skill cannot undo it.
    await app.inject({
      method: 'PUT',
      url: '/api/knowledge/settings',
      payload: { privacyMode: 'company_allowed' },
    });
    expect(gateway.effective(null, ['s-code'], [[]]).privacy).toMatchObject({
      mode: 'company_allowed',
      source: 'default',
      codeDerivedActive: false,
    });
    // The parent's skills are named as the source of the mode they impose.
    expect(gateway.effective(null, ['s-code'], [['s-local']]).privacy).toEqual({
      mode: 'full_local',
      source: 'skill',
      skills: ['s-local'],
      codeDerivedActive: false,
    });
  });

  it('end to end: a parent’s full_local skill reaches the sub-agent’s context step and tools; Hindsight is not asked for it', async () => {
    const built = await setup();
    const { app, provider, hs } = built;
    const gateway = app.studio.knowledge!.gateway;
    const at = new Date().toISOString();
    gateway.store.setSkillMode('form-validation', 'full_local', at);
    // The sub-agent's own skill alone would allow code-derived knowledge.
    gateway.store.setSkillMode('api-contract', 'company_and_code_derived', at);
    const steps: Record<string, AgentStep[]> = {
      'qa-orchestrator': [
        {
          tool: 'agent.run',
          args: { agentId: 'api-test-expert', task: CHILD_TASK, taskType: 'api_test' },
        },
        { text: 'bitti' },
      ],
      'api-test-expert': [
        { tool: 'knowledge.recall', args: { query: 'favoriler kuralı' } },
        { text: 'uzman bitti' },
      ],
    };
    provider.script = byAgent(provider, steps);
    const recallsBefore = hs.recalls().length;
    const result = await createDone(app, TASK);
    expect(resultsOf(provider, 'agent.run')[0]!.isError).toBeUndefined();

    const child = provider.calls.find((call) => agentOf(call) === 'api-test-expert')!;
    expect(modeIn(child.profile!.systemPrompt)).toBe('full_local');
    expect(child.profile!.systemPrompt).not.toContain('500 ilan');
    const [recall] = resultsOf(provider, 'knowledge.recall');
    expect(recall!.text).toContain('denied');
    expect(recall!.text).not.toContain('500 ilan');
    // full_local: neither the parent's nor the child's step asked Hindsight anything.
    expect(hs.recalls().length).toBe(recallsBefore);

    // Nothing entered either model's context.
    expect(gateway.store.usage({ conversationId: result.conversation.id })).toEqual([]);
  });

  it('end to end: both strict — the parent’s company_allowed and the child’s full_local give full_local; a looser child is capped', async () => {
    const built = await setup();
    const { app, provider } = built;
    const gateway = app.studio.knowledge!.gateway;
    const at = new Date().toISOString();
    const run = async (parent: Mode, own: Mode): Promise<string | undefined> => {
      gateway.store.setSkillMode('form-validation', parent, at);
      gateway.store.setSkillMode('api-contract', own, at);
      provider.calls.length = 0;
      provider.script = byAgent(provider, {
        'qa-orchestrator': [
          {
            tool: 'agent.run',
            args: { agentId: 'api-test-expert', task: CHILD_TASK, taskType: 'api_test' },
          },
          { text: 'bitti' },
        ],
        'api-test-expert': [
          { tool: 'knowledge.recall', args: { query: 'favoriler kuralı' } },
          { text: 'uzman bitti' },
        ],
      });
      await createDone(app, TASK);
      const child = provider.calls.find((call) => agentOf(call) === 'api-test-expert')!;
      const fromContext = modeIn(child.profile!.systemPrompt);
      // The fake's only bank is external: under any mode but full_local the recall answers.
      const toolText = resultsOf(provider, 'knowledge.recall').at(-1)!.text;
      const fromTool = toolText.includes('Bilgi durumu: denied') ? 'full_local' : modeIn(toolText);
      // The context step and the tool agree.
      expect(fromTool).toBe(fromContext);
      return fromContext;
    };
    expect(await run('company_allowed', 'full_local')).toBe('full_local');
    expect(await run('full_local', 'company_allowed')).toBe('full_local');
    expect(await run('company_allowed', 'company_and_code_derived')).toBe('company_allowed');
    // Without a stricter parent the child keeps its own mode.
    expect(await run('company_and_code_derived', 'company_allowed')).toBe('company_allowed');
  });
});

describe('#337 the context step and the tools use one skill set (K-235)', () => {
  it('a full_local skill the prompt budget drops still decides the mode, for the context step and the tool alike', async () => {
    const built = await setup();
    const { app, provider } = built;
    const gateway = app.studio.knowledge!.gateway;
    gateway.store.setSkillMode('big-second', 'full_local', new Date().toISOString());
    provider.script = byAgent(provider, {
      'big-reader': [
        { tool: 'knowledge.recall', args: { query: 'favoriler kuralı' } },
        { text: 'tamam' },
      ],
    });
    const result = await createDone(app, TASK, { agentId: 'big-reader' });
    const run = runOf(app, result.assistantMessage.agentRunId!);
    // The second skill did not fit in the prompt...
    expect(run.skills.map((s) => s.name)).toEqual(['big-first']);
    expect(run.skippedSkills).toEqual([{ name: 'big-second', reason: 'too_large' }]);
    // ...yet its mode holds in both places.
    const call = provider.calls.find((c) => agentOf(c) === 'big-reader')!;
    expect(modeIn(call.profile!.systemPrompt)).toBe('full_local');
    const [recall] = resultsOf(provider, 'knowledge.recall');
    expect(recall!.text).toContain('denied');
    expect(recall!.text).not.toContain('500 ilan');
  });
});

/* ------------------------------------------------------------------ #339 */

type PlanInput = z.input<typeof TestPlan>;

describe('#339 plan.submit with knowledge off (K-236)', () => {
  it('drops the agent’s knowledge refs, writes basis none and no sources, and saves the plan', async () => {
    const built = await setup(false);
    const { app, provider } = built;
    const first = await createDone(app, 'merhaba');
    const id = first.conversation.id;
    const plan: PlanInput = {
      taskUnderstanding: 'Favoriler kuralı sınanacak.',
      requirements: [{ id: 'R1', text: 'Sınır 500', testable: true, ambiguity: null }],
      scope: { inScope: ['Favoriler'], outOfScope: [] },
      assumptions: [],
      requiredInformation: [],
      selectedAgents: ['ui-test-expert'],
      selectedSkills: ['form-validation'],
      scenarios: [
        {
          id: 'S1',
          title: 'Senaryo S1',
          type: 'positive',
          priority: 'high',
          covers: ['R1'],
          preconditions: [],
          steps: ['Adım'],
          expectedResult: 'Sonuç',
          state: 'designed',
          stateReason: null,
          knowledgeRefs: ['K1', 'K7'],
          knowledgeBasis: 'source',
        },
      ],
      preconditions: [],
      dependencies: [],
      verificationStrategy: 'Elle doğrulama',
      evidenceRequirements: [],
      risks: [],
      knowledgeSources: [
        {
          label: 'K1',
          documentId: J1,
          bank: JIRA,
          title: 'Uydurma',
          sourceType: 'jira',
          docKind: 'document',
          verification: 'source',
          codeDerived: false,
        },
      ],
    };
    provider.script = byAgent(provider, {
      'qa-orchestrator': [{ tool: 'plan.submit', args: { plan } }, { text: 'plan hazır' }],
    });
    await sendDone(app, id, 'planı yaz');
    const [submitted] = resultsOf(provider, 'plan.submit');
    expect(submitted!.isError, submitted!.text).toBeUndefined();

    const ws = ConversationWorkspace.parse(
      (await app.inject({ method: 'GET', url: `/api/conversations/${id}/workspace` })).json(),
    );
    const stored = TestPlan.parse(JSON.parse(ws.drafts.find((d) => d.kind === 'plan')!.content));
    expect(stored.scenarios[0]!.knowledgeRefs).toBeUndefined();
    expect(stored.scenarios[0]!.knowledgeBasis).toBe('none');
    expect(stored.knowledgeSources ?? []).toEqual([]);
  });
});
