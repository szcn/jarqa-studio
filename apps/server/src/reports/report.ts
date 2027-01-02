/**
 * The run report (`docs/REPORTS.md`): assembled on every read from what the engine recorded.
 * It starts nothing and stores nothing; counts and verdict come from `outcome.ts` (which reuses
 * `execution/verdict.ts`), never from a model.
 */
import {
  HttpExchangeContent,
  isRunTerminal,
  JiraIssueKey,
  RUN_REPORT_SCHEMA_VERSION,
  TEST_SUMMARY_MAX,
  textPoints,
} from '@studio/contracts';
import type {
  Assertion,
  CaseResultChange,
  Evidence,
  EvidenceExportMode,
  ReportAttempt,
  ReportCase,
  ReportEvidence,
  ReportExchange,
  ReportFailure,
  ReportSections,
  ReportWarning,
  RunReport,
  RunSnapshot,
  RunSourceNote,
  RunState,
  RunStep,
  TestCase,
  TestResult,
  TestRun,
} from '@studio/contracts';
import type { EvidenceContent } from '../execution/evidence-store.ts';
import type { RunStore } from '../execution/store.ts';
import { computeOutcome } from './outcome.ts';
import type { CaseOutcome } from './outcome.ts';
import { environmentIssueOf } from './environment-issue.ts';
import { sanitizeBody, sanitizeHeaders, sanitizeUrl } from './sanitize.ts';
import type { HistoryRow, ReportStore } from './store.ts';
import { CATEGORY_LABEL, T } from './strings.ts';
import { buildTraceability } from './traceability.ts';
import type { TraceRequirementSet } from './traceability.ts';

/** A screenshot larger than this is not embedded in the HTML export. */
export const EMBED_MAX_BYTES = 1024 * 1024;
/** All embedded screenshots together. */
export const EMBED_TOTAL_MAX_BYTES = 12 * 1024 * 1024;
/** Characters of a request/response body the report carries (the evidence file is whole). */
export const EXCHANGE_BODY_MAX_CHARS = 4000;
/** An exchange file larger than this is not parsed for the report. */
const EXCHANGE_FILE_MAX_BYTES = 1024 * 1024;
const EXCHANGES_MAX = 200;
/** Steps, assertions and evidence records one report carries. */
export const REPORT_MAX_ITEMS = 5000;

export interface ReportDeps {
  runs: Pick<RunStore, 'getRun' | 'listCases' | 'listSteps' | 'listAssertions' | 'listEvidence'>;
  store: ReportStore;
  snapshot(run: TestRun): RunSnapshot;
  openEvidence(evidence: Evidence): EvidenceContent;
  /** FAZ 7: the criteria the run was linked with (its requirement list when it has no plan). */
  requirementSet?(runId: string): TraceRequirementSet | null;
}

/**
 * K-441: what the report says about an issue's sources as a whole: the notes on the run's record,
 * and "not read" when the agent's run ended without ever asking for the sources of an issue that
 * is KNOWN to have attachments (the read the run was linked with counted them). When that is not
 * known, nothing is said: nothing is made up.
 */
function sourceNotesOf(run: TestRun, linked: TraceRequirementSet | null): RunSourceNote[] {
  const notes = [...(run.sourceNotes ?? [])];
  const key = run.jiraKey ?? null;
  if (
    key !== null &&
    run.mode === 'agent' &&
    isRunTerminal(run.state) &&
    linked !== null &&
    linked.issueKey === key &&
    (linked.attachments ?? 0) > 0 &&
    JiraIssueKey.safeParse(key).success &&
    !(run.sources ?? []).some((source) => source.issueKey === key) &&
    !notes.some((note) => note.issueKey === key)
  )
    notes.push({ issueKey: key, state: 'not_read', reason: null });
  return notes;
}

export async function readEvidenceBytes(
  open: ReportDeps['openEvidence'],
  evidence: Evidence,
  maxBytes: number,
): Promise<Buffer | 'missing' | 'oversized' | 'unreadable'> {
  if (evidence.missing) return 'missing';
  if (evidence.sizeBytes > maxBytes) return 'oversized';
  let content: EvidenceContent;
  try {
    content = open(evidence);
  } catch {
    return 'unreadable';
  }
  if (content.status === 'missing') return 'missing';
  if (content.status === 'unsafe') return 'unreadable';
  if (content.sizeBytes > maxBytes) {
    content.stream.destroy();
    return 'oversized';
  }
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of content.stream) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks);
  } catch {
    return 'unreadable';
  }
}

const isImage = (evidence: Evidence): boolean =>
  evidence.type === 'screenshot' &&
  /^image\/(png|jpeg)$/.test(evidence.mediaType.split(';')[0] ?? '');

/** What the HTML export does with each evidence, decided in creation order under the caps. */
export function exportModes(evidence: readonly Evidence[]): Map<string, EvidenceExportMode> {
  const modes = new Map<string, EvidenceExportMode>();
  let embedded = 0;
  for (const item of evidence) {
    let mode: EvidenceExportMode;
    if (item.missing) mode = 'omitted_missing';
    // A trace archive carries the browser's cookies, storage and request bodies whatever was
    // masked elsewhere: it never travels with an export, not even as a reference to open.
    else if (item.sensitive || item.type === 'trace') mode = 'omitted_sensitive';
    else if (!isImage(item)) mode = 'referenced';
    else if (item.sizeBytes > EMBED_MAX_BYTES || embedded + item.sizeBytes > EMBED_TOTAL_MAX_BYTES)
      mode = 'omitted_large';
    else {
      mode = 'embedded';
      embedded += item.sizeBytes;
    }
    modes.set(item.id, mode);
  }
  return modes;
}

function clipBody(body: string | null): { text: string | null; cut: boolean } {
  if (body === null) return { text: null, cut: false };
  return body.length > EXCHANGE_BODY_MAX_CHARS
    ? { text: body.slice(0, EXCHANGE_BODY_MAX_CHARS), cut: true }
    : { text: body, cut: false };
}

async function readExchange(deps: ReportDeps, evidence: Evidence): Promise<ReportExchange> {
  const base: ReportExchange = {
    evidenceId: evidence.id,
    caseId: evidence.caseId,
    stepId: evidence.stepId,
    title: evidence.title,
    unavailable: null,
    method: null,
    url: null,
    status: null,
    durationMs: null,
    requestHeaders: null,
    requestBody: null,
    responseHeaders: null,
    responseBody: null,
    bodyTruncated: false,
    failure: null,
  };
  if (evidence.sensitive) return { ...base, unavailable: 'sensitive' };
  const bytes = await readEvidenceBytes(deps.openEvidence, evidence, EXCHANGE_FILE_MAX_BYTES);
  if (typeof bytes === 'string') return { ...base, unavailable: bytes };
  let parsed: HttpExchangeContent;
  try {
    const result = HttpExchangeContent.safeParse(JSON.parse(bytes.toString('utf8')));
    if (!result.success) return { ...base, unavailable: 'unreadable' };
    parsed = result.data;
  } catch {
    return { ...base, unavailable: 'unreadable' };
  }
  const type = (headers: Record<string, string>): string | null =>
    Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? null;
  const requestBody = clipBody(
    parsed.request.body === null
      ? null
      : sanitizeBody(parsed.request.body, type(parsed.request.headers)),
  );
  const responseBody = clipBody(
    parsed.response === null || parsed.response.body === null
      ? null
      : sanitizeBody(parsed.response.body, type(parsed.response.headers)),
  );
  return {
    ...base,
    method: parsed.request.method,
    url: sanitizeUrl(parsed.request.url),
    status: parsed.response?.status ?? null,
    durationMs: parsed.durationMs,
    requestHeaders: sanitizeHeaders(parsed.request.headers),
    requestBody: requestBody.text,
    responseHeaders: parsed.response ? sanitizeHeaders(parsed.response.headers) : null,
    responseBody: responseBody.text,
    bodyTruncated: requestBody.cut || responseBody.cut || parsed.response?.truncated === true,
    failure: parsed.failure ? `${parsed.failure.kind}: ${parsed.failure.message}` : null,
  };
}

function toChange(row: HistoryRow): CaseResultChange {
  return {
    id: String(row.id),
    caseId: row.caseId,
    at: row.at,
    cause: row.cause,
    fromResult: row.fromResult,
    toResult: row.toResult,
    fromReason: row.fromReason,
    toReason: row.toReason,
    fromClassification: row.fromVerification?.classification ?? null,
    toClassification: row.toVerification?.classification ?? null,
    removedDefect: row.fromDefect !== null && row.toDefect === null ? row.fromDefect : null,
  };
}

const show = (value: unknown): string => {
  if (typeof value === 'string') return value;
  const text = JSON.stringify(value ?? null);
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
};

function failureOf(
  testCase: TestCase,
  outcome: CaseOutcome,
  steps: readonly RunStep[],
  assertions: readonly Assertion[],
  hadFailure: boolean,
): ReportFailure | null {
  const category = outcome.category;
  if (
    category !== 'product_defect' &&
    category !== 'unverified_failure' &&
    category !== 'flaky' &&
    category !== 'test_error' &&
    category !== 'technical'
  )
    return null;
  // An intermittent or withdrawn case is listed only when a failure was really measured.
  if ((category === 'flaky' || category === 'test_error') && !hadFailure) return null;
  const failed = assertions.filter((a) => a.source === 'deterministic' && a.status === 'failed');
  const unmeasured = assertions.filter((a) => a.source === 'deterministic' && a.status === 'error');
  const brokenStep = steps.find((step) => step.status === 'failed');
  const first = failed[0];
  const technical = category === 'technical';
  let actual: string;
  if (technical)
    actual =
      testCase.resultReason ??
      unmeasured[0]?.failureReason ??
      brokenStep?.error ??
      'Teknik hata; ayrıntı kaydedilmedi.';
  else if (testCase.defect) actual = testCase.defect.actual;
  else if (first) actual = `${first.description}: ${first.failureReason ?? show(first.actual)}`;
  else actual = testCase.resultReason ?? '—';

  // Reproduction: the recorded steps up to the first failing assertion (verification replays
  // are attempts, not part of the scenario).
  const own = steps.filter((step) => step.kind !== 'verification');
  const stopAt = technical
    ? (brokenStep?.index ?? Number.MAX_SAFE_INTEGER)
    : (own.find((step) => step.id === first?.stepId)?.index ?? Number.MAX_SAFE_INTEGER);
  const recorded = own
    .filter((step) => step.index <= stopAt && step.kind !== 'observation')
    .map((step) => `${step.title}${step.status === 'failed' ? ' (teknik hata)' : ''}`);
  const fromDefect = !technical && testCase.defect !== null && testCase.defect.steps.length > 0;
  const verification = testCase.verification;
  return {
    caseId: testCase.id,
    index: testCase.index,
    title: testCase.title,
    category,
    productDefect: category === 'product_defect',
    label: CATEGORY_LABEL[category],
    expected: testCase.defect?.expected ?? testCase.expected,
    actual,
    reproduction: fromDefect ? testCase.defect!.steps : recorded,
    reproductionSource: fromDefect ? 'defect_report' : 'recorded_steps',
    failedAssertionIds: failed.map((a) => a.id),
    attempts:
      verification !== null && !technical
        ? {
            count: verification.attempts,
            failures: verification.failures,
            reproducibility: verification.reproducibility,
            note: verification.note,
          }
        : null,
    evidenceIds: [
      ...new Set([
        ...failed.flatMap((a) => a.evidenceIds),
        ...unmeasured.flatMap((a) => a.evidenceIds),
        ...(testCase.defect?.evidenceIds ?? []),
        ...steps.filter((s) => s.kind === 'verification').flatMap((s) => s.evidenceIds),
      ]),
    ],
    retracted: category === 'test_error',
    reason: testCase.resultReason,
  };
}

/** Studio's own tools title their steps in plain words; other tools with their raw input. */
const OWN_TOOL = /^(?:browser|http|test)\./;

/** The first sentence, cut to the length of a summary. */
function firstSentence(text: string): string {
  const sentence = textPoints(text)[0] ?? '';
  return sentence.length > TEST_SUMMARY_MAX
    ? `${sentence.slice(0, TEST_SUMMARY_MAX - 1).trimEnd()}…`
    : sentence;
}

/**
 * K-385: the case's report fields: what the agent wrote, else what the record itself says (an
 * older run, an agent that gave none). A field nobody can fill is left out.
 */
function reportFieldsOf(
  testCase: TestCase,
  failure: ReportFailure | null,
  steps: readonly RunStep[],
): Pick<ReportCase, 'platform' | 'testType' | 'summary' | 'actual' | 'steps' | 'productQuestion'> {
  const measured = testCase.result === 'failed' ? failure : null;
  const actual = testCase.actual ?? (measured?.actual === '—' ? undefined : measured?.actual);
  // A failure measured by an assertion has no reason of its own: what was measured is the line.
  const why = testCase.resultReason ?? actual;
  const summary =
    testCase.summary ??
    (testCase.result !== 'passed' && why !== undefined ? firstSentence(why) : undefined);
  const readable =
    measured?.reproductionSource === 'defect_report' ||
    steps.every((step) => step.kind === 'verification' || OWN_TOOL.test(step.tool));
  const done = testCase.steps ?? (readable ? measured?.reproduction : undefined) ?? [];
  return {
    ...(testCase.platform !== undefined ? { platform: testCase.platform } : {}),
    ...(testCase.testType !== undefined ? { testType: testCase.testType } : {}),
    ...(summary !== undefined && summary !== '' ? { summary } : {}),
    ...(actual !== undefined && actual !== '' ? { actual } : {}),
    ...(done.length > 0 ? { steps: done } : {}),
    ...(testCase.productQuestion !== undefined
      ? { productQuestion: testCase.productQuestion }
      : {}),
  };
}

const ATTEMPT_LINE = /^Yineleme (\d+): (.*)$/;
/** A verification log is a few lines; anything bigger is not one. */
const VERIFY_LOG_MAX_BYTES = 256 * 1024;

/**
 * The iterations of one `test.verify` call, read back from the log it stored as evidence (one
 * line per iteration). When the log cannot be read only the totals are known.
 */
async function verificationAttempts(
  deps: ReportDeps,
  step: RunStep,
  stepEvidence: readonly Evidence[],
  fallback: TestCase['verification'],
): Promise<Omit<ReportAttempt, 'ordinal'>[]> {
  const evidenceIds = stepEvidence.map((item) => item.id);
  const base = {
    kind: 'verification' as const,
    at: step.startedAt,
    result: null,
    assertionIds: [],
    evidenceIds,
    runId: null,
    caseId: null,
  };
  const log = stepEvidence.find((item) => item.type === 'log' && !item.sensitive);
  const bytes = log ? await readEvidenceBytes(deps.openEvidence, log, VERIFY_LOG_MAX_BYTES) : null;
  if (bytes !== null && typeof bytes !== 'string') {
    const parsed = bytes
      .toString('utf8')
      .split('\n')
      .flatMap((line) => {
        const match = ATTEMPT_LINE.exec(line.trim());
        if (!match) return [];
        const detail = match[2] ?? '';
        const outcome: ReportAttempt['outcome'] = detail.startsWith('başarısızlık yinelendi')
          ? 'reproduced'
          : detail.startsWith('teknik hata')
            ? 'technical'
            : detail.startsWith('başarısızlık görülmedi')
              ? 'not_reproduced'
              : 'unknown';
        return [{ ...base, outcome, actual: detail }];
      });
    if (parsed.length > 0) return parsed;
  }
  if (!fallback) return [];
  return Array.from({ length: fallback.attempts }, (_, index) => ({
    ...base,
    outcome: 'unknown' as const,
    actual: index === 0 ? fallback.note : null,
  }));
}

function group<T>(items: readonly T[], key: (item: T) => string | null): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (k === null) continue;
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

export async function buildReport(deps: ReportDeps, runId: string): Promise<RunReport | undefined> {
  const run = deps.runs.getRun(runId);
  if (!run) return undefined;
  const cases = deps.runs.listCases(runId);
  // One more than the cap, to know whether something was left out.
  const allSteps = deps.runs.listSteps(runId, { limit: REPORT_MAX_ITEMS + 1 });
  const allAssertions = deps.runs.listAssertions(runId, { limit: REPORT_MAX_ITEMS * 4 + 1 });
  const allEvidence = deps.runs.listEvidence(runId, { limit: REPORT_MAX_ITEMS + 1 });
  const truncated = {
    steps: allSteps.length > REPORT_MAX_ITEMS,
    assertions: allAssertions.length > REPORT_MAX_ITEMS,
    evidence: allEvidence.length > REPORT_MAX_ITEMS,
  };
  const steps = allSteps.slice(0, REPORT_MAX_ITEMS);
  const evidence = allEvidence.slice(0, REPORT_MAX_ITEMS);
  const snapshot = deps.snapshot(run);
  const requirementSet = deps.requirementSet?.(runId) ?? null;
  const sourceNotes = sourceNotesOf(run, requirementSet);
  const history = group(deps.store.listHistory(runId), (row) => row.caseId);
  const sources = deps.store.sourceCaseIds(runId);

  const stepsByCase = group(steps, (step) => step.caseId);
  const assertionsByCase = group(allAssertions, (assertion) => assertion.caseId);
  const evidenceByCase = group(evidence, (item) => item.caseId);
  const evidenceById = new Map(allEvidence.map((item) => [item.id, item]));

  // Counts and the verdict come from EVERY record (lean rows), never from the capped lists.
  const inputs = deps.store.resultInputs(runId);
  const leanSteps = group(inputs.steps, (step) => step.caseId);
  const leanAssertions = group(inputs.assertions, (assertion) => assertion.caseId);
  const outcome = computeOutcome({
    run: {
      state: run.state as RunState,
      stateReason: run.stateReason,
      result: run.result,
      verdictSource: run.verdictSource ?? null,
      agentVerdict: run.agentVerdict ?? null,
    },
    cases: cases.map((testCase) => ({
      testCase,
      steps: leanSteps.get(testCase.id) ?? [],
      assertions: leanAssertions.get(testCase.id) ?? [],
    })),
    evidence: new Map(inputs.evidence.map((item) => [item.id, { missing: item.missing }])),
    totals: {
      steps: inputs.steps.length,
      failedSteps: inputs.steps.filter((step) => step.status === 'failed').length,
    },
  });
  const outcomeById = new Map(outcome.cases.map((item) => [item.id, item]));

  const warnings: ReportWarning[] = [];
  const warn = (
    code: ReportWarning['code'],
    message: string,
    ids: { caseId?: string | null; evidenceId?: string | null } = {},
  ): void => {
    warnings.push({
      code,
      message,
      caseId: ids.caseId ?? null,
      evidenceId: ids.evidenceId ?? null,
    });
  };

  const evidenceByStep = group(evidence, (item) => item.stepId);
  const rerunsByCase = group(deps.store.rerunCases(runId), (row) => row.sourceCaseId);
  const failures: ReportFailure[] = [];
  const reportCases: ReportCase[] = [];
  for (const testCase of cases) {
    const caseSteps = stepsByCase.get(testCase.id) ?? [];
    const caseAssertions = assertionsByCase.get(testCase.id) ?? [];
    const caseEvidence = evidenceByCase.get(testCase.id) ?? [];
    const result = outcomeById.get(testCase.id)!;
    const changes = (history.get(testCase.id) ?? []).map(toChange);
    const failed = caseAssertions.filter(
      (a) => a.source === 'deterministic' && a.status === 'failed',
    );
    const closed = changes.find((change) => change.cause === 'closed');
    // The first failure stays visible whatever happened to the result afterwards.
    const firstFailed: TestResult | null = closed
      ? closed.toResult
      : failed.length > 0 && (testCase.result === 'failed' || testCase.verification !== null)
        ? 'failed'
        : null;
    const firstFailure =
      firstFailed === 'failed'
        ? {
            at: closed?.at ?? testCase.finishedAt,
            reason: closed?.toReason ?? null,
            assertionIds: failed.map((a) => a.id),
          }
        : null;
    const failure = failureOf(testCase, result, caseSteps, caseAssertions, firstFailure !== null);
    if (failure) failures.push(failure);
    if (result.unsound === 'missing_required_check')
      warn(
        'missing_required_check',
        `"${testCase.title}": ${T.requiredCheckMissing}; "geçti" sayılmadı.`,
        { caseId: testCase.id },
      );
    // A test that ran and closed without any deterministic check: nothing was measured.
    if (
      result.unsound === null &&
      testCase.state === 'finished' &&
      (testCase.result === 'inconclusive' || testCase.result === 'error') &&
      !result.checks.hasRequiredCheck &&
      result.category !== 'test_error'
    )
      warn('missing_required_check', `"${testCase.title}": ${T.requiredCheckMissing}.`, {
        caseId: testCase.id,
      });
    if (result.unsound === 'insufficient_evidence')
      warn(
        'insufficient_evidence',
        `"${testCase.title}": ${T.evidenceNotLinked}; "geçti" sayılmadı.`,
        { caseId: testCase.id },
      );
    // Executions of this case: the first one, each verification iteration, each rerun.
    const firstAssertions = caseAssertions.filter((a) => a.source === 'deterministic');
    const firstBad = failed[0] ?? firstAssertions.find((a) => a.status === 'error');
    const attempts: Omit<ReportAttempt, 'ordinal'>[] = [
      {
        kind: 'first',
        at: testCase.startedAt,
        result: closed ? closed.toResult : firstFailure ? 'failed' : testCase.result,
        outcome: null,
        actual: firstBad
          ? `${firstBad.description}: ${firstBad.failureReason ?? show(firstBad.actual)}`
          : null,
        assertionIds: firstAssertions.map((a) => a.id),
        evidenceIds: [...new Set(firstAssertions.flatMap((a) => a.evidenceIds))],
        runId: null,
        caseId: null,
      },
    ];
    for (const step of caseSteps.filter((s) => s.kind === 'verification'))
      attempts.push(
        ...(await verificationAttempts(
          deps,
          step,
          evidenceByStep.get(step.id) ?? [],
          testCase.verification,
        )),
      );
    for (const rerun of rerunsByCase.get(testCase.id) ?? [])
      attempts.push({
        kind: 'rerun',
        at: rerun.finishedAt,
        result: rerun.result as TestResult | null,
        outcome: null,
        actual: null,
        assertionIds: [],
        evidenceIds: [],
        runId: rerun.runId,
        caseId: rerun.caseId,
      });
    const ordinals = new Map<string, number>();
    reportCases.push({
      id: testCase.id,
      index: testCase.index,
      title: testCase.title,
      kind: testCase.kind,
      technique: testCase.technique,
      ...(testCase.tags !== undefined ? { tags: testCase.tags } : {}),
      ...reportFieldsOf(testCase, failure, caseSteps),
      requirement: testCase.requirement,
      expected: testCase.expected,
      agentId: testCase.agentId,
      state: testCase.state,
      result: testCase.result,
      resultReason: testCase.resultReason,
      category: result.category,
      scenarioId: testCase.scenarioId ?? null,
      requirementIds: testCase.requirementIds ?? [],
      sourceCaseId: sources.get(testCase.id) ?? null,
      hasSideEffects: testCase.hasSideEffects,
      retracted: result.category === 'test_error',
      checks: result.checks,
      verification: testCase.verification,
      attempts: attempts.map((attempt) => {
        const ordinal = (ordinals.get(attempt.kind) ?? 0) + 1;
        ordinals.set(attempt.kind, ordinal);
        return { ...attempt, ordinal };
      }),
      firstFailure,
      defect: testCase.defect,
      history: changes,
      startedAt: testCase.startedAt,
      finishedAt: testCase.finishedAt,
      durationMs:
        testCase.startedAt !== null && testCase.finishedAt !== null
          ? Math.max(0, Date.parse(testCase.finishedAt) - Date.parse(testCase.startedAt))
          : null,
      stepIds: caseSteps.map((step) => step.id),
      assertionIds: caseAssertions.map((a) => a.id),
      evidenceIds: caseEvidence.map((item) => item.id),
    });
  }

  const modes = exportModes(evidence);
  const reportEvidence: ReportEvidence[] = evidence.map((item) => ({
    id: item.id,
    type: item.type,
    title: item.title,
    mediaType: item.mediaType,
    sizeBytes: item.sizeBytes,
    sha256: item.sha256,
    caseId: item.caseId,
    stepId: item.stepId,
    missing: item.missing,
    sensitive: item.sensitive,
    export: modes.get(item.id) ?? 'referenced',
    createdAt: item.createdAt,
  }));
  for (const item of reportEvidence) {
    if (item.export === 'omitted_missing')
      warn('evidence_missing', `"${item.title}": kanıt dosyası artık yok.`, {
        caseId: item.caseId,
        evidenceId: item.id,
      });
    else if (item.export === 'omitted_large')
      warn('evidence_oversized', `"${item.title}": büyük kanıt dışa aktarılmadı.`, {
        caseId: item.caseId,
        evidenceId: item.id,
      });
  }
  const sensitive = reportEvidence.filter((item) => item.export === 'omitted_sensitive').length;
  if (sensitive > 0) warn('evidence_sensitive', `${sensitive} hassas kanıt dışa aktarıma girmez.`);

  /* ------------------------------ sections ------------------------------ */

  const toolsOf = (caseId: string): string[] =>
    (stepsByCase.get(caseId) ?? []).map((step) => step.tool);
  const compareOf = (caseId: string): Assertion[] =>
    (assertionsByCase.get(caseId) ?? []).filter((a) => a.type.startsWith('compare.'));
  const uiCases = cases.filter(
    (c) =>
      c.kind === 'ui' || c.kind === 'ui_api' || toolsOf(c.id).some((t) => t.startsWith('browser.')),
  );
  const apiCases = cases.filter(
    (c) =>
      c.kind === 'api' || c.kind === 'ui_api' || toolsOf(c.id).some((t) => t.startsWith('http.')),
  );
  const mixedCases = cases.filter((c) => c.kind === 'ui_api' || compareOf(c.id).length > 0);

  const uiIds = new Set(uiCases.map((c) => c.id));
  const apiIds = new Set(apiCases.map((c) => c.id));
  const exchangeEvidence = evidence
    .filter(
      (item) => item.type === 'http_exchange' && item.caseId !== null && apiIds.has(item.caseId),
    )
    .slice(0, EXCHANGES_MAX);
  const exchanges: ReportExchange[] = [];
  for (const item of exchangeEvidence) exchanges.push(await readExchange(deps, item));
  const contractAssertions = allAssertions.filter(
    (a) => a.type === 'api.openapi' || a.type === 'api.schema',
  );
  const sections: ReportSections = {
    ui:
      uiCases.length === 0
        ? null
        : {
            caseIds: uiCases.map((c) => c.id),
            stepIds: steps
              .filter(
                (s) => s.caseId !== null && uiIds.has(s.caseId) && !s.tool.startsWith('http.'),
              )
              .map((s) => s.id),
            screenshotIds: evidence
              .filter((e) => e.type === 'screenshot' && e.caseId !== null && uiIds.has(e.caseId))
              .map((e) => e.id),
          },
    api:
      apiCases.length === 0
        ? null
        : {
            caseIds: apiCases.map((c) => c.id),
            exchanges,
            contractDifferences: contractAssertions
              .filter((a) => a.status !== 'passed')
              .map((a) => contractDifference(a, exchanges)),
            contractChecked: contractAssertions.length > 0,
          },
    mixed:
      mixedCases.length === 0
        ? null
        : {
            caseIds: mixedCases.map((c) => c.id),
            comparisons: mixedCases.flatMap((c) =>
              compareOf(c.id).map((a) => ({
                assertionId: a.id,
                caseId: a.caseId,
                description: a.description,
                status: a.status,
                match: a.type.slice('compare.'.length),
                uiValue: a.actual,
                apiValue: a.expected,
                reason: a.failureReason,
                evidenceIds: a.evidenceIds,
              })),
            ),
          },
  };
  const hasUi = cases.some(
    (c) => c.kind === 'ui' || toolsOf(c.id).some((t) => t.startsWith('browser.')),
  );
  const hasApi = cases.some(
    (c) => c.kind === 'api' || toolsOf(c.id).some((t) => t.startsWith('http.')),
  );
  const runKind: RunReport['run']['kind'] =
    cases.length === 0
      ? 'none'
      : mixedCases.length > 0 || (hasUi && hasApi)
        ? 'mixed'
        : hasApi
          ? 'api'
          : 'ui';

  /* ------------------------------ traceability, warnings ------------------------------ */

  const traceability = buildTraceability(
    snapshot.plan?.plan ?? null,
    reportCases.map((c) => ({
      id: c.id,
      state: c.state,
      result: c.result,
      requirement: c.requirement,
      scenarioId: c.scenarioId,
      requirementIds: c.requirementIds,
      assertionIds: c.assertionIds,
      evidenceIds: c.evidenceIds,
      soundPass: outcomeById.get(c.id)?.unsound === null,
    })),
    requirementSet,
  );
  const metrics = [...outcome.metrics];
  if (traceability.coverage !== null)
    metrics.push({
      id: 'requirements_verified',
      label: 'Doğrulanan gereksinim',
      numerator: traceability.coverage.numerator,
      denominator: traceability.coverage.denominator,
      unit: 'requirement',
      explanation:
        traceability.source === 'jira'
          ? 'Pay: bağlı testlerinden en az biri geçen ve hiçbiri başarısız olmayan kriter. Payda: koşunun bağlı olduğu Jira kaydının koşuyla saklanan kriterleri (plan yok).'
          : 'Pay: bağlı testlerinden en az biri geçen ve hiçbiri başarısız olmayan gereksinim. Payda: plandaki sınanabilir gereksinim.',
    });

  if (!outcome.technical.final) warn('run_not_final', 'Koşu sürüyor; sayılar değişebilir.');
  else if (cases.length === 0) warn('no_tests', 'Koşuda hiç test yok.');
  if (outcome.technical.final && outcome.counts.open > 0)
    warn('unfinished_tests', `${outcome.counts.open} test kapanmadı.`);
  if (snapshot.status === 'absent') warn('snapshot_absent', snapshot.note ?? '');
  for (const definition of [...snapshot.agents, ...snapshot.skills]) {
    const label = `${definition.kind === 'agent' ? 'Ajan' : 'Skill'} "${definition.name}"`;
    if (definition.source === 'unavailable')
      warn('definition_unavailable', `${label}: ${definition.note ?? ''}`);
    else if (definition.source !== 'recorded')
      warn('definition_not_recorded', `${label}: ${definition.note ?? ''}`);
    else if (definition.drift === 'changed')
      warn(
        'definition_changed',
        `${label} koşudan sonra değişti; rapor koşu anındaki sürümü (revizyon ${definition.revision ?? '?'}) gösterir.`,
      );
    else if (definition.drift === 'deleted')
      warn(
        'definition_changed',
        `${label} koşudan sonra silindi; rapor koşu anındaki kaydı gösterir.`,
      );
  }
  if (snapshot.plan === null) warn('plan_absent', T.planAbsent);
  if (
    (traceability.source === 'plan' || traceability.source === 'jira') &&
    traceability.unlinkedCaseIds.length > 0
  )
    warn(
      'unlinked_cases',
      traceability.source === 'jira'
        ? `${traceability.unlinkedCaseIds.length} test koşunun Jira kriterlerinden hiçbirine bağlanmamış.`
        : `${traceability.unlinkedCaseIds.length} test plandaki bir senaryoya ya da gereksinime bağlanmamış.`,
    );
  for (const reference of traceability.unknownReferences)
    warn(
      'unknown_plan_reference',
      traceability.source === 'jira'
        ? `Jira kriterlerinde yok: ${reference.reference}.`
        : `Planda yok: ${reference.reference}.`,
      { caseId: reference.caseId },
    );

  const assertions = allAssertions.slice(0, REPORT_MAX_ITEMS);
  return {
    schemaVersion: RUN_REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    run: {
      id: run.id,
      title: run.title,
      mode: run.mode,
      conversationId: run.conversationId,
      kind: runKind,
      rerunOf: run.rerunOf,
      rerunOfTitle:
        run.rerunOf !== null ? (deps.store.titles([run.rerunOf]).get(run.rerunOf) ?? null) : null,
      reruns: deps.store.reruns(runId).map((item) => ({
        id: item.id,
        title: item.title,
        createdAt: item.createdAt,
        state: item.state as RunState,
        result: item.result as TestResult | null,
      })),
      agentSummary: run.summary,
      ...(run.appVersions !== undefined ? { appVersions: run.appVersions } : {}),
      ...(run.devices !== undefined ? { devices: run.devices } : {}),
      jiraKey: run.jiraKey ?? null,
      ...(run.appBuilds ? { appBuilds: run.appBuilds } : {}),
      ...(run.sources ? { sources: run.sources } : {}),
      ...(sourceNotes.length > 0 ? { sourceNotes } : {}),
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs: run.durationMs,
    },
    snapshot,
    technical: outcome.technical,
    // #504: the report says where the recorded result comes from (the agent's own claim or not).
    verdict: {
      ...outcome.verdict,
      source: run.verdictSource ?? null,
      agent: run.verdictSource === 'agent' ? (run.agentVerdict ?? null) : null,
    },
    counts: outcome.counts,
    metrics,
    traceability,
    cases: reportCases,
    steps: steps.map((step) => ({
      id: step.id,
      caseId: step.caseId,
      index: step.index,
      kind: step.kind,
      tool: step.tool,
      title: step.title,
      agentId: step.agentId,
      status: step.status,
      error: step.error,
      brittle: step.brittle,
      action: step.action,
      startedAt: step.startedAt,
      durationMs: step.durationMs,
      evidenceIds: step.evidenceIds,
    })),
    assertions: assertions.map((a) => ({
      id: a.id,
      caseId: a.caseId,
      stepId: a.stepId,
      type: a.type,
      description: a.description,
      expected: a.expected ?? null,
      actual: a.actual ?? null,
      status: a.status,
      source: a.source,
      failureReason: a.failureReason,
      evidenceIds: a.evidenceIds,
      missingEvidenceIds: a.evidenceIds.filter((id) => evidenceById.get(id)?.missing !== false),
      createdAt: a.createdAt,
    })),
    evidence: reportEvidence,
    sections,
    failures,
    warnings,
    // K-396: said once at the top of the report; the tests themselves stay where they are.
    environmentIssue: environmentIssueOf(reportCases, outcome.technical),
    limits: {
      embedMaxBytes: EMBED_MAX_BYTES,
      embedTotalMaxBytes: EMBED_TOTAL_MAX_BYTES,
      exchangeBodyMaxChars: EXCHANGE_BODY_MAX_CHARS,
      maxItems: REPORT_MAX_ITEMS,
    },
    truncated,
    export: { counts: exportCounts(reportEvidence), total: reportEvidence.length },
  };
}

type ContractDifference = NonNullable<ReportSections['api']>['contractDifferences'][number];

/** Splits `"/items/0: must be number"` (`describeSchemaErrors`) into where and what. */
function schemaErrors(actual: unknown): { location: string; message: string }[] {
  if (!Array.isArray(actual)) return [];
  return actual.flatMap((entry) => {
    if (typeof entry !== 'string') return [];
    const at = entry.indexOf(': ');
    return at > 0 && entry.startsWith('/')
      ? [{ location: entry.slice(0, at), message: entry.slice(at + 2) }]
      : [{ location: '/', message: entry }];
  });
}

/** A failed (or unmeasurable) OpenAPI / schema check, with the request it was made on. */
export function contractDifference(
  a: Assertion,
  exchanges: readonly ReportExchange[],
): ContractDifference {
  const exchange = exchanges.find((x) => x.stepId === a.stepId) ?? null;
  const expected = a.expected as { operation?: unknown } | null;
  const actual = a.actual as { status?: unknown } | null;
  let path: string | null = null;
  if (exchange?.url)
    try {
      path = new URL(exchange.url).pathname;
    } catch {
      path = null;
    }
  return {
    assertionId: a.id,
    caseId: a.caseId,
    type: a.type,
    description: a.description,
    status: a.status,
    difference: a.failureReason,
    evidenceIds: a.evidenceIds,
    stepId: a.stepId,
    method: exchange?.method ?? null,
    url: exchange?.url ?? null,
    path,
    responseStatus:
      exchange?.status ??
      (actual !== null && typeof actual === 'object' && typeof actual.status === 'number'
        ? actual.status
        : null),
    operation:
      expected !== null && typeof expected === 'object' && typeof expected.operation === 'string'
        ? expected.operation
        : null,
    errors: schemaErrors(a.actual),
    expected: a.expected,
    actual: a.actual,
  };
}

/** How many evidence records each export mode got (every mode present, 0 when none). */
export function exportCounts(
  evidence: readonly ReportEvidence[],
): Record<EvidenceExportMode, number> {
  const counts: Record<EvidenceExportMode, number> = {
    embedded: 0,
    referenced: 0,
    omitted_sensitive: 0,
    omitted_large: 0,
    omitted_missing: 0,
  };
  for (const item of evidence) counts[item.export] += 1;
  return counts;
}
