/**
 * FAZ 8 §9 (K-255): knowledge source roles and their order, the record status, the knowledge
 * uncertainties of a plan, the task graph's one-time knowledge briefing and its distribution to
 * the tasks, privacy narrowing (strictest wins, sub-runs inherit). The real app and gateway over
 * the fake Hindsight; synthetic documents only.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KNOWLEDGE_SOURCE_ROLE_PRIORITY, TestPlan } from '@studio/contracts';
import type { KnowledgeSourceRole } from '@studio/contracts';
import type { z } from 'zod';
import type { ContextRequest } from '../src/agents/context-contributors.ts';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import { briefingNeeds, knowledgeForTask, sourceUncertainties } from '../src/knowledge/briefing.ts';
import type { BriefingGraph } from '../src/knowledge/briefing.ts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { knowledgeToolModule } from '../src/knowledge/agent-tools.ts';
import { KNOWLEDGE_RULES } from '../src/knowledge/flow.ts';
import type { CitedDoc } from '../src/knowledge/gateway.ts';
import { knowledgePlanPort, planUncertainties } from '../src/knowledge/plan-port.ts';
import {
  byRolePriority,
  knowledgeRecordStatusOf,
  knowledgeRoleOf,
} from '../src/knowledge/roles.ts';
import type { KnowledgeRoleMeta } from '../src/knowledge/roles.ts';
import { agentChat, agentMd, ALL_WORKING_TOOLS, FIXTURE_SKILLS } from './agent-helpers.ts';
import { FakeBrowser, FakeHttp } from './execution-fakes.ts';
import type { AgentChat } from './agent-helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';

/* ------------------------------------------------------------- fixtures */

const JIRA = 'ext-jira-company';
const KB = 'ext-kb-company';
const CODE = 'ext-portal-code-local';
const AC = 'jira/s0a1b2c3d/20001';
const BUG = 'jira/s0a1b2c3d/20002';
const OLD = 'jira/s0a1b2c3d/20003';
const STANDARD = 'markdown/kb/qa/favori-standardi.md';
const FINDING = 'markdown/kb/bulgular/favori-bulgusu.md';
const README = 'git/favorites-service/README.md';
const OPENAPI = 'git/favorites-service/api/openapi.yaml';
const GENERATED = 'git/favorites-service/company-knowledge/services/fav/ozet.md';

const T = {
  ac: 'Favori kabul kriteri: en fazla 500 ilan favoriye eklenir.',
  bug: 'Favori hata kaydı: 501. ilan eklenince sayfa çöküyordu.',
  old: 'Favori eski kural: en fazla 100 ilan (vazgeçildi).',
  standard: 'Favori QA standardı: her sınır değeri iki yönden sınanır.',
  finding: 'Favori doğrulanmış bulgu: sınır mesajı mobilde kesiliyor.',
  readme: 'Favori servisi README: sınır sabiti servis ayarındadır.',
  openapi: 'Favori API sözleşmesi: POST /api/favorites 409 döner.',
  generated: 'Favori servisi yerel modelin yazdığı açıklama.',
};

function fakeHindsight(): FakeHindsight {
  const hs = new FakeHindsight();
  const doc = (id: string, text: string, area: string | null, metadata: Record<string, string>) =>
    [
      id,
      {
        id,
        text,
        context: null,
        metadata: { ...metadata, ...(area ? { area } : {}) },
        tags: area ? [`area:${area}`] : [],
        timestamp: null,
      },
    ] as [string, FakeDoc];
  hs.banks.set(JIRA, {
    settings: {},
    docs: new Map([
      doc(AC, T.ac, 'business_rules', {
        source_type: 'jira',
        title: 'FAV-10 Favori sınırı',
        issue_type: 'Story',
        has_acceptance_criteria: 'true',
        status_category: 'In Progress',
      }),
      doc(BUG, T.bug, 'historical_defects', {
        source_type: 'jira',
        title: 'FAV-11 Favori çökmesi',
        issue_type: 'Bug',
        status_category: 'Done',
        resolution: 'Fixed',
      }),
      doc(OLD, T.old, 'business_rules', {
        source_type: 'jira',
        title: 'FAV-3 Eski favori sınırı',
        issue_type: 'Story',
        has_acceptance_criteria: 'true',
        status_category: 'Done',
        resolution: "Won't Do",
      }),
    ]),
  });
  hs.banks.set(KB, {
    settings: {},
    docs: new Map([
      doc(STANDARD, T.standard, 'qa_standards', { source_type: 'markdown', title: 'Standart' }),
      doc(FINDING, T.finding, 'verified_findings', { source_type: 'markdown', title: 'Bulgu' }),
    ]),
  });
  hs.banks.set(CODE, {
    settings: {},
    docs: new Map([
      doc(README, T.readme, 'architecture', { source_type: 'git' }),
      doc(OPENAPI, T.openapi, 'architecture', { source_type: 'git' }),
      doc(GENERATED, T.generated, 'architecture', {
        source_type: 'git',
        generator: 'local-model',
        verification_status: 'unverified',
      }),
    ]),
  });
  return hs;
}

type Built = AgentChat & { hs: FakeHindsight };

async function setup(skillMode = false): Promise<Built> {
  const hs = fakeHindsight();
  const built = await agentChat({
    ...(skillMode
      ? {
          skillModePlaywright: () => null,
          execution: {
            browser: new FakeBrowser(),
            http: new FakeHttp(),
            probe: () => Promise.resolve(true),
          },
        }
      : {}),
    agents: {
      // K-347: an executor (it works in skill mode with the guards off).
      'ui-test-expert': agentMd('ui-test-expert', {
        title: 'UI Test Expert',
        tools: ['run.start', 'run.case', 'run.finish', 'browser.open', 'knowledge.recall'],
        capabilities: ['ui_testing'],
        tasks: ['ui_test'],
      }),
      'qa-orchestrator': agentMd('qa-orchestrator', {
        title: 'QA Orchestrator',
        tools: [...ALL_WORKING_TOOLS, 'knowledge.recall', 'knowledge.source'],
        capabilities: ['orchestration'],
        tasks: ['general'],
      }),
    },
    skills: FIXTURE_SKILLS,
    config: {
      ...(skillMode ? { guards: 'off' as const } : {}),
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
  });
  return { ...built, hs };
}

const knowledgeOf = (built: Built) => built.app.studio.knowledge!;

type Task = BriefingGraph['tasks'][number];
const task = (id: string, areas: Task['allowedContext']['knowledgeAreas'], refs: string[] = []) =>
  ({ id, allowedContext: { knowledgeAreas: areas, knowledgeRefs: refs } }) satisfies Task;

const graph = (id: string, rootAgentRunId: string | null, tasks: Task[]): BriefingGraph => ({
  id,
  conversationId: null,
  rootAgentRunId,
  goal: 'Favori ekleme sınırını test et; geçmiş hataları dikkate al.',
  tasks,
});

/** The context request of a graph task run (what the runtime gives the contributor). */
const taskRequest = (
  graphId: string,
  taskId: string,
  root: string,
  over: Partial<ContextRequest> = {},
): ContextRequest => ({
  runId: `${graphId}-${taskId}-run`,
  agentId: 'qa-orchestrator',
  conversationId: null,
  taskType: 'ui_test',
  task: 'Favori sınırını sına',
  depth: 1,
  providerKind: 'claude-local',
  externalModel: true,
  rootRunId: root,
  skills: [],
  inheritedSkills: [[]],
  tools: ['knowledge.recall'],
  graph: { graphId, taskId },
  ...over,
});

const signal = () => new AbortController().signal;

/* ------------------------------------------------------------------ units */

describe('source roles (K-255, rule based)', () => {
  const meta = (over: Partial<KnowledgeRoleMeta>): KnowledgeRoleMeta => ({
    sourceType: 'confluence',
    docKind: 'document',
    verification: 'source',
    area: null,
    codeDerived: false,
    ...over,
  });

  it('assigns the seven roles from metadata only', () => {
    const jira = (metadata: Record<string, string>, area: KnowledgeRoleMeta['area'] = null) =>
      knowledgeRoleOf(meta({ sourceType: 'jira', area, metadata }));
    expect(jira({ issue_type: 'Story', has_acceptance_criteria: 'true' }, 'business_rules')).toBe(
      'acceptance_criteria',
    );
    expect(jira({ issue_type: 'Bug', has_acceptance_criteria: 'true' })).toBe('historical_defect');
    expect(jira({ issue_type: 'Hata' })).toBe('historical_defect');
    expect(jira({ issue_type: 'Epic' }, 'domain_knowledge')).toBe('technical_doc');
    expect(knowledgeRoleOf(meta({ area: 'business_rules' }))).toBe('business_rule');
    expect(knowledgeRoleOf(meta({ area: 'qa_standards' }))).toBe('business_rule');
    expect(knowledgeRoleOf(meta({ area: 'verified_findings' }))).toBe('qa_learning');
    expect(knowledgeRoleOf(meta({ area: 'historical_defects' }))).toBe('historical_defect');
    expect(knowledgeRoleOf(meta({ metadata: { labels: 'kabul-kriterleri, favori' } }))).toBe(
      'acceptance_criteria',
    );
    expect(knowledgeRoleOf(meta({ area: 'architecture', metadata: { labels: 'openapi' } }))).toBe(
      'technical_contract',
    );
    expect(knowledgeRoleOf(meta({ area: 'architecture' }))).toBe('technical_doc');
    expect(knowledgeRoleOf(meta({ area: 'domain_knowledge' }))).toBe('technical_doc');
    expect(knowledgeRoleOf(meta({ verification: 'derived', area: 'business_rules' }))).toBe(
      'ai_suggestion',
    );
  });

  it('code knowledge is never a business rule or an acceptance criterion (K-226)', () => {
    const code = (documentId: string, over: Partial<KnowledgeRoleMeta> = {}) =>
      knowledgeRoleOf(
        meta({ sourceType: 'git', docKind: 'code_direct', codeDerived: true, documentId, ...over }),
      );
    expect(code(OPENAPI)).toBe('technical_contract');
    expect(code(README, { area: 'business_rules' })).toBe('technical_doc');
    expect(code('git/r/features/fav.feature', { area: 'qa_standards' })).toBe('technical_doc');
    expect(code('git/r/changes/FAV-10.md', { docKind: 'code_change' })).toBe('technical_doc');
    expect(
      code('git/r/x.md', {
        docKind: 'code_generated',
        verification: 'unverified',
        metadata: { has_acceptance_criteria: 'true' },
      }),
    ).toBe('ai_suggestion');
  });

  it('record status from the source metadata', () => {
    const jira = (metadata: Record<string, string>) =>
      knowledgeRecordStatusOf({ sourceType: 'jira', metadata });
    expect(jira({ status_category: 'Done', resolution: 'Fixed' })).toBe('resolved');
    expect(jira({ status_category: 'In Progress' })).toBe('open');
    expect(jira({ resolution: "Won't Fix" })).toBe('obsolete');
    expect(jira({ resolution: 'Duplicate', status_category: 'Done' })).toBe('obsolete');
    expect(jira({ status: 'Kapalı' })).toBe('resolved');
    expect(jira({})).toBeNull();
    expect(
      knowledgeRecordStatusOf({ sourceType: 'confluence', metadata: { page_status: 'archived' } }),
    ).toBe('obsolete');
    expect(knowledgeRecordStatusOf({ sourceType: 'markdown', metadata: {} })).toBeNull();
  });

  it('orders by the contract priority, stable within a role', () => {
    const shuffled: KnowledgeSourceRole[] = [
      'ai_suggestion',
      'historical_defect',
      'business_rule',
      'qa_learning',
      'technical_contract',
      'acceptance_criteria',
      'technical_doc',
    ];
    expect([...shuffled].sort(byRolePriority((r) => r))).toEqual([
      ...KNOWLEDGE_SOURCE_ROLE_PRIORITY,
    ]);
    expect(KNOWLEDGE_RULES).toContain('güncel kabul kriteri > onaylı iş kuralı');
    expect(KNOWLEDGE_RULES).toContain('Geçmiş hata kaydı bugün açık bir hata DEĞİLDİR');
    expect(KNOWLEDGE_RULES).toContain('knowledgeUncertainties');
  });
});

describe('uncertainties from real signals (K-255)', () => {
  const src = (
    label: string,
    role: KnowledgeSourceRole,
    over: {
      codeDerived?: boolean;
      verification?: 'source' | 'unverified';
      recordStatus?: 'obsolete';
    } = {},
  ) => ({
    label,
    documentId: `jira/s0a1b2c3d/${label.slice(1)}`,
    bank: JIRA,
    title: null,
    sourceType: 'jira' as const,
    docKind: 'document' as const,
    verification: over.verification ?? ('source' as const),
    codeDerived: over.codeDerived ?? false,
    role,
    recordStatus: over.recordStatus ?? null,
  });

  it('plan: only past defects, only code, only unverified, withdrawn sources, declared conflicts', () => {
    const out = planUncertainties(
      [
        { id: 'S1', sources: [src('K1', 'historical_defect')] },
        { id: 'S2', sources: [src('K2', 'technical_doc', { codeDerived: true })] },
        { id: 'S3', sources: [src('K3', 'ai_suggestion', { verification: 'unverified' })] },
        { id: 'S4', sources: [src('K4', 'acceptance_criteria', { recordStatus: 'obsolete' })] },
        { id: 'S5', sources: [src('K5', 'acceptance_criteria'), src('K1', 'historical_defect')] },
        { id: 'S6', sources: [] },
      ],
      [
        {
          labels: ['K5', 'K2'],
          note: '409 yerine 400 dönüyor',
          sources: [
            src('K5', 'acceptance_criteria'),
            src('K2', 'technical_doc', { codeDerived: true }),
          ],
        },
      ],
    );
    expect(out.map((u) => [u.kind, u.labels])).toEqual([
      ['conflict', ['K5', 'K2']],
      ['historical_only', ['K1']],
      ['code_only', ['K2']],
      ['unverified_only', ['K3']],
      ['stale', ['K4']],
    ]);
    expect(out[0]!.note).toBe('Kod ↔ iş kuralı: 409 yerine 400 dönüyor');
    expect(out[1]!.note).toContain('regresyon adayıdır');
  });

  it('briefing: no rule source while the work needs one, shown by what is there', () => {
    const doc = (label: string, over: Partial<CitedDoc>): CitedDoc =>
      ({
        label,
        n: Number(label.slice(1)),
        documentId: README,
        bank: CODE,
        sourceId: null,
        sourceType: 'git',
        docKind: 'code_direct',
        title: null,
        sourceUrl: null,
        version: null,
        updatedAt: null,
        area: 'architecture',
        project: null,
        domain: null,
        contentPolicy: 'local_only',
        verification: 'source',
        codeDerived: true,
        known: false,
        section: null,
        ...over,
      }) as CitedDoc;
    expect(sourceUncertainties([doc('K1', {}), doc('K2', {})], true).map((u) => u.kind)).toEqual([
      'code_only',
    ]);
    expect(sourceUncertainties([doc('K1', {})], false)).toEqual([]);
    expect(
      sourceUncertainties(
        [doc('K1', { codeDerived: false, docKind: 'document', role: 'business_rule' })],
        true,
      ),
    ).toEqual([]);
  });
});

describe('briefing needs and a task slice (pure)', () => {
  it('needs are the union of the tasks; tasks without context ask for nothing', () => {
    const needs = briefingNeeds({
      tasks: [
        task('a', ['business_rules']),
        task('b', ['historical_defects', 'business_rules'], ['K7']),
        task('c', []),
      ],
    });
    expect(needs).toEqual({
      areas: ['business_rules', 'historical_defects'],
      refs: ['K7'],
      tasks: 2,
      rules: true,
    });
    expect(briefingNeeds({ tasks: [task('c', [])] }).tasks).toBe(0);
    expect(
      knowledgeForTask(
        { facts: [], documents: [], uncertainties: [] },
        task('x', ['business_rules']).allowedContext,
        {
          privacyMode: 'full_local',
          banks: [],
          sourceIds: [],
          areas: [],
        },
      ).facts,
    ).toEqual([]);
  });
});

/* ------------------------------------------------------------ the gateway */

describe('the gateway writes roles and orders recall by them', () => {
  it('documents carry role and record status; facts come strongest role first', async () => {
    const built = await setup();
    const result = await knowledgeOf(built).gateway.recall({
      query: 'favori',
      privacyMode: 'company_and_code_derived',
      audience: 'agent',
      maxResults: 20,
    });
    expect(result.status).toBe('ok');
    const role = new Map(result.documents.map((d) => [d.documentId, d.role]));
    expect(Object.fromEntries(role)).toEqual({
      [AC]: 'acceptance_criteria',
      [OLD]: 'acceptance_criteria',
      [STANDARD]: 'business_rule',
      [OPENAPI]: 'technical_contract',
      [README]: 'technical_doc',
      [BUG]: 'historical_defect',
      [FINDING]: 'qa_learning',
      [GENERATED]: 'ai_suggestion',
    });
    const status = Object.fromEntries(result.documents.map((d) => [d.documentId, d.recordStatus]));
    expect(status[BUG]).toBe('resolved');
    expect(status[OLD]).toBe('obsolete');
    expect(status[AC]).toBe('open');
    const order = result.documents.map((d) => KNOWLEDGE_SOURCE_ROLE_PRIORITY.indexOf(d.role!));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const factOrder = result.facts.map((f) => {
      const doc = result.documents.find((d) => d.label === f.refs[0])!;
      return f.verification === 'source' ? KNOWLEDGE_SOURCE_ROLE_PRIORITY.indexOf(doc.role!) : 6;
    });
    expect(factOrder).toEqual([...factOrder].sort((a, b) => a - b));
  });
});

/* ------------------------------------------------------- graph briefing */

describe('the task graph briefing (one fetch, distributed by allowed context)', () => {
  it('fetches once, gives each task its areas in role order, and the tasks ask nothing again', async () => {
    const built = await setup();
    const { flow } = knowledgeOf(built);
    const changes: number[] = [];
    const briefing = await flow.brief({
      graph: graph('g1', 'root-1', [
        task('rules', ['business_rules', 'qa_standards']),
        task('defects', ['historical_defects']),
        task('report', []),
      ]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
      onChange: (b) => changes.push(b.reusedByTasks),
    });
    const recalls = built.hs.recalls().length;
    expect(recalls).toBe(3); // ONE gateway recall: each permitted bank once
    expect(briefing).toMatchObject({ status: 'ready', queries: 1, reusedByTasks: 0 });
    expect(briefing.byRole).toMatchObject({
      acceptance_criteria: 2,
      business_rule: 1,
      historical_defect: 1,
    });
    expect(briefing.uncertainties).toBe(1); // the withdrawn FAV-3 (stale)

    const [rules] = await flow.contribute(taskRequest('g1', 'rules', 'root-1'), signal());
    expect(rules!.text).toContain(T.ac);
    expect(rules!.text).toContain(T.standard);
    expect(rules!.text).not.toContain(T.bug);
    expect(rules!.text).not.toContain(T.readme);
    expect(rules!.text.indexOf('Güncel kabul kriterleri:')).toBeLessThan(
      rules!.text.indexOf('Onaylı iş kuralları:'),
    );
    expect(rules!.text).toMatch(/güncel olmayabilir: Kaynak kaydı kapalı ya da geçersiz/);
    expect(rules!.text).toContain('BİR KEZ getirildi');

    const [defects] = await flow.contribute(taskRequest('g1', 'defects', 'root-1'), signal());
    expect(defects!.text).toContain(T.bug);
    expect(defects!.text).toContain('Geçmiş hata kayıtları (açık hata DEĞİL');
    expect(defects!.text).toContain('kayıtta çözülmüş');
    expect(defects!.text).not.toContain(T.ac);

    expect(await flow.contribute(taskRequest('g1', 'report', 'root-1'), signal())).toEqual([]);
    expect(built.hs.recalls().length).toBe(recalls); // no task asked Hindsight again
    expect(flow.briefing('g1')).toMatchObject({ reusedByTasks: 2 });
    expect(changes).toEqual([1, 2]);

    // Usage is logged per task run (ids only), like any context step.
    const usage = knowledgeOf(built).gateway.store.usage({ agentRunId: 'g1-rules-run' });
    expect(usage.map((u) => u.documentId)).toEqual(expect.arrayContaining([AC, STANDARD]));
    flow.release('g1');
    expect(flow.briefing('g1')).toBeNull();
  });

  it("reuses the orchestrator's own recall: no second query for the briefing", async () => {
    const built = await setup();
    const { flow } = knowledgeOf(built);
    await flow.contribute(
      taskRequest('x', 'x', 'root-2', {
        runId: 'root-2',
        depth: 0,
        task: 'Favori ekleme sınırını test et, geçmiş hataları da dikkate al.',
        graph: undefined,
      }),
      signal(),
    );
    const recalls = built.hs.recalls().length;
    expect(recalls).toBeGreaterThan(0);
    const briefing = await flow.brief({
      graph: graph('g2', 'root-2', [task('rules', ['business_rules'])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    expect(built.hs.recalls().length).toBe(recalls);
    expect(briefing).toMatchObject({ status: 'ready', queries: 1 });
    expect(briefing.documents).toBeGreaterThan(0);
  });

  it("asks once more only for the areas the orchestrator's recalls do not cover", async () => {
    const built = await setup();
    const { flow, gateway } = knowledgeOf(built);
    flow.rememberRootRecall(
      'root-7',
      'root-7',
      await gateway.recall({
        query: 'favori',
        areas: ['business_rules'],
        privacyMode: 'company_and_code_derived',
        audience: 'agent',
        labelScope: 'run:root-7',
      }),
    );
    const before = built.hs.recalls().length;
    const briefing = await flow.brief({
      graph: graph('g7', 'root-7', [
        task('rules', ['business_rules']),
        task('defects', ['historical_defects']),
      ]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    const asked = built.hs.recalls().slice(before);
    expect(asked).toHaveLength(3); // one gateway recall, each bank once
    expect(asked.map((c) => (c.body as { tags?: string[] }).tags)).toEqual(
      asked.map(() => ['area:historical_defects']),
    );
    expect(briefing).toMatchObject({ status: 'ready', queries: 2 });
    const [defects] = await flow.contribute(taskRequest('g7', 'defects', 'root-7'), signal());
    expect(defects!.text).toContain(T.bug);
    const [rules] = await flow.contribute(taskRequest('g7', 'rules', 'root-7'), signal());
    expect(rules!.text).toContain(T.ac);
    expect(built.hs.recalls().length).toBe(before + 3);
  });

  it('asks nothing when no task wants knowledge', async () => {
    const built = await setup();
    const briefing = await knowledgeOf(built).flow.brief({
      graph: graph('g3', 'root-3', [task('a', []), task('b', [])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    expect(briefing).toEqual({
      status: 'not_requested',
      queries: 0,
      documents: 0,
      byRole: {},
      uncertainties: 0,
      reusedByTasks: 0,
    });
    expect(built.hs.recalls()).toEqual([]);
  });

  it('Hindsight unreachable: the briefing says so and the tasks do not retry it', async () => {
    const built = await setup();
    built.hs.fail('recall', 'network', 10);
    const { flow } = knowledgeOf(built);
    const briefing = await flow.brief({
      graph: graph('g4', 'root-4', [task('rules', ['business_rules'])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    expect(briefing.status).toBe('unavailable');
    const recalls = built.hs.recalls().length;
    const [block] = await flow.contribute(taskRequest('g4', 'rules', 'root-4'), signal());
    expect(block!.text).toContain('KULLANILAMIYOR');
    expect(block!.sources).toEqual([]);
    expect(built.hs.recalls().length).toBe(recalls);
  });
});

describe('privacy: strictest wins, sub-runs inherit (K-221, K-235)', () => {
  it('a full_local skill above the graph: no query, the tasks get nothing', async () => {
    const built = await setup();
    const k = knowledgeOf(built);
    k.gateway.store.setSkillMode('form-validation', 'full_local', new Date().toISOString());
    const briefing = await k.flow.brief({
      graph: graph('g5', 'root-5', [task('rules', ['business_rules'])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [['form-validation']],
    });
    expect(briefing.status).toBe('disabled');
    expect(built.hs.recalls()).toEqual([]);
    const [block] = await k.flow.contribute(
      taskRequest('g5', 'rules', 'root-5', { inheritedSkills: [['form-validation']] }),
      signal(),
    );
    expect(block!.text).toContain('izin vermiyor');
    expect(block!.text).not.toContain(T.ac);
  });

  it("a task's stricter skill narrows its slice: no local (code) source", async () => {
    const built = await setup();
    const k = knowledgeOf(built);
    k.gateway.store.setSkillMode('api-contract', 'company_allowed', new Date().toISOString());
    const briefing = await k.flow.brief({
      graph: graph('g6', 'root-6', [task('api', ['architecture']), task('api2', ['architecture'])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    expect(briefing.byRole).toMatchObject({ technical_contract: 1, technical_doc: 1 });
    const [open] = await k.flow.contribute(taskRequest('g6', 'api', 'root-6'), signal());
    expect(open!.text).toContain(T.openapi);
    expect(open!.text).toContain('koddan türetilmiş bilgi AÇIK');
    const [strict] = await k.flow.contribute(
      taskRequest('g6', 'api2', 'root-6', { skills: ['api-contract'] }),
      signal(),
    );
    expect(strict!.text).toContain('Gizlilik kipi: company_allowed');
    expect(strict!.text).toContain('izin vermiyor');
    expect(strict!.text).not.toContain(T.openapi);
    expect(strict!.text).not.toContain(T.readme);
    expect(strict!.sources).toEqual([]);
  });
});

/* ------------------------------------------------- K-347: skill-mode tasks */

describe("K-347: a skill-mode task is told the manager's documents by label and title", () => {
  const listOnly = (
    graphId: string,
    taskId: string,
    root: string,
    over: Partial<ContextRequest> = {},
  ) => taskRequest(graphId, taskId, root, { briefingDocuments: true, ...over });

  it('lists every document of the briefing, the task areas first, without fact text or a recall', async () => {
    const built = await setup();
    const { flow } = knowledgeOf(built);
    await flow.brief({
      graph: graph('k1', 'root-k1', [
        task('rules', ['business_rules', 'qa_standards']),
        task('defects', ['historical_defects']),
        task('report', []),
      ]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    const recalls = built.hs.recalls().length;
    const [block, ...rest] = await flow.contribute(listOnly('k1', 'defects', 'root-k1'), signal());
    expect(rest).toEqual([]);
    expect(block!.title).toBe('Yöneticinin bağlam belgeleri (görev grafiği)');
    // Label, title and id of the documents; the task's own area (the defect) comes first.
    expect(block!.text).toMatch(/- \[K\d+\] FAV-11 Favori çökmesi · tür: jira · rol: /);
    expect(block!.text).toContain(`kimlik: ${AC}`);
    expect(block!.text).toContain(`kimlik: ${STANDARD}`);
    expect(block!.text.indexOf('FAV-11 Favori çökmesi')).toBeLessThan(
      block!.text.indexOf('FAV-10 Favori sınırı'),
    );
    for (const fact of Object.values(T)) expect(block!.text).not.toContain(fact);
    expect(block!.text).toContain('knowledge.source');
    expect(block!.sources).toEqual([]);
    // A task without knowledge areas is told too (areas are no access boundary).
    const [report] = await flow.contribute(listOnly('k1', 'report', 'root-k1'), signal());
    expect(report!.text).toContain('FAV-10 Favori sınırı');
    expect(built.hs.recalls().length).toBe(recalls);
    expect(flow.briefing('k1')).toMatchObject({ reusedByTasks: 2 });
  });

  it('gives nothing without a briefing, without the knowledge permission, or outside a graph', async () => {
    const built = await setup();
    const { flow } = knowledgeOf(built);
    expect(await flow.contribute(listOnly('none', 'rules', 'root-x'), signal())).toEqual([]);
    await flow.brief({
      graph: graph('k2', 'root-k2', [task('rules', ['business_rules'])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    const recalls = built.hs.recalls().length;
    expect(
      await flow.contribute(listOnly('k2', 'rules', 'root-k2', { tools: ['run.start'] }), signal()),
    ).toEqual([]);
    const { graph: _graph, ...alone } = listOnly('k2', 'rules', 'root-k2');
    expect(await flow.contribute(alone, signal())).toEqual([]);
    // Never a recall of its own in skill mode (K-330b).
    expect(built.hs.recalls().length).toBe(recalls);
  });

  it('privacy narrows the list: a stricter skill hides the code documents, full_local everything', async () => {
    const built = await setup();
    const k = knowledgeOf(built);
    k.gateway.store.setSkillMode('api-contract', 'company_allowed', new Date().toISOString());
    k.gateway.store.setSkillMode('form-validation', 'full_local', new Date().toISOString());
    await k.flow.brief({
      graph: graph('k3', 'root-k3', [task('api', ['architecture'])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    const [open] = await k.flow.contribute(listOnly('k3', 'api', 'root-k3'), signal());
    expect(open!.text).toContain(`kimlik: ${OPENAPI}`);
    const strict = await k.flow.contribute(
      listOnly('k3', 'api', 'root-k3', { skills: ['api-contract'] }),
      signal(),
    );
    expect(strict.map((b) => b.text).join('\n')).not.toContain(OPENAPI);
    expect(strict.map((b) => b.text).join('\n')).not.toContain(README);
    expect(
      await k.flow.contribute(
        listOnly('k3', 'api', 'root-k3', { skills: ['form-validation'] }),
        signal(),
      ),
    ).toEqual([]);
  });
});

describe('K-347: the skill-mode run of a graph task (runtime)', () => {
  it('gets the document list in its prompt and the anchor in bin/hindsight-ara; no recall is made', async () => {
    const built = await setup(true);
    const { flow } = knowledgeOf(built);
    await flow.brief({
      graph: graph('k9', 'root-k9', [task('ui', ['business_rules'])]),
      agentId: 'qa-orchestrator',
      knowledgeSkills: [[]],
    });
    const recalls = built.hs.recalls().length;
    const seen: { prompt?: string; helper?: string; cwd?: string } = {};
    built.provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      seen.prompt = input.profile?.systemPrompt ?? '';
      seen.cwd = input.profile?.skillMode?.cwd;
      if (seen.cwd !== undefined)
        seen.helper = readFileSync(path.join(seen.cwd, 'bin', 'hindsight-ara'), 'utf8');
      yield { type: 'text', text: 'bitti' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const run = await built.app.studio.agents.runtime.run({
      agentId: 'ui-test-expert',
      input: 'FAV-10 işinin arayüz boyutunu sına',
      depth: 1,
      rootRunId: 'root-k9',
      graph: { graphId: 'k9', taskId: 'ui' },
    });
    expect(run.status).toBe('completed');
    expect(seen.cwd).toBeDefined(); // skill mode
    expect(seen.prompt).toContain('Yöneticinin bağlam belgeleri (görev grafiği)');
    expect(seen.prompt).toContain('FAV-10 Favori sınırı');
    expect(seen.prompt).not.toContain(T.ac);
    expect(seen.prompt).toContain(
      'Aramana iş anahtarı ve modül adı kendiliğinden eklenir (FAV-10)',
    );
    expect(seen.helper).toContain('const ANCHOR = ["FAV-10"];');
    expect(built.hs.recalls().length).toBe(recalls);
    expect(flow.briefing('k9')).toMatchObject({ reusedByTasks: 1 });
  });

  it('a skill-mode run outside a graph gets no list (K-330b: no automatic knowledge)', async () => {
    const built = await setup(true);
    const seen: { prompt?: string } = {};
    built.provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      seen.prompt = input.profile?.systemPrompt ?? '';
      yield { type: 'text', text: 'bitti' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    await built.app.studio.agents.runtime.run({ agentId: 'ui-test-expert', input: 'sına' });
    expect(seen.prompt).not.toContain('Yöneticinin bağlam belgeleri');
    expect(seen.prompt).not.toContain('kendiliğinden eklenir');
    expect(built.hs.recalls()).toEqual([]);
  });
});

describe("K-347: a specialist's own recall is anchored to the work item", () => {
  const recallTool = (built: Built, depth: number, taskText: string) => {
    const { flow } = knowledgeOf(built);
    const context = {
      conversationId: null,
      messageId: null,
      runId: `run-${depth}`,
      rootRunId: 'root-a',
      origin: { task: taskText },
      agentId: 'qa-orchestrator',
      providerKind: 'claude-local',
      depth,
      signal: signal(),
      knowledgeSkills: { own: [], inherited: [] },
    } as unknown as ToolRunContext;
    return knowledgeToolModule(() => flow).build(context)['knowledge.recall']!()!;
  };
  const lastQuery = (built: Built): string =>
    String((built.hs.recalls().at(-1)?.body as { query?: unknown } | undefined)?.query ?? '');

  it('adds the key the task names to a delegated question, once, and says so', async () => {
    const built = await setup();
    const tool = recallTool(built, 1, 'FAV-10 işini test et: favori sınırı');
    const result = await tool.run({ query: 'favori sınırı kuralı' });
    expect(lastQuery(built)).toBe('favori sınırı kuralı FAV-10');
    expect(result.text).toContain('Sorguya kendiliğinden eklendi: FAV-10.');
    const again = await tool.run({ query: 'fav-10 kabul kriterleri' });
    expect(lastQuery(built)).toBe('fav-10 kabul kriterleri');
    expect(again.text).not.toContain('kendiliğinden eklendi');
  });

  it("leaves the manager's own question as written", async () => {
    const built = await setup();
    const result = await recallTool(built, 0, 'FAV-10 işini test et').run({
      query: 'favori sınırı',
    });
    expect(lastQuery(built)).toBe('favori sınırı');
    expect(result.text).not.toContain('kendiliğinden eklendi');
  });
});

/* ------------------------------------------------------------------ plan */

type PlanInput = z.input<typeof TestPlan>;

describe('plan.submit: roles and uncertainties (K-255)', () => {
  it('resolves roles and record status, derives uncertainties, checks declared conflicts', async () => {
    const built = await setup();
    const k = knowledgeOf(built);
    const scope = 'conv-plan';
    await k.gateway.recall({
      query: 'favori',
      privacyMode: 'company_and_code_derived',
      audience: 'agent',
      maxResults: 20,
      labelScope: scope,
    });
    const labels = k.gateway.store.labels(scope);
    const ref = (doc: string) => `K${labels.find((l) => l.documentId === doc)!.label}`;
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
      stateReason: state === 'pending' ? 'Doğrulanacak' : null,
      knowledgeRefs: refs,
    });
    const plan = (uncertainties: NonNullable<PlanInput['knowledgeUncertainties']>): TestPlan =>
      TestPlan.parse({
        taskUnderstanding: 'Favori sınırı.',
        requirements: [{ id: 'R1', text: 'Sınır', testable: true, ambiguity: null }],
        scope: { inScope: ['Favori'], outOfScope: [] },
        assumptions: [],
        requiredInformation: [],
        selectedAgents: [],
        selectedSkills: [],
        scenarios: [
          scenario('S1', [ref(BUG)], 'designed'),
          scenario('S2', [ref(README)], 'pending'),
          scenario('S3', [ref(AC), ref(OLD)], 'designed'),
        ],
        preconditions: [],
        dependencies: [],
        verificationStrategy: 'Elle',
        evidenceRequirements: [],
        risks: [],
        knowledgeUncertainties: uncertainties,
      } satisfies PlanInput);
    const port = knowledgePlanPort(k.gateway.store, built.app.studio.bus);

    const bad = port.resolve(
      scope,
      plan([
        { kind: 'conflict', labels: [ref(AC), 'K99'], note: null },
        { kind: 'conflict', labels: [ref(AC)], note: null },
      ]),
    );
    expect(bad.issues).toEqual([
      expect.stringContaining('K99 bu konuşmada verilmiş bir bilgi kaynağı değil'),
      expect.stringContaining('en az iki ayrı kaynağın'),
    ]);

    const good = port.resolve(
      scope,
      plan([
        { kind: 'conflict', labels: [ref(AC), ref(README)], note: 'Kod 100 diyor' },
        { kind: 'stale', labels: [ref(AC)], note: 'ajan bunu yazamaz' },
      ]),
    );
    expect(good.issues).toEqual([]);
    const stored = TestPlan.parse(good.plan);
    const sources = Object.fromEntries(
      stored.knowledgeSources!.map((s) => [s.documentId, [s.role, s.recordStatus]]),
    );
    expect(sources).toEqual({
      [BUG]: ['historical_defect', 'resolved'],
      [README]: ['technical_doc', null],
      [AC]: ['acceptance_criteria', 'open'],
      [OLD]: ['acceptance_criteria', 'obsolete'],
    });
    expect(stored.knowledgeUncertainties!.map((u) => [u.kind, u.labels])).toEqual([
      ['conflict', [ref(AC), ref(README)]],
      ['historical_only', [ref(BUG)]],
      ['code_only', [ref(README)]],
      ['stale', [ref(OLD)]],
    ]);
    expect(stored.knowledgeUncertainties![0]!.note).toBe('Kod ↔ iş kuralı: Kod 100 diyor');
  });
});
