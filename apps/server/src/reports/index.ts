/**
 * FAZ 6: run history, reports and exports, wired (`docs/REPORTS.md`). Everything here READS what
 * the execution engine recorded; the only things it writes are its own tables: the run snapshot,
 * the search text and the optional narrative.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { isRunTerminal, runPartialPass } from '@studio/contracts';
import type {
  ConversationOutcome,
  Environment,
  RerunMissingVersionMode,
  RerunPlan,
  RunComparison,
  RunReport,
  TestRun,
  TestRunFacets,
  TestRunListItem,
  TestRunListQuery,
} from '@studio/contracts';
import type { AgentSystem } from '../agents/index.ts';
import { NotFoundError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { Execution } from '../execution/index.ts';
import type { Logger } from '../logger.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { SkillService } from '../skills/service.ts';
import { compareReports } from './compare.ts';
import type { RerunLineage } from './compare.ts';
import { failureSummaryText } from './failure-summary.ts';
import { renderReportHtml } from './html.ts';
import type { EmbeddedImages, ReportBrand } from './html.ts';
import { NarrativeService } from './narrative.ts';
import { contradictedPass, decideVerdict, needsCaseChecks, unsoundPass } from './outcome.ts';
import { buildReport, EMBED_MAX_BYTES, readEvidenceBytes } from './report.ts';
import { predictRerun } from '../execution/rerun-predict.ts';
import { buildRerunPlan } from './rerun.ts';
import { ReportCache } from './cache.ts';
import { sanitizeDeep } from './sanitize.ts';
import { SnapshotService } from './snapshot.ts';
import type { DefinitionSource } from './snapshot.ts';
import {
  cameToNothing,
  conversationActivity,
  judgeRequest,
  lastRequest,
  mapRequest,
  ofLastRequest,
  requestsOf,
  requestWith,
  retestIsOn,
  sumCounts,
} from './request-outcome.ts';
import type { JudgedRun, RequestRuns, RequestVerdict } from './request-outcome.ts';
import { ReportStore } from './store.ts';
import type { TraceRequirementSet } from './traceability.ts';
import type { Viewer } from '../identity/ownership.ts';

export { InvalidCursorError } from './store.ts';

export interface ReportsOptions {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  logger: Logger;
  execution: Execution;
  skills: SkillService;
  agents: Pick<AgentSystem, 'service' | 'runs'>;
  registry: ProviderRegistry;
  /** Report cache bounds (I-01); tests make them small. */
  cache?: { maxEntries?: number; maxBytes?: number };
  /** K-387: a report's address for the people who get the failure summary; null: not known. */
  reportUrl?(runId: string): string | null;
  /** The organisation's logo for the exported file's header; null or absent: none. */
  brand?: ReportBrand | null;
}

export interface Reports {
  readonly store: ReportStore;
  readonly snapshots: SnapshotService;
  readonly narrative: NarrativeService;
  /** The report as the application shows it; undefined when the run does not exist. */
  report(runId: string): Promise<RunReport | undefined>;
  /** The report as an export carries it: every text re-masked. */
  exported(runId: string): Promise<RunReport | undefined>;
  /** The single-file HTML export. */
  html(runId: string): Promise<string | undefined>;
  compare(baseRunId: string, targetRunId: string): Promise<RunComparison>;
  rerunPlan(
    run: TestRun,
    request: {
      scope: 'all' | 'failed';
      caseIds?: readonly string[] | undefined;
      allowSideEffects: boolean;
      onMissingVersion?: RerunMissingVersionMode | undefined;
    },
  ): Promise<RerunPlan>;
  /** `viewer` (K-373): only what this person may see; null: everything. */
  list(
    query: TestRunListQuery,
    viewer?: Viewer | null,
  ): {
    items: TestRunListItem[];
    nextCursor: string | null;
    hasMore: boolean;
    total: number | null;
  };
  /** K-453: what the conversation's last request has come to, over all the runs it opened. */
  outcome(conversationId: string, now?: Date): Omit<ConversationOutcome, 'queue'>;
  /**
   * K-456: the runs of the request that opened this one, itself included, newest first.
   * `working`: more of them may come, the request is still being worked on.
   */
  requestOf(run: TestRun): {
    runs: JudgedRun[];
    verdict: RequestVerdict | null;
    working: boolean;
  };
  /**
   * K-456: what these runs, all of one request of the conversation, came to: those that count,
   * newest first, and one verdict for them (null: there is none).
   */
  judge(
    conversationId: string,
    runs: readonly TestRun[],
  ): { runs: JudgedRun[]; verdict: RequestVerdict | null };
  /**
   * K-462: what the whole request came to, where the run's own result says something else; null:
   * it does not, more of it may come, or the run is not one the request is judged by.
   */
  requestBeside(run: TestRun): RequestVerdict | null;
  /** An answer, an agent, a task graph or a test run is at work in the conversation. */
  working(conversationId: string): boolean;
  facets(viewer?: Viewer | null): TestRunFacets;
  /**
   * FAZ 7: where a run's linked Jira criteria come from (the Jira module, wired after the
   * reports). Without it a run without a plan has no requirement list.
   */
  useRequirementSource(source: ((runId: string) => TraceRequirementSet | null) | null): void;
  /** Startup housekeeping. */
  recover(): void;
  shutdown(timeoutMs?: number): Promise<void>;
}

function definitionSource(
  skills: SkillService,
  agents: Pick<AgentSystem, 'service'>,
): DefinitionSource {
  return {
    current(kind, name) {
      if (kind === 'skill') {
        const found = skills.find(name);
        return found
          ? {
              revision: found.skill.revision,
              version: found.skill.version,
              title: found.skill.title,
              markdown: found.markdown,
            }
          : undefined;
      }
      const agent = agents.service.load(name);
      return agent
        ? {
            revision: agent.record.revision,
            version: agent.definition.version,
            title: agent.definition.name,
            markdown: agent.record.markdown,
          }
        : undefined;
    },
    revision(kind, name, revision) {
      try {
        return kind === 'skill'
          ? skills.revisionContent(name, revision).markdown
          : agents.service.revisionContent(name, revision);
      } catch {
        return undefined;
      }
    },
    files(name) {
      const found = skills.find(name);
      if (!found) return [];
      const out: { path: string; content: string }[] = [];
      for (const file of found.files) {
        if (file.kind === 'skill') continue;
        try {
          const read = skills.readFile(name, file.path);
          if (!read.truncated) out.push({ path: file.path, content: read.content });
        } catch {
          // binary or unreadable: not part of the text snapshot
        }
      }
      return out;
    },
    assignedSkills(agentId) {
      return agents.service.load(agentId)?.definition.skills ?? [];
    },
  };
}

/** What `listVerdicts` reads of a run (K-450: the conversation list hands it just this). */
export type VerdictRun = Pick<
  TestRun,
  'id' | 'state' | 'counts' | 'result' | 'stateReason' | 'verdictSource' | 'agentVerdict'
>;

/**
 * The verdict of each listed run, by the report's own rules (`decideVerdict`), without
 * building reports: state and case counts decide every rule but "every test passed"; only
 * for runs where that rule is reached are their cases' checks read (four queries in all).
 */
export function listVerdicts<R extends VerdictRun>(
  store: Pick<ReportStore, 'caseCheckInputs'>,
  runs: readonly R[],
): JudgedRun<R>[] {
  const checked = store.caseCheckInputs(
    runs.filter((run) => needsCaseChecks(run.state, run.counts)).map((run) => run.id),
  );
  return runs.map((run) => {
    const unsound = { missingRequiredCheck: 0, insufficientEvidence: 0, contradicted: 0 };
    const input = checked.get(run.id);
    if (input)
      for (const testCase of input.cases) {
        const why = unsoundPass(
          {
            testCase,
            steps: input.steps.get(testCase.id) ?? [],
            assertions: input.assertions.get(testCase.id) ?? [],
          },
          input.evidence,
        );
        if (contradictedPass({ testCase, assertions: input.assertions.get(testCase.id) ?? [] }))
          unsound.contradicted += 1;
        if (why === 'missing_required_check') unsound.missingRequiredCheck += 1;
        else if (why === 'insufficient_evidence') unsound.insufficientEvidence += 1;
      }
    return {
      run,
      verdict: decideVerdict({
        state: run.state,
        counts: run.counts,
        unsound,
        agentPassed: run.verdictSource === 'agent' && run.result === 'passed',
        partialPass: runPartialPass(run),
        // K-399: the list says the same sentence as the report.
        stateReason: run.stateReason,
      }),
    };
  });
}

/** Runs of one conversation looked at for its result; the newest ones. */
export const OUTCOME_RUNS_MAX = 200;
/** Rerun generations followed back from a run (reruns of reruns). */
const RERUN_CHAIN_MAX = 64;
/** Builds of the HTML export when embedded files keep vanishing under it. */
const HTML_BUILD_ATTEMPTS = 3;

export function createReports(options: ReportsOptions): Reports {
  const { execution, logger } = options;
  const store = new ReportStore(options.sqlite);
  const snapshots = new SnapshotService({
    store,
    runs: execution.store,
    definitions: definitionSource(options.skills, options.agents),
    agentRuns: options.agents.runs,
    logger,
  });
  const listItems = (judged: readonly JudgedRun[]): TestRunListItem[] => {
    const titles = store.titles(judged.flatMap(({ run }) => run.rerunOf ?? []));
    return judged.map(({ run, verdict }) => ({
      ...run,
      rerunOfTitle: run.rerunOf !== null ? (titles.get(run.rerunOf) ?? null) : null,
      verdict: verdict.overall,
      verdictLabel: verdict.label,
      verdictReasonCode: verdict.reasons[0]?.code ?? null,
      verdictReason: verdict.reasons[0]?.message ?? null,
    }));
  };
  let requirementSource: ((runId: string) => TraceRequirementSet | null) | null = null;
  const deps = {
    runs: execution.store,
    store,
    snapshot: (run: TestRun) => snapshots.get(run),
    openEvidence: execution.evidence.open,
    requirementSet: (runId: string) => {
      try {
        return requirementSource?.(runId) ?? null;
      } catch (err) {
        logger.warn({ err, runId }, 'linked requirements unavailable for the report');
        return null;
      }
    },
  };
  /**
   * Built reports of FINISHED runs, keyed by what they are built from (`reportFingerprint`) and
   * by the definitions' generation (the snapshot compares with the current definitions). A
   * retraction, a verification, a lost evidence file, a rerun or a definition change gives a
   * new key, so the next read builds again. Copies are handed out: nobody shares a cached tree.
   */
  const cache = new ReportCache(options.cache);
  let definitionsGeneration = 0;
  const keyOf = (runId: string, stamp: string): string | null => {
    const fingerprint = store.reportFingerprint(runId);
    return fingerprint === null ? null : `${definitionsGeneration}|${stamp}|${fingerprint}`;
  };
  const cached = async (
    runId: string,
  ): Promise<{ key: string | null; report: RunReport } | undefined> => {
    // The evidence directories' stamp is part of the key: a file removed by hand (not through
    // retention, which marks its records) changes its directory's time, so the cached report
    // cannot hide it. Taken BEFORE the probe: a removal in between only costs one more build.
    const stamp = execution.evidence.directoryStamp(runId);
    let key = keyOf(runId, stamp);
    const hit = key === null ? undefined : cache.get(runId, key);
    if (hit) return { key, report: hit };
    // Every file the report will speak of is looked at (a `lstat`) before it is built: a
    // vanished one is `missing` in the report, its JSON and its HTML alike, from this read on.
    if (execution.evidence.probeRun(runId) > 0) key = keyOf(runId, stamp);
    const built = await buildReport(deps, runId);
    if (!built) return undefined;
    // K-387: once, here; every reader below gets this text.
    built.failureSummaryText = failureSummaryText(built, options.reportUrl?.(runId) ?? null);
    if (key !== null) cache.set(runId, key, built);
    return { key, report: built };
  };
  const report = async (runId: string): Promise<RunReport | undefined> => {
    const found = await cached(runId);
    return found ? structuredClone(found.report) : undefined;
  };
  const exported = async (runId: string): Promise<RunReport | undefined> => {
    const found = await cached(runId);
    if (!found) return undefined;
    // The summary text is made of cleaned parts already; cleaned again as one text, a mask could
    // run from one line into the next.
    const clean = (): RunReport => ({
      ...sanitizeDeep(found.report),
      ...(found.report.failureSummaryText !== undefined
        ? { failureSummaryText: found.report.failureSummaryText }
        : {}),
    });
    const kept = found.key === null ? undefined : cache.exported(runId, found.key, clean);
    return kept ? structuredClone(kept) : clean();
  };
  /**
   * When one run descends from the other over more than one rerun generation: for each case
   * of the descendant, the ancestor's case it repeats (`sourceCaseId` followed back).
   */
  const lineageOf = (base: RunReport, target: RunReport): RerunLineage | undefined => {
    for (const [ancestor, descendant] of [
      [base, target],
      [target, base],
    ] as const) {
      if (descendant.run.rerunOf === ancestor.run.id) return undefined;
      if (!store.rerunAncestors(descendant.run.id).includes(ancestor.run.id)) continue;
      const ancestorCaseOf = new Map<string, string | null>();
      for (const item of descendant.cases) {
        let current = item.sourceCaseId;
        let found: string | null = null;
        for (let hop = 0; current !== null && hop < RERUN_CHAIN_MAX; hop += 1) {
          const record = execution.store.getCaseRecord(current);
          if (!record) break;
          if (record.testCase.runId === ancestor.run.id) {
            found = record.testCase.id;
            break;
          }
          current = record.sourceCaseId;
        }
        ancestorCaseOf.set(item.id, found);
      }
      return { ancestorRunId: ancestor.run.id, descendantRunId: descendant.run.id, ancestorCaseOf };
    }
    return undefined;
  };
  /** K-465: what a request came to; its runs are judged here, and nowhere a second time. */
  const judged = (request: RequestRuns<TestRun>) =>
    judgeRequest(
      mapRequest(request, (runs) => listVerdicts(store, runs)),
      (run) => execution.store.listCases(run.id),
    );
  const narrative = new NarrativeService({
    store,
    registry: options.registry,
    logger,
    bus: options.bus,
    report: exported,
    runExists: (runId) => execution.store.getRun(runId) !== undefined,
  });

  // Synchronous subscriber: the snapshot exists before the run executes its first step.
  const unsubscribe = options.bus.subscribe((event) => {
    snapshots.onEvent(event);
    if (event.type === 'skill.changed' || event.type === 'agent.changed')
      definitionsGeneration += 1;
    if (event.type === 'run.created' || event.type === 'run.case.updated')
      try {
        store.indexRun(event.payload.runId);
      } catch (err) {
        logger.warn({ err, runId: event.payload.runId }, 'run search text could not be written');
      }
  });

  const reports: Reports = {
    store,
    snapshots,
    narrative,
    report,
    exported,
    async html(runId) {
      // A file that vanishes between the build and the read is marked `missing` by the read
      // (`open`); the report is then built again so its warnings, counts and evidence list say
      // the same as the page. Only if that keeps happening is the item patched in place.
      for (let attempt = 1; ; attempt += 1) {
        const built = await exported(runId);
        if (!built) return undefined;
        const images = new Map<string, { mediaType: 'image/png' | 'image/jpeg'; base64: string }>();
        let changed = false;
        for (const item of built.evidence) {
          if (item.export !== 'embedded') continue;
          const evidence = execution.store.getEvidence(item.id);
          const bytes = evidence
            ? await readEvidenceBytes(execution.evidence.open, evidence, EMBED_MAX_BYTES)
            : 'missing';
          if (typeof bytes === 'string') {
            // Only a vanished file changes the records (and so the next build).
            if (bytes === 'missing') changed = true;
            item.export = bytes === 'oversized' ? 'omitted_large' : 'omitted_missing';
            continue;
          }
          images.set(item.id, {
            mediaType: item.mediaType.startsWith('image/jpeg') ? 'image/jpeg' : 'image/png',
            base64: bytes.toString('base64'),
          });
        }
        if (!changed || attempt >= HTML_BUILD_ATTEMPTS)
          return renderReportHtml(built, images satisfies EmbeddedImages, options.brand ?? null);
      }
    },
    async compare(baseRunId, targetRunId) {
      const [base, target] = await Promise.all([report(baseRunId), report(targetRunId)]);
      if (!base || !target) throw new NotFoundError('Koşu bulunamadı');
      return compareReports(base, target, lineageOf(base, target));
    },
    async rerunPlan(run, request) {
      let environment: Environment | null = null;
      let environmentProblem: string | null = null;
      try {
        environment = await execution.environments.resolveForRun(run.environment.baseUrl);
      } catch {
        environmentProblem = `Koşunun ortamı (${run.environment.baseUrl}) artık kayıtlı değil ya da test edilemez; yeniden koşu başlatılamaz.`;
      }
      const plan = buildRerunPlan({
        run,
        snapshot: snapshots.get(run),
        cases: execution.store.listCases(run.id),
        environment,
        environmentProblem,
        request,
        predict: (caseIds, allowSideEffects) =>
          predictRerun(execution.store, caseIds, allowSideEffects),
      });
      return isRunTerminal(run.state)
        ? plan
        : { ...plan, blocker: 'Koşu hâlâ sürüyor; bitince yeniden yürütülebilir.' };
    },
    outcome(conversationId, now = new Date()) {
      const all = execution.store.listRuns({ conversationId, limit: OUTCOME_RUNS_MAX });
      const { requests, busy, asked } = conversationActivity(options.sqlite, conversationId, now);
      const open = busy || asked || retestIsOn(requests);
      const { runs, verdict: found } = judged(
        lastRequest(all, requests, open || cameToNothing(all, requests)),
      );
      const settled = !open && runs.every(({ run }) => isRunTerminal(run.state));
      const verdict = settled ? found : null;
      const counted = new Set(runs.map(({ run }) => run.id));
      return {
        runs: listItems(runs),
        otherRunIds: all.flatMap((run) => (counted.has(run.id) ? [] : [run.id])),
        settled,
        verdict: verdict?.overall ?? null,
        verdictLabel: verdict?.label ?? null,
        verdictReason: verdict?.reason ?? null,
        decidingRunId: verdict?.run.id ?? null,
        counts: sumCounts(runs.map(({ run }) => run)),
      };
    },
    judge(conversationId, runs) {
      const requests = requestsOf(options.sqlite, [conversationId]).get(conversationId) ?? [];
      const asked = runs[0] === undefined ? null : requestWith(runs[0], runs, requests).asked;
      return judged({ asked, runs: [...runs], earlier: [], others: [] });
    },
    working: (conversationId) =>
      conversationActivity(options.sqlite, conversationId, new Date(), 0).busy ||
      execution.store
        .listRuns({ conversationId, limit: OUTCOME_RUNS_MAX })
        .some((run) => !isRunTerminal(run.state)),
    requestOf(run) {
      const { conversationId } = run;
      if (conversationId === null || run.mode === 'replay')
        return {
          ...judged({ asked: null, runs: [run], earlier: [], others: [] }),
          working: false,
        };
      const { requests, busy } = conversationActivity(
        options.sqlite,
        conversationId,
        new Date(),
        0,
      );
      const all = execution.store.listRuns({ conversationId, limit: OUTCOME_RUNS_MAX });
      // K-469: a run of the request in force is read the way the list and the outcome read it
      // (K-465, 1: the three say the same). `requestWith` alone takes the request from the moment
      // the run was opened, and misses what a later message beside it came to.
      const inForce = lastRequest(all, requests, false);
      const request = inForce.runs.some(({ id }) => id === run.id)
        ? inForce
        : requestWith(run, all, requests);
      const { runs, verdict } = judged(
        request.runs.some(({ id }) => id === run.id) ? request : { ...request, runs: [run] },
      );
      return {
        runs,
        verdict,
        working:
          runs.some((item) => !isRunTerminal(item.run.state)) ||
          (busy && ofLastRequest(run, requests)),
      };
    },
    requestBeside(run) {
      // The detail is read again at every step of a run: nothing is worked out before its end.
      if (run.conversationId === null || !isRunTerminal(run.state)) return null;
      const { runs, verdict, working } = reports.requestOf(run);
      const own = runs.find((item) => item.run.id === run.id);
      if (working || own === undefined) return null;
      return verdict?.overall === own.verdict.overall ? null : verdict;
    },
    list(query, viewer = null) {
      const page = store.listRunIds(query, viewer);
      const items = page.ids.flatMap((id) => execution.store.getRun(id) ?? []);
      return {
        items: listItems(listVerdicts(store, items)),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        total: page.total,
      };
    },
    facets: (viewer = null) => store.facets(viewer),
    useRequirementSource(source) {
      requirementSource = source;
      cache.clear();
    },
    recover() {
      snapshots.recover(store.unfinalizedEndedRuns());
      const indexed = store.indexMissingRuns();
      const stale = narrative.recover();
      if (indexed > 0 || stale > 0)
        logger.info({ indexed, staleNarratives: stale }, 'report housekeeping at startup');
    },
    async shutdown(timeoutMs) {
      unsubscribe();
      await narrative.shutdown(timeoutMs);
    },
  };
  return reports;
}
