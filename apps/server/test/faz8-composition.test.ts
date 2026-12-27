/**
 * FAZ 8 §7 (package C, K-247, K-253): skill composition through the real app, a scripted
 * provider (the composer's `skill.compose` answer) and the fake Hindsight. Synthetic documents
 * only.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ComposedSkill,
  CompositionListResponse,
  parseUnresolvedConflictsDetail,
  StandardProposalResponse,
  unresolvedConflicts,
  WorkspaceDraft,
} from '@studio/contracts';
import type { ComposeSkillSubmission } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_KNOWLEDGE_GATEWAY } from '../src/config.ts';
import {
  buildConflicts,
  mergeDuplicates,
  qualityCheck,
  resolveSource,
  roleOfDocument,
  suggestedRule,
  textConflict,
} from '../src/composition/rules.ts';
import { addRule, editRule, markMandatory, removeRule } from '../src/composition/markdown.ts';
import { targetNameOf } from '../src/composition/service.ts';
import { agentChat, agentMd, agentOf, byAgent } from './agent-helpers.ts';
import type { AgentChat } from './agent-helpers.ts';
import { createDone, expectApiError, ofType } from './chat-helpers.ts';
import type { AgentStep } from './fake-provider.ts';
import { callTool, stall } from './fake-provider.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';
import type { FakeDoc } from './knowledge-fakes.ts';
import { waitFor } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';
import type { Script } from './fake-provider.ts';
import type { TurnInput } from '../src/providers/types.ts';

const BANK = 'ext-company';
const STANDARD = 'markdown/qa-standards/favoriler.md';
const RULE = 'jira/s0a1b2c3d/10001';
const DEFECT = 'jira/s0a1b2c3d/10002';
const TASK =
  'Favoriler ekranını ve favori API sözleşmesini test et; geçmiş favori hatalarını regresyona ekle.';

const FAVORITES = `---
name: favorites-checks
description: Favoriler akışını sınar. Testlerde kullanılır.
metadata:
  studio-title: Favorites Checks
  studio-version: "1.0.0"
  studio-tags: "favori, favoriler"
  studio-task-types: "ui_test"
---

# Favorites Checks

## Amaç
Favoriler akışını sına.

## İş akışı
1. **Favori ekle** (zorunlu) — İlanı favoriye ekle.
2. **Favori listesini doğrula** (zorunlu) — Listede ilanı gör.
3. **Sonucu yaz** — Özet yaz.
`;

const AGENTS = {
  'qa-orchestrator': agentMd('qa-orchestrator', {
    title: 'QA Orchestrator',
    tools: ['skill.list', 'skill.read'],
    capabilities: ['orchestration', 'ui_testing'],
    tasks: ['general', 'ui_test'],
  }),
  'skill-architect': agentMd('skill-architect', {
    title: 'Skill Architect',
    tools: ['skill.list', 'skill.read', 'skill.compose'],
    capabilities: ['skill_authoring'],
    tasks: ['skill_generation'],
  }),
};

const SKILLS = {
  'favorites-checks': FAVORITES,
  'api-contract': skillMd('api-contract', {
    title: 'API Contract',
    body: 'API sözleşmesini sına.',
    extra: '  studio-task-types: "api_test"\n  studio-domain: api\n',
  }),
};

function hindsight(): FakeHindsight {
  const hs = new FakeHindsight();
  const doc = (id: string, text: string, area: string, sourceType: string) =>
    [
      id,
      {
        id,
        text,
        context: null,
        metadata: { source_type: sourceType, area, title: id.split('/').at(-1)! },
        tags: [`area:${area}`],
        timestamp: null,
      },
    ] as [string, FakeDoc];
  hs.banks.set(BANK, {
    settings: {},
    docs: new Map([
      doc(
        STANDARD,
        'Favoriler QA standardı: her hata iki kez doğrulanır.',
        'qa_standards',
        'markdown',
      ),
      doc(
        RULE,
        'Favoriler kuralı: bir kullanıcı en fazla 500 ilanı favoriye ekleyebilir.',
        'business_rules',
        'jira',
      ),
      doc(
        DEFECT,
        'Favoriler geçmiş hata: favori sayacı silmeden sonra güncellenmiyordu (kapandı).',
        'historical_defects',
        'jira',
      ),
    ]),
  });
  return hs;
}

type Built = AgentChat & { hs: FakeHindsight };

async function setup(knowledge = true): Promise<Built> {
  const hs = hindsight();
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

/** The labels the composer was given, by role (read from its task text). */
function labelsOf(input: TurnInput): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of input.prompt.matchAll(/- (K\d+): rol ([a-z_]+)/g)) out.set(m[2]!, m[1]!);
  return out;
}

const compositionIdOf = (input: TurnInput): string =>
  /compositionId\): ([0-9a-f-]{36})/.exec(input.prompt)![1]!;
const targetOf = (input: TurnInput): string =>
  /SKILL\.md name\): ([a-z0-9-]+)/.exec(input.prompt)![1]!;

function skillText(name: string, lines: string[]): string {
  return `---
name: ${name}
description: Göreve özel bileşik skill. Testlerde kullanılır.
metadata:
  studio-title: Bileşik
  studio-version: "1.0.0"
---

# Bileşik

## Amaç
Görev için bileşik skill.

## İş akışı
1. **Favori ekleme adımı: ilanı favoriye ekle** (zorunlu) — Hazırlık.

## Kurallar
${lines.map((line) => `- ${line}`).join('\n')}

## Kalite kapıları
- Favori silindikten sonra sayaç güncellenmeli
`;
}

/** The composer's answer: one invalid submission, then a valid one. */
function composer(input: TurnInput): AgentStep[] {
  const compositionId = compositionIdOf(input);
  const targetName = targetOf(input);
  const labels = labelsOf(input);
  const business = labels.get('business_rule')!;
  const defect = labels.get('historical_defect')!;
  const valid: ComposeSkillSubmission = {
    compositionId,
    targetName,
    rules: [
      {
        id: 'R1',
        text: 'Favori ekleme adımı: ilanı favoriye ekle',
        section: 'workflow',
        mandatory: false,
        sources: [{ kind: 'skill', name: 'favorites-checks', stepIndex: 0 }],
        mergedFrom: [],
      },
      {
        id: 'R2',
        text: 'Bir kullanıcı en fazla 500 ilanı favoriye ekleyebilir',
        section: 'rules',
        mandatory: false,
        sources: [{ kind: 'knowledge', label: business }],
        mergedFrom: [],
      },
      {
        id: 'R3',
        text: 'Bir kullanıcı en fazla 100 ilanı favoriye ekleyebilir',
        section: 'rules',
        mandatory: false,
        sources: [{ kind: 'agent' }],
        mergedFrom: [],
      },
      {
        id: 'R4',
        text: 'Her hata iki kez doğrulanır',
        section: 'rules',
        mandatory: false,
        sources: [{ kind: 'user' }],
        mergedFrom: [],
      },
      {
        id: 'R5',
        text: 'Her hata iki kez doğrulanır.',
        section: 'rules',
        mandatory: false,
        sources: [{ kind: 'skill', name: 'favorites-checks', stepIndex: null }],
        mergedFrom: [],
      },
      {
        id: 'R6',
        text: 'Favori silindikten sonra sayaç güncellenmeli',
        section: 'quality_gates',
        mandatory: false,
        sources: [{ kind: 'knowledge', label: defect }],
        mergedFrom: [],
      },
      {
        id: 'R7',
        text: 'Mobil uygulamada favori senkronunu doğrula',
        section: 'rules',
        mandatory: false,
        sources: [{ kind: 'user' }],
        mergedFrom: [],
      },
    ],
    conflicts: [],
    notApplicable: [
      { ruleId: 'R7', code: 'platform_unsupported', detail: 'Yerel mobil hedef yok' },
    ],
    markdown: skillText(targetName, [
      'Bir kullanıcı en fazla 500 ilanı favoriye ekleyebilir',
      'Bir kullanıcı en fazla 100 ilanı favoriye ekleyebilir',
      'Her hata iki kez doğrulanır',
      'Mobil uygulamada favori senkronunu doğrula',
    ]),
  };
  const invalid = {
    ...valid,
    rules: [
      { ...valid.rules[0]!, sources: [{ kind: 'skill', name: 'yok-boyle-skill', stepIndex: 0 }] },
      { ...valid.rules[1]!, sources: [{ kind: 'knowledge', label: 'K99' }] },
    ],
    notApplicable: [],
  };
  return [
    { tool: 'skill.compose', args: invalid },
    { tool: 'skill.compose', args: valid },
    { text: 'Bileşim gönderildi.' },
  ];
}

async function compose(app: FastifyInstance, payload: object) {
  const res = await app.inject({ method: 'POST', url: '/api/compositions', payload });
  expect(res.statusCode, res.body).toBe(202);
  return ComposedSkill.parse(res.json());
}

async function settled(app: FastifyInstance, id: string): Promise<ComposedSkill> {
  const start = Date.now();
  for (;;) {
    const res = await app.inject({ method: 'GET', url: `/api/compositions/${id}` });
    const record = ComposedSkill.parse(res.json());
    if (record.status !== 'running') return record;
    if (Date.now() - start > 10_000) throw new Error(`composition ${id} still running`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const post = (app: FastifyInstance, url: string, payload: object) =>
  app.inject({ method: 'POST', url, payload });

/* -------------------------------------------------------------------- units */

describe('composition units', () => {
  it('sources resolve against what exists; nothing is invented', () => {
    const world = {
      skill: (name: string) =>
        name === 's1'
          ? {
              name: 's1',
              revision: 3,
              steps: [{ index: 0, required: true }],
              workflowSectionId: 'is-akisi',
            }
          : null,
      knowledge: (label: string) =>
        label === 'K1'
          ? {
              label: 'K1',
              documentId: RULE,
              bank: BANK,
              title: null,
              sourceType: 'jira' as const,
              docKind: 'document' as const,
              verification: 'source' as const,
              codeDerived: false,
              role: 'business_rule' as const,
              area: 'business_rules' as const,
            }
          : null,
      jira: () => ({ readId: 'r1', criterionIds: ['AC-1'] }),
      agentId: 'skill-architect',
    };
    expect(resolveSource({ kind: 'skill', name: 's1', stepIndex: 0 }, world)).toEqual({
      ok: true,
      value: {
        kind: 'skill',
        name: 's1',
        revision: 3,
        stepIndex: 0,
        sectionId: 'is-akisi',
        required: true,
      },
    });
    expect(resolveSource({ kind: 'skill', name: 's1', stepIndex: 5 }, world).ok).toBe(false);
    expect(resolveSource({ kind: 'skill', name: 'nope', stepIndex: null }, world).ok).toBe(false);
    expect(resolveSource({ kind: 'knowledge', label: 'K1' }, world)).toMatchObject({
      ok: true,
      value: { kind: 'knowledge', role: 'business_rule', documentId: RULE },
    });
    expect(resolveSource({ kind: 'knowledge', label: 'K2' }, world).ok).toBe(false);
    expect(resolveSource({ kind: 'jira', criterionId: 'AC-1' }, world)).toEqual({
      ok: true,
      value: { kind: 'jira', readId: 'r1', criterionId: 'AC-1' },
    });
    expect(resolveSource({ kind: 'jira', criterionId: 'AC-9' }, world).ok).toBe(false);
    expect(resolveSource({ kind: 'agent' }, { ...world, agentId: null }).ok).toBe(false);
  });

  it('roles are rule-based: a past defect is a regression candidate, code is never a business rule', () => {
    // #358 closed: package D's rules (`knowledgeRoleOf`) decide when the gateway wrote no role.
    const base = {
      sourceType: null,
      verification: 'source',
      codeDerived: false,
      docKind: 'document',
    } as const;
    expect(roleOfDocument({ ...base, area: 'historical_defects' })).toBe('historical_defect');
    expect(roleOfDocument({ ...base, area: 'business_rules' })).toBe('business_rule');
    expect(
      roleOfDocument({
        ...base,
        area: 'business_rules',
        codeDerived: true,
        docKind: 'code_direct',
      }),
    ).toBe('technical_doc');
    expect(roleOfDocument({ ...base, area: 'business_rules', verification: 'unverified' })).toBe(
      'ai_suggestion',
    );
    expect(roleOfDocument({ ...base, area: null, role: 'acceptance_criteria' })).toBe(
      'acceptance_criteria',
    );
  });

  const rule = (id: string, text: string, provenance: object[], mandatory = false) => ({
    id,
    text,
    section: 'rules' as const,
    mandatory,
    provenance: provenance as never,
    mergedFrom: [],
    applicability: { status: 'applicable' as const },
    conflictIds: [],
  });

  it('duplicates merge (sources united, mandatory kept); conflicts by value and by negation', () => {
    const merged = mergeDuplicates([
      rule('R1', 'Her hata **iki kez** doğrulanır', [{ kind: 'user', messageId: null }]),
      rule('R2', 'her hata iki kez doğrulanır.', [{ kind: 'agent', agentId: 'a' }], true),
    ]);
    expect(merged.rules).toHaveLength(1);
    expect(merged.rules[0]).toMatchObject({ id: 'R1', mandatory: true, mergedFrom: ['R2'] });
    expect(merged.rules[0]!.provenance).toHaveLength(2);
    expect(merged.movedTo.get('R2')).toBe('R1');

    expect(
      textConflict('En fazla 500 ilan favoriye eklenir', 'En fazla 100 ilan favoriye eklenir'),
    ).toBe('value_mismatch');
    expect(
      textConflict(
        'Favori sayacı silmeden sonra güncellenmeli',
        'Favori sayacı silmeden sonra güncellenmemeli',
      ),
    ).toBe('contradiction');
    expect(textConflict('Favori ekle', 'Sepeti boşalt')).toBeNull();

    const rules = [
      rule('R1', 'En fazla 500 ilan favoriye eklenir', [
        { kind: 'jira', readId: 'r', criterionId: 'AC-1' },
      ]),
      rule('R2', 'En fazla 100 ilan favoriye eklenir', [{ kind: 'agent', agentId: 'a' }]),
      rule('R3', 'Sepet boş kalır', [{ kind: 'user', messageId: null }]),
      rule('R4', 'Sepet dolu kalır', [{ kind: 'user', messageId: null }]),
    ];
    const { conflicts } = buildConflicts(
      rules,
      [
        { ruleIds: ['R3', 'R4', 'R9'], kind: 'contradiction', summary: 'model' },
        { ruleIds: ['R9', 'R3'], kind: 'priority', summary: 'tek kural' },
      ],
      new Map(),
    );
    expect(conflicts.map((c) => [c.id, c.ruleIds, c.kind])).toEqual([
      ['C1', ['R3', 'R4'], 'contradiction'],
      ['C2', ['R1', 'R2'], 'value_mismatch'],
    ]);
    // Source priority: a Jira criterion beats the model's idea; equal sources give no hint.
    expect(conflicts[1]!.suggestedRuleId).toBe('R1');
    expect(conflicts[0]!.suggestedRuleId).toBeNull();
    expect(suggestedRule([rules[0]!, rules[2]!])).toBe('R1');
  });

  it('the QA check keeps mandatory steps and counts what is missing', () => {
    const sources = [
      {
        name: 's1',
        revision: 2,
        steps: [
          { index: 0, title: 'A', required: true },
          { index: 1, title: 'B', required: true },
        ],
      },
    ];
    const kept = rule(
      'R1',
      'A yap',
      [{ kind: 'skill', name: 's1', revision: 2, stepIndex: 0, sectionId: null, required: true }],
      true,
    );
    const { check, textMissing } = qualityCheck({
      rules: [kept],
      conflicts: [],
      sources,
      draftValid: true,
      markdown: '- A yap',
    });
    expect(check.mandatory).toEqual({
      total: 2,
      preserved: 1,
      missing: [{ name: 's1', revision: 2, stepIndex: 1, title: 'B' }],
      missingRules: [],
    });
    expect(check.issueCount).toBe(1);
    expect(textMissing).toEqual([]);
    // Cited but not mandatory does not count as kept.
    expect(
      qualityCheck({
        rules: [{ ...kept, mandatory: false }],
        conflicts: [],
        sources,
        draftValid: true,
        markdown: '',
      }).check.mandatory.preserved,
    ).toBe(0);
  });

  it('SKILL.md changes are local: one line changes, the rest stays', () => {
    const text = skillText('x', ['Bir', 'İki']);
    const edited = editRule(text, 'İki', 'İki (yeni)')!;
    expect(edited).toBe(text.replace('- İki', '- İki (yeni)'));
    expect(removeRule(text, 'Bir')).toBe(text.replace('- Bir\n', ''));
    expect(markMandatory(text, 'Bir', true)).toBe(text.replace('- Bir', '- Bir (zorunlu)'));
    const added = addRule(text, 'evidence', 'Ekran görüntüsü', true);
    expect(added).toContain('## Kanıt gereksinimleri\n\n- Ekran görüntüsü (zorunlu)\n');
    expect(addRule(text, 'rules', 'Üç', false)).toContain('- İki\n- Üç\n');
    expect(targetNameOf('Favoriler ekranını test et!')).toBe('gorev-favoriler-ekranini-test');
  });
});

/* -------------------------------------------------------------- pipeline */

describe('the composition pipeline (§7)', () => {
  it('stages are real; sources resolved; duplicates merged; conflicts and missing mandatory steps wait for the user; the library is untouched', async () => {
    const built = await setup();
    const { app, provider, events } = built;
    provider.script = byAgent(provider, { 'skill-architect': composer });
    const conversation = (await createDone(app, 'merhaba')).conversation;

    const started = await compose(app, {
      conversationId: conversation.id,
      task: TASK,
      baseSkills: ['favorites-checks'],
    });
    expect(started.status).toBe('running');
    const done = await settled(app, started.id);

    expect(done.status).toBe('needs_resolution');
    const stage = (name: string) => done.stages.find((s) => s.stage === name)!;
    expect(done.stages.map((s) => s.status)).toEqual(Array(9).fill('done'));
    expect(stage('discovery').count).toBeGreaterThanOrEqual(1);
    expect(stage('standards').count).toBeGreaterThanOrEqual(1);
    expect(stage('defects').count).toBe(1);
    expect(done.candidates[0]).toMatchObject({
      name: 'favorites-checks',
      decision: 'partially_used',
    });
    expect(done.knowledge.map((k) => [k.documentId, k.role]).sort()).toEqual(
      [
        [DEFECT, 'historical_defect'],
        [RULE, 'business_rule'],
        [STANDARD, 'business_rule'],
      ].sort(),
    );

    // Duplicates merged into R4; R5's skill source joined it.
    const r4 = done.rules.find((r) => r.id === 'R4')!;
    expect(r4.mergedFrom).toEqual(['R5']);
    expect(r4.provenance.map((p) => p.kind).sort()).toEqual(['skill', 'user']);
    expect(done.rules.find((r) => r.id === 'R5')).toBeUndefined();
    // Every rule has a resolved source; a required step's rule is mandatory.
    for (const r of done.rules) expect(r.provenance.length).toBeGreaterThan(0);
    expect(done.rules.find((r) => r.id === 'R1')).toMatchObject({
      mandatory: true,
      provenance: [
        { kind: 'skill', name: 'favorites-checks', revision: 1, stepIndex: 0, required: true },
      ],
    });
    expect(done.rules.find((r) => r.id === 'R6')!.provenance[0]).toMatchObject({
      kind: 'knowledge',
      documentId: DEFECT,
      role: 'historical_defect',
    });
    expect(done.rules.find((r) => r.id === 'R7')!.applicability).toEqual({
      status: 'not_applicable',
      code: 'platform_unsupported',
      detail: 'Yerel mobil hedef yok',
    });
    // The server found the value conflict the model did not list; the stronger source is suggested.
    expect(done.conflicts).toEqual([
      expect.objectContaining({
        id: 'C1',
        ruleIds: ['R2', 'R3'],
        kind: 'value_mismatch',
        suggestedRuleId: 'R2',
        resolution: { status: 'unresolved' },
      }),
    ]);
    expect(done.quality).toMatchObject({
      draftValid: true,
      mandatory: { total: 2, preserved: 1, missing: [{ name: 'favorites-checks', stepIndex: 1 }] },
      unsourcedRules: 0,
      unresolvedConflicts: 1,
      notApplicable: 1,
    });
    expect(done.counts).toMatchObject({
      rules: 6,
      merged: 1,
      conflicts: 1,
      unresolvedConflicts: 1,
    });

    // The invalid submission was refused with its reasons, the valid one accepted.
    const results = provider.toolResults.filter((r) => r.tool === 'skill.compose');
    expect(results[0]!.result).toMatchObject({ isError: true, code: 'composition_invalid' });
    expect(results[0]!.result!.text).toContain('yok-boyle-skill');
    expect(results[0]!.result!.text).toContain('K99');
    expect(results[1]!.result!.isError).toBeUndefined();
    expect(results[1]!.result!.text).toContain('Favori listesini doğrula');

    // The SKILL.md is an ordinary skill draft carrying the composition; the library has no such skill.
    const draft = WorkspaceDraft.parse(
      (await app.inject({ method: 'GET', url: `/api/workspace-drafts/${done.draftId}` })).json(),
    );
    expect(draft).toMatchObject({
      kind: 'skill',
      name: done.targetName,
      compositionId: done.id,
      valid: true,
      lastEditor: 'agent',
    });
    expect(
      (await app.inject({ method: 'GET', url: `/api/skills/${done.targetName}` })).statusCode,
    ).toBe(404);

    // Events carry ids, codes and counts only.
    const updates = ofType(events, 'composition.updated').filter(
      (e) => e.payload.compositionId === done.id,
    );
    expect(updates.length).toBeGreaterThan(9);
    expect(updates.at(-1)!.payload).toMatchObject({
      status: 'needs_resolution',
      revision: done.revision,
    });
    for (const e of updates)
      expect(JSON.stringify(e.payload)).not.toMatch(/500 ilan|Favori ekleme/);

    // The composer got the knowledge as untrusted data and the roles; its usage is logged.
    const prompt = provider.calls.find((c) => c.prompt.includes(done.id))!.prompt;
    expect(prompt).toContain('<context_data trust="untrusted">');
    expect(prompt).toContain('GEÇMİŞ hata: regresyon adayı');
    expect(prompt).toContain('(ZORUNLU)');
    const usage = (
      await app.inject({ method: 'GET', url: `/api/knowledge/conversations/${conversation.id}` })
    ).json() as {
      usedSources: Array<{ document: { documentId: string } }>;
    };
    expect(usage.usedSources.map((s) => s.document.documentId)).toEqual(
      expect.arrayContaining([RULE, DEFECT]),
    );

    const list = CompositionListResponse.parse(
      (
        await app.inject({
          method: 'GET',
          url: `/api/conversations/${conversation.id}/compositions`,
        })
      ).json(),
    );
    expect(list.items.map((c) => c.id)).toEqual([done.id]);
  });

  it('the user resolves conflicts and customises; mandatory rules are protected; then the draft is saved through the approval path and pinned', async () => {
    const built = await setup();
    const { app, provider } = built;
    provider.script = byAgent(provider, { 'skill-architect': composer });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    let record = await settled(
      app,
      (
        await compose(app, {
          conversationId: conversation.id,
          task: TASK,
          baseSkills: ['favorites-checks'],
        })
      ).id,
    );
    const url = `/api/compositions/${record.id}`;

    // Stale revision: 409 stale_revision, nothing changes.
    const stale = await post(app, `${url}/customize`, {
      ops: [{ op: 'mark_applicable', ruleId: 'R7' }],
      baseRevision: record.revision - 1,
    });
    expectApiError(stale, 409, 'conflict');
    expect(stale.json().error.details).toEqual(
      expect.arrayContaining([{ path: 'kind', message: 'stale_revision' }]),
    );

    // A mandatory rule cannot be removed nor relaxed.
    for (const op of [
      { op: 'remove_rule', ruleId: 'R1' },
      { op: 'set_mandatory', ruleId: 'R1', mandatory: false },
    ])
      expectApiError(
        await post(app, `${url}/customize`, { ops: [op], baseRevision: record.revision }),
        409,
        'mandatory_rule_protected',
      );
    // Dropping every rule of a conflict that holds a mandatory rule is refused the same way —
    // here the conflict's rules are optional, so keep_one works.
    const resolved = await post(app, `${url}/conflicts/C1/resolve`, {
      choice: 'keep_one',
      keptRuleId: 'R2',
      note: 'Jira kuralı geçerli',
      baseRevision: record.revision,
    });
    expect(resolved.statusCode, resolved.body).toBe(200);
    record = ComposedSkill.parse(resolved.json());
    expect(record.conflicts[0]!.resolution).toMatchObject({
      status: 'resolved',
      choice: 'keep_one',
      keptRuleId: 'R2',
      by: 'user',
    });
    expect(record.rules.find((r) => r.id === 'R3')).toBeUndefined();
    let draft = app.studio.agents.drafts.get(record.draftId!);
    expect(draft.content).not.toContain('100 ilanı');
    expect(draft.lastEditor).toBe('user');

    // The missing required step comes back as a mandatory rule with its skill source.
    const custom = await post(app, `${url}/customize`, {
      ops: [
        {
          op: 'add_rule',
          text: 'Favori listesini doğrula: listede ilanı gör',
          section: 'workflow',
          mandatory: false,
          sources: [{ kind: 'skill', name: 'favorites-checks', stepIndex: 1 }],
        },
        {
          op: 'edit_rule',
          ruleId: 'R6',
          text: 'Favori silindikten sonra sayaç hemen güncellenmeli',
        },
      ],
      reason: 'eksik zorunlu adım',
      baseRevision: record.revision,
    });
    expect(custom.statusCode, custom.body).toBe(200);
    record = ComposedSkill.parse(custom.json());
    expect(record.status).toBe('ready');
    expect(record.quality!.mandatory).toMatchObject({ total: 2, preserved: 2, missing: [] });
    const added = record.rules.find((r) => r.text.startsWith('Favori listesini'))!;
    expect(added).toMatchObject({ mandatory: true, id: 'R8' });
    expect(record.rules.find((r) => r.id === 'R6')!.provenance.map((p) => p.kind)).toEqual([
      'knowledge',
      'user',
    ]);
    expect(record.customizations.map((c) => c.op)).toEqual([
      'resolve_conflict',
      'add_rule',
      'edit_rule',
    ]);
    draft = app.studio.agents.drafts.get(record.draftId!);
    expect(draft.content).toContain('- Favori listesini doğrula: listede ilanı gör (zorunlu)');
    expect(draft.content).toContain('sayaç hemen güncellenmeli');

    // Pinning: the run's version is fixed with its sha256; later edits do not change it.
    const pin = app.studio.agents.drafts.pin(record.draftId!);
    expect(pin).toMatchObject({
      source: 'draft',
      name: record.targetName,
      iteration: draft.iteration,
    });
    expect(pin.sha256).toBe(createHash('sha256').update(draft.content, 'utf8').digest('hex'));
    const ref = `draft:${pin.source === 'draft' ? pin.draftId : ''}@${draft.iteration}`;
    const before = app.studio.agents.skillPort.get(ref)!;
    expect(before.markdown).toBe(draft.content);
    await app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: { content: `${draft.content}\n<!-- sonradan -->\n`, baseIteration: draft.iteration },
    });
    expect(app.studio.agents.skillPort.get(ref)!.markdown).toBe(before.markdown);
    expect(app.studio.agents.skillPort.get(`draft:${draft.id}@999`)).toBeUndefined();
    // A library revision pins the same way: name@revision.
    expect(app.studio.agents.skillPort.get('favorites-checks@1')!.markdown).toBe(FAVORITES);
    expect(app.studio.agents.skillPort.get('favorites-checks@7')).toBeUndefined();

    // Saving goes through the existing draft save (K-146); the composition records the revision.
    const saved = await post(app, `/api/workspace-drafts/${draft.id}/save`, {});
    expect(saved.statusCode, saved.body).toBe(200);
    record = ComposedSkill.parse((await app.inject({ method: 'GET', url })).json());
    expect(record.savedRevision).toBe(1);
  });

  it('QA #420: a later skill.compose on a finished composition does not overwrite the user’s customisation', async () => {
    const built = await setup();
    const { app, provider } = built;
    provider.script = byAgent(provider, { 'skill-architect': composer });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    let record = await settled(
      app,
      (
        await compose(app, {
          conversationId: conversation.id,
          task: TASK,
          baseSkills: ['favorites-checks'],
        })
      ).id,
    );
    // The user customises: their rule is written into the SKILL.md as the user's edit.
    const custom = await post(app, `/api/compositions/${record.id}/customize`, {
      ops: [
        {
          op: 'add_rule',
          text: 'Kullanıcının eklediği özel kural',
          section: 'rules',
          mandatory: false,
          sources: [{ kind: 'user' }],
        },
      ],
      baseRevision: record.revision,
    });
    expect(custom.statusCode, custom.body).toBe(200);
    record = ComposedSkill.parse(custom.json());
    const before = app.studio.agents.drafts.get(record.draftId!);
    expect(before.lastEditor).toBe('user');
    expect(before.content).toContain('Kullanıcının eklediği özel kural');

    // A later run of the architect submits again; it never saw the user's edit.
    const module = app.studio.agents.tools.moduleOf('skill.compose')!;
    const tool = module.build({
      conversationId: conversation.id,
      messageId: null,
      runId: 'later-run',
      rootRunId: 'later-run',
      agentId: 'skill-architect',
    } as never)['skill.compose']!()!;
    const result = await tool.run({
      compositionId: record.id,
      targetName: record.targetName,
      rules: [
        {
          id: 'R1',
          text: 'Favori ekleme adımı: ilanı favoriye ekle',
          section: 'workflow',
          mandatory: true,
          sources: [{ kind: 'skill', name: 'favorites-checks', stepIndex: 0 }],
          mergedFrom: [],
        },
      ],
      conflicts: [],
      notApplicable: [],
      markdown: skillText(record.targetName, ['Ajanın yeni kuralı']),
    });
    // K-280 (J #403) is stricter than K-288: a finished composition takes no new submission at
    // all, so the later run is refused and the user's customisation stands untouched.
    expect(result.isError).toBe(true);
    const after = app.studio.agents.drafts.get(record.draftId!);
    expect(after.content).toBe(before.content);
    expect(after.lastEditor).toBe('user');
    expect(after.openProposals ?? 0).toBe(0);
  });

  it('knowledge off: the knowledge stages are skipped with their code, the gap is recorded, the pipeline goes on', async () => {
    const built = await setup(false);
    const { app, provider } = built;
    provider.script = byAgent(provider, {
      'skill-architect': (input) => {
        const compositionId = compositionIdOf(input);
        const targetName = targetOf(input);
        return [
          {
            tool: 'skill.compose',
            args: {
              compositionId,
              targetName,
              rules: [
                {
                  id: 'R1',
                  text: 'Favori ekleme adımı: ilanı favoriye ekle',
                  section: 'workflow',
                  mandatory: true,
                  sources: [{ kind: 'user' }],
                },
              ],
              markdown: skillText(targetName, []),
            },
          },
          { text: 'tamam' },
        ];
      },
    });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const done = await settled(
      app,
      (await compose(app, { conversationId: conversation.id, task: TASK })).id,
    );
    const stage = (name: string) => done.stages.find((s) => s.stage === name)!;
    expect(stage('standards')).toMatchObject({
      status: 'skipped',
      code: 'knowledge_disabled',
      count: 0,
    });
    expect(stage('defects')).toMatchObject({ status: 'skipped', code: 'knowledge_disabled' });
    expect(done.gaps.missingKnowledge.map((g) => [g.area, g.reason])).toEqual([
      ['qa_standards', 'knowledge_disabled'],
      ['business_rules', 'knowledge_disabled'],
      ['historical_defects', 'knowledge_disabled'],
    ]);
    expect(done.knowledge).toEqual([]);
    // favorites-checks was discovered but no rule cites it: its required steps are not demanded.
    expect(done.status).toBe('ready');
    expect(done.candidates.find((c) => c.name === 'favorites-checks')!.decision).toBe('rejected');
  });

  it('full_local: no company knowledge goes to the model; the stages say why', async () => {
    const built = await setup();
    const { app, provider, hs } = built;
    provider.script = byAgent(provider, { 'skill-architect': [{ text: 'gönderim yok' }] });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    await app.inject({
      method: 'PUT',
      url: `/api/knowledge/conversations/${conversation.id}`,
      payload: { enabled: true, privacyMode: 'full_local' },
    });
    const recalls = hs.recalls().length;
    const done = await settled(
      app,
      (await compose(app, { conversationId: conversation.id, task: TASK })).id,
    );
    expect(hs.recalls().length).toBe(recalls);
    expect(done.stages.find((s) => s.stage === 'standards')).toMatchObject({
      status: 'skipped',
      code: 'not_permitted',
    });
    expect(done.knowledge).toEqual([]);
    const prompt = provider.calls.find((c) => c.prompt.includes(done.id))!.prompt;
    expect(prompt).not.toContain('500 ilan');
    // The composer never submitted: the composition fails honestly.
    expect(done.status).toBe('failed');
    expect(done.stages.find((s) => s.stage === 'composition')).toMatchObject({
      status: 'failed',
      code: 'no_submission',
    });
    expect(done.stages.find((s) => s.stage === 'qa_review')).toMatchObject({
      status: 'skipped',
      code: 'not_reached',
    });
  });

  it('one running composition per conversation; cancel stops its run; unknown conversation is 404', async () => {
    const built = await setup(false);
    const { app, provider } = built;
    provider.script = (input, call) =>
      /compositionId/.test(input.prompt) ? stall()(input, call) : provider.echo(input);
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const first = await compose(app, { conversationId: conversation.id, task: TASK });
    await waitFor(() =>
      app.studio.agents.runs
        .listByConversation(conversation.id)
        .some((r) => r.status === 'running'),
    );
    expectApiError(
      await post(app, '/api/compositions', { conversationId: conversation.id, task: TASK }),
      409,
      'conversation_busy',
    );
    expectApiError(
      await post(app, '/api/compositions', { conversationId: 'yok', task: TASK }),
      404,
      'not_found',
    );
    const cancelled = ComposedSkill.parse(
      (await post(app, `/api/compositions/${first.id}/cancel`, {})).json(),
    );
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.stages.find((s) => s.stage === 'composition')).toMatchObject({
      status: 'failed',
      code: 'cancelled',
    });
    const run = app.studio.agents.runs.get(cancelled.agentRunId!)!;
    await waitFor(() => app.studio.agents.runs.get(run.id)!.status !== 'running');
    expect(app.studio.agents.runs.get(run.id)!.status).toBe('cancelled');
    // Idempotent.
    expect(
      ComposedSkill.parse((await post(app, `/api/compositions/${first.id}/cancel`, {})).json())
        .status,
    ).toBe('cancelled');
  });

  it('§8 standard proposals: one separate skill draft per skill; nothing saved; unknown skills reported', async () => {
    const built = await setup(false);
    const { app } = built;
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const res = await post(app, '/api/skills/standard-proposals', {
      conversationId: conversation.id,
      skills: ['favorites-checks', 'api-contract', 'yok-skill'],
      instruction: 'Hata bulursan iki kere doğrula.',
    });
    expect(res.statusCode, res.body).toBe(202);
    const body = StandardProposalResponse.parse(res.json());
    expect(body.items.map((i) => [i.skill, i.draftId !== null, i.reason])).toEqual([
      ['favorites-checks', true, null],
      ['api-contract', true, null],
      ['yok-skill', false, 'missing'],
    ]);
    const drafts = body.items.flatMap((i) =>
      i.draftId ? [app.studio.agents.drafts.get(i.draftId)] : [],
    );
    expect(new Set(drafts.map((d) => d.id)).size).toBe(2);
    for (const d of drafts) {
      expect(d.content).toContain('## Kurallar\n\n- Hata bulursan iki kere doğrula.');
      expect(d.baseRevision).toBe(1);
      expect(d.status).toBe('draft');
    }
    // The library is unchanged.
    const lib = (
      await app.inject({ method: 'GET', url: '/api/skills/favorites-checks' })
    ).json() as {
      markdown: string;
      skill: { revision: number };
    };
    expect(lib.skill.revision).toBe(1);
    expect(lib.markdown).not.toContain('iki kere');
  });
});

/* ------------------------------------------------- FAZ 8 fix wave: #422 */

/** A composition brought to `ready`: C1 resolved, the missing required step added back. */
async function readyComposition(built: Built): Promise<ComposedSkill> {
  const { app, provider } = built;
  provider.script = byAgent(provider, { 'skill-architect': composer });
  const conversation = (await createDone(app, 'merhaba')).conversation;
  let record = await settled(
    app,
    (
      await compose(app, {
        conversationId: conversation.id,
        task: TASK,
        baseSkills: ['favorites-checks'],
      })
    ).id,
  );
  const url = `/api/compositions/${record.id}`;
  const resolved = await post(app, `${url}/conflicts/C1/resolve`, {
    choice: 'keep_one',
    keptRuleId: 'R2',
    baseRevision: record.revision,
  });
  expect(resolved.statusCode, resolved.body).toBe(200);
  record = ComposedSkill.parse(resolved.json());
  const added = await post(app, `${url}/customize`, {
    ops: [
      {
        op: 'add_rule',
        text: 'Favori listesini doğrula: listede ilanı gör',
        section: 'workflow',
        mandatory: false,
        sources: [{ kind: 'skill', name: 'favorites-checks', stepIndex: 1 }],
      },
    ],
    baseRevision: record.revision,
  });
  expect(added.statusCode, added.body).toBe(200);
  record = ComposedSkill.parse(added.json());
  expect(record.status).toBe('ready');
  return record;
}

describe('FAZ 8 fix #422: mandatory rules are protected in text and applicability', () => {
  it('the model cannot mark a mandatory rule not applicable', async () => {
    const built = await setup();
    const { app, provider } = built;
    provider.script = byAgent(provider, {
      'skill-architect': (input) => {
        const steps = composer(input);
        const valid = (steps[1] as { args: unknown }).args as ComposeSkillSubmission;
        // R1 cites a required step: it is mandatory whatever the model says.
        const waived = {
          ...valid,
          notApplicable: [{ ruleId: 'R1', code: 'tool_unavailable', detail: 'araç yok' }],
        };
        return [{ tool: 'skill.compose', args: waived }, ...steps.slice(1)];
      },
    });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const done = await settled(
      app,
      (
        await compose(app, {
          conversationId: conversation.id,
          task: TASK,
          baseSkills: ['favorites-checks'],
        })
      ).id,
    );
    const results = provider.toolResults.filter((r) => r.tool === 'skill.compose');
    expect(results[0]!.result).toMatchObject({ isError: true, code: 'composition_invalid' });
    expect(results[0]!.result!.text).toContain('R1 zorunlu bir kural');
    expect(done.rules.find((r) => r.id === 'R1')!.applicability).toEqual({
      status: 'applicable',
    });
  });

  it('the user marks a mandatory rule not applicable only with a recorded reason', async () => {
    const built = await setup();
    let record = await readyComposition(built);
    const url = `/api/compositions/${record.id}/customize`;
    const op = { op: 'mark_not_applicable', ruleId: 'R1', code: 'other', detail: 'yok' };
    expectApiError(
      await post(built.app, url, { ops: [op], baseRevision: record.revision }),
      409,
      'mandatory_rule_protected',
    );
    const ok = await post(built.app, url, {
      ops: [op],
      reason: 'Bu sürümde favori ekleme kapalı',
      baseRevision: record.revision,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    record = ComposedSkill.parse(ok.json());
    expect(record.rules.find((r) => r.id === 'R1')!.applicability.status).toBe('not_applicable');
    expect(record.customizations.at(-1)).toMatchObject({
      op: 'mark_not_applicable',
      ruleId: 'R1',
      by: 'user',
      reason: 'Bu sürümde favori ekleme kapalı',
    });
  });

  it('a mandatory rule may be reworded, not replaced or relaxed; it keeps its source and mark', async () => {
    const built = await setup();
    let record = await readyComposition(built);
    const url = `/api/compositions/${record.id}/customize`;
    for (const text of ['Bu adım atlanabilir', 'Favori ekleme adımı: ilanı favoriye eklenmez'])
      expectApiError(
        await post(built.app, url, {
          ops: [{ op: 'edit_rule', ruleId: 'R1', text }],
          baseRevision: record.revision,
        }),
        409,
        'mandatory_rule_protected',
      );
    const ok = await post(built.app, url, {
      ops: [
        { op: 'edit_rule', ruleId: 'R1', text: 'Favori ekleme adımı: ilanı mutlaka favoriye ekle' },
      ],
      baseRevision: record.revision,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    record = ComposedSkill.parse(ok.json());
    const r1 = record.rules.find((r) => r.id === 'R1')!;
    expect(r1.mandatory).toBe(true);
    expect(r1.provenance.map((p) => p.kind)).toEqual(['skill', 'user']);
    expect(record.status).toBe('ready');
    expect(record.quality!.mandatory).toMatchObject({ preserved: 2, missingRules: [] });
    const draft = built.app.studio.agents.drafts.get(record.draftId!);
    expect(draft.content).toContain('ilanı mutlaka favoriye ekle** (zorunlu)');
  });

  it('a direct draft PUT that deletes a mandatory line takes the composition out of ready; pin refuses', async () => {
    const built = await setup();
    const { app } = built;
    const record = await readyComposition(built);
    const draft = app.studio.agents.drafts.get(record.draftId!);
    const content = draft.content
      .split('\n')
      .filter((line) => !line.includes('Favori ekleme adımı'))
      .join('\n');
    const put = await app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: { content, baseIteration: draft.iteration },
    });
    expect(put.statusCode, put.body).toBe(200);
    const after = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${record.id}` })).json(),
    );
    expect(after.status).toBe('needs_resolution');
    expect(after.draftIteration).toBe(draft.iteration + 1);
    expect(after.quality!.mandatory).toMatchObject({
      total: 2,
      preserved: 1,
      missing: [{ name: 'favorites-checks', stepIndex: 0 }],
      missingRules: ['R1'],
    });
    expect(after.stages.find((s) => s.stage === 'qa_review')!.code).toBe('mandatory_rule_missing');
    // pin() refuses this text: faz8-integration "FAZ 8 fix #422".
    // Putting the line back makes it ready again.
    const back = await app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: { content: draft.content, baseIteration: draft.iteration + 1 },
    });
    expect(back.statusCode, back.body).toBe(200);
    const restored = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${record.id}` })).json(),
    );
    expect(restored.status).toBe('ready');
  });

  it('a conflict resolution that drops a mandatory rule is refused', async () => {
    const built = await setup();
    const { app, provider } = built;
    provider.script = byAgent(provider, {
      'skill-architect': (input) => {
        const steps = composer(input);
        const valid = (steps[1] as { args: unknown }).args as ComposeSkillSubmission;
        // R1 (mandatory, required step) declared in conflict with R4.
        return [
          {
            tool: 'skill.compose',
            args: {
              ...valid,
              conflicts: [
                { id: 'C1', ruleIds: ['R1', 'R4'], kind: 'priority', summary: 'Hangisi önce?' },
              ],
            },
          },
          { text: 'tamam' },
        ];
      },
    });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const record = await settled(
      app,
      (
        await compose(app, {
          conversationId: conversation.id,
          task: TASK,
          baseSkills: ['favorites-checks'],
        })
      ).id,
    );
    const conflict = record.conflicts.find((c) => c.ruleIds.includes('R1'))!;
    const url = `/api/compositions/${record.id}/conflicts/${conflict.id}/resolve`;
    for (const payload of [{ choice: 'drop_all' }, { choice: 'keep_one', keptRuleId: 'R4' }])
      expectApiError(
        await post(app, url, { ...payload, baseRevision: record.revision }),
        409,
        'mandatory_rule_protected',
      );
    const kept = await post(app, url, {
      choice: 'keep_one',
      keptRuleId: 'R1',
      baseRevision: record.revision,
    });
    expect(kept.statusCode, kept.body).toBe(200);
    expect(ComposedSkill.parse(kept.json()).rules.find((r) => r.id === 'R1')).toBeDefined();
  });
});

/* ------------------------------------------------- FAZ 8 fix wave: #421 */

describe('FAZ 8 fix #421: a submission that became a proposal does not rewrite the composition', () => {
  /**
   * The composer submits, waits until the user has edited the draft by hand, then submits again
   * with an added mandatory rule: that second submission becomes a proposal (K-248).
   */
  async function proposed(built: Built) {
    const { app, provider } = built;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const script: Script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'model', model: 'alpha' };
      const valid = (composer(input)[1] as { args: unknown }).args as ComposeSkillSubmission;
      yield* callTool(input, 'skill.compose', valid, provider.toolResults);
      await gate;
      const second: ComposeSkillSubmission = {
        ...valid,
        rules: [
          ...valid.rules,
          {
            id: 'R8',
            text: 'Favori listesini doğrula: listede ilanı gör',
            section: 'workflow',
            mandatory: true,
            sources: [{ kind: 'skill', name: 'favorites-checks', stepIndex: 1 }],
            mergedFrom: [],
          },
        ],
        markdown: valid.markdown.replace(
          '## Kurallar',
          '2. **Favori listesini doğrula: listede ilanı gör** (zorunlu) — Listeyi aç.\n\n## Kurallar',
        ),
      };
      yield* callTool(input, 'skill.compose', second, provider.toolResults);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    provider.script = (input, call) =>
      agentOf(input) === 'skill-architect' ? script(input, call) : provider.echo(input);
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const started = await compose(app, {
      conversationId: conversation.id,
      task: TASK,
      baseSkills: ['favorites-checks'],
    });
    const first = await settled(app, started.id);
    expect(first.rules.find((r) => r.id === 'R8')).toBeUndefined();
    // The user edits the draft by hand meanwhile.
    const draft = app.studio.agents.drafts.get(first.draftId!);
    const userText = draft.content.replace(
      '## Kalite kapıları',
      '- Kullanıcının elle yazdığı kural\n\n## Kalite kapıları',
    );
    const put = await app.inject({
      method: 'PUT',
      url: `/api/workspace-drafts/${draft.id}`,
      payload: { content: userText, baseIteration: draft.iteration },
    });
    expect(put.statusCode, put.body).toBe(200);
    const edited = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${first.id}` })).json(),
    );
    release();
    await waitFor(() => provider.toolResults.filter((r) => r.tool === 'skill.compose').length >= 2);
    await waitFor(() => {
      const now = app.studio.agents.drafts.get(draft.id);
      return (now.openProposals ?? 0) > 0;
    });
    const after = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${first.id}` })).json(),
    );
    return { first, edited, after, draftId: draft.id, userText };
  }

  it('the rules, conflicts and quality stay those of the draft; the agent’s rules wait with the proposal', async () => {
    const built = await setup();
    const { app, provider } = built;
    const { edited, after, draftId, userText } = await proposed(built);
    // The draft is the user's; the record still describes it.
    expect(app.studio.agents.drafts.get(draftId).content).toBe(userText);
    expect(after.rules).toEqual(edited.rules);
    expect(after.conflicts).toEqual(edited.conflicts);
    expect(after.quality).toEqual(edited.quality);
    expect(after.rules.find((r) => r.id === 'R8')).toBeUndefined();
    const proposal = app.studio.agents.drafts.proposals(draftId)[0]!;
    expect(after.proposed).toMatchObject({ proposalId: proposal.id });
    expect(after.proposed!.rules.find((r) => r.id === 'R8')).toMatchObject({ mandatory: true });
    // An open proposal waits for the user.
    expect(after.status).toBe('needs_resolution');
    const result = provider.toolResults.filter((r) => r.tool === 'skill.compose')[1]!.result!;
    expect(result.text).toContain('öneri');
    expect(result.text).toContain('Zorunlu adımlar korundu (2/2)');
  });

  it('accepting the proposal moves its rules in and re-checks against the merged text', async () => {
    const built = await setup();
    const { app } = built;
    const { draftId } = await proposed(built);
    const draft = app.studio.agents.drafts.get(draftId);
    const proposal = app.studio.agents.drafts.proposals(draftId)[0]!;
    const decided = await post(
      app,
      `/api/workspace-drafts/${draftId}/proposals/${proposal.id}/decide`,
      {
        baseIteration: draft.iteration,
        decisions: proposal.hunks.map((h) => ({ hunkId: h.id, decision: 'accept' })),
      },
    );
    expect(decided.statusCode, decided.body).toBe(200);
    const merged = app.studio.agents.drafts.get(draftId);
    expect(merged.content).toContain('Favori listesini doğrula');
    expect(merged.content).toContain('Kullanıcının elle yazdığı kural');
    const record = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${draft.compositionId}` })).json(),
    );
    expect(record.proposed ?? null).toBeNull();
    expect(record.rules.find((r) => r.id === 'R8')).toMatchObject({ mandatory: true });
    expect(record.draftIteration).toBe(merged.iteration);
    expect(record.quality!.mandatory).toMatchObject({ total: 2, preserved: 2, missing: [] });
  });

  it('rejecting the proposal drops its rules; the record stays that of the user’s draft', async () => {
    const built = await setup();
    const { app } = built;
    const { edited, draftId, userText } = await proposed(built);
    const draft = app.studio.agents.drafts.get(draftId);
    const proposal = app.studio.agents.drafts.proposals(draftId)[0]!;
    const decided = await post(
      app,
      `/api/workspace-drafts/${draftId}/proposals/${proposal.id}/decide`,
      {
        baseIteration: draft.iteration,
        decisions: proposal.hunks.map((h) => ({ hunkId: h.id, decision: 'reject' })),
      },
    );
    expect(decided.statusCode, decided.body).toBe(200);
    expect(app.studio.agents.drafts.get(draftId).content).toBe(userText);
    const record = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${draft.compositionId}` })).json(),
    );
    expect(record.proposed ?? null).toBeNull();
    expect(record.rules).toEqual(edited.rules);
    expect(record.quality).toEqual(edited.quality);
  });
});

describe('FAZ 8 fix #437 (K-311): a composition with an unresolved conflict is not saved to the library', () => {
  async function composed() {
    const built = await setup();
    const { app, provider } = built;
    provider.script = byAgent(provider, { 'skill-architect': composer });
    const conversation = (await createDone(app, 'merhaba')).conversation;
    const record = await settled(
      app,
      (
        await compose(app, {
          conversationId: conversation.id,
          task: TASK,
          baseSkills: ['favorites-checks'],
        })
      ).id,
    );
    // C1: "en fazla 500" (R2) against "en fazla 100" (R3), both optional.
    expect(record.conflicts.map((c) => [c.id, c.resolution.status])).toEqual([
      ['C1', 'unresolved'],
    ]);
    return { ...built, record };
  }
  const detailsOf = (res: { json: () => { error: { details?: unknown } } }) =>
    parseUnresolvedConflictsDetail(
      res.json().error.details as Array<{ path: string; message: string }>,
    );

  it('the save is refused with the open conflicts; naming a wrong id does not help; the library is untouched', async () => {
    const { app, record } = await composed();
    const save = `/api/workspace-drafts/${record.draftId}/save`;
    const refused = await post(app, save, {});
    expectApiError(refused, 409, 'composition_unresolved_conflicts');
    expect(detailsOf(refused)).toEqual({
      compositionId: record.id,
      conflictIds: ['C1'],
      mandatoryConflictIds: [],
    });
    expect(refused.json().error.details).toContainEqual({ path: 'mandatoryCount', message: '0' });
    expectApiError(
      await post(app, save, { acceptUnresolvedConflictIds: ['C2'] }),
      409,
      'composition_unresolved_conflicts',
    );
    expect(
      (await app.inject({ method: 'GET', url: `/api/skills/${record.targetName}` })).statusCode,
    ).toBe(404);
    expect(app.studio.agents.drafts.get(record.draftId!).status).not.toBe('saved');
  });

  it('a conflict touching a mandatory rule is never accepted unresolved', async () => {
    const { app, record } = await composed();
    const raised = await post(app, `/api/compositions/${record.id}/customize`, {
      ops: [{ op: 'set_mandatory', ruleId: 'R2', mandatory: true }],
      baseRevision: record.revision,
    });
    expect(raised.statusCode, raised.body).toBe(200);
    const refused = await post(app, `/api/workspace-drafts/${record.draftId}/save`, {
      acceptUnresolvedConflictIds: ['C1'],
    });
    expectApiError(refused, 409, 'composition_unresolved_conflicts');
    expect(detailsOf(refused)).toMatchObject({ conflictIds: ['C1'], mandatoryConflictIds: ['C1'] });
    expect(refused.json().error.details).toContainEqual({ path: 'mandatoryCount', message: '1' });
    // An agent's save never accepts, whatever is passed.
    expect(() =>
      app.studio.agents.drafts.save(record.draftId!, {
        origin: 'agent',
        acceptUnresolvedConflictIds: ['C1'],
      }),
    ).toThrow(expect.objectContaining({ code: 'composition_unresolved_conflicts' }));
  });

  it('an optional conflict the user names one by one is accepted; the acceptance is recorded on the composition and in the revision', async () => {
    const { app, record } = await composed();
    // An agent cannot accept an optional one either.
    expect(() =>
      app.studio.agents.drafts.save(record.draftId!, {
        origin: 'agent',
        acceptUnresolvedConflictIds: ['C1'],
      }),
    ).toThrow(expect.objectContaining({ code: 'composition_unresolved_conflicts' }));
    const saved = await post(app, `/api/workspace-drafts/${record.draftId}/save`, {
      acceptUnresolvedConflictIds: ['C1'],
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(WorkspaceDraft.parse(saved.json())).toMatchObject({ status: 'saved', savedRevision: 1 });
    const after = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${record.id}` })).json(),
    );
    expect(after.savedRevision).toBe(1);
    // The conflict stays what it is: accepted, not resolved.
    expect(after.conflicts[0]!.resolution.status).toBe('unresolved');
    expect(after.customizations.filter((c) => c.op === 'accept_unresolved_conflict')).toEqual([
      expect.objectContaining({ conflictId: 'C1', ruleId: null, by: 'user' }),
    ]);
    const skill = (
      await app.inject({ method: 'GET', url: `/api/skills/${record.targetName}` })
    ).json();
    expect(skill.revisions).toHaveLength(1);
    expect(skill.revisions[0].note).toContain('çözülmeden kabul edilen çelişkiler: C1');
  });

  it('a resolved composition saves without any acceptance (the earlier path is unchanged)', async () => {
    const { app, record } = await composed();
    const resolved = await post(app, `/api/compositions/${record.id}/conflicts/C1/resolve`, {
      choice: 'keep_all',
      baseRevision: record.revision,
    });
    expect(resolved.statusCode, resolved.body).toBe(200);
    const saved = await post(app, `/api/workspace-drafts/${record.draftId}/save`, {});
    expect(saved.statusCode, saved.body).toBe(200);
    const after = ComposedSkill.parse(
      (await app.inject({ method: 'GET', url: `/api/compositions/${record.id}` })).json(),
    );
    expect(after.customizations.some((c) => c.op === 'accept_unresolved_conflict')).toBe(false);
  });

  it('the shared helper counts open and mandatory conflicts', () => {
    const rule = (id: string, mandatory: boolean) =>
      ({ id, mandatory }) as unknown as ComposedSkill['rules'][number];
    const conflict = (id: string, ruleIds: string[], status: 'unresolved' | 'resolved') =>
      ({
        id,
        ruleIds,
        resolution:
          status === 'unresolved'
            ? { status }
            : { status, choice: 'keep_all', keptRuleId: null, by: 'user', note: null, at: '' },
      }) as unknown as ComposedSkill['conflicts'][number];
    expect(
      unresolvedConflicts({
        rules: [rule('R1', true), rule('R2', false), rule('R3', false), rule('R4', false)],
        conflicts: [
          conflict('C1', ['R1', 'R2'], 'unresolved'),
          conflict('C2', ['R3', 'R4'], 'unresolved'),
          conflict('C3', ['R1', 'R3'], 'resolved'),
        ],
      }),
    ).toEqual({ ids: ['C1', 'C2'], mandatoryIds: ['C1'] });
  });
});
