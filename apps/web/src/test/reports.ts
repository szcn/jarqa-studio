import {
  ReportAssertion,
  ReportCase,
  ReportEvidence,
  ReportExchange,
  ReportFailure,
  ReportMetric,
  ReportStep,
  ReportWarning,
  RunNarrative,
  RunReport,
  RunSnapshot,
  SnapshotDefinition,
  TestRunFacets,
  TestRunListResponse,
  DEFAULT_BROWSER_CONFIG,
  type NarrativeStatement,
  type RunCounts,
  type TestRun,
} from '@studio/contracts';
import { defectReport, failureVerification, runAt, runCounts, TARGET_URL } from './runs';

/**
 * Test fixtures only: the FAZ 6 contract (`packages/contracts/src/report.ts`) as the server
 * answers it. Every factory checks its result against the contract schema, so an example can
 * never drift from what the server sends. The shapes and the wording follow real answers of
 * the scripted runs (`[[run-login-fail-verified]]`, `[[run-api]]`, a stopped `[[run-slow]]`).
 */

export const REPORT_SHA = 'c'.repeat(64);

export function reportEvidence(id = 'ev-1', over: Partial<ReportEvidence> = {}): ReportEvidence {
  return ReportEvidence.parse({
    id,
    type: 'screenshot',
    title: 'Doğrulama: url',
    mediaType: 'image/png',
    sizeBytes: 57_497,
    sha256: REPORT_SHA,
    caseId: 'case-1',
    stepId: 'step-1',
    missing: false,
    sensitive: false,
    export: 'embedded',
    createdAt: runAt(5),
    ...over,
  });
}

export function reportAssertion(id = 'as-1', over: Partial<ReportAssertion> = {}): ReportAssertion {
  return ReportAssertion.parse({
    id,
    caseId: 'case-1',
    stepId: 'step-1',
    type: 'ui.url',
    description: 'Girişten sonra ilan sayfası açılır',
    expected: '/listings',
    actual: `${TARGET_URL}/listings`,
    status: 'passed',
    source: 'deterministic',
    failureReason: null,
    evidenceIds: [],
    missingEvidenceIds: [],
    createdAt: runAt(5),
    ...over,
  });
}

export function reportStep(id = 'step-1', over: Partial<ReportStep> = {}): ReportStep {
  return ReportStep.parse({
    id,
    caseId: 'case-1',
    index: 0,
    kind: 'browser',
    tool: 'browser.open',
    title: '/login sayfasını aç',
    agentId: 'ui-test-expert',
    status: 'succeeded',
    error: null,
    brittle: false,
    action: null,
    startedAt: runAt(2),
    durationMs: 131,
    evidenceIds: [],
    ...over,
  });
}

/** A finished, passed UI test with one deterministic assertion that is backed by evidence. */
export function reportCase(id = 'case-1', over: Partial<ReportCase> = {}): ReportCase {
  return ReportCase.parse({
    id,
    index: 0,
    title: 'Geçerli giriş',
    kind: 'ui',
    technique: 'positive',
    requirement: 'tests/fixtures/target-app/README.md',
    expected: 'Geçerli bilgilerle giriş yapılınca ilan sayfası açılır.',
    agentId: 'ui-test-expert',
    state: 'finished',
    result: 'passed',
    resultReason: null,
    category: 'passed',
    scenarioId: null,
    requirementIds: [],
    sourceCaseId: null,
    hasSideEffects: false,
    retracted: false,
    checks: {
      deterministic: 1,
      passed: 1,
      failed: 0,
      error: 0,
      aiJudgements: 0,
      hasRequiredCheck: true,
      evidenceLinked: true,
      evidenceAvailable: true,
    },
    verification: null,
    attempts: [
      {
        kind: 'first',
        ordinal: 1,
        at: runAt(2),
        result: 'passed',
        outcome: null,
        actual: null,
        assertionIds: [],
        evidenceIds: [],
        runId: null,
        caseId: null,
      },
    ],
    firstFailure: null,
    defect: null,
    history: [],
    startedAt: runAt(2),
    finishedAt: runAt(6),
    durationMs: 4000,
    stepIds: [],
    assertionIds: [],
    evidenceIds: [],
    ...over,
  });
}

/**
 * The failed test of `[[run-login-fail-verified]]`: failed once, repeated twice with the same
 * observation, classified `product_defect` by the server, with a defect record.
 */
export function defectCase(id = 'case-2', over: Partial<ReportCase> = {}): ReportCase {
  return reportCase(id, {
    index: 1,
    title: 'İlan sayfası başlığı',
    expected: 'İlan sayfasının başlığı "Vitrin" olur.',
    result: 'failed',
    category: 'product_defect',
    checks: {
      deterministic: 1,
      passed: 0,
      failed: 1,
      error: 0,
      aiJudgements: 0,
      hasRequiredCheck: true,
      evidenceLinked: false,
      evidenceAvailable: false,
    },
    verification: failureVerification({
      attempts: 2,
      failures: 2,
      reproducibility: 'consistent',
      classification: 'product_defect',
      note: 'Başarısızlık 2 yinelemenin hepsinde aynı doğrulamada, aynı gözlemle yinelendi.',
    }),
    attempts: [
      {
        kind: 'first',
        ordinal: 1,
        at: runAt(10),
        result: 'failed',
        outcome: null,
        actual: 'Beklenen "Vitrin", sayfada okunan "İlanlar".',
        assertionIds: ['as-title'],
        evidenceIds: ['ev-title'],
        runId: null,
        caseId: null,
      },
      ...[1, 2].map((ordinal) => ({
        kind: 'verification' as const,
        ordinal,
        at: runAt(15),
        result: null,
        outcome: 'reproduced' as const,
        actual: 'başarısızlık yinelendi',
        assertionIds: [],
        evidenceIds: ['ev-repeat'],
        runId: null,
        caseId: null,
      })),
    ],
    firstFailure: { at: runAt(15), reason: null, assertionIds: ['as-title'] },
    defect: defectReport({
      title: 'İlan sayfasının başlığı beklenenden farklı',
      steps: ['/listings sayfasını aç', 'Sayfa başlığını oku'],
      expected: 'Başlık "Vitrin"',
      actual: 'Başlık "İlanlar"',
      evidenceIds: ['ev-title'],
    }),
    history: [
      {
        id: '1',
        caseId: id,
        at: runAt(15),
        cause: 'closed',
        fromResult: null,
        toResult: 'failed',
        fromReason: null,
        toReason: null,
        fromClassification: null,
        toClassification: null,
        removedDefect: null,
      },
      {
        id: '2',
        caseId: id,
        at: runAt(25),
        cause: 'verified',
        fromResult: 'failed',
        toResult: 'failed',
        fromReason: null,
        toReason: null,
        fromClassification: null,
        toClassification: 'product_defect',
        removedDefect: null,
      },
    ],
    assertionIds: ['as-title'],
    evidenceIds: ['ev-title', 'ev-repeat'],
    ...over,
  });
}

/** The `ReportFailure` entry of `defectCase`. */
export function reportFailure(caseId = 'case-2', over: Partial<ReportFailure> = {}): ReportFailure {
  return ReportFailure.parse({
    caseId,
    index: 1,
    title: 'İlan sayfası başlığı',
    category: 'product_defect',
    productDefect: true,
    label: 'Ürün hatası (yinelemelerde tutarlı)',
    expected: 'Başlık "Vitrin"',
    actual: 'Başlık "İlanlar"',
    reproduction: ['/listings sayfasını aç', 'Sayfa başlığını oku'],
    reproductionSource: 'defect_report',
    failedAssertionIds: ['as-title'],
    attempts: {
      count: 2,
      failures: 2,
      reproducibility: 'consistent',
      note: 'Başarısızlık 2 yinelemenin hepsinde aynı doğrulamada, aynı gözlemle yinelendi.',
    },
    evidenceIds: ['ev-title', 'ev-repeat'],
    retracted: false,
    reason: null,
    ...over,
  });
}

export function reportExchange(
  evidenceId = 'ev-http',
  over: Partial<ReportExchange> = {},
): ReportExchange {
  return ReportExchange.parse({
    evidenceId,
    caseId: 'case-1',
    stepId: 'step-1',
    title: 'İlanların ilk sayfası',
    unavailable: null,
    method: 'GET',
    url: `${TARGET_URL}/api/listings`,
    status: 200,
    durationMs: 2,
    requestHeaders: { accept: 'application/json' },
    requestBody: null,
    responseHeaders: { 'content-type': 'application/json' },
    responseBody: '{"items":[{"id":1,"title":"iPhone 13 128 GB"}],"token":"***"}',
    bodyTruncated: false,
    failure: null,
    ...over,
  });
}

export function reportMetric(
  id: string,
  numerator: number,
  denominator: number | null,
  over: Partial<ReportMetric> = {},
): ReportMetric {
  return ReportMetric.parse({
    id,
    label: 'Geçen test',
    numerator,
    denominator,
    unit: 'test',
    explanation: 'Pay: sonucu "geçti" olan test. Payda: koşudaki toplam test.',
    ...over,
  });
}

export function reportWarning(
  code: ReportWarning['code'],
  message: string,
  over: Partial<ReportWarning> = {},
): ReportWarning {
  return ReportWarning.parse({ code, message, caseId: null, evidenceId: null, ...over });
}

export function snapshotDefinition(
  kind: SnapshotDefinition['kind'],
  name: string,
  over: Partial<SnapshotDefinition> = {},
): SnapshotDefinition {
  return SnapshotDefinition.parse({
    kind,
    name,
    title: kind === 'agent' ? 'UI Test Expert' : 'Form Validation',
    version: '1.0.0',
    revision: 1,
    agentId: kind === 'agent' ? null : 'ui-test-expert',
    sha256: REPORT_SHA,
    sizeBytes: 1049,
    source: 'recorded',
    note: null,
    capturedAt: runAt(0),
    drift: 'same',
    currentRevision: 1,
    currentVersion: '1.0.0',
    ...over,
  });
}

export function runSnapshot(runId = 'run-1', over: Partial<RunSnapshot> = {}): RunSnapshot {
  return RunSnapshot.parse({
    runId,
    status: 'recorded',
    note: null,
    capturedAt: runAt(0),
    task: 'Giriş sayfasını ve ilan başlığını test et.',
    title: 'Pazar giriş ve başlık testleri',
    environment: {
      id: 'env-1',
      name: 'Pazar (yerel)',
      baseUrl: TARGET_URL,
      kind: 'local',
      allowWrites: true,
    },
    browser: DEFAULT_BROWSER_CONFIG,
    limits: { maxDurationMs: 1_800_000, maxSteps: 400, maxEvidenceBytes: 200_000_000 },
    provider: { kind: 'claude-local', model: 'alpha' },
    agents: [snapshotDefinition('agent', 'ui-test-expert')],
    skills: [snapshotDefinition('skill', 'form-validation')],
    plan: null,
    scope: null,
    inheritedFrom: null,
    ...over,
  });
}

type ReportOver = Omit<
  Partial<RunReport>,
  'run' | 'technical' | 'verdict' | 'traceability' | 'counts'
> & {
  run?: Partial<RunReport['run']>;
  technical?: Partial<RunReport['technical']>;
  verdict?: Partial<RunReport['verdict']>;
  traceability?: Partial<RunReport['traceability']>;
  counts?: Partial<RunCounts>;
};

/**
 * `GET /api/test-runs/:id/report`. By default: a completed UI run with one passed test, verdict
 * `passed` (`all_passed`), no plan, no failures. Everything is overridden per test; nothing is
 * derived here, exactly as the interface must not derive it.
 */
export function runReport(id = 'run-1', over: ReportOver = {}): RunReport {
  const { run, technical, verdict, traceability, counts, ...rest } = over;
  const cases = rest.cases ?? [reportCase()];
  return RunReport.parse({
    schemaVersion: 1,
    generatedAt: runAt(120),
    run: {
      id,
      title: 'Pazar giriş ve başlık testleri',
      mode: 'agent',
      conversationId: 'c1',
      kind: 'ui',
      rerunOf: null,
      rerunOfTitle: null,
      reruns: [],
      agentSummary: null,
      jiraKey: null,
      createdAt: runAt(0),
      startedAt: runAt(1),
      finishedAt: runAt(60),
      durationMs: 59_000,
      ...run,
    },
    snapshot: runSnapshot(id),
    technical: {
      state: 'completed',
      final: true,
      endedNormally: true,
      reason: null,
      label: 'Tamamlandı (koşu işini bitirdi)',
      ...technical,
    },
    verdict: {
      overall: 'passed',
      label: 'Geçti',
      result: 'passed',
      reasons: [
        {
          code: 'all_passed',
          message: '1 testin hepsi geçti; her birinin zorunlu kontrolü ve kanıtı var.',
        },
      ],
      ...verdict,
    },
    counts: runCounts({ total: cases.length, passed: cases.length, ...counts }),
    metrics: [reportMetric('tests_passed', cases.length, cases.length)],
    traceability: {
      source: 'case_requirements',
      note: 'Koşunun test planı yok. Aşağıdakiler testlerin dayanak metinleridir.',
      requirements: [],
      scenarios: [],
      unlinkedCaseIds: [],
      unknownReferences: [],
      coverage: null,
      coverageReason:
        'Kabul kriteri (gereksinim) listesi olmadığı için kapsam yüzdesi hesaplanmadı.',
      ...traceability,
    },
    cases,
    steps: [],
    assertions: [],
    evidence: [],
    sections: {
      ui: { caseIds: cases.map((item) => item.id), stepIds: [], screenshotIds: [] },
      api: null,
      mixed: null,
    },
    failures: [],
    warnings: [],
    limits: {
      embedMaxBytes: 1_048_576,
      embedTotalMaxBytes: 12_582_912,
      exchangeBodyMaxChars: 4000,
      maxItems: 5000,
    },
    truncated: { steps: false, assertions: false, evidence: false },
    ...rest,
  });
}

/**
 * The report of `[[run-login-fail-verified]]`: two tests, one passed, one a product defect the
 * server found consistent across two repeats. Verdict `failed`.
 */
export function defectReportExample(id = 'run-1', over: ReportOver = {}): RunReport {
  const passed = reportCase('case-1', { assertionIds: ['as-url'], evidenceIds: ['ev-url'] });
  return runReport(id, {
    verdict: {
      overall: 'failed',
      label: 'Başarısız',
      result: 'failed',
      reasons: [
        {
          code: 'failed_tests',
          message: '2 testten 1 tanesinde deterministik doğrulama başarısız oldu.',
        },
      ],
    },
    counts: { total: 2, passed: 1, failed: 1 },
    metrics: [
      reportMetric('tests_passed', 1, 2),
      reportMetric('tests_failed', 1, 2, {
        label: 'Başarısız test',
        explanation:
          'Pay: en az bir deterministik doğrulaması başarısız olan test. Payda: koşudaki toplam test.',
      }),
      reportMetric('verification_attempts', 2, 2, {
        label: 'Yeniden doğrulama yinelemesi',
        unit: 'attempt',
        explanation:
          'Pay: başarısızlığın yinelendiği yineleme. Payda: yürütülen yineleme. Test sayılarına dahil değildir.',
      }),
      reportMetric('ai_judgements', 0, null, {
        label: 'Model değerlendirmesi',
        unit: 'assertion',
        explanation: 'Yalnız sayım: model değerlendirmeleri sonucu tek başına belirlemez.',
      }),
    ],
    cases: [passed, defectCase()],
    steps: [
      reportStep('step-1', { evidenceIds: ['ev-url'] }),
      reportStep('step-2', {
        caseId: 'case-2',
        index: 1,
        title: '/listings sayfasını aç',
        evidenceIds: ['ev-title'],
      }),
    ],
    assertions: [
      reportAssertion('as-url', { evidenceIds: ['ev-url'] }),
      reportAssertion('as-title', {
        caseId: 'case-2',
        stepId: 'step-2',
        type: 'ui.title',
        description: 'Sayfa başlığı "Vitrin" olur',
        expected: 'Vitrin',
        actual: 'İlanlar',
        status: 'failed',
        failureReason: 'Beklenen "Vitrin", sayfada okunan "İlanlar" (5000 ms beklendi).',
        evidenceIds: ['ev-title'],
      }),
    ],
    evidence: [
      reportEvidence('ev-url', { sensitive: true, export: 'omitted_sensitive' }),
      reportEvidence('ev-title', {
        title: 'Doğrulama: başlık',
        caseId: 'case-2',
        stepId: 'step-2',
      }),
      reportEvidence('ev-repeat', {
        type: 'log',
        title: 'Yineleme kaydı',
        mediaType: 'text/plain',
        caseId: 'case-2',
        stepId: null,
        export: 'referenced',
      }),
    ],
    sections: {
      ui: {
        caseIds: ['case-1', 'case-2'],
        stepIds: ['step-1', 'step-2'],
        screenshotIds: ['ev-url', 'ev-title'],
      },
      api: null,
      mixed: null,
    },
    traceability: {
      requirements: [
        {
          id: 'D1',
          text: 'tests/fixtures/target-app/README.md',
          testable: true,
          status: 'failed',
          scenarioIds: [],
          caseIds: ['case-1', 'case-2'],
          assertionIds: ['as-url', 'as-title'],
          evidenceIds: ['ev-url', 'ev-title'],
        },
      ],
    },
    failures: [reportFailure()],
    warnings: [
      reportWarning('evidence_sensitive', '1 hassas kanıt dışa aktarıma girmez.'),
      reportWarning('plan_absent', 'Bu koşu için gönderilmiş test planı yok.'),
    ],
    ...over,
  });
}

export const narrativeStatement = (
  text: string,
  citations: NarrativeStatement['citations'],
  droppedCitations = 0,
): NarrativeStatement => ({ text, citations, droppedCitations });

/** `GET | POST /api/test-runs/:id/report/narrative`. By default: never asked for (`none`). */
export function runNarrative(runId = 'run-1', over: Partial<RunNarrative> = {}): RunNarrative {
  return RunNarrative.parse({
    runId,
    status: 'none',
    providerKind: null,
    model: null,
    generatedAt: null,
    summary: [],
    recommendations: [],
    droppedStatements: 0,
    stale: false,
    error: null,
    ...over,
  });
}

/** `GET /api/test-runs/facets` */
export function runFacets(over: Partial<TestRunFacets> = {}): TestRunFacets {
  return TestRunFacets.parse({
    environments: [{ id: 'env-1', name: 'Pazar (yerel)', count: 3 }],
    agents: [
      { id: 'ornek-ui-ajani', name: 'Örnek UI ajanı', count: 2 },
      { id: 'api-ajani', name: 'API ajanı', count: 1 },
    ],
    skills: [
      { name: 'ornek-skill', count: 2 },
      { name: 'api-sozlesme', count: 1 },
    ],
    totalRuns: 3,
    ...over,
  });
}

/** One page of `GET /api/test-runs`, as the server cut it. */
export function runListPage(
  items: TestRun[],
  over: Partial<TestRunListResponse> = {},
): TestRunListResponse {
  return TestRunListResponse.parse({
    items,
    nextCursor: null,
    hasMore: false,
    total: items.length,
    ...over,
  });
}
