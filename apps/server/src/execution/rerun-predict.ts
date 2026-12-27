/**
 * What a rerun will do with each selected case, computed BEFORE it starts with the engine's own
 * rules (`engine.ts` `#replayRun`): the same plans, the same blockers, the same setup walk.
 * What cannot be known in advance is assumed to go well: a setup or OpenAPI load that may be
 * tried is assumed to succeed, and the environment is assumed to answer. A rerun's secret vault
 * is empty (it asks nobody), so every `{{secret:…}}` is missing.
 */
import type { RerunBlockCode, TestCase } from '@studio/contracts';

import {
  NO_OPENAPI_LOAD,
  openApiLoadProblem,
  planReplay,
  replayBlock,
  setupProblemText,
  usesEarlierOpenApi,
  usesEarlierVariable,
} from './replay.ts';
import type { ReplayBlock } from './replay.ts';
import type { CaseRecord, ReplayableStep } from './store.ts';

export interface PredictionSource {
  getCaseRecord(id: string): CaseRecord | undefined;
  /** The engine's own walk back to the recorded case (`RunStore.replayOrigin`). */
  replayOrigin(id: string): CaseRecord | undefined;
  listCaseSteps(caseId: string): ReplayableStep[];
  listOpenApiLoads(runId: string): ReplayableStep[];
  listCases(runId: string): TestCase[];
}

export interface CasePrediction {
  caseId: string;
  outcome: 'will_run' | 'will_be_blocked';
  code: RerunBlockCode | null;
  reason: string | null;
  setupCaseIds: string[];
  setupCaseId: string | null;
  /** `setup_blocked`: why the setup case itself cannot be replayed (its own block code). */
  setupCode: ReplayBlock['code'] | null;
  secretNames: string[];
}

const noSecret = (): boolean => false;

/**
 * `selected`: source case ids in source order (the rerun's case order). Like the engine, each
 * is followed to its ORIGIN (a rerun of a rerun replays what the agent recorded, with the
 * origin run's earlier cases and OpenAPI loads as setup). `setupCaseIds` / `setupCaseId` name
 * origin cases.
 */
export function predictRerun(
  source: PredictionSource,
  selected: readonly string[],
  allowSideEffects: boolean,
): CasePrediction[] {
  const origins = new Map<string, { cases: TestCase[]; openApiLoads: ReplayableStep[] }>();
  const originRun = (runId: string) => {
    let found = origins.get(runId);
    if (!found) {
      found = { cases: source.listCases(runId), openApiLoads: source.listOpenApiLoads(runId) };
      origins.set(runId, found);
    }
    return found;
  };
  const done = new Set<string>();
  let loadedOpenApi: string | null = null;
  const out: CasePrediction[] = [];
  for (const caseId of selected) {
    const record = source.replayOrigin(caseId);
    const base = {
      caseId,
      setupCaseIds: [] as string[],
      setupCaseId: null,
      setupCode: null,
      secretNames: [],
    };
    if (!record) {
      out.push({
        ...base,
        outcome: 'will_be_blocked',
        code: 'source_missing',
        reason: 'Kaynak test kaydı bulunamadı.',
      });
      continue;
    }
    const originId = record.testCase.id;
    const { cases: sourceCases, openApiLoads } = originRun(record.testCase.runId);
    const steps = source.listCaseSteps(originId);
    const plan = planReplay(steps, null);
    const own = replayBlock(plan, {
      hasSideEffects: record.testCase.hasSideEffects,
      allowSideEffects,
      hasSecret: noSecret,
    });
    if (own !== null) {
      out.push({
        ...base,
        outcome: 'will_be_blocked',
        code: own.code,
        reason: own.reason,
        secretNames: own.secretNames,
      });
      continue;
    }
    const setupCaseIds: string[] = [];
    let problem: Omit<CasePrediction, 'caseId' | 'outcome' | 'setupCaseIds'> | null = null;
    if (record.startUrl !== null || usesEarlierVariable(plan))
      for (const earlier of sourceCases) {
        if (earlier.index >= record.testCase.index || done.has(earlier.id)) continue;
        const earlierPlan = planReplay(
          source.listCaseSteps(earlier.id),
          source.getCaseRecord(earlier.id)?.startUrl ?? null,
        );
        if (earlierPlan.length > 0) {
          const blocked = replayBlock(earlierPlan, {
            hasSideEffects: earlier.hasSideEffects,
            allowSideEffects,
            hasSecret: noSecret,
          });
          if (blocked !== null) {
            problem = {
              code: 'setup_blocked',
              reason: setupProblemText(earlier.title, blocked.reason),
              setupCaseId: earlier.id,
              setupCode: blocked.code,
              secretNames: blocked.secretNames,
            };
            break;
          }
          setupCaseIds.push(earlier.id);
        }
        done.add(earlier.id);
      }
    if (problem === null && usesEarlierOpenApi(plan)) {
      const firstIndex = steps[0]?.step.index ?? 0;
      const load = openApiLoads.filter((entry) => entry.step.index < firstIndex).at(-1);
      if (!load)
        problem = {
          code: 'openapi_missing',
          reason: NO_OPENAPI_LOAD,
          setupCaseId: null,
          setupCode: null,
          secretNames: [],
        };
      else if (
        load.step.id !== loadedOpenApi &&
        !(load.step.caseId !== null && done.has(load.step.caseId))
      ) {
        const why = openApiLoadProblem(load);
        if (why !== null)
          problem = {
            code: 'openapi_missing',
            reason: why,
            setupCaseId: null,
            setupCode: null,
            secretNames: [],
          };
        else loadedOpenApi = load.step.id;
      }
    }
    if (problem !== null) {
      out.push({ caseId, outcome: 'will_be_blocked', setupCaseIds, ...problem });
      continue;
    }
    done.add(originId);
    out.push({ ...base, setupCaseIds, outcome: 'will_run', code: null, reason: null });
  }
  return out;
}
