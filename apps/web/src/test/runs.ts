import {
  AgentQuestion,
  Assertion,
  ConsoleContent,
  DEFAULT_BROWSER_CONFIG,
  DefectReport,
  Environment,
  Evidence,
  ExecutionEvent,
  FailureVerification,
  HttpExchangeContent,
  LiveFrame,
  NetworkContent,
  RunInstruction,
  RunStep,
  RunSummary,
  TestCase,
  TestRun,
  TestRunDetailResponse,
  type EvidenceType,
  type ExecutionEventInput,
  type RunCounts,
} from '@studio/contracts';

const T0 = Date.parse('2026-12-19T10:00:00.000Z');
/** ISO time `seconds` after the fixtures' epoch. */
export const runAt = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/**
 * Test fixtures only: FAZ 4 entities as the server would return them. Every factory checks its
 * result against the contract schema, so a fixture can never drift from what the server sends.
 * The target address is the controlled test application's port range (8895–8899), never Studio's.
 */

export const TARGET_URL = 'http://127.0.0.1:8895';
export const EVIDENCE_SHA = 'b'.repeat(64);

export function environment(id = 'env-1', over: Partial<Environment> = {}): Environment {
  return Environment.parse({
    id,
    name: 'Pazar (yerel)',
    baseUrl: TARGET_URL,
    extraOrigins: [],
    kind: 'local',
    allowWrites: true,
    createdAt: runAt(0),
    updatedAt: runAt(0),
    ...over,
  });
}

export function runCounts(over: Partial<RunCounts> = {}): RunCounts {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    inconclusive: 0,
    error: 0,
    cancelled: 0,
    open: 0,
    ...over,
  };
}

/** A running agent-driven run with one open test. */
export function testRun(id = 'run-1', over: Partial<TestRun> = {}): TestRun {
  return TestRun.parse({
    id,
    conversationId: 'c1',
    agentRunId: 'agent-run-1',
    title: 'Giriş akışı',
    task: 'Giriş sayfasını test et.',
    mode: 'agent',
    rerunOf: null,
    state: 'running',
    pausePending: false,
    stateReason: null,
    result: null,
    agents: [{ id: 'ornek-ui-ajani', name: 'Örnek UI ajanı', version: '1.0.0' }],
    skills: [{ name: 'ornek-skill', version: '1.0.0', revision: 1, agentId: 'ornek-ui-ajani' }],
    environment: {
      id: 'env-1',
      name: 'Pazar (yerel)',
      baseUrl: TARGET_URL,
      kind: 'local',
      allowWrites: true,
    },
    browser: DEFAULT_BROWSER_CONFIG,
    limits: { maxDurationMs: 1_800_000, maxSteps: 400, maxEvidenceBytes: 200_000_000 },
    counts: runCounts({ total: 1, open: 1 }),
    currentAgentId: 'ornek-ui-ajani',
    currentCaseId: 'case-1',
    currentStep: 'Giriş düğmesine tıkla',
    summary: null,
    hasSensitiveEvidence: false,
    createdAt: runAt(0),
    startedAt: runAt(1),
    finishedAt: null,
    durationMs: null,
    ...over,
  });
}

/** The same run after it ended in order; `result` is what the server derived. */
export function finishedRun(
  id = 'run-1',
  result: NonNullable<TestRun['result']> = 'passed',
  over: Partial<TestRun> = {},
): TestRun {
  return testRun(id, {
    state: 'completed',
    result,
    counts: runCounts({ total: 1, [result]: 1 }),
    currentAgentId: null,
    currentCaseId: null,
    currentStep: null,
    summary: 'Giriş akışı denendi.',
    finishedAt: runAt(60),
    durationMs: 59_000,
    ...over,
  });
}

export function failureVerification(over: Partial<FailureVerification> = {}): FailureVerification {
  return FailureVerification.parse({
    attempts: 3,
    failures: 3,
    reproducibility: 'consistent',
    classification: 'product_defect',
    note: 'Üç yinelemede de aynı başarısızlık.',
    verifiedAt: runAt(50),
    ...over,
  });
}

export function defectReport(over: Partial<DefectReport> = {}): DefectReport {
  return DefectReport.parse({
    title: 'Yanlış parolada hata iletisi görünmüyor',
    description: 'Yanlış parolayla girişte sayfa sessiz kalıyor.',
    preconditions: ['Kayıtlı bir kullanıcı var'],
    steps: ['Giriş sayfasını aç', 'Yanlış parola yaz', 'Giriş düğmesine tıkla'],
    expected: 'Hata iletisi görünür',
    actual: 'Hiçbir ileti görünmedi',
    environment: TARGET_URL,
    reproducibility: 'consistent',
    evidenceIds: ['ev-1'],
    ...over,
  });
}

/** A test that is still running. */
export function testCase(id = 'case-1', over: Partial<TestCase> = {}): TestCase {
  return TestCase.parse({
    id,
    runId: 'run-1',
    index: 0,
    title: 'Geçerli bilgilerle giriş',
    kind: 'ui',
    technique: 'positive',
    requirement: 'Kullanıcı geçerli bilgilerle giriş yapabilmeli.',
    expected: 'Ana sayfa açılır.',
    state: 'running',
    result: null,
    resultReason: null,
    agentId: 'ornek-ui-ajani',
    hasSideEffects: false,
    verification: null,
    defect: null,
    counts: { steps: 2, assertions: 1, passed: 1, failed: 0 },
    startedAt: runAt(2),
    finishedAt: null,
    ...over,
  });
}

export function finishedCase(
  id = 'case-1',
  result: NonNullable<TestCase['result']> = 'passed',
  over: Partial<TestCase> = {},
): TestCase {
  return testCase(id, { state: 'finished', result, finishedAt: runAt(30), ...over });
}

/** A finished browser step with its recorded (replayable) action. */
export function runStep(id = 'step-1', over: Partial<RunStep> = {}): RunStep {
  return RunStep.parse({
    id,
    runId: 'run-1',
    caseId: 'case-1',
    index: 0,
    kind: 'browser',
    tool: 'browser.act',
    title: 'Giriş düğmesine tıkla',
    agentId: 'ornek-ui-ajani',
    action: {
      type: 'browser',
      spec: { action: 'click', target: { locator: { role: 'button', name: 'Giriş yap' } } },
    },
    status: 'succeeded',
    error: null,
    brittle: false,
    startedAt: runAt(3),
    finishedAt: runAt(4),
    durationMs: 840,
    evidenceIds: [],
    ...over,
  });
}

/** A step that sent an HTTP request and checked its status. */
export const httpStep = (id = 'step-http', over: Partial<RunStep> = {}) =>
  runStep(id, {
    kind: 'http',
    tool: 'http.request',
    title: 'Ürün listesini iste',
    action: {
      type: 'http',
      spec: { method: 'GET', url: '/api/urunler' },
      assertions: [{ type: 'status', expected: 200 }],
    },
    evidenceIds: ['ev-http'],
    ...over,
  });

/** A passed deterministic UI assertion with its screenshot. */
export function assertion(id = 'as-1', over: Partial<Assertion> = {}): Assertion {
  return Assertion.parse({
    id,
    runId: 'run-1',
    caseId: 'case-1',
    stepId: 'step-1',
    type: 'ui.text',
    description: 'Karşılama başlığı görünür',
    expected: 'Hoş geldin',
    actual: 'Hoş geldin',
    status: 'passed',
    source: 'deterministic',
    failureReason: null,
    evidenceIds: ['ev-1'],
    createdAt: runAt(5),
    ...over,
  });
}

/** The model's opinion: recorded apart, and never a measured pass. */
export const aiJudgement = (id = 'as-ai', over: Partial<Assertion> = {}) =>
  assertion(id, {
    type: 'judgement',
    description: 'Hata iletisi anlaşılır',
    expected: 'Anlaşılır bir ileti',
    actual: 'İleti kısa ve açık',
    source: 'ai_judgement',
    evidenceIds: [],
    ...over,
  });

const EVIDENCE_FILE: Record<EvidenceType, { mediaType: string; path: string }> = {
  screenshot: { mediaType: 'image/png', path: 'screenshots/0001.png' },
  page_snapshot: { mediaType: 'text/plain', path: 'metadata/snapshot-0001.txt' },
  http_exchange: { mediaType: 'application/json', path: 'network/exchange-0001.json' },
  console: { mediaType: 'application/json', path: 'logs/console.json' },
  network: { mediaType: 'application/json', path: 'network/requests.json' },
  trace: { mediaType: 'application/zip', path: 'traces/trace.zip' },
  download: { mediaType: 'application/octet-stream', path: 'metadata/indirilen.bin' },
  test_definition: { mediaType: 'application/json', path: 'generated-tests/case-1.json' },
  log: { mediaType: 'text/plain', path: 'logs/run.log' },
  summary: { mediaType: 'text/plain', path: 'summary/summary.txt' },
};

export const EVIDENCE_TYPES = Object.keys(EVIDENCE_FILE) as EvidenceType[];

/** Evidence metadata of the given type, with the media type and path that type really has. */
export function evidence(
  id = 'ev-1',
  type: EvidenceType = 'screenshot',
  over: Partial<Evidence> = {},
): Evidence {
  const file = EVIDENCE_FILE[type];
  return Evidence.parse({
    id,
    runId: 'run-1',
    caseId: 'case-1',
    stepId: 'step-1',
    agentId: 'ornek-ui-ajani',
    type,
    title: `Örnek kanıt (${type})`,
    mediaType: file.mediaType,
    sizeBytes: 2048,
    sha256: EVIDENCE_SHA,
    relativePath: `runs/run-1/${file.path}`,
    missing: false,
    sensitive: false,
    metadata: {},
    createdAt: runAt(5),
    ...over,
  });
}

/** Content of an `http_exchange` file: a masked request and its JSON answer. */
export function httpExchangeContent(over: Partial<HttpExchangeContent> = {}): HttpExchangeContent {
  return HttpExchangeContent.parse({
    request: {
      method: 'GET',
      url: `${TARGET_URL}/api/urunler`,
      headers: { accept: 'application/json', authorization: '••••••' },
      body: null,
    },
    response: {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: '{"items":[{"id":1,"ad":"Çay"}]}',
      sizeBytes: 31,
      truncated: false,
    },
    failure: null,
    durationMs: 42,
    startedAt: runAt(6),
    ...over,
  });
}

/** The same exchange when no answer came. */
export const failedHttpExchangeContent = (
  kind: NonNullable<HttpExchangeContent['failure']>['kind'] = 'timeout',
) =>
  httpExchangeContent({
    response: null,
    failure: { kind, message: 'Yanıt gelmedi' },
    durationMs: 60_000,
  });

export function consoleContent(over: Partial<ConsoleContent> = {}): ConsoleContent {
  return ConsoleContent.parse({
    entries: [
      { level: 'error', text: 'Uncaught TypeError: sepet is undefined', at: runAt(4) },
      { level: 'warning', text: 'Deprecated API', at: runAt(5) },
      { level: 'info', text: 'Sayfa yüklendi', at: runAt(6) },
    ],
    ...over,
  });
}

export function networkContent(over: Partial<NetworkContent> = {}): NetworkContent {
  return NetworkContent.parse({
    entries: [
      {
        method: 'GET',
        url: `${TARGET_URL}/api/urunler`,
        status: 200,
        outcome: 'ok',
        resourceType: 'fetch',
        durationMs: 40,
        at: runAt(4),
      },
      {
        method: 'POST',
        url: `${TARGET_URL}/api/sepet`,
        status: 500,
        outcome: 'http_error',
        resourceType: 'xhr',
        durationMs: 12,
        at: runAt(5),
      },
      {
        method: 'GET',
        url: 'https://disarida.example/izleme.js',
        status: null,
        outcome: 'blocked',
        resourceType: 'fetch',
        durationMs: null,
        at: runAt(6),
      },
    ],
    ...over,
  });
}

export function runInstruction(id = 'ins-1', over: Partial<RunInstruction> = {}): RunInstruction {
  return RunInstruction.parse({
    id,
    runId: 'run-1',
    text: 'Mobil görünümü de denetle.',
    status: 'queued',
    createdAt: runAt(10),
    deliveredAt: null,
    ...over,
  });
}

/** Metadata of a live frame (`TestRunDetailResponse.frame`). */
export function liveFrame(sequence = 1, over: Partial<LiveFrame> = {}): LiveFrame {
  return LiveFrame.parse({
    runId: 'run-1',
    sequence,
    capturedAt: runAt(sequence),
    url: `${TARGET_URL}/giris`,
    title: 'Giriş',
    viewport: DEFAULT_BROWSER_CONFIG.viewport,
    sensitive: false,
    ...over,
  });
}

/**
 * The answer of `GET /api/test-runs/:id/frame` (test double): a tiny body with the frame
 * headers. The bytes are not a real picture; tests read the headers and the blob's size.
 */
export function frameResponse(
  sequence = 1,
  options: { capturedAt?: string; sensitive?: boolean; platform?: 'android' | 'ios' } = {},
): Response {
  return new Response(new Blob(['kare'], { type: 'image/jpeg' }), {
    status: 200,
    headers: {
      'content-type': 'image/jpeg',
      'x-frame-sequence': String(sequence),
      'x-frame-captured-at': options.capturedAt ?? runAt(sequence),
      'x-frame-sensitive': options.sensitive === true ? '1' : '0',
      ...(options.platform === undefined ? {} : { 'x-frame-platform': options.platform }),
    },
  });
}

export function testRunDetail(over: Partial<TestRunDetailResponse> = {}): TestRunDetailResponse {
  return TestRunDetailResponse.parse({
    run: testRun(),
    cases: [testCase()],
    questionId: null,
    frame: null,
    ...over,
  });
}

/** A question whose answer is a secret input, asked by a run. */
export function secretQuestion(id = 'q-secret', over: Partial<AgentQuestion> = {}): AgentQuestion {
  return AgentQuestion.parse({
    id,
    conversationId: 'c1',
    messageId: 'm1',
    agentId: 'ornek-ui-ajani',
    questions: [
      {
        id: 'parola',
        text: 'Test hesabının parolası nedir?',
        options: [],
        multiple: false,
        kind: 'secret',
        secretName: 'TEST_PAROLA',
        environment: { baseUrl: TARGET_URL, wantsWrites: false },
      },
    ],
    status: 'open',
    answerMessageId: null,
    testRunId: 'run-1',
    createdAt: runAt(8),
    ...over,
  });
}

/** An environment approval: the stored address is what the user approves, not the text. */
export function environmentQuestion(
  id = 'q-env',
  environmentOver: {
    baseUrl?: string;
    wantsWrites?: boolean;
    fromJiraText?: boolean;
    jiraNote?: string;
  } = {},
  over: Partial<AgentQuestion> = {},
): AgentQuestion {
  return AgentQuestion.parse({
    id,
    conversationId: 'c1',
    messageId: 'm1',
    agentId: 'ornek-ui-ajani',
    questions: [
      {
        id: 'ortam',
        text: 'Bu adresi test edebilir miyim?',
        options: [],
        multiple: false,
        kind: 'environment',
        environment: { baseUrl: 'http://127.0.0.1:8896', wantsWrites: true, ...environmentOver },
      },
    ],
    status: 'open',
    answerMessageId: null,
    testRunId: null,
    createdAt: runAt(8),
    ...over,
  });
}

let eventSequence = 0;
/** A contract-valid event, as the monitor would hand it to an `onEvent` listener. */
export function runEvent(input: ExecutionEventInput): ExecutionEvent {
  eventSequence += 1;
  return ExecutionEvent.parse({
    v: 1,
    id: `run-event-${eventSequence}`,
    timestamp: runAt(eventSequence),
    sequence: eventSequence,
    sessionId: null,
    runId: null,
    agentId: null,
    stepId: null,
    ...input,
  });
}

/**
 * `GET /api/test-runs/:id/summary` as the server derives it, from a run detail and the
 * assertions and evidence a test gives it.
 */
export function runSummary(
  detail: TestRunDetailResponse = testRunDetail(),
  parts: { assertions?: readonly Assertion[]; evidence?: readonly Evidence[] } = {},
  over: Partial<RunSummary> = {},
): RunSummary {
  const { run, cases } = detail;
  const assertions = parts.assertions ?? [];
  const files = parts.evidence ?? [];
  const final = ['completed', 'cancelled', 'failed', 'error'].includes(run.state);
  const count = (status: Assertion['status']) =>
    assertions.filter((item) => item.status === status).length;
  const byType: Record<string, number> = {};
  for (const item of files) byType[item.type] = (byType[item.type] ?? 0) + 1;
  return RunSummary.parse({
    run,
    final,
    counts: run.counts,
    durationMs: final ? 42_000 : null,
    environmentName: 'Pazar (yerel)',
    cases: cases.map((item) => ({
      id: item.id,
      index: item.index,
      title: item.title,
      kind: item.kind,
      technique: item.technique,
      agentId: item.agentId,
      state: item.state,
      result: item.result,
      reason: null,
      classification: null,
      reproducibility: null,
      hasDefect: false,
      hasSideEffects: false,
      counts: item.counts,
      evidenceCount: files.filter((file) => file.caseId === item.id).length,
      durationMs: null,
    })),
    steps: { total: 0, failed: 0 },
    assertions: {
      total: assertions.length,
      passed: count('passed'),
      failed: count('failed'),
      inconclusive: count('inconclusive'),
      error: count('error'),
      aiJudgements: assertions.filter((item) => item.type === 'ai_judgement').length,
    },
    evidence: {
      total: files.length,
      totalBytes: files.reduce((sum, item) => sum + item.sizeBytes, 0),
      missing: files.filter((item) => item.missing).length,
      sensitive: files.filter((item) => item.sensitive).length,
      byType,
    },
    skills: run.skills,
    agents: run.agents.map((agent) => ({
      ...agent,
      cases: cases.filter((item) => item.agentId === agent.id).length,
      steps: 0,
    })),
    ...over,
  });
}
