import {
  ComposedSkill,
  countComposition,
  countGraphTasks,
  DEFAULT_PARALLEL_POLICY,
  DraftProposal,
  GraphTask,
  GraphTaskSpec,
  TaskGraph,
  type ComposedRule,
  type PinnedSkill,
  type ProposalHunk,
  type RuleConflict,
} from '@studio/contracts';

/*
 * Test helpers only: FAZ 8 composition, graph and proposal records as the server would send
 * them. Every builder parses its result against the contract schema, so a fixture cannot drift
 * from the contract while the server endpoints do not exist yet.
 */

const T0 = Date.UTC(2026, 11, 20, 9, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
export const SHA_B = 'b'.repeat(64);

export function composedRule(id: string, over: Partial<ComposedRule> = {}): ComposedRule {
  return {
    id,
    text: `Kural ${id}`,
    section: 'rules',
    mandatory: false,
    provenance: [
      {
        kind: 'skill',
        name: 'professional-qa',
        revision: 3,
        stepIndex: null,
        sectionId: null,
        required: false,
      },
    ],
    mergedFrom: [],
    applicability: { status: 'applicable' },
    conflictIds: [],
    ...over,
  };
}

export function ruleConflict(id: string, over: Partial<RuleConflict> = {}): RuleConflict {
  return {
    id,
    ruleIds: ['R2', 'R3'],
    kind: 'value_mismatch',
    summary: 'Zaman aşımı değerleri uyuşmuyor.',
    suggestedRuleId: 'R2',
    resolution: { status: 'unresolved' },
    ...over,
  };
}

/** A composition that has written its draft and is waiting for one conflict decision. */
export function composedSkill(id = 'comp-1', over: Partial<ComposedSkill> = {}): ComposedSkill {
  const rules: ComposedRule[] = over.rules ?? [
    composedRule('R1', {
      text: 'Favoriye ekleme sonrası liste yenilenir.',
      section: 'workflow',
      mandatory: true,
      provenance: [
        {
          kind: 'skill',
          name: 'professional-qa',
          revision: 3,
          stepIndex: 1,
          sectionId: 'workflow',
          required: true,
        },
        {
          kind: 'knowledge',
          label: 'K1',
          documentId: 'jira/s0000abcd/FAV-12',
          role: 'business_rule',
          verification: 'source',
        },
      ],
      mergedFrom: ['R4'],
    }),
    composedRule('R2', {
      text: 'Yanıt süresi 2 saniyeyi geçmez.',
      conflictIds: ['C1'],
      provenance: [{ kind: 'jira', readId: 'read-1', criterionId: 'AC-2' }],
    }),
    composedRule('R3', {
      text: 'Yanıt süresi 5 saniyeyi geçmez.',
      conflictIds: ['C1'],
      provenance: [
        {
          kind: 'knowledge',
          label: 'K2',
          documentId: 'jira/s0000abcd/FAV-7',
          role: 'historical_defect',
          verification: 'derived',
        },
      ],
    }),
    composedRule('R5', {
      text: 'Mobil cihazda dokunma hedefleri denetlenir.',
      applicability: {
        status: 'not_applicable',
        code: 'platform_unsupported',
        detail: 'Bu ortamda mobil tarayıcı yok.',
      },
      provenance: [{ kind: 'user', messageId: 'm1' }],
    }),
  ];
  const conflicts = over.conflicts ?? [ruleConflict('C1')];
  const candidates = over.candidates ?? [];
  const knowledge = over.knowledge ?? [];
  return ComposedSkill.parse({
    id,
    conversationId: 'c1',
    graphId: null,
    graphTaskId: null,
    agentRunId: 'run-architect',
    task: 'Favoriler için göreve özel skill.',
    targetName: 'favoriler-gorev-skill',
    status: 'needs_resolution',
    stages: [
      {
        stage: 'discovery',
        status: 'done',
        code: null,
        count: 2,
        startedAt: at(0),
        finishedAt: at(1),
      },
      {
        stage: 'defects',
        status: 'skipped',
        code: 'knowledge_disabled',
        count: null,
        startedAt: null,
        finishedAt: null,
      },
    ],
    candidates,
    capabilities: [],
    knowledge,
    gaps: { missingCapabilities: [], missingKnowledge: [], uncoveredCriteria: [] },
    rules,
    conflicts,
    customizations: [],
    quality: {
      draftValid: true,
      issueCount: 0,
      mandatory: {
        total: 2,
        preserved: 1,
        missing: [
          { name: 'professional-qa', revision: 3, stepIndex: 4, title: 'Kanıt ekran görüntüsü' },
        ],
      },
      unsourcedRules: 0,
      unresolvedConflicts: 1,
      notApplicable: 1,
    },
    draftId: 'draft-skill',
    draftIteration: 3,
    savedRevision: null,
    counts: countComposition({ candidates, rules, conflicts, knowledge }),
    revision: 4,
    createdAt: at(0),
    updatedAt: at(5),
    ...over,
  });
}

export function graphTask(id: string, over: Partial<GraphTask> = {}): GraphTask {
  return GraphTask.parse({
    ...GraphTaskSpec.parse({
      id,
      title: `Görev ${id}`,
      kind: 'ui_test_planning',
      taskType: 'ui_test',
      agentId: 'ui-test-expert',
      expectedOutput: 'Test sonucu',
      completionCriteria: ['Bitti'],
    }),
    status: 'running',
    waitingOn: null,
    reasonCode: null,
    verdict: null,
    attempts: 1,
    inputRounds: 0,
    agentRunIds: [],
    testRunId: null,
    questionId: null,
    pinnedSkills: [],
    grantedTools: [],
    rationale: null,
    override: null,
    knowledgeRefs: [],
    evidence: { count: 0, ids: [] },
    outputSummary: null,
    queuedAt: at(0),
    startedAt: at(1),
    finishedAt: null,
    durationMs: null,
    ...over,
  });
}

export function taskGraph(id = 'g1', tasks: GraphTask[] = [graphTask('t1')]): TaskGraph {
  return TaskGraph.parse({
    id,
    conversationId: 'c1',
    rootAgentRunId: null,
    selectionId: null,
    title: 'Favoriler',
    goal: 'Favorileri doğrula',
    status: 'running',
    reasonCode: null,
    issues: [],
    policy: DEFAULT_PARALLEL_POLICY,
    tasks,
    edges: [],
    counts: countGraphTasks(tasks),
    knowledge: null,
    revision: 1,
    createdAt: at(0),
    startedAt: at(1),
    finishedAt: null,
  });
}

export const draftPin = (draftId: string, iteration: number): PinnedSkill => ({
  source: 'draft',
  name: 'favoriler-gorev-skill',
  draftId,
  iteration,
  sha256: SHA_B,
});

export function proposalHunk(id: string, over: Partial<ProposalHunk> = {}): ProposalHunk {
  return {
    id,
    oldStart: 3,
    oldLines: 1,
    newStart: 3,
    newLines: 1,
    lines: [
      { kind: 'removed', text: `- eski ${id}`, oldLine: 3, newLine: null },
      { kind: 'added', text: `- yeni ${id}`, oldLine: null, newLine: 3 },
    ],
    sectionId: 'rules',
    status: 'pending',
    ...over,
  };
}

export function draftProposal(id = 'prop-1', over: Partial<DraftProposal> = {}): DraftProposal {
  return DraftProposal.parse({
    id,
    draftId: 'draft-skill',
    conversationId: 'c1',
    author: 'agent',
    agentId: 'skill-architect',
    messageId: 'm2',
    baseIteration: 1,
    status: 'open',
    summary: 'Mobil kontroller eklendi.',
    hunks: [proposalHunk('h1'), proposalHunk('h2')],
    content: 'önerilen metin',
    createdAt: at(10),
    decidedAt: null,
    ...over,
  });
}
