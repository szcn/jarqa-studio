/**
 * FAZ 8 §12 (K-248, K-257): the independent QA review. Rules (pure), limits, tool permissions,
 * `run.read` redaction, the endpoints, and the new expert agents of the built-in library.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  deriveReviewedResult,
  deriveReviewVerdict,
  EXPERT_ROLES,
  ReviewCheck,
  ReviewReport,
  ReviewSubmission,
  REVIEW_MAX_REVERIFY_CASES,
  REVIEW_MAX_ROUNDS,
} from '@studio/contracts';
import type {
  CaseReviewVerdict,
  ExecutionEvent,
  ReviewReverify,
  TestCase,
  TestResult,
} from '@studio/contracts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { MASK } from '../src/execution/http/mask.ts';
import { ReviewService } from '../src/review/index.ts';
import type { ReviewReverifyEngine } from '../src/review/index.ts';
import { EventBus } from '../src/events/bus.ts';
import type { Logger } from '../src/logger.ts';
import {
  caseReviewOf,
  checksOf,
  coverageOf,
  findingStatusAfterReverify,
  findingStatusOf,
  ReviewRuleError,
  submittedReport,
} from '../src/review/rules.ts';
import { reviewReverifyToolModule, reviewToolModule } from '../src/review/tools.ts';
import type { ToolSpec } from '../src/providers/types.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, runEnded, writeLibrary } from './agent-helpers.ts';
import { agentScript } from './fake-provider.ts';
import { executionAgents } from './faz5-helpers.ts';
import { failedCase, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';

const LIBRARY = path.resolve(import.meta.dirname, '../../../library');

/* ------------------------------------------------------------------ rules (pure) */

const RESULTS: TestResult[] = [
  'passed',
  'failed',
  'blocked',
  'skipped',
  'inconclusive',
  'error',
  'cancelled',
];
const VERDICTS: CaseReviewVerdict[] = ['confirmed', 'disputed', 'inconclusive'];

function testCase(id: string, result: TestResult | null, extra: Partial<TestCase> = {}): TestCase {
  return {
    id,
    runId: 'run',
    index: 0,
    title: id,
    kind: 'ui',
    technique: 'positive',
    requirement: null,
    expected: 'görünür',
    state: 'finished',
    result,
    resultReason: null,
    agentId: 'ui-test-expert',
    hasSideEffects: false,
    verification: null,
    defect: null,
    counts: { steps: 1, assertions: 1, passed: 1, failed: 0 },
    startedAt: null,
    finishedAt: null,
    ...extra,
  } as TestCase;
}

function reverify(results: ReviewReverify['results'], findingIds: string[] = []): ReviewReverify {
  return {
    id: randomUUID(),
    round: 1,
    caseIds: results.map((r) => r.caseId),
    findingIds,
    reason: 'kuşku',
    status: 'done',
    refusedCode: null,
    results,
    requestedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

describe('review rules (K-248)', () => {
  it('failed never becomes passed; a pass without evidence or disputed is inconclusive', () => {
    for (const verdict of VERDICTS)
      for (const evidence of [0, 1, 5]) {
        expect(deriveReviewedResult('failed', verdict, evidence)).toBe('failed');
        for (const result of RESULTS.filter((r) => r !== 'passed'))
          expect(deriveReviewedResult(result, verdict, evidence)).toBe(result);
        expect(deriveReviewedResult('passed', verdict, evidence)).toBe(
          verdict === 'confirmed' && evidence > 0 ? 'passed' : 'inconclusive',
        );
      }
    expect(deriveReviewedResult(null, 'confirmed', 3)).toBeNull();
  });

  it('a confirmed pass the replay did not reproduce is not confirmed; retraction only suggested for a failure', () => {
    const pass = testCase('c1', 'passed');
    const notReproduced = [
      reverify([{ caseId: 'c1', reproducibility: 'not_reproduced', attempts: 2 }]),
    ];
    const review = caseReviewOf(
      pass,
      { verdict: 'confirmed', reason: 'iyi', suggestRetract: true },
      2,
      notReproduced,
    );
    expect(review).toMatchObject({ verdict: 'inconclusive', reviewedResult: 'inconclusive' });
    expect(review.suggestRetract).toBe(false);
    const reproduced = [reverify([{ caseId: 'c1', reproducibility: 'consistent', attempts: 2 }])];
    expect(
      caseReviewOf(
        pass,
        { verdict: 'confirmed', reason: 'iyi', suggestRetract: false },
        2,
        reproduced,
      ),
    ).toMatchObject({ verdict: 'confirmed', reviewedResult: 'passed' });
    const fail = caseReviewOf(
      testCase('c2', 'failed'),
      { verdict: 'confirmed', reason: 'kurulum hatalı', suggestRetract: true },
      1,
      [],
    );
    expect(fail).toMatchObject({ reviewedResult: 'failed', suggestRetract: true });
  });

  it('re-verification settles the findings that named it', () => {
    const finding = { id: 'F1', caseIds: ['c1', 'c2'] };
    expect(
      findingStatusAfterReverify(finding, [
        { caseId: 'c1', reproducibility: 'consistent', attempts: 2 },
      ]),
    ).toBe('refuted_by_reverify');
    expect(
      findingStatusAfterReverify(finding, [
        { caseId: 'c1', reproducibility: 'consistent', attempts: 2 },
        { caseId: 'c2', reproducibility: 'intermittent', attempts: 2 },
      ]),
    ).toBe('confirmed_by_reverify');
    expect(
      findingStatusAfterReverify(finding, [
        { caseId: 'c1', reproducibility: 'not_verified', attempts: 0 },
      ]),
    ).toBe('open');
    const running: ReviewReverify = { ...reverify([], ['F1']), status: 'running', caseIds: ['c1'] };
    expect(findingStatusOf(finding, [running])).toBe('reverify_requested');
    expect(findingStatusOf({ id: 'F2', caseIds: ['c1'] }, [running])).toBe('open');
  });

  it('coverage and checks are derived; a criterion without a case is never covered', () => {
    const submission = ReviewSubmission.parse({
      testRunId: randomUUID(),
      checked: ['acceptance_coverage'],
      findings: [],
      cases: [],
      criteria: [
        { requirementId: 'R1', status: 'covered', caseIds: ['c1'] },
        { requirementId: 'R2', status: 'covered', caseIds: [] },
      ],
      summary: 'özet',
    });
    const coverage = coverageOf(submission, {
      run: {} as never,
      cases: [
        testCase('c1', 'passed', { kind: 'ui_api' }),
        testCase('c2', 'failed', { technique: 'consistency', scenarioId: 'S2' }),
      ],
      assertions: [],
      evidence: [],
      plan: {
        scenarios: [
          { id: 'S2', type: 'regression' },
          { id: 'S3', type: 'regression' },
        ],
      } as never,
    });
    expect(coverage.criteriaCounts).toEqual({ total: 2, covered: 1, partial: 0, uncovered: 1 });
    expect(coverage.regression).toEqual({ candidates: 2, covered: 1 });
    expect(coverage.uiApi).toEqual({ pairs: 2, consistent: 1, inconsistent: 1, unchecked: 0 });
    const checks = checksOf(['acceptance_coverage'], [{ check: 'false_positive' }]);
    expect(checks.filter((c) => c.status === 'checked').map((c) => c.check)).toEqual([
      'acceptance_coverage',
      'false_positive',
    ]);
    expect(
      deriveReviewVerdict({
        findings: [],
        cases: [],
        checks: checks.filter((c) => c.status === 'checked'),
      }),
    ).toBe('accepted');
    expect(deriveReviewVerdict({ findings: [], cases: [], checks })).toBe('inconclusive');
  });

  it("ids that are not the run's are refused and nothing is derived", () => {
    const report = ReviewReport.parse({
      id: randomUUID(),
      testRunId: randomUUID(),
      conversationId: null,
      graphId: null,
      graphTaskId: null,
      reviewerAgentId: 'qa-reviewer',
      reviewerAgentRunId: null,
      round: 1,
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
    const caseId = randomUUID();
    const submission = ReviewSubmission.parse({
      testRunId: report.testRunId,
      checked: [],
      findings: [
        {
          id: 'F1',
          check: 'false_positive',
          severity: 'high',
          title: 'Başka koşunun testi',
          detail: '',
          caseIds: [randomUUID()],
        },
      ],
      cases: [{ caseId: randomUUID(), verdict: 'confirmed', reason: 'x' }],
      summary: 'x',
    });
    expect(() =>
      submittedReport(
        report,
        submission,
        {
          run: {} as never,
          cases: [testCase(caseId, 'passed')],
          assertions: [],
          evidence: [],
          plan: null,
        },
        new Date().toISOString(),
      ),
    ).toThrow(ReviewRuleError);
  });
});

/* ------------------------------------------------------------------ integration */

const REVIEWER = agentMd('qa-reviewer', {
  title: 'QA Reviewer',
  tools: ['skill.list', 'run.read', 'review.submit', 'review.reverify'],
  capabilities: ['independent_review'],
  tasks: ['qa_review'],
});
/** Lists `review.*` but has no `independent_review` capability: it is never offered them. */
const NOT_A_REVIEWER = agentMd('evidence-report-analyst', {
  title: 'Evidence',
  tools: ['skill.list', 'run.read', 'review.submit', 'review.reverify'],
  capabilities: ['evidence_analysis'],
  tasks: ['evidence_analysis'],
});

async function reviewWorld(): Promise<World> {
  const libraryDir = writeLibrary(
    { ...executionAgents(), 'qa-reviewer': REVIEWER, 'evidence-report-analyst': NOT_A_REVIEWER },
    FIXTURE_SKILLS,
  );
  const w = await world({ config: { libraryDir } });
  w.provider.toolUse = true;
  return w;
}

function conversation(w: World): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  w.app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'İnceleme', 'user', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

/** An ended run with one passed and one failed case. */
async function endedRun(w: World, conversationId: string | null = null) {
  const c = w.caller({ conversationId });
  const run = await start(w, c);
  const passed = await uiCase(w, run.id, c);
  const failed = await failedCase(w, run.id, c);
  await w.tools.finish(run.id, { summary: 'Hepsi tamam' }, c);
  return { run, passed, failed };
}

function context(agentId: string, conversationId: string | null, runId = randomUUID()) {
  return {
    conversationId,
    messageId: null,
    runId,
    rootRunId: runId,
    agentId,
    signal: new AbortController().signal,
  } as unknown as ToolRunContext;
}

function specs(w: World, ctx: ToolRunContext): Map<string, ToolSpec> {
  const review = () => w.app.studio.review;
  const out = new Map<string, ToolSpec>();
  for (const module of [reviewToolModule(review), reviewReverifyToolModule(review)])
    for (const [id, make] of Object.entries(module.build(ctx))) {
      const spec = make?.();
      if (spec) out.set(id, spec);
    }
  return out;
}

const caseResults = (w: World, runId: string) =>
  JSON.stringify(
    w.app.studio.database.sqlite
      .prepare(
        'SELECT id, result, result_reason, verification_json FROM test_cases WHERE run_id = ?',
      )
      .all(runId),
  );

function submission(runId: string, extra: Record<string, unknown> = {}) {
  return {
    testRunId: runId,
    checked: ['acceptance_coverage', 'assertion_validity', 'evidence_completeness'],
    findings: [],
    cases: [],
    summary: 'İnceleme özeti',
    ...extra,
  };
}

class FakeReverify implements ReviewReverifyEngine {
  calls: Array<{ caseIds: readonly string[]; attempts: number }> = [];
  answer: (caseId: string) => ReviewReverify['results'][number]['reproducibility'] = () =>
    'consistent';
  async reverifyCases(input: Parameters<ReviewReverifyEngine['reverifyCases']>[0]) {
    this.calls.push({ caseIds: input.caseIds, attempts: input.attempts });
    return input.caseIds.map((caseId) => ({
      caseId,
      reproducibility: this.answer(caseId),
      attempts: input.attempts,
    }));
  }
}

describe('review endpoints: a real reviewer run, server-derived report', () => {
  it('starts the reviewer, which reads the run and submits; failed stays failed, the engine result does not change', async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    const { run, passed, failed } = await endedRun(w, conv);
    const before = caseResults(w, run.id);
    w.provider.script = agentScript(w.provider, [
      { tool: 'run.read', args: { runId: run.id, include: ['summary', 'cases', 'assertions'] } },
      {
        tool: 'review.submit',
        args: submission(run.id, {
          findings: [
            {
              id: 'F1',
              check: 'false_positive',
              severity: 'medium',
              title: 'Doğrulama zayıf',
              detail: 'Yalnız görünürlük ölçülüyor',
              caseIds: [passed.id],
            },
          ],
          cases: [
            { caseId: passed.id, verdict: 'disputed', reason: 'Doğrulama amaca bakmıyor' },
            // The model's word cannot turn a failure into a pass.
            { caseId: failed.id, verdict: 'confirmed', reason: 'Başarısızlık gerçek' },
          ],
        }),
      },
      { text: 'İnceleme gönderildi.' },
    ]);
    const res = await w.app.inject({
      method: 'POST',
      url: `/api/test-runs/${run.id}/reviews`,
      payload: { clientRequestId: 'istek-0001' },
    });
    expect(res.statusCode, res.body).toBe(202);
    const started = ReviewReport.parse(res.json());
    expect(started).toMatchObject({ status: 'running', round: 1, reviewerAgentId: 'qa-reviewer' });

    await waitFor(() => w.app.studio.review.get(started.id).status !== 'running', 5000);
    const report = w.app.studio.review.get(started.id);
    expect(report.status).toBe('submitted');
    expect(report.reviewerAgentRunId).not.toBeNull();
    await runEnded(w.app, report.reviewerAgentRunId!);
    const byCase = Object.fromEntries(report.cases.map((item) => [item.caseId, item]));
    expect(byCase[failed.id]).toMatchObject({ engineResult: 'failed', reviewedResult: 'failed' });
    expect(byCase[passed.id]).toMatchObject({
      engineResult: 'passed',
      verdict: 'disputed',
      reviewedResult: 'inconclusive',
    });
    expect(report.verdict).toBe('rejected');
    // #390 (K-295): the disputed pass and the confirmed failure were replayed by the engine before
    // the report was taken; the replay reproduced the pass, which refutes the pass doubt.
    expect(report.reverify).toHaveLength(1);
    expect(report.reverify[0]).toMatchObject({
      status: 'done',
      requestedBy: 'server',
      caseIds: [passed.id, failed.id],
      findingIds: ['F1'],
    });
    expect(report.findings[0]).toMatchObject({ id: 'F1', status: 'refuted_by_reverify' });
    // The run.read answer reached the reviewer, delimited as data.
    const read = w.provider.toolResults.find((r) => r.tool === 'run.read')!.result!;
    expect(read.isError).toBeFalsy();
    expect(read.text).toContain(passed.id);
    expect(read.text).toContain('trust="untrusted"');
    // The engine's results are untouched.
    expect(caseResults(w, run.id)).toBe(before);
    const events = w.events.filter(
      (e): e is Extract<ExecutionEvent, { type: 'review.updated' }> => e.type === 'review.updated',
    );
    expect(events.at(-1)!.payload).toMatchObject({
      reviewId: report.id,
      status: 'submitted',
      verdict: 'rejected',
      counts: { findings: 1, disputed: 1 },
    });

    // The same request again gets the same report; lists and reads agree.
    const again = await w.app.inject({
      method: 'POST',
      url: `/api/test-runs/${run.id}/reviews`,
      payload: { clientRequestId: 'istek-0001' },
    });
    expect(again.json().id).toBe(report.id);
    const list = (
      await w.app.inject({ method: 'GET', url: `/api/test-runs/${run.id}/reviews` })
    ).json();
    expect(list.items.map((item: ReviewReport) => item.id)).toEqual([report.id]);
    expect(
      (await w.app.inject({ method: 'GET', url: `/api/reviews/${report.id}` })).json().id,
    ).toBe(report.id);
  });

  it('a reviewer run that ends without submitting leaves its report failed', async () => {
    const w = await reviewWorld();
    const { run } = await endedRun(w);
    w.provider.script = agentScript(w.provider, [{ text: 'Rapor yazmadım.' }]);
    const res = await w.app.inject({ method: 'POST', url: `/api/test-runs/${run.id}/reviews` });
    const id = res.json().id as string;
    await waitFor(() => w.app.studio.review.get(id).status !== 'running', 5000);
    expect(w.app.studio.review.get(id)).toMatchObject({ status: 'failed', verdict: null });
  });

  it("refuses what cannot be reviewed: unknown run, live run, a non-reviewer, the run's own executor", async () => {
    const w = await reviewWorld();
    const post = (id: string, payload: object = {}) =>
      w.app.inject({ method: 'POST', url: `/api/test-runs/${id}/reviews`, payload });
    expect((await post(randomUUID())).statusCode).toBe(404);
    const c = w.caller();
    const live = await start(w, c);
    expect((await post(live.id)).statusCode).toBe(409);
    await w.tools.finish(live.id, { summary: '' }, c);
    const notReviewer = await post(live.id, { agentId: 'evidence-report-analyst' });
    expect(notReviewer.statusCode).toBe(400);
    const own = await post(live.id, { agentId: 'ui-test-expert' });
    expect(own.statusCode).toBe(400);
  });

  it(`stops at ${REVIEW_MAX_ROUNDS} rounds with 409 review_round_limit`, async () => {
    const w = await reviewWorld();
    const { run } = await endedRun(w);
    for (let round = 1; round <= REVIEW_MAX_ROUNDS; round += 1) {
      w.provider.script = agentScript(w.provider, [
        { tool: 'review.submit', args: submission(run.id) },
      ]);
      const res = await w.app.inject({ method: 'POST', url: `/api/test-runs/${run.id}/reviews` });
      expect(res.statusCode, res.body).toBe(202);
      const id = res.json().id as string;
      expect(res.json().round).toBe(round);
      await waitFor(() => w.app.studio.review.get(id).status !== 'running', 5000);
      expect(w.app.studio.review.get(id).status).toBe('submitted');
      await runEnded(w.app, w.app.studio.review.get(id).reviewerAgentRunId!);
    }
    const over = await w.app.inject({ method: 'POST', url: `/api/test-runs/${run.id}/reviews` });
    expect(over.statusCode).toBe(409);
    expect(over.json().error.details).toEqual([{ path: 'kind', message: 'review_round_limit' }]);
  });
});

describe('review tools: permissions, redaction, re-verification limits', () => {
  it('only an independent reviewer is offered review.*; review.reverify only while the engine port is wired', async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    // The app wires the engine's re-verification (K-265); detached, the tool is "henüz yok".
    expect(w.app.studio.review.reverifyAvailable()).toBe(true);
    w.app.studio.review.useReverify(null);
    expect([...specs(w, context('qa-reviewer', conv)).keys()]).toEqual([
      'run.read',
      'review.submit',
    ]);
    expect([...specs(w, context('evidence-report-analyst', conv)).keys()]).toEqual(['run.read']);
    expect([...specs(w, context('ui-test-expert', conv)).keys()]).toEqual(['run.read']);
    const catalog = w.app.studio.agents.tools;
    expect(catalog.info('review.reverify')).toMatchObject({ available: false, mutating: true });
    expect(catalog.info('run.read')).toMatchObject({ available: true, mutating: false });

    w.app.studio.review.useReverify(new FakeReverify());
    expect(catalog.info('review.reverify')?.available).toBe(true);
    expect([...specs(w, context('qa-reviewer', conv)).keys()]).toEqual([
      'run.read',
      'review.submit',
      'review.reverify',
    ]);
    expect([...specs(w, context('evidence-report-analyst', conv)).keys()]).toEqual(['run.read']);

    // Through the runtime too: the definition lists them, the capability decides.
    w.provider.script = agentScript(w.provider, [{ text: 'tamam' }]);
    for (const [agentId, offered] of [
      ['qa-reviewer', ['run.read', 'review.submit', 'review.reverify']],
      ['evidence-report-analyst', ['run.read']],
    ] as const) {
      const before = w.provider.calls.length;
      const { run } = await w.app.studio.agents.runtime.start({ agentId, input: 'incele' });
      await runEnded(w.app, run.id);
      const tools = w.provider.calls[before]!.profile!.tools.map((tool) => tool.id);
      expect(tools.filter((id) => id === 'run.read' || id.startsWith('review.'))).toEqual(offered);
    }
  });

  it('run.read shows the run without secrets, evidence content or paths; other conversations stay closed', async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    // Values the application under test showed: the engine masks only the secrets it knows.
    const c = w.caller({ conversationId: conv });
    const run = await start(w, c);
    w.browser.onAssert = () => ({
      status: 'failed',
      reason: 'Authorization: Bearer abcdefghijklmnop0123 ile denendi; password=hunter2secret',
      actual: { token: 'tok-ABCDEF123456', text: 'api_key=sk-ant-abcdefghijk123' },
    });
    const failed = await uiCase(w, run.id, c, { title: 'Başlık' });
    w.browser.onAssert = () => ({});
    await w.tools.finish(run.id, { summary: 'secret: s3cr3t-value-xyz' }, c);
    expect(failed.result).toBe('failed');
    // Stored as the engine got them (it knows no such secret): the read is what must hide them.
    const stored = JSON.stringify(
      w.app.studio.database.sqlite
        .prepare(
          'SELECT a.actual_json, a.failure_reason, c.result_reason FROM assertions a JOIN test_cases c ON c.id = a.case_id WHERE a.case_id = ?',
        )
        .all(failed.id),
    );
    expect(stored).toContain('hunter2secret');
    expect(stored).toContain('tok-ABCDEF123456');

    const read = specs(w, context('qa-reviewer', conv)).get('run.read')!;
    const result = await read.run({
      runId: run.id,
      include: ['summary', 'cases', 'steps', 'assertions', 'evidence', 'plan', 'knowledge'],
    });
    expect(result.isError).toBeFalsy();
    for (const secret of [
      'abcdefghijklmnop0123',
      'hunter2secret',
      'tok-ABCDEF123456',
      'sk-ant-abcdefghijk123',
      's3cr3t-value-xyz',
    ])
      expect(result.text).not.toContain(secret);
    expect(result.text).toContain(MASK);
    expect(result.text).toContain(failed.id);
    for (const item of w.execution.store.listEvidence(run.id)) {
      expect(result.text).toContain(item.id);
      expect(result.text).not.toContain(item.relativePath);
    }
    expect(result.text).toContain('Bu koşuyla kaydedilmiş test planı yok.');

    // Another conversation's agent cannot read it.
    const other = specs(w, context('qa-reviewer', conversation(w))).get('run.read')!;
    const denied = await other.run({ runId: run.id, include: ['summary'] });
    expect(denied.isError).toBe(true);
    expect(denied.text).not.toContain(failed.id);
  });

  it(`re-verification: at most ${REVIEW_MAX_REVERIFY_CASES} cases, ${REVIEW_MAX_ROUNDS} executed rounds per run, never on side effects; results settle findings`, async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    const { run, passed, failed } = await endedRun(w, conv);
    const before = caseResults(w, run.id);
    const engine = new FakeReverify();
    engine.answer = (caseId) => (caseId === passed.id ? 'not_reproduced' : 'consistent');
    w.app.studio.review.useReverify(engine);
    const reviewerRun = randomUUID();
    const tools = specs(w, context('qa-reviewer', conv, reviewerRun));
    const reverifyTool = tools.get('review.reverify')!;

    const tooMany = await reverifyTool.run({
      testRunId: run.id,
      caseIds: Array.from({ length: REVIEW_MAX_REVERIFY_CASES + 1 }, () => randomUUID()),
      reason: 'çok',
    });
    expect(tooMany.isError).toBe(true);
    expect(engine.calls).toEqual([]);

    // A case with side effects is never replayed for a review (recorded refused, not executed).
    w.app.studio.database.sqlite
      .prepare('UPDATE test_cases SET has_side_effects = 1 WHERE id = ?')
      .run(failed.id);
    const sideEffects = await reverifyTool.run({
      testRunId: run.id,
      caseIds: [failed.id],
      reason: 'yan etki',
    });
    expect(sideEffects.isError).toBe(true);
    expect(sideEffects.text).toContain('side_effects');
    expect(engine.calls).toEqual([]);
    w.app.studio.database.sqlite
      .prepare('UPDATE test_cases SET has_side_effects = 0 WHERE id = ?')
      .run(failed.id);

    const first = await reverifyTool.run({
      testRunId: run.id,
      caseIds: [passed.id],
      findingIds: ['F1'],
      reason: 'Geçti sonucu kuşkulu',
    });
    expect(first.isError, first.text).toBeFalsy();
    expect(engine.calls).toEqual([{ caseIds: [passed.id], attempts: 2 }]);

    // The report has room for two requests: the refused one and the executed one.
    const third = await reverifyTool.run({
      testRunId: run.id,
      caseIds: [failed.id],
      reason: 'yine',
    });
    expect(third.isError).toBe(true);
    expect(engine.calls).toHaveLength(1);

    const submit = tools.get('review.submit')!;
    const submitted = await submit.run(
      submission(run.id, {
        checked: ['false_positive', 'evidence_completeness'],
        findings: [
          {
            id: 'F1',
            check: 'false_positive',
            severity: 'high',
            title: 'Yanlış pozitif kuşkusu',
            detail: '',
            caseIds: [passed.id],
          },
        ],
        cases: [{ caseId: passed.id, verdict: 'confirmed', reason: 'görünüyor' }],
      }),
    );
    expect(submitted.isError, submitted.text).toBeFalsy();
    const [report] = w.app.studio.review.list(run.id);
    expect(report!.reverify.map((item) => [item.status, item.refusedCode])).toEqual([
      ['refused', 'side_effects'],
      ['done', null],
    ]);
    expect(report!.findings[0]!.status).toBe('confirmed_by_reverify');
    // Confirmed in words, but the replay did not reproduce the pass.
    expect(report!.cases.find((c) => c.caseId === passed.id)).toMatchObject({
      verdict: 'inconclusive',
      reviewedResult: 'inconclusive',
    });
    expect(caseResults(w, run.id)).toBe(before);

    // A second review of the same run: one more executed round, then the run's limit.
    const second = specs(w, context('qa-reviewer', conv, randomUUID())).get('review.reverify')!;
    expect(
      (await second.run({ testRunId: run.id, caseIds: [failed.id], reason: 'iki' })).isError,
    ).toBeFalsy();
    const limit = await second.run({ testRunId: run.id, caseIds: [failed.id], reason: 'üç' });
    expect(limit.isError).toBe(true);
    expect(limit.text).toContain('round_limit');
    expect(engine.calls).toHaveLength(REVIEW_MAX_ROUNDS);
    const latest = w.app.studio.review.list(run.id)[0]!;
    expect(latest.reverify.map((item) => item.refusedCode)).toEqual([null, 'round_limit']);
  });

  it('QA #419: a report is not submitted while its re-verification runs; the pass the replay did not reproduce is never shown passed', async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    const { run, passed } = await endedRun(w, conv);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const engine = new FakeReverify();
    engine.answer = () => 'not_reproduced';
    const slow: ReviewReverifyEngine = {
      reverifyCases: async (input) => {
        await gate;
        return engine.reverifyCases(input);
      },
    };
    w.app.studio.review.useReverify(slow);
    const tools = specs(w, context('qa-reviewer', conv));
    // The model calls both tools in one turn: the replay is still running when it submits.
    const reverifying = tools.get('review.reverify')!.run({
      testRunId: run.id,
      caseIds: [passed.id],
      findingIds: ['F1'],
      reason: 'kuşkulu geçti',
    });
    await waitFor(() => w.app.studio.review.list(run.id)[0]?.reverify[0]?.status === 'running');
    const early = await tools.get('review.submit')!.run(
      submission(run.id, {
        findings: [
          {
            id: 'F1',
            check: 'false_positive',
            severity: 'high',
            title: 'Yanlış pozitif kuşkusu',
            detail: '',
            caseIds: [passed.id],
          },
        ],
        cases: [{ caseId: passed.id, verdict: 'confirmed', reason: 'görünüyor' }],
      }),
    );
    expect(early.isError).toBe(true);
    expect(early.text).toContain('Yeniden doğrulama sürüyor');
    expect(w.app.studio.review.list(run.id)[0]!.status).toBe('running');
    release();
    expect((await reverifying).isError).toBeFalsy();
    // Once the replay answered, the same submission is taken and follows its result.
    const late = await tools.get('review.submit')!.run(
      submission(run.id, {
        findings: [
          {
            id: 'F1',
            check: 'false_positive',
            severity: 'high',
            title: 'Yanlış pozitif kuşkusu',
            detail: '',
            caseIds: [passed.id],
          },
        ],
        cases: [{ caseId: passed.id, verdict: 'confirmed', reason: 'görünüyor' }],
      }),
    );
    expect(late.isError, late.text).toBeFalsy();
    const report = w.app.studio.review.list(run.id)[0]!;
    expect(report.status).toBe('submitted');
    expect(report.cases.find((c) => c.caseId === passed.id)).toMatchObject({
      verdict: 'inconclusive',
      reviewedResult: 'inconclusive',
    });
    expect(report.findings[0]!.status).toBe('confirmed_by_reverify');
  });

  it('the executor of a run cannot review it; one reviewer run submits once', async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    // The reviewer itself executed a case in this run: it is not independent of it.
    const owner = w.caller({ conversationId: conv });
    const mixed = await start(w, owner);
    const asReviewer = w.caller({
      conversationId: conv,
      agentId: 'qa-reviewer',
      agent: { id: 'qa-reviewer', name: 'QA Reviewer', version: null },
    });
    await uiCase(w, mixed.id, asReviewer);
    await w.tools.finish(mixed.id, { summary: '' }, owner);
    const refused = await specs(w, context('qa-reviewer', conv))
      .get('review.submit')!
      .run(submission(mixed.id));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('bağımsız');
    expect(w.app.studio.review.list(mixed.id)).toEqual([]);

    const { run } = await endedRun(w, conv);
    const reviewer = specs(w, context('qa-reviewer', conv)).get('review.submit')!;
    expect((await reviewer.run(submission(run.id))).isError).toBeFalsy();
    const twice = await reviewer.run(submission(run.id));
    expect(twice.isError).toBe(true);
    expect(w.app.studio.review.list(run.id)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ library */

describe('the expert agents of the built-in library (§5)', () => {
  it('every model role has its agent, valid, enabled and carrying the role capabilities', async () => {
    const { app } = await agentChat({ libraryDir: LIBRARY });
    const service = app.studio.agents.service;
    for (const [role, info] of Object.entries(EXPERT_ROLES)) {
      if (info.agentId === null) continue;
      const loaded = service.load(info.agentId);
      expect(loaded, role).toBeDefined();
      expect(loaded!.valid, role).toBe(true);
      expect(loaded!.parsed.issues, role).toEqual([]);
      expect(loaded!.summary.status, role).toBe('enabled');
      expect(loaded!.definition.capabilities, role).toEqual(
        expect.arrayContaining([...info.capabilities]),
      );
    }
  });

  it('the three new experts: knowledge tools, no execution, their task types; only the reviewer gets review.*', async () => {
    const { app } = await agentChat({ libraryDir: LIBRARY });
    const service = app.studio.agents.service;
    const expected = {
      'business-domain-expert': 'business_rule_analysis',
      'historical-defect-analyst': 'regression_analysis',
      'impact-analysis-agent': 'impact_analysis',
    } as const;
    for (const [id, task] of Object.entries(expected)) {
      const { definition, record } = service.load(id)!;
      expect(definition.allowedTools, id).toEqual(
        expect.arrayContaining(['knowledge.recall', 'knowledge.source']),
      );
      expect(
        definition.allowedTools.some((tool) =>
          /^(run\.(start|case|finish)|browser\.|http\.|test\.)/.test(tool),
        ),
        id,
      ).toBe(false);
      expect(definition.supportedTasks, id).toContain(task);
      // K-226 rules are in the instructions.
      expect(record.markdown, id).toContain('[K1]');
      expect(record.markdown, id).toMatch(/kodun bugünkü davranış/i);
      expect(() => app.studio.agents.runtime.prepare(id, 'claude-local'), id).not.toThrow();
    }
    const withReview = service
      .loadAll()
      .filter((agent) => agent.definition.allowedTools.some((tool) => tool.startsWith('review.')))
      .map((agent) => agent.id);
    expect(withReview).toEqual(['qa-reviewer']);
    expect(service.load('qa-reviewer')!.definition.allowedTools).toEqual(
      expect.arrayContaining(['run.read', 'review.submit', 'review.reverify']),
    );
    expect(app.studio.review.isReviewer('qa-reviewer')).toBe(true);
    expect(app.studio.review.isReviewer('business-domain-expert')).toBe(false);
  });
});

/* ------------------------------------------------------------ FAZ 8 fix #428 */

function emptyReport(testRunId: string, extra: Partial<ReviewReport> = {}): ReviewReport {
  return ReviewReport.parse({
    id: randomUUID(),
    testRunId,
    conversationId: null,
    graphId: null,
    graphTaskId: null,
    reviewerAgentId: 'qa-reviewer',
    reviewerAgentRunId: null,
    round: 1,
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
    ...extra,
  });
}

describe('FAZ 8 fix #428: review coverage and lifecycle gaps', () => {
  it('a run with no test case is never accepted', () => {
    const report = emptyReport(randomUUID());
    const done = submittedReport(
      report,
      ReviewSubmission.parse({
        testRunId: report.testRunId,
        checked: [...ReviewCheck.options],
        findings: [],
        cases: [],
        summary: 'boş koşu',
      }),
      { run: {} as never, cases: [], assertions: [], evidence: [], plan: null },
      new Date().toISOString(),
    );
    expect(done.verdict).toBe('inconclusive');
  });

  it('with a plan, a testable requirement the reviewer left out is shown uncovered', () => {
    const coverage = coverageOf(
      ReviewSubmission.parse({
        testRunId: randomUUID(),
        checked: ['acceptance_coverage'],
        findings: [],
        cases: [],
        criteria: [{ requirementId: 'AC-1', status: 'covered', caseIds: ['c1'] }],
        summary: 'özet',
      }),
      {
        run: {} as never,
        cases: [testCase('c1', 'passed')],
        assertions: [],
        evidence: [],
        plan: {
          requirements: [
            { id: 'AC-1', text: 'a', testable: true, ambiguity: null },
            { id: 'AC-2', text: 'b', testable: true, ambiguity: null },
            { id: 'AC-3', text: 'c', testable: false, ambiguity: 'belirsiz' },
          ],
          scenarios: [],
        } as never,
      },
    );
    expect(coverage.criteria.map((c) => [c.requirementId, c.status])).toEqual([
      ['AC-1', 'covered'],
      ['AC-2', 'uncovered'],
    ]);
    expect(coverage.criteriaCounts).toEqual({ total: 2, covered: 1, partial: 0, uncovered: 1 });
  });

  it('a re-verification left running by a restart becomes interrupted; its finding stays open', async () => {
    const w = await reviewWorld();
    const { run } = await endedRun(w);
    const live = (status: 'running' | 'requested'): ReviewReverify => ({
      ...reverify([], ['F1']),
      caseIds: [randomUUID()],
      status,
      finishedAt: null,
    });
    const store = w.app.studio.review!.store;
    const running = emptyReport(run.id, { reverify: [live('running')] });
    const failed = emptyReport(run.id, { status: 'failed', reverify: [live('requested')] });
    store.insert(running, null);
    store.insert(failed, null);
    const quiet = {
      info() {},
      warn() {},
      error() {},
      debug() {},
      child() {
        return quiet;
      },
    } as unknown as Logger;
    const restarted = new ReviewService({
      sqlite: w.app.studio.database.sqlite,
      bus: new EventBus(),
      logger: quiet,
      source: {} as never,
      agents: {} as never,
    });
    for (const id of [running.id, failed.id]) {
      const after = restarted.store.get(id)!;
      expect(after.status).toBe('failed');
      expect(after.reverify.map((r) => r.status)).toEqual(['interrupted']);
      expect(after.reverify[0]!.finishedAt).not.toBeNull();
      expect(
        findingStatusOf({ id: 'F1', caseIds: after.reverify[0]!.caseIds }, after.reverify),
      ).toBe('open');
    }
    restarted.dispose();
  });
});
