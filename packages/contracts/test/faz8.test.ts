import { describe, expect, it } from 'vitest';
import {
  Environment,
  proxyUrl,
  RunEnvironment,
  sameProxy,
  SaveEnvironmentRequest,
  CustomizationRecord,
  NON_EXECUTING_TASK_KINDS,
  parseUnresolvedConflictsDetail,
  SaveWorkspaceDraftRequest,
  AGENT_TOOLS_MAX,
  AgentCapability,
  AgentDefinition,
  AgentQuestion,
  AgentRun,
  AgentSelectionRationale,
  ComposeSkillSubmission,
  ComposedSkill,
  ConflictKind,
  CustomizationOp,
  DEFAULT_PARALLEL_POLICY,
  DEFAULT_TASK_BUDGET,
  DecideProposalRequest,
  DelegateNeedsInput,
  DraftProposal,
  ErrorCode,
  EXPERT_ROLES,
  ExecutionEvent,
  ExpertRole,
  FeatureMatrixRow,
  GraphLiveView,
  GraphTaskSpec,
  KNOWLEDGE_SOURCE_ROLE_PRIORITY,
  KnowledgePlanSource,
  KnowledgeSourceRole,
  ParallelPolicy,
  PinnedSkill,
  REVIEW_CRITICAL_SCREENS,
  REVIEW_PACKAGE_DIR,
  REVIEW_PACKAGE_FILES,
  REVIEW_PHASE_SCREENSHOTS,
  REVIEW_SCREENS,
  REVIEW_ZIP_NAME,
  ReviewPackageManifest,
  ReviewReport,
  ReviewReverifyInput,
  ReviewSubmission,
  RuleConflict,
  RunDataScope,
  SelectedAgent,
  SetGraphTaskAgentRequest,
  StudioTool,
  TaskGraph,
  TaskGraphSpec,
  TaskType,
  TestRun,
  UpdateWorkspaceDraftRequest,
  WORKSPACE_VIEW_PANELS,
  WorkspaceDraft,
  WorkspaceDraftRevision,
  WorkspacePanel,
  WorkspacePanelKind,
  WorkspaceViewKind,
  WorkspaceViewSuggestion,
  countComposition,
  countGraphTasks,
  dataScopeKey,
  deriveReviewVerdict,
  deriveReviewedResult,
  graphShapeIssues,
  isGraphTaskTerminal,
  knowledgeRolePriority,
  pinnedSkillRef,
  unrunnableClosure,
  type GraphTask,
} from '../src/index.ts';

const T = '2026-12-20T10:00:00.000Z';
const SHA = 'a'.repeat(64);

const spec = (id: string, dependsOn: string[] = [], extra: Record<string, unknown> = {}) => ({
  id,
  title: `Görev ${id}`,
  kind: 'requirement_analysis',
  taskType: 'requirement_analysis',
  agentId: 'requirement-analyst',
  dependsOn,
  expectedOutput: 'Gereksinim listesi',
  completionCriteria: ['Her gereksinim kimlikli'],
  ...extra,
});

function task(id: string, dependsOn: string[] = [], status: GraphTask['status'] = 'pending') {
  const base = GraphTaskSpec.parse(spec(id, dependsOn));
  return {
    ...base,
    status,
    waitingOn: status === 'pending' ? ('dependencies' as const) : null,
    reasonCode: null,
    verdict: null,
    attempts: 0,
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
    queuedAt: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
  } satisfies GraphTask;
}

describe('FAZ 8 graph contract', () => {
  it('fills the model-facing defaults and refuses unknown fields', () => {
    const parsed = GraphTaskSpec.parse(spec('t1'));
    expect(parsed.budget).toEqual(DEFAULT_TASK_BUDGET);
    expect(parsed.requiredTools).toEqual([]);
    expect(parsed.dataScope).toBeNull();
    expect(parsed.allowedContext.dependencyOutputs).toBe(true);
    expect(GraphTaskSpec.safeParse({ ...spec('t1'), status: 'completed' }).success).toBe(false);
    expect(GraphTaskSpec.safeParse(spec('T1')).success).toBe(false);
    expect(GraphTaskSpec.safeParse({ ...spec('t1'), completionCriteria: [] }).success).toBe(false);
  });

  it('finds duplicate, unknown, self and cyclic dependencies', () => {
    const codes = (tasks: Array<{ id: string; dependsOn: string[] }>) =>
      graphShapeIssues(tasks).map((issue) => `${issue.code}:${issue.taskId ?? '-'}`);
    expect(
      codes([
        { id: 'a', dependsOn: [] },
        { id: 'b', dependsOn: ['a'] },
      ]),
    ).toEqual([]);
    expect(codes([])).toEqual(['empty_graph:-']);
    expect(
      codes([
        { id: 'a', dependsOn: [] },
        { id: 'a', dependsOn: [] },
      ]),
    ).toContain('duplicate_task:a');
    expect(codes([{ id: 'a', dependsOn: ['x'] }])).toEqual(['unknown_dependency:a']);
    expect(codes([{ id: 'a', dependsOn: ['a'] }])).toEqual(['self_dependency:a']);
    const cyclic = codes([
      { id: 'a', dependsOn: ['c'] },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['b'] },
      { id: 'd', dependsOn: [] },
      { id: 'e', dependsOn: ['c'] },
    ]);
    expect(cyclic.sort()).toEqual(['cycle:a', 'cycle:b', 'cycle:c', 'cycle:e']);
    expect(codes(Array.from({ length: 25 }, (_, i) => ({ id: `t${i}`, dependsOn: [] })))).toEqual([
      'too_many_tasks:-',
    ]);
  });

  it('closes unrunnable tasks over their dependents only', () => {
    const tasks = [
      { id: 'req', dependsOn: [] },
      { id: 'ui', dependsOn: ['req'] },
      { id: 'api', dependsOn: [] },
      { id: 'report', dependsOn: ['ui', 'api'] },
    ];
    expect([...unrunnableClosure(tasks, ['req'])].sort()).toEqual(['report', 'req', 'ui']);
    expect([...unrunnableClosure(tasks, [])]).toEqual([]);
  });

  it('round-trips a stored graph and counts its tasks', () => {
    const tasks = [task('req', [], 'completed'), task('ui', ['req'], 'running'), task('api')];
    tasks[2]!.status = 'waiting_for_input';
    const graph = {
      id: 'g-1',
      conversationId: 'c-1',
      rootAgentRunId: 'ar-1',
      selectionId: null,
      title: 'İlan verme',
      goal: 'İlan verme sürecini test et',
      status: 'running',
      reasonCode: null,
      issues: [],
      policy: DEFAULT_PARALLEL_POLICY,
      tasks,
      edges: [{ from: 'req', to: 'ui', kind: 'dependency' }],
      counts: countGraphTasks(tasks),
      knowledge: {
        status: 'ready',
        queries: 1,
        documents: 4,
        byRole: { business_rule: 2, historical_defect: 2 },
        uncertainties: 1,
        reusedByTasks: 2,
      },
      revision: 3,
      createdAt: T,
      startedAt: T,
      finishedAt: null,
    };
    const parsed = TaskGraph.parse(graph);
    expect(TaskGraph.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(parsed.counts).toMatchObject({ total: 3, completed: 1, running: 1, waitingForInput: 1 });
    expect(isGraphTaskTerminal('skipped')).toBe(true);
    expect(isGraphTaskTerminal('waiting_for_input')).toBe(false);
    expect(TaskGraphSpec.safeParse({ title: 'x', goal: 'y', tasks: [] }).success).toBe(false);
  });

  it('keeps the isolation invariants literal', () => {
    expect(ParallelPolicy.parse(DEFAULT_PARALLEL_POLICY)).toEqual(DEFAULT_PARALLEL_POLICY);
    const loose = {
      ...DEFAULT_PARALLEL_POLICY,
      isolation: { ...DEFAULT_PARALLEL_POLICY.isolation, tools: 'inherit' },
    };
    expect(ParallelPolicy.safeParse(loose).success).toBe(false);
    expect(
      ParallelPolicy.safeParse({ ...DEFAULT_PARALLEL_POLICY, maxConcurrentTasks: 9 }).success,
    ).toBe(false);
  });

  it('keys data scope locks by environment and account', () => {
    const write = RunDataScope.parse({
      environmentId: 'env-1',
      account: 'SHOP_USER',
      access: 'write',
    });
    expect(dataScopeKey(write)).toBe('env-1::SHOP_USER');
    expect(dataScopeKey({ ...write, account: null })).toBe('env-1::*');
    expect(RunDataScope.safeParse({ ...write, account: 'a b' }).success).toBe(false);
  });

  it('parses the live view and the agent override request', () => {
    const live = GraphLiveView.parse({
      graphId: 'g-1',
      status: 'running',
      revision: 2,
      counts: countGraphTasks([]),
      tasks: [
        {
          taskId: 'ui',
          agentId: 'ui-test-expert',
          status: 'running',
          waitingOn: null,
          waitingFor: [],
          agentRunId: 'ar-2',
          testRunId: 'tr-2',
          skills: [{ source: 'library', name: 'ui-functional-testing', revision: 3, sha256: SHA }],
          knowledgeRefs: ['K1'],
          toolCalls: {
            total: 4,
            running: 1,
            failed: 0,
            denied: 0,
            last: { tool: 'browser.act', status: 'running', startedAt: T },
          },
          evidenceCount: 2,
          browser: { open: true, frameSequence: 7 },
          reasonCode: null,
          startedAt: T,
          finishedAt: null,
        },
      ],
      edges: [],
      asOf: T,
    });
    expect(live.tasks[0]!.testRunId).toBe('tr-2');
    expect(
      SetGraphTaskAgentRequest.safeParse({ agentId: 'api-test-expert', baseRevision: 2 }).success,
    ).toBe(true);
  });

  it('lets a delegate ask through its parent but never for a save approval', () => {
    const input = DelegateNeedsInput.parse({
      reason: 'Test hesabı gerekli',
      questions: [{ id: 'q1', text: 'Hangi hesap?', kind: 'secret', secretName: 'SHOP_USER' }],
    });
    expect(input.partialOutput).toBeNull();
    expect(input.questions[0]!.options).toEqual([]);
    const approval = {
      reason: 'x',
      questions: [
        {
          id: 'q1',
          text: 'Kaydedeyim mi?',
          approval: { kind: 'skill', draftId: 'd', name: 'x', iteration: 1 },
        },
      ],
    };
    expect(DelegateNeedsInput.safeParse(approval).success).toBe(false);
    expect(StudioTool.options).toContain('task.needs_input');
    expect(AGENT_TOOLS_MAX).toBe(StudioTool.options.length);
  });
});

describe('FAZ 8 composition contract', () => {
  const rule = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    text: `Kural ${id}`,
    section: 'workflow',
    mandatory: false,
    provenance: [
      {
        kind: 'skill',
        name: 'professional-qa',
        revision: 2,
        stepIndex: 0,
        sectionId: null,
        required: false,
      },
    ],
    mergedFrom: [],
    applicability: { status: 'applicable' },
    conflictIds: [],
    ...extra,
  });

  const composition = () => ({
    id: 'cmp-1',
    conversationId: 'c-1',
    graphId: null,
    graphTaskId: null,
    agentRunId: 'ar-1',
    task: 'Favoriler modülünü incele',
    targetName: 'favorites-qa',
    status: 'needs_resolution',
    stages: [
      {
        stage: 'standards',
        status: 'skipped',
        code: 'knowledge_unavailable',
        count: null,
        startedAt: T,
        finishedAt: T,
      },
    ],
    candidates: [
      {
        name: 'professional-qa',
        revision: 2,
        title: 'Professional QA',
        source: 'builtin',
        signals: [{ criterion: 'task_type', value: 'ui_test' }],
        decision: 'used',
        reason: 'Temel QA yöntemi',
      },
    ],
    capabilities: [
      {
        capability: 'ui_testing',
        required: true,
        status: 'covered',
        coveredBy: [{ kind: 'agent', agentId: 'ui-test-expert' }],
      },
    ],
    knowledge: [
      {
        label: 'K1',
        documentId: 'markdown/pazar/defects.md',
        bank: 'jqs-pazar',
        title: null,
        sourceType: 'markdown',
        docKind: 'document',
        verification: 'source',
        codeDerived: false,
        role: 'historical_defect',
        area: 'historical_defects',
      },
    ],
    gaps: { missingCapabilities: [], missingKnowledge: [], uncoveredCriteria: [] },
    rules: [
      rule('R1', { mandatory: true, mergedFrom: ['R3'], conflictIds: ['C1'] }),
      rule('R2', {
        conflictIds: ['C1'],
        provenance: [
          {
            kind: 'knowledge',
            label: 'K1',
            documentId: 'markdown/pazar/defects.md',
            role: 'historical_defect',
            verification: 'source',
          },
        ],
        applicability: {
          status: 'not_applicable',
          code: 'platform_unsupported',
          detail: 'Yerel mobil yok',
        },
      }),
    ],
    conflicts: [
      {
        id: 'C1',
        ruleIds: ['R1', 'R2'],
        kind: 'contradiction',
        summary: 'Sınır değeri farklı',
        suggestedRuleId: 'R1',
        resolution: { status: 'unresolved' },
      },
    ],
    customizations: [],
    quality: null,
    draftId: 'd-1',
    draftIteration: 2,
    savedRevision: null,
    counts: {
      candidates: 0,
      rules: 0,
      merged: 0,
      mandatory: 0,
      notApplicable: 0,
      conflicts: 0,
      unresolvedConflicts: 0,
      knowledgeRefs: 0,
    },
    revision: 1,
    createdAt: T,
    updatedAt: T,
  });

  it('round-trips a composed skill and counts it', () => {
    const parsed = ComposedSkill.parse(composition());
    expect(ComposedSkill.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(countComposition(parsed)).toEqual({
      candidates: 1,
      rules: 2,
      merged: 1,
      mandatory: 1,
      notApplicable: 1,
      conflicts: 1,
      unresolvedConflicts: 1,
      knowledgeRefs: 1,
    });
  });

  it('requires a source for every rule and two rules for a conflict', () => {
    const noSource = composition();
    noSource.rules[0] = rule('R1', { provenance: [] });
    expect(ComposedSkill.safeParse(noSource).success).toBe(false);
    expect(RuleConflict.safeParse({ ...composition().conflicts[0], ruleIds: ['R1'] }).success).toBe(
      false,
    );
  });

  it('validates the model submission and customisation ops strictly', () => {
    const submission = ComposeSkillSubmission.parse({
      compositionId: 'cmp-1',
      targetName: 'favorites-qa',
      rules: [
        {
          id: 'R1',
          text: 'Favoriye ekle, sayfayı yenile, kalıcı olduğunu doğrula',
          section: 'workflow',
          mandatory: true,
          sources: [
            { kind: 'skill', name: 'regression-testing' },
            { kind: 'knowledge', label: 'K2' },
          ],
        },
      ],
      markdown: '---\nname: favorites-qa\n---\n# Favoriler',
    });
    expect(submission.rules[0]!.mergedFrom).toEqual([]);
    expect(submission.rules[0]!.sources[0]).toEqual({
      kind: 'skill',
      name: 'regression-testing',
      stepIndex: null,
    });
    expect(
      ComposeSkillSubmission.safeParse({
        ...submission,
        rules: [{ ...submission.rules[0], sources: [] }],
      }).success,
    ).toBe(false);
    expect(CustomizationOp.safeParse({ op: 'remove_rule', ruleId: 'R1' }).success).toBe(true);
    expect(CustomizationOp.safeParse({ op: 'remove_rule', ruleId: 'X1' }).success).toBe(false);
  });

  it('pins a skill by revision or draft iteration with its digest', () => {
    const library = PinnedSkill.parse({
      source: 'library',
      name: 'qa-review',
      revision: 4,
      sha256: SHA,
    });
    const draft = PinnedSkill.parse({
      source: 'draft',
      name: 'favorites-qa',
      draftId: 'd-1',
      iteration: 3,
      sha256: SHA,
    });
    expect(pinnedSkillRef(library)).toBe('qa-review@4');
    expect(pinnedSkillRef(draft)).toBe('draft:d-1@3');
    expect(PinnedSkill.safeParse({ ...library, sha256: 'x' }).success).toBe(false);
  });

  it('carries collaborative authoring fields additively', () => {
    const draft = {
      id: 'd-1',
      conversationId: 'c-1',
      kind: 'skill',
      name: 'favorites-qa',
      title: 'Favoriler QA',
      content: '# x',
      previousContent: null,
      baseRevision: null,
      issues: [],
      valid: true,
      status: 'draft',
      iteration: 2,
      savedRevision: null,
      updatedAt: T,
    };
    expect(WorkspaceDraft.parse(draft).lastEditor).toBeUndefined();
    expect(
      WorkspaceDraft.parse({
        ...draft,
        lastEditor: 'user',
        openProposals: 1,
        compositionId: 'cmp-1',
      }).openProposals,
    ).toBe(1);
    expect(
      WorkspaceDraftRevision.parse({
        draftId: 'd-1',
        iteration: 2,
        content: '# x',
        valid: true,
        issueCount: 0,
        updatedAt: T,
        author: 'agent',
      }).author,
    ).toBe('agent');
    expect(UpdateWorkspaceDraftRequest.parse({ content: 'x' }).baseIteration).toBeUndefined();
    expect(
      UpdateWorkspaceDraftRequest.parse({ content: 'x', baseIteration: 2 }).baseIteration,
    ).toBe(2);
    const proposal = DraftProposal.parse({
      id: 'p-1',
      draftId: 'd-1',
      conversationId: 'c-1',
      author: 'agent',
      agentId: 'skill-architect',
      messageId: 'm-1',
      baseIteration: 1,
      status: 'open',
      summary: 'Mobil kontroller eklendi',
      hunks: [
        {
          id: 'h1',
          oldStart: 4,
          oldLines: 0,
          newStart: 4,
          newLines: 1,
          lines: [{ kind: 'added', text: '- Mobilde dene', oldLine: null, newLine: 4 }],
          sectionId: 'workflow',
          status: 'pending',
        },
      ],
      content: '# y',
      createdAt: T,
      decidedAt: null,
    });
    expect(proposal.hunks).toHaveLength(1);
    expect(
      DecideProposalRequest.safeParse({
        decisions: [{ hunkId: 'h1', decision: 'accept' }],
        baseIteration: 2,
      }).success,
    ).toBe(true);
    expect(ConflictKind.options).toContain('stale_iteration');
  });
});

describe('FAZ 8 review contract', () => {
  it('never turns failed into passed and never passes without evidence', () => {
    expect(deriveReviewedResult('failed', 'disputed', 3)).toBe('failed');
    expect(deriveReviewedResult('failed', 'confirmed', 0)).toBe('failed');
    expect(deriveReviewedResult('passed', 'confirmed', 2)).toBe('passed');
    expect(deriveReviewedResult('passed', 'confirmed', 0)).toBe('inconclusive');
    expect(deriveReviewedResult('passed', 'disputed', 2)).toBe('inconclusive');
    expect(deriveReviewedResult('passed', 'inconclusive', 2)).toBe('inconclusive');
    expect(deriveReviewedResult('blocked', 'confirmed', 0)).toBe('blocked');
    expect(deriveReviewedResult(null, 'confirmed', 0)).toBeNull();
  });

  it('derives the overall verdict from findings, cases and checks', () => {
    const checked = [{ status: 'checked' as const }];
    expect(
      deriveReviewVerdict({ findings: [], cases: [{ verdict: 'confirmed' }], checks: checked }),
    ).toBe('accepted');
    expect(
      deriveReviewVerdict({
        findings: [{ severity: 'low', status: 'open' }],
        cases: [],
        checks: checked,
      }),
    ).toBe('accepted_with_findings');
    expect(
      deriveReviewVerdict({
        findings: [{ severity: 'high', status: 'open' }],
        cases: [],
        checks: checked,
      }),
    ).toBe('rejected');
    expect(
      deriveReviewVerdict({
        findings: [{ severity: 'critical', status: 'refuted_by_reverify' }],
        cases: [],
        checks: checked,
      }),
    ).toBe('accepted');
    expect(
      deriveReviewVerdict({ findings: [], cases: [{ verdict: 'disputed' }], checks: checked }),
    ).toBe('rejected');
    expect(
      deriveReviewVerdict({ findings: [], cases: [], checks: [{ status: 'not_checked' }] }),
    ).toBe('inconclusive');
  });

  it('round-trips a review report and bounds the reverify loop', () => {
    const report = ReviewReport.parse({
      id: 'rv-1',
      testRunId: 'tr-1',
      conversationId: 'c-1',
      graphId: null,
      graphTaskId: null,
      reviewerAgentId: 'qa-reviewer',
      reviewerAgentRunId: 'ar-9',
      round: 2,
      status: 'submitted',
      verdict: 'accepted_with_findings',
      checks: [{ check: 'evidence_completeness', status: 'checked', findingCount: 1 }],
      findings: [
        {
          id: 'F1',
          check: 'evidence_completeness',
          severity: 'medium',
          title: 'API yanıtı kanıtı yok',
          detail: 'Favori silme testinin HTTP kanıtı yok.',
          caseIds: ['case-2'],
          assertionIds: [],
          evidenceIds: [],
          requirementIds: ['AC-2'],
          knowledgeRefs: [],
          recommendation: null,
          status: 'open',
        },
      ],
      cases: [
        {
          caseId: 'case-2',
          engineResult: 'passed',
          verdict: 'disputed',
          reason: 'Kanıt eksik',
          evidenceCount: 1,
          reviewedResult: 'inconclusive',
          suggestRetract: false,
        },
      ],
      coverage: {
        criteria: [{ requirementId: 'AC-2', status: 'partial', caseIds: ['case-2'] }],
        criteriaCounts: { total: 1, covered: 0, partial: 1, uncovered: 0 },
        regression: { candidates: 2, covered: 1 },
        uiApi: { pairs: 1, consistent: 0, inconsistent: 1, unchecked: 0 },
      },
      reverify: [
        {
          id: 'rr-1',
          round: 1,
          caseIds: ['case-2'],
          findingIds: ['F1'],
          reason: 'Tutarsızlığı yinele',
          status: 'done',
          refusedCode: null,
          results: [{ caseId: 'case-2', reproducibility: 'consistent', attempts: 2 }],
          requestedAt: T,
          finishedAt: T,
        },
      ],
      summary: 'Bir kanıt eksik.',
      createdAt: T,
      submittedAt: T,
    });
    expect(ReviewReport.parse(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(ReviewReport.safeParse({ ...report, round: 3 }).success).toBe(false);
    expect(
      ReviewReverifyInput.safeParse({
        testRunId: 'tr-1',
        caseIds: ['a', 'b', 'c', 'd', 'e', 'f'],
        reason: 'x',
      }).success,
    ).toBe(false);
    const submission = ReviewSubmission.parse({
      testRunId: 'tr-1',
      checked: ['acceptance_coverage'],
      findings: [
        { id: 'F1', check: 'false_positive', severity: 'high', title: 'Yanlış geçti', detail: '' },
      ],
      cases: [{ caseId: 'case-1', verdict: 'confirmed', reason: 'Kanıt tam' }],
      summary: 'Tamam',
    });
    expect(submission.findings[0]!.caseIds).toEqual([]);
    expect(ReviewSubmission.safeParse({ ...submission, verdict: 'accepted' }).success).toBe(false);
  });
});

describe('FAZ 8 additive fields', () => {
  it('adds the missing expert roles and maps every role', () => {
    expect(ExpertRole.options).toHaveLength(13);
    for (const role of ExpertRole.options) expect(EXPERT_ROLES[role]).toBeDefined();
    expect(EXPERT_ROLES.workspace_agent).toMatchObject({
      agentId: null,
      realization: 'deterministic_module',
    });
    for (const info of Object.values(EXPERT_ROLES))
      for (const capability of info.capabilities)
        expect(AgentCapability.options).toContain(capability);
    expect(TaskType.options).toEqual(
      expect.arrayContaining(['regression_analysis', 'impact_analysis']),
    );
  });

  it('accepts an agent listing every capability and task type', () => {
    const definition = {
      id: 'impact-analysis-agent',
      name: 'Impact Analysis Agent',
      description: 'Değişikliğin etkisini çözümler.',
      role: 'Etki analizi',
      expertise: [],
      instructions: '',
      capabilities: AgentCapability.options,
      supportedTasks: TaskType.options,
      allowedTools: ['knowledge.recall', 'run.read'],
      skills: [],
      provider: null,
      model: null,
      inputs: [],
      outputFormat: [],
      qualityCriteria: [],
      evidenceRequirements: [],
      limits: { maxTurns: 20, maxDurationMs: 600_000 },
      version: '1.0.0',
      status: 'enabled',
    };
    expect(AgentDefinition.safeParse(definition).success).toBe(true);
  });

  it('keeps old selections, questions, runs and plan sources valid', () => {
    const selected = {
      agentId: 'ui-test-expert',
      name: 'UI',
      reason: 'Arayüz',
      signals: [],
      responsibility: 'UI testleri',
    };
    expect(SelectedAgent.parse(selected).rationale).toBeUndefined();
    const rationale = AgentSelectionRationale.parse({
      summary: 'Arayüz testi ve tarayıcı araçları var',
      taskTypes: ['ui_test'],
      domain: 'web-ui',
      capabilities: { matched: ['ui_testing'], missing: [] },
      model: { provider: 'claude-local', model: null, fit: 'default' },
      tools: { granted: ['browser.open'], missing: [] },
      environment: { status: 'ready', environmentId: 'env-1' },
      permissions: { writes: false, needsApproval: false },
      skills: { compatible: ['ui-functional-testing'], incompatible: [] },
      performance: null,
    });
    expect(SelectedAgent.parse({ ...selected, rationale }).rationale?.summary).toContain('Arayüz');

    const question = {
      id: 'q-1',
      conversationId: 'c-1',
      messageId: 'm-1',
      agentId: 'ui-test-expert',
      questions: [{ id: 'a', text: 'Hesap?', options: [], multiple: false }],
      status: 'open',
      answerMessageId: null,
      createdAt: T,
    };
    expect(AgentQuestion.parse(question).graphTaskId).toBeUndefined();
    expect(
      AgentQuestion.parse({
        ...question,
        graphId: 'g-1',
        graphTaskId: 'ui',
        askedByAgentRunId: 'ar-2',
      }).graphTaskId,
    ).toBe('ui');

    const source = {
      label: 'K1',
      documentId: 'markdown/pazar/rules.md',
      bank: 'jqs-pazar',
      title: null,
      sourceType: 'markdown',
      docKind: 'document',
      verification: 'source',
      codeDerived: false,
    };
    expect(KnowledgePlanSource.parse(source).role).toBeUndefined();
    expect(KnowledgePlanSource.parse({ ...source, role: 'business_rule' }).role).toBe(
      'business_rule',
    );
  });

  it('orders knowledge roles by the §9 priority', () => {
    expect([...KNOWLEDGE_SOURCE_ROLE_PRIORITY].sort()).toEqual(
      [...KnowledgeSourceRole.options].sort(),
    );
    expect(knowledgeRolePriority('acceptance_criteria')).toBe(0);
    expect(knowledgeRolePriority('historical_defect')).toBeLessThan(
      knowledgeRolePriority('ai_suggestion'),
    );
  });

  it('maps every workspace view to registered panels and validates a suggestion', () => {
    for (const view of WorkspaceViewKind.options)
      for (const kind of WORKSPACE_VIEW_PANELS[view])
        expect(WorkspacePanelKind.options).toContain(kind);
    const suggestion = WorkspaceViewSuggestion.parse({
      id: 's-1',
      conversationId: 'c-1',
      view: 'parallel_execution',
      panels: [{ id: 'multi', kind: 'multi_agent', target: { graphId: 'g-1', graphTaskId: 'ui' } }],
      activePanelId: 'multi',
      source: 'rules',
      reason: 'graph_parallel',
      basedOnSequence: 41,
      createdAt: T,
      expiresAt: T,
    });
    expect(suggestion.panels[0]!.pinned).toBe(false);
    expect(
      WorkspacePanel.safeParse({ id: 'x', kind: 'multi_agent', target: { html: '<b>' } }).success,
    ).toBe(false);
    expect(
      WorkspaceViewSuggestion.safeParse({
        ...suggestion,
        panels: [{ id: 'x', kind: 'custom_code' }],
      }).success,
    ).toBe(false);
  });

  it('stamps runs and test runs with their graph task additively', () => {
    expect(AgentRun.shape.graphTaskId.safeParse(undefined).success).toBe(true);
    expect(TestRun.shape.dataScope.safeParse(undefined).success).toBe(true);
    expect(TestRun.shape.graphTaskId.safeParse('ui').success).toBe(true);
  });

  it('adds the FAZ 8 error codes', () => {
    for (const code of ['graph_invalid', 'composition_invalid', 'mandatory_rule_protected'])
      expect(ErrorCode.options).toContain(code);
    expect(ConflictKind.options).toEqual(
      expect.arrayContaining(['stale_iteration', 'graph_started', 'review_round_limit']),
    );
  });

  it('#437 (K-311): a save names the conflicts it accepts; the 409 details read back', () => {
    expect(ErrorCode.options).toContain('composition_unresolved_conflicts');
    expect(SaveWorkspaceDraftRequest.parse({})).toEqual({});
    expect(
      SaveWorkspaceDraftRequest.safeParse({ acceptUnresolvedConflictIds: ['C1', 'C12'] }).success,
    ).toBe(true);
    expect(
      SaveWorkspaceDraftRequest.safeParse({ acceptUnresolvedConflictIds: ['all'] }).success,
    ).toBe(false);
    expect(CustomizationRecord.shape.op.options).toContain('accept_unresolved_conflict');
    expect(
      parseUnresolvedConflictsDetail([
        { path: 'compositionId', message: 'comp-1' },
        { path: 'conflictIds', message: 'C1,C2' },
        { path: 'mandatoryConflictIds', message: '' },
        { path: 'mandatoryCount', message: '0' },
      ]),
    ).toEqual({ compositionId: 'comp-1', conflictIds: ['C1', 'C2'], mandatoryConflictIds: [] });
    expect(parseUnresolvedConflictsDetail(undefined)).toBeNull();
  });

  it('#440 (K-312): planning and analysis kinds are named as non-executing', () => {
    expect(NON_EXECUTING_TASK_KINDS).toEqual(
      expect.arrayContaining(['ui_test_planning', 'api_test_planning', 'reporting']),
    );
    expect(NON_EXECUTING_TASK_KINDS).not.toContain('execution');
    expect(NON_EXECUTING_TASK_KINDS).not.toContain('other');
  });
});

describe('FAZ 8 events carry ids, codes and counts only', () => {
  const envelope = {
    v: 1,
    id: 'e-1',
    timestamp: T,
    sequence: 1,
    sessionId: 'c-1',
    runId: null,
    agentId: null,
    stepId: null,
  };
  const parse = (type: string, payload: unknown) =>
    ExecutionEvent.safeParse({ ...envelope, type, payload });

  it('parses every new event', () => {
    const counts = countGraphTasks([]);
    const events: Array<[string, unknown]> = [
      [
        'graph.created',
        { graphId: 'g', conversationId: 'c-1', agentRunId: 'ar', taskCount: 3, issueCount: 0 },
      ],
      [
        'graph.updated',
        { graphId: 'g', conversationId: 'c-1', status: 'running', revision: 2, counts },
      ],
      [
        'graph.task.updated',
        {
          graphId: 'g',
          conversationId: 'c-1',
          taskId: 'ui',
          status: 'waiting_for_input',
          waitingOn: 'user_input',
          reasonCode: null,
          attempt: 1,
          agentId: 'ui-test-expert',
          agentRunId: 'ar-2',
          testRunId: null,
          questionId: 'q-1',
          verdict: null,
          revision: 3,
        },
      ],
      [
        'composition.updated',
        {
          compositionId: 'cmp',
          conversationId: 'c-1',
          draftId: null,
          stage: 'discovery',
          status: 'running',
          revision: 1,
          counts: countComposition({ candidates: [], rules: [], conflicts: [], knowledge: [] }),
        },
      ],
      [
        'workspace.draft.proposal.updated',
        {
          draftId: 'd',
          conversationId: 'c-1',
          proposalId: 'p',
          status: 'open',
          hunks: 2,
          accepted: 0,
          rejected: 0,
          conflicts: 0,
        },
      ],
      [
        'review.updated',
        {
          reviewId: 'rv',
          testRunId: 'tr',
          conversationId: 'c-1',
          graphId: null,
          status: 'running',
          verdict: null,
          round: 1,
          counts: { findings: 0, confirmed: 0, disputed: 0, inconclusive: 0, reverifyRequested: 0 },
        },
      ],
      [
        'workspace.view.suggested',
        {
          conversationId: 'c-1',
          suggestionId: 's',
          view: 'review',
          source: 'rules',
          reason: 'review_started',
          basedOnSequence: 9,
        },
      ],
    ];
    for (const [type, payload] of events) expect(parse(type, payload).success, type).toBe(true);
  });

  it('still parses a question event without graph fields', () => {
    expect(
      parse('question.asked', { questionId: 'q', conversationId: 'c-1', messageId: 'm' }).success,
    ).toBe(true);
    expect(
      parse('question.asked', {
        questionId: 'q',
        conversationId: 'c-1',
        messageId: 'm',
        graphId: 'g',
        graphTaskId: 'ui',
      }).success,
    ).toBe(true);
  });
});

describe('FAZ 8 review package metadata', () => {
  it('lists the §14 documents and the §15 screens', () => {
    expect(REVIEW_PACKAGE_FILES).toHaveLength(19);
    expect(REVIEW_SCREENS).toHaveLength(30);
    expect(REVIEW_CRITICAL_SCREENS).toHaveLength(10);
  });

  it('covers FAZ 1–9: package dir, archive name, FAZ 9 screenshots', () => {
    expect(REVIEW_PACKAGE_DIR).toBe('docs/review/phase-01-09');
    expect(REVIEW_ZIP_NAME).toBe('jarqa-studio-review-phase-1-9.zip');
    const faz9 = REVIEW_PHASE_SCREENSHOTS.find((s) => s.phase === '9');
    expect(faz9?.dir).toBe('faz9');
    expect(faz9?.files).toHaveLength(9);
  });

  it('parses a feature row and a manifest', () => {
    expect(
      FeatureMatrixRow.parse({
        id: 'F8-01',
        phase: '8',
        requirement: 'Görev grafiği',
        implementation: 'complete',
        verification: 'verified_automated',
        sourceFiles: ['packages/contracts/src/graph.ts'],
        testEvidence: ['packages/contracts/test/faz8.test.ts'],
        knownLimitations: [],
        knownIssues: [],
      }).phase,
    ).toBe('8');
    const row = {
      id: 'F9-01',
      phase: '9',
      requirement: 'Dış MCP bağlantıları',
      implementation: 'complete',
      verification: 'verified_real',
      sourceFiles: [],
      testEvidence: [],
      knownLimitations: [],
      knownIssues: [],
    };
    expect(FeatureMatrixRow.safeParse(row).success).toBe(true);
    expect(FeatureMatrixRow.safeParse({ ...row, phase: '7.4' }).success).toBe(true);
    expect(FeatureMatrixRow.safeParse({ ...row, phase: '10' }).success).toBe(false);
    expect(FeatureMatrixRow.safeParse({ ...row, phase: '9.5' }).success).toBe(false);
    expect(
      ReviewPackageManifest.safeParse({
        name: 'jarqa-studio-review-phase-1-9.zip',
        generatedAt: T,
        git: { head: 'b'.repeat(40), describe: 'x', branch: 'main', dirty: false },
        files: [{ path: 'docs/review/phase-01-09/00-INDEX.md', bytes: 10, sha256: SHA }],
        screenshots: [{ screen: 'landing', viewport: 'desktop', path: 'screenshots/01.png' }],
        phaseScreenshots: [{ phase: '9', path: 'screenshots/faz9/mcp-list-desktop.png' }],
        sanitization: { scannedFiles: 1, patterns: ['email'], findings: 0 },
        excluded: ['node_modules'],
      }).success,
    ).toBe(true);
  });
});

describe('K-316: ortamın ağ vekili', () => {
  const base = {
    id: 'env-1',
    name: 'Portal',
    baseUrl: 'https://portal.example.test',
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:00.000Z',
  };

  it('yalnız bu makinedeki SOCKS5 vekili; eski kayıt alansız da okunur', () => {
    expect(Environment.parse(base).proxy).toBeUndefined();
    expect(Environment.parse({ ...base, proxy: null }).proxy).toBeNull();
    const tunnel = { kind: 'socks5', host: '127.0.0.1', port: 1080 };
    expect(Environment.parse({ ...base, proxy: tunnel }).proxy).toEqual(tunnel);
    expect(Environment.safeParse({ ...base, proxy: { ...tunnel, host: '10.0.0.1' } }).success).toBe(
      false,
    );
    expect(RunEnvironment.parse({ ...base, proxy: tunnel }).proxy).toEqual(tunnel);
    expect(proxyUrl({ kind: 'socks5', host: '::1', port: 1080 })).toBe('socks5://[::1]:1080');
    expect(sameProxy(null, undefined)).toBe(true);
    expect(sameProxy({ kind: 'socks5', host: '127.0.0.1', port: 1080 }, null)).toBe(false);
  });

  it('kayıt isteği: verilmezse null; bu makine dışı vekil reddedilir', () => {
    const body = { name: 'N', baseUrl: base.baseUrl, kind: 'test', allowWrites: false };
    expect(SaveEnvironmentRequest.parse(body).proxy).toBeNull();
    expect(
      SaveEnvironmentRequest.safeParse({
        ...body,
        proxy: { kind: 'socks5', host: 'proxy.example.test', port: 1080 },
      }).success,
    ).toBe(false);
  });
});
