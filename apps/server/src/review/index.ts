/**
 * FAZ 8 §12 (K-248, K-257): the independent QA review. A reviewer agent reads a test run
 * (`run.read`), may ask for a controlled re-verification (`review.reverify`) and submits its
 * report (`review.submit`); the server checks every id, derives every number, every shown result
 * and the overall verdict (`rules.ts`), and stores the report (migration 0018).
 *
 * Invariants:
 *  - The engine's case results never change through a review (the report holds its own view).
 *  - At most `REVIEW_MAX_ROUNDS` counted reviews (running or submitted) per test run; one more is
 *    409 `review_round_limit`. One running review per test run at a time.
 *  - At most `REVIEW_MAX_ROUNDS` executed re-verifications per test run (all reviews together),
 *    each with at most `REVIEW_MAX_REVERIFY_CASES` cases. A request past the limit is refused
 *    (recorded `refused` while the report has room), never executed: no review/execution loop.
 *  - The reviewer is independent: an agent that executed in the run cannot review it, and only
 *    an agent with the `independent_review` capability is offered `review.*`.
 */
import { randomUUID } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import {
  isRunTerminal,
  ReviewReport,
  REVIEW_MAX_REVERIFY_CASES,
  REVIEW_MAX_ROUNDS,
} from '@studio/contracts';
import type {
  Assertion,
  Evidence,
  Reproducibility,
  ReviewReverify,
  ReviewReverifyInput,
  ReviewSubmission,
  RunReadRequest,
  RunStep,
  StartReviewRequest,
  StudioTool,
  TaskType,
  TestCase,
  TestPlan,
  TestRun,
} from '@studio/contracts';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import type { AgentSystem } from '../agents/index.ts';
import type { EventBus } from '../events/bus.ts';
import type { RunStore } from '../execution/store.ts';
import type { Logger } from '../logger.ts';
import { formatRunRead } from './run-read.ts';
import { reviewCounts, submissionProblems, submittedReport, warrantedReverify } from './rules.ts';
import { ReviewStore } from './store.ts';

export { ReviewRuleError } from './rules.ts';

/** The reviewer a review starts with when the request names none. */
export const DEFAULT_REVIEWER_ID = 'qa-reviewer';
/** Replays per case in one re-verification (the K-056 classification needs at least two). */
export const REVIEW_REVERIFY_ATTEMPTS = 2;

/* ------------------------------------------------------------------------------------------
 * Ports
 * ---------------------------------------------------------------------------------------- */

/**
 * The execution engine's re-verification for a review (package G). Wired in the composition root
 * (`ReviewService.useReverify(reviewReverifyEngine(execution.runs))`, K-265); without it
 * `review.reverify` is registered but listed unavailable ("henüz yok") and never offered.
 *
 * Expected behaviour of the implementation:
 *  - replays each case's recorded steps WITHOUT a model, in a fresh isolated context, like
 *    `test.verify` (K-056), but for a run that has ENDED and for any finished result (a pass too);
 *  - NEVER changes the recorded case, its result, verification or evidence (the review holds the
 *    outcome; K-248: the engine's result does not change through a review). New evidence of the
 *    replay may be stored, linked to the case;
 *  - `reproducibility` is relative to the RECORDED result: `consistent` = every attempt
 *    reproduced it (the same failure for a failed case, the same passing assertions for a
 *    passed one), `intermittent` = some did, `not_reproduced` = none did, `not_verified` = the
 *    case could not be replayed safely (secret gone, browser unavailable, aborted);
 *  - is called only with finished cases of an ended run, none with side effects, at most
 *    `REVIEW_MAX_REVERIFY_CASES` at once; returns one result per requested case;
 *  - stops promptly when `signal` aborts (the reviewer's run was stopped).
 */
export interface ReviewReverifyEngine {
  reverifyCases(input: {
    testRunId: string;
    caseIds: readonly string[];
    attempts: number;
    caller: { agentId: string; agentRunId: string; conversationId: string | null };
    signal: AbortSignal;
  }): Promise<Array<{ caseId: string; reproducibility: Reproducibility; attempts: number }>>;
}

/**
 * The engine refused the re-verification itself (its own limits, K-259): recorded as `refused`
 * with the engine's code, nothing ran and no round was used.
 */
export class ReverifyRefused extends Error {
  readonly code: NonNullable<ReviewReverify['refusedCode']>;
  constructor(code: NonNullable<ReviewReverify['refusedCode']>, message: string) {
    super(message);
    this.name = 'ReverifyRefused';
    this.code = code;
  }
}

/** What the review reads about a test run (`execution.store` + the run's recorded plan). */
export interface ReviewRunSource {
  run(id: string): TestRun | undefined;
  cases(runId: string): TestCase[];
  steps(runId: string, caseId?: string): RunStep[];
  assertions(runId: string, caseId?: string): Assertion[];
  evidence(runId: string, caseId?: string): Evidence[];
  /** The plan recorded with the run (FAZ 6 snapshot); null when it has none. */
  plan(runId: string): TestPlan | null;
}

/** How the review starts its reviewer (the agent runtime) and tells who may review. */
export interface ReviewAgents {
  /** A saved, valid agent with the `independent_review` capability. */
  isReviewer(agentId: string): boolean;
  start(input: {
    agentId: string;
    input: string;
    conversationId: string | null;
    taskType: TaskType;
  }): Promise<{ runId: string; done: Promise<{ status: string }> }>;
}

/** What a tool call knows about its caller (a slice of `ToolRunContext`). */
export interface ReviewCaller {
  conversationId: string | null;
  runId: string;
  rootRunId: string;
  agentId: string;
  signal: AbortSignal;
}

export interface ReviewOptions {
  sqlite: BetterSqlite3.Database;
  bus: EventBus;
  logger: Logger;
  source: ReviewRunSource;
  agents: ReviewAgents;
  reverify?: ReviewReverifyEngine | null;
}

const roundLimit = (): AppError =>
  new AppError('conflict', 409, `Bu koşu en çok ${REVIEW_MAX_ROUNDS} kez incelenir; sınır doldu.`, [
    { path: 'kind', message: 'review_round_limit' },
  ]);

/* ------------------------------------------------------------------------------------------
 * Service
 * ---------------------------------------------------------------------------------------- */

export class ReviewService {
  readonly store: ReviewStore;
  readonly #bus: EventBus;
  readonly #logger: Logger;
  readonly #source: ReviewRunSource;
  readonly #agents: ReviewAgents;
  #reverify: ReviewReverifyEngine | null;
  readonly #unsubscribe: () => void;

  constructor(options: ReviewOptions) {
    this.store = new ReviewStore(options.sqlite);
    this.#bus = options.bus;
    this.#logger = options.logger;
    this.#source = options.source;
    this.#agents = options.agents;
    this.#reverify = options.reverify ?? null;
    // #428 (K-293): a replay the previous process was running has no result and never will.
    for (const report of this.store.withLiveReverify()) {
      const at = new Date().toISOString();
      this.store.update({
        ...report,
        reverify: report.reverify.map((item) =>
          item.status === 'running' || item.status === 'requested'
            ? { ...item, status: 'interrupted' as const, finishedAt: at }
            : item,
        ),
      });
    }
    // A review the previous process left running has no reviewer any more.
    for (const report of this.store.running())
      this.#close(report.id, 'failed', 'Sunucu yeniden başladı; inceleme tamamlanmadı.');
    // A reviewer run that ends without submitting leaves its report failed (or cancelled).
    this.#unsubscribe = options.bus.subscribe((event) => {
      if (
        event.type === 'agent.run.completed' ||
        event.type === 'agent.run.failed' ||
        event.type === 'agent.run.cancelled'
      )
        this.#agentRunEnded(event.payload.runId, event.type === 'agent.run.cancelled');
    });
  }

  /** Wires the engine's re-verification (package G); null detaches it. */
  useReverify(engine: ReviewReverifyEngine | null): void {
    this.#reverify = engine;
  }

  reverifyAvailable(): boolean {
    return this.#reverify !== null;
  }

  isReviewer(agentId: string): boolean {
    return this.#agents.isReviewer(agentId);
  }

  dispose(): void {
    this.#unsubscribe();
  }

  /* ------------------------------ REST ------------------------------ */

  get(id: string): ReviewReport {
    const report = this.store.get(id);
    if (!report) throw new NotFoundError('İnceleme bulunamadı');
    return report;
  }

  list(testRunId: string): ReviewReport[] {
    this.#requireRun(testRunId);
    return this.store.listByRun(testRunId);
  }

  /** `POST /api/test-runs/:id/reviews`: a running report and its reviewer run. */
  async start(testRunId: string, request: StartReviewRequest): Promise<ReviewReport> {
    const run = this.#requireRun(testRunId);
    if (request.clientRequestId !== undefined) {
      const again = this.store.byClientRequest(testRunId, request.clientRequestId);
      if (again) return again;
    }
    if (!isRunTerminal(run.state))
      throw new ConflictError('Koşu bitmeden incelenemez; koşu bitince yeniden deneyin.');
    const agentId = request.agentId ?? DEFAULT_REVIEWER_ID;
    if (!this.#agents.isReviewer(agentId))
      throw new ValidationError(
        [{ path: 'body.agentId', message: 'Bağımsız inceleme yeteneği olan kayıtlı ajan değil' }],
        'İnceleyici bağımsız inceleme yapabilen bir ajan olmalı',
      );
    this.#requireIndependent(run, agentId);
    const report = this.#create(run, agentId, null, request.clientRequestId ?? null);
    try {
      const started = await this.#agents.start({
        agentId,
        input: reviewTask(run, report.round),
        conversationId: run.conversationId,
        taskType: 'qa_review',
      });
      // A tool call may already have adopted the report for this run.
      const current = this.store.get(report.id)!;
      if (current.reviewerAgentRunId === null)
        this.#save({ ...current, reviewerAgentRunId: started.runId });
      void started.done
        .then((ended) => this.#agentRunEnded(started.runId, ended.status === 'cancelled'))
        .catch(() => this.#agentRunEnded(started.runId, false));
    } catch (err) {
      this.#close(report.id, 'failed', 'İnceleyici başlatılamadı.');
      throw err;
    }
    return this.store.get(report.id)!;
  }

  /* ------------------------------ tools ------------------------------ */

  /** `run.read`: the run as the reviewer may see it. */
  readRun(caller: ReviewCaller, request: RunReadRequest): string {
    const run = this.#requireRun(request.runId);
    this.#requireAccess(caller, run);
    const caseId = request.caseId;
    if (caseId !== undefined && !this.#source.cases(run.id).some((item) => item.id === caseId))
      throw new NotFoundError('Bu koşuda böyle bir test yok');
    const include = new Set(request.include);
    return formatRunRead(
      {
        run,
        cases: this.#source.cases(run.id).filter((item) => !caseId || item.id === caseId),
        steps: include.has('steps') ? this.#source.steps(run.id, caseId) : [],
        assertions: include.has('assertions') ? this.#source.assertions(run.id, caseId) : [],
        // Case lines count the evidence too.
        evidence: this.#source.evidence(run.id, caseId),
        plan: include.has('plan') || include.has('knowledge') ? this.#source.plan(run.id) : null,
      },
      request,
    );
  }

  /** `review.submit`. */
  submit(caller: ReviewCaller, submission: ReviewSubmission): ReviewReport {
    const run = this.#requireRun(submission.testRunId);
    this.#requireAccess(caller, run);
    const report = this.#openReport(caller, run);
    // QA #419: the report is derived from the re-verification results; submitted while a replay
    // runs, its cases and findings would keep the "not yet known" state for good (a pass the
    // replay then fails to reproduce would stay shown as passed).
    if (report.reverify.some((item) => item.status === 'running' || item.status === 'requested'))
      throw new ConflictError(
        'Yeniden doğrulama sürüyor; sonucu gelmeden rapor gönderilemez. Sonucu bekleyip yeniden gönder.',
      );
    const data = {
      run,
      cases: this.#source.cases(run.id),
      assertions: this.#source.assertions(run.id),
      evidence: this.#source.evidence(run.id),
      plan: this.#source.plan(run.id),
    };
    const next = submittedReport(report, submission, data, new Date().toISOString());
    this.#save(next);
    return next;
  }

  /**
   * #390 (K-295): before `review.submit` takes a report, the server replays what warrants it
   * (`warrantedReverify`: a disputed pass, a UI/API inconsistency, a confirmed failure) within the
   * K-257 limits, so the report is derived from the replay and not from the reviewer's word
   * alone. Nothing runs when the submission would be refused, a replay is running, or the run's
   * or the report's rounds are spent. Null: nothing was replayed.
   */
  async autoReverify(
    caller: ReviewCaller,
    submission: ReviewSubmission,
  ): Promise<ReviewReverify | null> {
    const run = this.#source.run(submission.testRunId);
    if (!this.#reverify || !run || !isRunTerminal(run.state)) return null;
    const cases = this.#source.cases(run.id);
    const data = {
      run,
      cases,
      assertions: this.#source.assertions(run.id),
      evidence: this.#source.evidence(run.id),
      plan: null,
    };
    if (submissionProblems(submission, data).length > 0) return null;
    let report: ReviewReport;
    try {
      this.#requireAccess(caller, run);
      report = this.#openReport(caller, run);
    } catch {
      return null; // `submit` refuses it with the reason.
    }
    const all = this.store.listByRun(run.id).flatMap((item) => item.reverify);
    if (
      this.#executedReverifies(run.id) >= REVIEW_MAX_ROUNDS ||
      report.reverify.length >= REVIEW_MAX_ROUNDS ||
      all.some((item) => item.status === 'running' || item.status === 'requested')
    )
      return null;
    const replayed = new Set(
      all
        .filter((item) => item.status === 'done')
        .flatMap((item) => item.results)
        .filter((result) => result.reproducibility !== 'not_verified')
        .map((result) => result.caseId),
    );
    const pick = warrantedReverify(submission, cases, replayed);
    if (!pick) return null;
    this.#logger.info({ testRunId: run.id, ...pick.counts }, 'review re-verification by rule');
    return this.reverify(
      caller,
      {
        testRunId: run.id,
        caseIds: pick.caseIds,
        findingIds: pick.findingIds,
        reason: pick.reason,
      },
      'server',
    );
  }

  /** `review.reverify`: refused (with the reason) or executed through the engine port. */
  async reverify(
    caller: ReviewCaller,
    input: ReviewReverifyInput,
    requestedBy: 'reviewer' | 'server' = 'reviewer',
  ): Promise<ReviewReverify> {
    const engine = this.#reverify;
    if (!engine)
      throw new AppError('not_ready', 503, 'Yeniden doğrulama motoru bağlı değil (henüz yok).');
    const run = this.#requireRun(input.testRunId);
    this.#requireAccess(caller, run);
    const cases = this.#source.cases(run.id);
    const unknown = input.caseIds.filter((id) => !cases.some((item) => item.id === id));
    if (unknown.length > 0)
      throw new ValidationError([
        { path: 'caseIds', message: `Bu koşuda olmayan test: ${unknown.join(', ')}` },
      ]);
    const report = this.#openReport(caller, run);
    const executed = this.#executedReverifies(run.id);
    const caseIds = [...new Set(input.caseIds)];
    const refusedCode: ReviewReverify['refusedCode'] =
      executed >= REVIEW_MAX_ROUNDS
        ? 'round_limit'
        : caseIds.length > REVIEW_MAX_REVERIFY_CASES
          ? 'case_limit'
          : !isRunTerminal(run.state)
            ? 'run_live'
            : caseIds.some((id) => cases.find((item) => item.id === id)!.state !== 'finished')
              ? 'case_not_finished'
              : caseIds.some((id) => cases.find((item) => item.id === id)!.hasSideEffects)
                ? 'side_effects'
                : null;
    const entry: ReviewReverify = {
      id: randomUUID(),
      round: Math.min(REVIEW_MAX_ROUNDS, executed + 1),
      caseIds,
      findingIds: input.findingIds,
      reason: input.reason,
      ...(requestedBy === 'server' ? { requestedBy } : {}),
      status: refusedCode === null ? 'running' : 'refused',
      refusedCode,
      results: [],
      requestedAt: new Date().toISOString(),
      finishedAt: refusedCode === null ? null : new Date().toISOString(),
    };
    if (report.reverify.length >= REVIEW_MAX_ROUNDS) {
      // The report has no room left: nothing is recorded and nothing runs.
      return { ...entry, status: 'refused', refusedCode: refusedCode ?? 'round_limit' };
    }
    this.#save({ ...report, reverify: [...report.reverify, entry] });
    if (refusedCode !== null) return entry;

    let results: ReviewReverify['results'];
    try {
      const answer = await engine.reverifyCases({
        testRunId: run.id,
        caseIds,
        attempts: REVIEW_REVERIFY_ATTEMPTS,
        caller: {
          agentId: caller.agentId,
          agentRunId: caller.runId,
          conversationId: caller.conversationId,
        },
        signal: caller.signal,
      });
      // One result per requested case; anything else the engine says is not taken.
      results = caseIds.map((caseId) => {
        const found = answer.find((item) => item.caseId === caseId);
        return found
          ? { caseId, reproducibility: found.reproducibility, attempts: found.attempts }
          : { caseId, reproducibility: 'not_verified' as const, attempts: 0 };
      });
    } catch (err) {
      if (err instanceof ReverifyRefused) {
        // The engine's own limit (K-259): refused, not executed.
        const refused: ReviewReverify = {
          ...entry,
          status: 'refused',
          refusedCode: err.code,
          finishedAt: new Date().toISOString(),
        };
        const latest = this.store.get(report.id)!;
        this.#save({
          ...latest,
          reverify: latest.reverify.map((item) => (item.id === entry.id ? refused : item)),
        });
        return refused;
      }
      this.#logger.warn({ err, testRunId: run.id }, 'review re-verification failed');
      results = caseIds.map((caseId) => ({
        caseId,
        reproducibility: 'not_verified' as const,
        attempts: 0,
      }));
    }
    const done: ReviewReverify = {
      ...entry,
      status: 'done',
      results,
      finishedAt: new Date().toISOString(),
    };
    // Re-read: the reviewer run may have ended (report failed) while the replay ran.
    const latest = this.store.get(report.id)!;
    this.#save({
      ...latest,
      reverify: latest.reverify.map((item) => (item.id === entry.id ? done : item)),
    });
    return done;
  }

  /* ------------------------------ internals ------------------------------ */

  #requireRun(id: string): TestRun {
    const run = this.#source.run(id);
    if (!run) throw new NotFoundError('Koşu bulunamadı');
    return run;
  }

  #requireIndependent(run: TestRun, agentId: string): void {
    if (run.agents.some((agent) => agent.id === agentId))
      throw new ConflictError(
        `${agentId} bu koşuda test yürüttü; kendi işini bağımsız inceleyemez.`,
      );
  }

  /**
   * A reviewer reads a run of its own conversation, or the run its review is about. Runs of
   * other conversations stay closed.
   */
  #requireAccess(caller: ReviewCaller, run: TestRun): void {
    if (run.conversationId !== null && run.conversationId === caller.conversationId) return;
    if (this.#boundReport(caller, run)) return;
    throw new AppError('forbidden', 403, 'Bu koşu bu çalıştırmanın incelemesine açık değil.');
  }

  /** The running report of this reviewer run for the test run (adopting an unbound one). */
  #boundReport(caller: ReviewCaller, run: TestRun): ReviewReport | undefined {
    const testRunId = run.id;
    const own =
      this.store.runningFor(caller.runId, testRunId) ??
      (caller.rootRunId !== caller.runId
        ? this.store.runningFor(caller.rootRunId, testRunId)
        : undefined);
    if (own) return own;
    // Started through the endpoint, the run id not bound yet (the run's first tool call can
    // come before `start` returns). #405: that reviewer runs in the test run's own conversation
    // (none for a standalone run); a reviewer run of another conversation adopts nothing.
    if (caller.conversationId !== run.conversationId) return undefined;
    const unbound = this.store
      .listByRun(testRunId)
      .find(
        (report) =>
          report.status === 'running' &&
          report.reviewerAgentRunId === null &&
          report.reviewerAgentId === caller.agentId,
      );
    if (!unbound) return undefined;
    const adopted = { ...unbound, reviewerAgentRunId: caller.runId };
    this.#save(adopted);
    return adopted;
  }

  /** The report a tool call writes to: the caller's running one, or a new one. */
  #openReport(caller: ReviewCaller, run: TestRun): ReviewReport {
    this.#requireIndependent(run, caller.agentId);
    const bound = this.#boundReport(caller, run);
    if (bound) return bound;
    if (
      this.store
        .listByRun(run.id)
        .some(
          (report) => report.reviewerAgentRunId === caller.runId && report.status === 'submitted',
        )
    )
      throw new ConflictError(
        'Bu çalıştırma bu koşunun inceleme raporunu zaten gönderdi; yeni tur yeni bir incelemedir.',
      );
    return this.#create(run, caller.agentId, caller.runId, null);
  }

  #create(
    run: TestRun,
    agentId: string,
    agentRunId: string | null,
    clientRequestId: string | null,
  ): ReviewReport {
    const reports = this.store.listByRun(run.id);
    if (reports.some((report) => report.status === 'running'))
      throw new ConflictError('Bu koşunun süren bir incelemesi var; bitmesini bekleyin.');
    const counted = reports.filter((report) => report.status === 'submitted').length;
    if (counted >= REVIEW_MAX_ROUNDS) throw roundLimit();
    const report = ReviewReport.parse({
      id: randomUUID(),
      testRunId: run.id,
      conversationId: run.conversationId,
      graphId: run.graphId ?? null,
      graphTaskId: run.graphTaskId ?? null,
      reviewerAgentId: agentId,
      reviewerAgentRunId: agentRunId,
      round: counted + 1,
      status: 'running',
      verdict: null,
      checks: [],
      findings: [],
      cases: [],
      coverage: null,
      reverify: [],
      summary: null,
      createdAt: new Date().toISOString(),
      submittedAt: null,
    });
    this.store.insert(report, clientRequestId);
    this.#publish(report);
    return report;
  }

  /** Executed (not refused) re-verifications of the test run, every review together. */
  #executedReverifies(testRunId: string): number {
    return this.store
      .listByRun(testRunId)
      .reduce(
        (sum, report) => sum + report.reverify.filter((item) => item.status !== 'refused').length,
        0,
      );
  }

  #agentRunEnded(agentRunId: string, cancelled: boolean): void {
    for (const report of this.store.running())
      if (report.reviewerAgentRunId === agentRunId)
        this.#close(
          report.id,
          cancelled ? 'cancelled' : 'failed',
          cancelled
            ? 'İnceleyici çalıştırması durduruldu; rapor gönderilmedi.'
            : 'İnceleyici rapor göndermeden bitti.',
        );
  }

  #close(id: string, status: 'failed' | 'cancelled', summary: string): void {
    const report = this.store.get(id);
    if (!report || report.status !== 'running') return;
    this.#save({ ...report, status, summary });
  }

  #save(report: ReviewReport): void {
    this.store.update(report);
    this.#publish(report);
  }

  #publish(report: ReviewReport): void {
    this.#bus.publish({
      type: 'review.updated',
      payload: {
        reviewId: report.id,
        testRunId: report.testRunId,
        conversationId: report.conversationId,
        graphId: report.graphId,
        status: report.status,
        verdict: report.verdict,
        round: report.round,
        counts: reviewCounts(report),
      },
    });
  }
}

/** The reviewer's task text: ids and rules only; the run is read through `run.read`. */
export function reviewTask(run: TestRun, round: number): string {
  return [
    `Bağımsız QA incelemesi. Test koşusu: ${run.id}. İnceleme turu: ${round}/${REVIEW_MAX_ROUNDS}.`,
    `1. \`run.read\` ile koşuyu oku (runId: ${run.id}; önce summary, cases, plan; gerektikçe assertions, evidence, steps, knowledge).`,
    '2. §12 denetim listesini uygula: kabul kriteri kapsamı, eksik senaryo, gereksinim tutarlılığı, doğrulamanın geçerliliği, kanıt tamlığı, yanlış pozitif, doğrulanmamış kabul, UI/API tutarlılığı, regresyon kapsamı.',
    `3. Kayıtlı sonuçtan kuşkulandığın bitmiş testler için gerekirse \`review.reverify\` iste (koşu başına en çok ${REVIEW_MAX_ROUNDS} tur, tur başına ${REVIEW_MAX_REVERIFY_CASES} test; yan etkili test yinelenmez).`,
    '4. Raporunu `review.submit` ile bir kez gönder. Genel kararı ve görünen sonuçları sunucu türetir.',
  ].join('\n');
}

/* ------------------------------------------------------------------------------------------
 * Wiring helpers
 * ---------------------------------------------------------------------------------------- */

export function createReview(options: ReviewOptions): ReviewService {
  return new ReviewService(options);
}

/** The run as the execution store recorded it, with the plan of its FAZ 6 snapshot. */
export function reviewRunSource(
  store: RunStore,
  plan: (runId: string) => TestPlan | null,
): ReviewRunSource {
  const all = -1;
  return {
    run: (id) => store.getRun(id),
    cases: (runId) => store.listCases(runId),
    steps: (runId, caseId) => store.listSteps(runId, { caseId, limit: all }),
    assertions: (runId, caseId) => store.listAssertions(runId, { caseId }),
    evidence: (runId, caseId) => store.listEvidence(runId, { caseId }),
    plan,
  };
}

/**
 * F ↔ G (K-265, #364): the review's port on the engine's `reverify` (package G, K-259). The
 * engine replays the cases model-free and without side effects (each attempt a recorded replay
 * run, `rerunOf` = the source) and applies the same limits (`REVIEW_MAX_ROUNDS` rounds per run,
 * `REVIEW_MAX_REVERIFY_CASES` cases per round, 1–3 attempts); its refusal becomes
 * `ReverifyRefused`, its results are taken as they are.
 */
export function reviewReverifyEngine(runs: {
  reverify(request: {
    testRunId: string;
    caseIds: string[];
    attempts?: number;
    signal?: AbortSignal;
  }): Promise<{
    status: 'done' | 'refused';
    refusedCode: ReviewReverify['refusedCode'];
    detail: string;
    results: { caseId: string; reproducibility: Reproducibility; attempts: number }[];
  }>;
}): ReviewReverifyEngine {
  return {
    async reverifyCases(input) {
      const outcome = await runs.reverify({
        testRunId: input.testRunId,
        caseIds: [...input.caseIds],
        attempts: input.attempts,
        signal: input.signal,
      });
      if (outcome.status === 'refused')
        throw new ReverifyRefused(outcome.refusedCode ?? 'round_limit', outcome.detail);
      return outcome.results;
    },
  };
}

/** #404: the most tools a reviewer run started by `POST /api/test-runs/:id/reviews` is offered. */
export const REVIEWER_RUN_TOOLS: readonly StudioTool[] = [
  'skill.list',
  'skill.read',
  'knowledge.recall',
  'knowledge.source',
  'run.read',
  'review.submit',
  'review.reverify',
];

/** The agent side: who is a reviewer, and how a reviewer run starts (standalone, real model). */
export function reviewAgents(agents: AgentSystem): ReviewAgents {
  return {
    isReviewer: (agentId) => {
      const loaded = agents.service.load(agentId);
      return (
        loaded !== undefined &&
        loaded.valid &&
        loaded.summary.status === 'enabled' &&
        loaded.definition.capabilities.includes('independent_review')
      );
    },
    start: async (input) => {
      const { run, done } = await agents.runtime.start({
        agentId: input.agentId,
        input: input.input,
        taskType: input.taskType,
        conversationId: input.conversationId,
        // #404: an independent review reads and reports; whatever else a reviewer's definition
        // lists (asking, drafting, handing over, executing) is not offered to this run.
        toolAllowList: REVIEWER_RUN_TOOLS,
      });
      return { runId: run.id, done };
    },
  };
}
