import {
  RerunPlan,
  RunComparison,
  RunSnapshot,
  type ComparisonSide,
  type RerunDefinitionStatus,
  type SnapshotDefinition,
} from '@studio/contracts';
import { runAt, runCounts, testRun } from './runs';

/** Test fixtures only: FAZ 6 rerun plan, snapshot and comparison, each parsed by its contract. */

export function planDefinition(over: Partial<RerunDefinitionStatus> = {}): RerunDefinitionStatus {
  return {
    kind: 'skill',
    name: 'ornek-skill',
    recordedVersion: '1.0.0',
    recordedRevision: 1,
    status: 'recorded_available',
    drift: 'same',
    currentRevision: 1,
    message: 'Skill "ornek-skill": kayıtlı revizyon 1 güncel tanımla aynı.',
    ...over,
  };
}

type PlanOver = Partial<Omit<RerunPlan, 'sideEffects' | 'cases'>> & {
  sideEffects?: Partial<RerunPlan['sideEffects']>;
  cases?: Partial<RerunPlan['cases']>;
};

export function rerunPlan(over: PlanOver = {}): RerunPlan {
  const { sideEffects, cases, ...rest } = over;
  return RerunPlan.parse({
    mode: 'replay',
    usesModel: false,
    note: 'Yeniden koşu, kaynak koşunun KAYITLI adımlarını modelsiz yineler.',
    definitions: [planDefinition()],
    hasMissingDefinitions: false,
    sideEffects: {
      requested: false,
      environmentAllowsWrites: true,
      environmentKind: 'local',
      recordedAllowsWrites: true,
      effective: false,
      note: 'Yan etkiye izin istenmedi; seçilen testlerde veri değiştiren adım yok.',
      ...sideEffects,
    },
    cases: { selected: 2, withSideEffects: 0, willBeBlocked: 0, ...cases },
    blocker: null,
    ...rest,
  });
}

export function snapshotDefinition(over: Partial<SnapshotDefinition> = {}): SnapshotDefinition {
  return {
    kind: 'skill',
    name: 'ornek-skill',
    title: null,
    version: '1.0.0',
    revision: 1,
    agentId: 'ornek-ui-ajani',
    sha256: 'a'.repeat(64),
    sizeBytes: 120,
    source: 'recorded',
    note: null,
    capturedAt: runAt(0),
    drift: 'same',
    currentRevision: 1,
    currentVersion: '1.0.0',
    ...over,
  };
}

export function runSnapshot(runId = 'run-1', over: Partial<RunSnapshot> = {}): RunSnapshot {
  const run = testRun(runId);
  return RunSnapshot.parse({
    runId,
    status: 'recorded',
    note: null,
    capturedAt: runAt(0),
    task: run.task,
    title: run.title,
    environment: run.environment,
    browser: run.browser,
    limits: run.limits,
    provider: { kind: 'claude-code', model: 'ornek-model' },
    agents: [
      snapshotDefinition({
        kind: 'agent',
        name: 'ornek-ui-ajani',
        title: 'Örnek UI ajanı',
        agentId: null,
        sha256: 'c'.repeat(64),
      }),
    ],
    skills: [snapshotDefinition()],
    plan: null,
    scope: null,
    inheritedFrom: null,
    ...over,
  });
}

export function comparisonSide(caseId: string, over: Partial<ComparisonSide> = {}): ComparisonSide {
  return {
    caseId,
    index: 0,
    title: 'Geçerli giriş',
    kind: 'ui',
    technique: 'positive',
    result: 'passed',
    resultReason: null,
    category: 'passed',
    failedAssertionIds: [],
    evidenceIds: [],
    ...over,
  };
}

type ComparisonOver = Partial<Omit<RunComparison, 'base' | 'target' | 'counts'>> & {
  base?: Partial<RunComparison['base']>;
  target?: Partial<RunComparison['target']>;
  counts?: Partial<RunComparison['counts']>;
};

/** `run-1` (before) against its rerun `run-2` (after); no items unless given. */
export function runComparison(over: ComparisonOver = {}): RunComparison {
  const { base, target, counts, ...rest } = over;
  return RunComparison.parse({
    base: {
      runId: 'run-1',
      title: 'Giriş akışı',
      createdAt: runAt(0),
      state: 'completed',
      verdict: 'failed',
      counts: runCounts({ total: 2, passed: 1, failed: 1 }),
      ...base,
    },
    target: {
      runId: 'run-2',
      title: 'Giriş akışı (yeniden)',
      createdAt: runAt(600),
      state: 'completed',
      verdict: 'failed',
      counts: runCounts({ total: 2, passed: 1, failed: 1 }),
      ...target,
    },
    relation: 'rerun',
    matchedBy: 'source_case',
    items: [],
    counts: {
      new_failure: 0,
      fixed: 0,
      unchanged_pass: 0,
      unchanged_fail: 0,
      not_comparable: 0,
      ...counts,
    },
    ...rest,
  });
}
