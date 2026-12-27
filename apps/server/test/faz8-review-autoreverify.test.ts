/**
 * #390 (K-295): the server re-verifies what warrants it when a reviewer submits (a disputed pass,
 * a UI/API inconsistency, a confirmed failure), within the K-257 limits; the report is derived
 * from the replay. Rules (pure) and the `review.submit` tool path.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { REVIEW_MAX_REVERIFY_CASES, REVIEW_MAX_ROUNDS, ReviewSubmission } from '@studio/contracts';
import type { ReviewReverify, TestCase, TestResult } from '@studio/contracts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import type { ReviewReverifyEngine } from '../src/review/index.ts';
import { caseReviewOf, warrantedReverify } from '../src/review/rules.ts';
import { reviewReverifyToolModule, reviewToolModule } from '../src/review/tools.ts';
import type { ToolSpec } from '../src/providers/types.ts';
import { agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { executionAgents } from './faz5-helpers.ts';
import { failedCase, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

/* ------------------------------------------------------------------ rules (pure) */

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

function sub(extra: Partial<ReviewSubmission> = {}): ReviewSubmission {
  return ReviewSubmission.parse({
    testRunId: randomUUID(),
    checked: [],
    findings: [],
    cases: [],
    summary: 'özet',
    ...extra,
  });
}

const finding = (id: string, check: string, caseIds: string[]) => ({
  id,
  check,
  severity: 'high',
  title: id,
  detail: '',
  caseIds,
});

describe('#390 warrantedReverify (pure)', () => {
  it('nothing warrants a replay: confirmed passes, side effects, unfinished, other results', () => {
    const cases = [
      testCase('p', 'passed'),
      testCase('fs', 'failed', { hasSideEffects: true }),
      testCase('fu', 'failed', { state: 'running' } as Partial<TestCase>),
      testCase('b', 'blocked'),
    ];
    const submission = sub({
      cases: [
        { caseId: 'p', verdict: 'confirmed', reason: 'iyi', suggestRetract: false },
        { caseId: 'fs', verdict: 'confirmed', reason: 'hata', suggestRetract: false },
        { caseId: 'b', verdict: 'disputed', reason: '?', suggestRetract: false },
      ],
    });
    expect(warrantedReverify(submission, cases, new Set())).toBeNull();
  });

  it('a disputed pass, a doubted pass, a UI/API inconsistency and a confirmed failure, strongest first', () => {
    const cases = [
      testCase('fail', 'failed'),
      testCase('ui', 'passed', { kind: 'ui', scenarioId: 'S1' }),
      testCase('api', 'failed', { kind: 'api', scenarioId: 'S1' }),
      testCase('pair', 'failed', { kind: 'ui_api' }),
      testCase('disputed', 'passed'),
      testCase('doubted', 'passed'),
    ];
    const submission = sub({
      findings: [
        finding('F1', 'false_positive', ['doubted']),
        finding('F2', 'ui_api_consistency', ['pair']),
        finding('F3', 'assertion_validity', ['disputed', 'fail']),
      ] as never,
      cases: [
        { caseId: 'disputed', verdict: 'disputed', reason: 'zayıf', suggestRetract: false },
        { caseId: 'fail', verdict: 'confirmed', reason: 'gerçek', suggestRetract: false },
      ],
    });
    const pick = warrantedReverify(submission, cases, new Set())!;
    expect(pick.caseIds).toEqual(['disputed', 'doubted', 'ui', 'api', 'pair']);
    expect(pick.caseIds).toHaveLength(REVIEW_MAX_REVERIFY_CASES);
    expect(pick.counts).toEqual({ disputedPass: 2, uiApiInconsistent: 3, confirmedFailure: 0 });
    // Only the findings doubting a picked pass: a replay reproducing the pass refutes them.
    expect(pick.findingIds).toEqual(['F1', 'F3']);
    expect(pick.reason.length).toBeLessThanOrEqual(600);

    // Already replayed in this run: not again; the confirmed failure now fits.
    const again = warrantedReverify(submission, cases, new Set(['disputed', 'doubted', 'ui']))!;
    expect(again.caseIds).toEqual(['api', 'pair', 'fail']);
    expect(again.findingIds).toEqual([]);
  });

  it('a UI and an API case of the same behaviour with the same result are not an inconsistency', () => {
    const cases = [
      testCase('ui', 'failed', { kind: 'ui', requirement: 'R1' }),
      testCase('api', 'failed', { kind: 'api', requirement: 'R1' }),
    ];
    expect(warrantedReverify(sub(), cases, new Set())).toBeNull();
  });

  it('a confirmed failure the replay did not reproduce is not confirmed; it stays failed', () => {
    const notReproduced: ReviewReverify = {
      id: randomUUID(),
      round: 1,
      caseIds: ['f'],
      findingIds: [],
      reason: 'kural',
      status: 'done',
      refusedCode: null,
      results: [{ caseId: 'f', reproducibility: 'intermittent', attempts: 2 }],
      requestedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      requestedBy: 'server',
    };
    const review = caseReviewOf(
      testCase('f', 'failed'),
      { verdict: 'confirmed', reason: 'gerçek', suggestRetract: false },
      1,
      [notReproduced],
    );
    expect(review).toMatchObject({ verdict: 'inconclusive', reviewedResult: 'failed' });
    expect(review.reason).toContain('kararsız');
  });
});

/* ------------------------------------------------------------------ the submit path */

const REVIEWER = agentMd('qa-reviewer', {
  title: 'QA Reviewer',
  tools: ['skill.list', 'run.read', 'review.submit', 'review.reverify'],
  capabilities: ['independent_review'],
  tasks: ['qa_review'],
});

async function reviewWorld(): Promise<World> {
  const libraryDir = writeLibrary(
    { ...executionAgents(), 'qa-reviewer': REVIEWER },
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

async function endedRun(w: World, conversationId: string) {
  const c = w.caller({ conversationId });
  const run = await start(w, c);
  const passed = await uiCase(w, run.id, c);
  const failed = await failedCase(w, run.id, c);
  await w.tools.finish(run.id, { summary: 'Hepsi tamam' }, c);
  return { run, passed, failed };
}

function submitTool(w: World, conversationId: string, runId = randomUUID()): ToolSpec {
  const ctx = {
    conversationId,
    messageId: null,
    runId,
    rootRunId: runId,
    agentId: 'qa-reviewer',
    signal: new AbortController().signal,
  } as unknown as ToolRunContext;
  const review = () => w.app.studio.review;
  for (const module of [reviewToolModule(review), reviewReverifyToolModule(review)]) {
    const make = module.build(ctx)['review.submit'];
    const spec = make?.();
    if (spec) return spec;
  }
  throw new Error('review.submit not offered');
}

class FakeReverify implements ReviewReverifyEngine {
  calls: Array<readonly string[]> = [];
  answer: (caseId: string) => ReviewReverify['results'][number]['reproducibility'] = () =>
    'consistent';
  async reverifyCases(input: Parameters<ReviewReverifyEngine['reverifyCases']>[0]) {
    this.calls.push(input.caseIds);
    return input.caseIds.map((caseId) => ({
      caseId,
      reproducibility: this.answer(caseId),
      attempts: input.attempts,
    }));
  }
}

const caseResults = (w: World, runId: string) =>
  JSON.stringify(
    w.app.studio.database.sqlite
      .prepare('SELECT id, result, result_reason FROM test_cases WHERE run_id = ?')
      .all(runId),
  );

describe('#390 review.submit re-verifies by rule before the report is taken', () => {
  it('a confirmed failure and a disputed pass are replayed once; the report follows the replay', async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    const { run, passed, failed } = await endedRun(w, conv);
    const before = caseResults(w, run.id);
    const engine = new FakeReverify();
    w.app.studio.review.useReverify(engine);
    const result = await submitTool(w, conv).run({
      testRunId: run.id,
      checked: ['assertion_validity', 'false_positive'],
      findings: [
        finding('F1', 'false_positive', [passed.id]),
        finding('F2', 'assertion_validity', [failed.id]),
      ],
      cases: [
        { caseId: passed.id, verdict: 'disputed', reason: 'doğrulama zayıf' },
        { caseId: failed.id, verdict: 'confirmed', reason: 'gerçek hata' },
      ],
      summary: 'özet',
    });
    expect(result.isError, result.text).toBeFalsy();
    expect(result.text).toContain('Sunucu kuralı');
    expect(engine.calls).toEqual([[passed.id, failed.id]]);
    const report = w.app.studio.review.list(run.id)[0]!;
    expect(report.status).toBe('submitted');
    expect(report.reverify).toHaveLength(1);
    expect(report.reverify[0]).toMatchObject({
      status: 'done',
      requestedBy: 'server',
      findingIds: ['F1'],
      round: 1,
    });
    // The pass doubt is refuted by a consistent replay; the failure's finding stays open.
    expect(report.findings.map((f) => [f.id, f.status])).toEqual([
      ['F1', 'refuted_by_reverify'],
      ['F2', 'open'],
    ]);
    expect(report.cases.find((c) => c.caseId === failed.id)).toMatchObject({
      verdict: 'confirmed',
      reviewedResult: 'failed',
    });
    expect(caseResults(w, run.id)).toBe(before);
  });

  it('nothing warranted, nothing replayed; a replay the reviewer already asked for is not repeated', async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    const { run, passed, failed } = await endedRun(w, conv);
    const engine = new FakeReverify();
    w.app.studio.review.useReverify(engine);
    const quiet = await submitTool(w, conv).run({
      testRunId: run.id,
      checked: ['assertion_validity'],
      findings: [],
      cases: [{ caseId: passed.id, verdict: 'confirmed', reason: 'kanıtlı' }],
      summary: 'özet',
    });
    expect(quiet.isError, quiet.text).toBeFalsy();
    expect(quiet.text).not.toContain('Sunucu kuralı');
    expect(engine.calls).toEqual([]);

    // A second review whose reviewer replayed the failure itself first.
    const runId = randomUUID();
    const review = () => w.app.studio.review;
    const ctx = {
      conversationId: conv,
      messageId: null,
      runId,
      rootRunId: runId,
      agentId: 'qa-reviewer',
      signal: new AbortController().signal,
    } as unknown as ToolRunContext;
    const reverify = reviewReverifyToolModule(review).build(ctx)['review.reverify']!()!;
    expect(
      (await reverify.run({ testRunId: run.id, caseIds: [failed.id], reason: 'iki kez' })).isError,
    ).toBeFalsy();
    const done = await submitTool(w, conv, runId).run({
      testRunId: run.id,
      checked: ['assertion_validity'],
      findings: [],
      cases: [{ caseId: failed.id, verdict: 'confirmed', reason: 'yinelendi' }],
      summary: 'özet',
    });
    expect(done.isError, done.text).toBeFalsy();
    expect(engine.calls).toEqual([[failed.id]]);
  });

  it(`never past the run's ${REVIEW_MAX_ROUNDS} executed rounds; a refused submission replays nothing`, async () => {
    const w = await reviewWorld();
    const conv = conversation(w);
    const { run, failed } = await endedRun(w, conv);
    const engine = new FakeReverify();
    engine.answer = () => 'not_verified';
    w.app.studio.review.useReverify(engine);
    // An unknown case id: the submission is refused and no replay runs.
    const first = randomUUID();
    const refused = await submitTool(w, conv, first).run({
      testRunId: run.id,
      checked: [],
      findings: [],
      cases: [
        { caseId: failed.id, verdict: 'confirmed', reason: 'x' },
        { caseId: randomUUID(), verdict: 'confirmed', reason: 'x' },
      ],
      summary: 'özet',
    });
    expect(refused.isError).toBe(true);
    expect(engine.calls).toEqual([]);
    // Rounds 1 and 2 (the replay could not run: the case stays eligible), then the limit.
    for (let i = 0; i < REVIEW_MAX_ROUNDS + 1; i += 1) {
      const res = await submitTool(w, conv, i === 0 ? first : randomUUID()).run({
        testRunId: run.id,
        checked: [],
        findings: [],
        cases: [{ caseId: failed.id, verdict: 'confirmed', reason: 'x' }],
        summary: 'özet',
      });
      if (i < REVIEW_MAX_ROUNDS) expect(res.isError, res.text).toBeFalsy();
    }
    expect(engine.calls).toHaveLength(REVIEW_MAX_ROUNDS);
  });
});
