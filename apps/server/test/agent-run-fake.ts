import { randomUUID } from 'node:crypto';
import type {
  Assertion,
  AssertionStatus,
  Evidence,
  FailureVerification,
  RunInstruction,
  RunStep,
  TestCase,
  TestResult,
  TestRun,
} from '@studio/contracts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import type {
  InputReceipt,
  RunCaller,
  RunTools,
  VaultTarget,
} from '../src/execution/engine-api.ts';
import type {
  ActResult,
  HttpExchange,
  LocatorProblem,
  PageObservation,
} from '../src/execution/ports.ts';

const now = (): string => new Date().toISOString();

type Method = keyof RunTools;

export interface FakeCall {
  method: Method;
  runId: string | null;
  input: unknown;
  caller: RunCaller | null;
}

/**
 * Test-only stand-in for the execution engine's tool face. It keeps just enough state to
 * behave like one (a live run per conversation, an open case, a step counter) and returns
 * whatever the test queued; it executes nothing.
 */
export class FakeRunTools implements RunTools {
  readonly calls: FakeCall[] = [];
  readonly runs = new Map<string, TestRun>();
  readonly cases = new Map<string, TestCase>();
  /** What `resumeAfterInput` received: the only place a secret value may show up. */
  readonly resumed: Array<{
    questionId: string;
    answers: Parameters<RunTools['resumeAfterInput']>[1];
  }> = [];
  readonly waiting: Array<{ runId: string; questionId: string }> = [];
  /** K-369: secret name → where its answer is stored as well. */
  readonly vaultTargets = new Map<string, VaultTarget>();
  readonly ended: Array<{
    agentRunId: string;
    outcome: string;
    reason: string | null;
    cause?: { usageLimit?: { resetsAt: string | null } };
  }> = [];
  /** Registered environments (base URLs). Anything else is `environment_unknown`. */
  readonly environments = new Set<string>(['http://127.0.0.1:8930']);
  allowWrites = false;
  /** Delivered with the next step, then cleared. */
  instructions: string[] = [];
  budget = { stepsLeft: 400, msLeft: 30 * 60_000 };
  /** Thrown by the next call of that method (once). */
  readonly refuse = new Map<Method, ExecutionRefusal | Error>();
  /** Returned by the next `act` instead of a page. */
  problem: LocatorProblem | null = null;
  page: ActResult = {
    url: 'http://127.0.0.1:8930/login',
    title: 'Pazar · Giriş',
    alerts: [],
    wroteData: false,
    dialog: null,
    download: null,
    brittle: false,
  };
  observation: PageObservation = {
    url: 'http://127.0.0.1:8930/login',
    title: 'Pazar · Giriş',
    snapshot: '- heading "Giriş" [level=1]\n- textbox "E-posta"\n- button "Giriş yap"',
    truncated: false,
    alerts: [],
    forms: [],
    console: [],
    network: [],
    pageCount: 1,
  };
  /** Status of the next assertions (UI, compare; per API assertion in order). */
  assertionStatus: AssertionStatus[] = ['passed'];
  exchange: HttpExchange = {
    request: { method: 'GET', url: 'http://127.0.0.1:8930/api/listings', headers: {}, body: null },
    response: {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      body: '{"items":[{"id":1,"title":"Bisiklet"}]}',
      json: { items: [{ id: 1, title: 'Bisiklet' }] },
      sizeBytes: 40,
      truncated: false,
    },
    failure: null,
    durationMs: 12,
    startedAt: now(),
    extracted: {},
    wroteData: false,
    browserSession: null,
  };
  /** Result the next `endCase` derives (the "server" decides, never the input). */
  derive: (testCase: TestCase, outcome: string | undefined) => TestResult = (testCase, outcome) =>
    testCase.counts.failed > 0
      ? 'failed'
      : outcome !== undefined
        ? (outcome as TestResult)
        : testCase.counts.passed > 0
          ? 'passed'
          : 'inconclusive';
  verification: Pick<FailureVerification, 'classification' | 'reproducibility' | 'failures'> = {
    classification: 'product_defect',
    reproducibility: 'consistent',
    failures: 3,
  };
  #steps = 0;

  #note(method: Method, runId: string | null, input: unknown, caller: RunCaller | null): void {
    this.calls.push({ method, runId, input, caller });
    const refusal = this.refuse.get(method);
    if (refusal) {
      this.refuse.delete(method);
      throw refusal;
    }
  }

  called(method: Method): FakeCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  #run(runId: string): TestRun {
    const run = this.runs.get(runId);
    if (!run || run.finishedAt !== null)
      throw new ExecutionRefusal('run_not_active', 'Koşu canlı değil');
    return run;
  }

  #openCase(run: TestRun): TestCase {
    const testCase = run.currentCaseId === null ? undefined : this.cases.get(run.currentCaseId);
    if (!testCase) throw new ExecutionRefusal('no_open_case', 'Açık test yok');
    return testCase;
  }

  #step(run: TestRun, tool: string, kind: RunStep['kind'], caller: RunCaller): RunStep {
    this.#steps += 1;
    this.budget = { ...this.budget, stepsLeft: this.budget.stepsLeft - 1 };
    const testCase = run.currentCaseId === null ? undefined : this.cases.get(run.currentCaseId);
    if (testCase) testCase.counts.steps += 1;
    return {
      id: `step-${this.#steps}`,
      runId: run.id,
      caseId: run.currentCaseId,
      index: this.#steps - 1,
      kind,
      tool,
      title: tool,
      agentId: caller.agentId,
      action: null,
      status: 'succeeded',
      error: null,
      brittle: false,
      startedAt: now(),
      finishedAt: now(),
      durationMs: 1,
      evidenceIds: [],
    };
  }

  #envelope(): { instructions: RunInstruction[]; budget: { stepsLeft: number; msLeft: number } } {
    const instructions = this.instructions.map((text, index) => ({
      id: `ins-${index + 1}`,
      runId: 'run',
      text,
      status: 'delivered' as const,
      createdAt: now(),
      deliveredAt: now(),
    }));
    this.instructions = [];
    return { instructions, budget: { ...this.budget } };
  }

  #assertions(
    run: TestRun,
    step: RunStep,
    items: Array<{ type: string; description: string }>,
    source: Assertion['source'] = 'deterministic',
  ): Assertion[] {
    const testCase = this.#openCase(run);
    return items.map((item, index) => {
      const status = this.assertionStatus[index] ?? this.assertionStatus.at(-1) ?? 'passed';
      testCase.counts.assertions += 1;
      if (source === 'deterministic' && status === 'passed') testCase.counts.passed += 1;
      if (source === 'deterministic' && status === 'failed') testCase.counts.failed += 1;
      return {
        id: `as-${step.id}-${index}`,
        runId: run.id,
        caseId: testCase.id,
        stepId: step.id,
        type: item.type,
        description: item.description,
        expected: 'beklenen-değer',
        actual: status === 'passed' ? 'beklenen-değer' : 'gerçek-değer',
        status,
        source,
        failureReason:
          status === 'failed' ? 'Değerler eşleşmedi' : status === 'error' ? 'Ölçülemedi' : null,
        evidenceIds: source === 'deterministic' ? [`ev-${step.id}`] : [],
        createdAt: now(),
      };
    });
  }

  #evidence(run: TestRun, step: RunStep, type: Evidence['type'], title: string): Evidence {
    return {
      id: `ev-${step.id}`,
      runId: run.id,
      caseId: step.caseId,
      stepId: step.id,
      agentId: step.agentId,
      type,
      title,
      mediaType: type === 'screenshot' ? 'image/png' : 'application/json',
      sizeBytes: 2048,
      sha256: 'a'.repeat(64),
      relativePath: `runs/${run.id}/x`,
      missing: false,
      sensitive: false,
      metadata: {},
      createdAt: now(),
    };
  }

  #counts(run: TestRun): void {
    const cases = [...this.cases.values()].filter((testCase) => testCase.runId === run.id);
    const count = (result: TestResult): number => cases.filter((c) => c.result === result).length;
    run.counts = {
      total: cases.length,
      passed: count('passed'),
      failed: count('failed'),
      blocked: count('blocked'),
      skipped: count('skipped'),
      inconclusive: count('inconclusive'),
      error: count('error'),
      cancelled: count('cancelled'),
      open: cases.filter((c) => c.result === null).length,
    };
  }

  active(conversationId: string): TestRun | null {
    for (const run of this.runs.values())
      if (run.conversationId === conversationId && run.finishedAt === null && !run.graphTaskId)
        return run;
    return null;
  }

  activeFor(lookup: Parameters<RunTools['activeFor']>[0]): TestRun | null {
    const graph = lookup.graph ?? null;
    if (graph === null)
      return lookup.conversationId !== null ? this.active(lookup.conversationId) : null;
    for (const run of this.runs.values())
      if (
        run.finishedAt === null &&
        run.graphId === graph.graphId &&
        run.graphTaskId === graph.graphTaskId
      )
        return run;
    return null;
  }

  async start(
    input: Parameters<RunTools['start']>[0],
    caller: RunCaller,
  ): Promise<{ run: TestRun }> {
    this.#note('start', null, input, caller);
    const baseUrl = input.baseUrl.replace(/\/+$/, '');
    if (!this.environments.has(baseUrl))
      throw new ExecutionRefusal('environment_unknown', `${baseUrl} kayıtlı bir ortam değil`, {
        baseUrl,
      });
    const graph = caller.graph ?? null;
    if (
      graph !== null
        ? this.activeFor({ conversationId: caller.conversationId, graph })
        : caller.conversationId !== null && this.active(caller.conversationId)
    )
      throw new ExecutionRefusal('run_exists', 'Bu konuşmada canlı koşu var');
    const run: TestRun = {
      id: randomUUID(),
      conversationId: caller.conversationId,
      agentRunId: caller.agentRunId,
      title: input.title,
      task: input.task,
      mode: 'agent',
      rerunOf: null,
      state: 'running',
      pausePending: false,
      stateReason: null,
      result: null,
      agents: [input.agent],
      skills: input.skills.map((skill) => ({
        ...skill,
        agentId: skill.agentId !== undefined ? skill.agentId : input.agent.id,
      })),
      environment: {
        id: 'env-1',
        name: 'Pazar (yerel)',
        baseUrl,
        kind: 'local',
        allowWrites: this.allowWrites,
      },
      browser: {
        engine: 'chromium',
        headless: true,
        viewport: input.viewport ?? { width: 1280, height: 800 },
        mobile: input.mobile ?? false,
        trace: true,
      },
      limits: { maxDurationMs: 30 * 60_000, maxSteps: 400, maxEvidenceBytes: 200_000_000 },
      counts: {
        total: 0,
        passed: 0,
        failed: 0,
        blocked: 0,
        skipped: 0,
        inconclusive: 0,
        error: 0,
        cancelled: 0,
        open: 0,
      },
      currentAgentId: input.agent.id,
      currentCaseId: null,
      currentStep: null,
      summary: null,
      hasSensitiveEvidence: false,
      ...(graph !== null
        ? { graphId: graph.graphId, graphTaskId: graph.graphTaskId, dataScope: graph.dataScope }
        : {}),
      createdAt: now(),
      startedAt: now(),
      finishedAt: null,
      durationMs: null,
    } as TestRun;
    this.runs.set(run.id, run);
    return { run };
  }

  async beginCase(
    runId: string,
    input: Parameters<RunTools['beginCase']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['beginCase']> {
    this.#note('beginCase', runId, input, caller);
    const run = this.#run(runId);
    const testCase: TestCase = {
      id: `case-${this.cases.size + 1}`,
      runId,
      index: [...this.cases.values()].filter((c) => c.runId === runId).length,
      ...input,
      state: 'running',
      result: null,
      resultReason: null,
      agentId: caller.agentId,
      hasSideEffects: false,
      verification: null,
      defect: null,
      counts: { steps: 0, assertions: 0, passed: 0, failed: 0 },
      startedAt: now(),
      finishedAt: null,
    };
    this.cases.set(testCase.id, testCase);
    run.currentCaseId = testCase.id;
    this.#counts(run);
    return { testCase, ...this.#envelope() };
  }

  async endCase(
    runId: string,
    input: Parameters<RunTools['endCase']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['endCase']> {
    this.#note('endCase', runId, input, caller);
    const run = this.#run(runId);
    const testCase = this.#openCase(run);
    testCase.state = 'finished';
    testCase.result = this.derive(testCase, input.outcome);
    testCase.resultReason =
      testCase.result === input.outcome
        ? (input.reason ?? null)
        : testCase.result === 'failed'
          ? 'En az bir deterministik doğrulama kaldı'
          : null;
    testCase.finishedAt = now();
    run.currentCaseId = null;
    this.#counts(run);
    return { testCase, ...this.#envelope() };
  }

  async retractCase(
    runId: string,
    caseId: string,
    reason: string,
    caller: RunCaller,
  ): ReturnType<RunTools['retractCase']> {
    this.#note('retractCase', runId, { caseId, reason }, caller);
    const run = this.#run(runId);
    const testCase = this.cases.get(caseId);
    if (!testCase || testCase.runId !== runId || testCase.result !== 'failed')
      throw new ExecutionRefusal(
        'invalid_state',
        'Yalnız bitmiş ve sonucu "failed" olan test geri çekilir',
      );
    testCase.result = 'inconclusive';
    testCase.resultReason = `Geri çekildi: ${reason}`;
    testCase.verification = {
      attempts: 0,
      failures: 0,
      reproducibility: 'not_verified',
      note: '',
      verifiedAt: now(),
      ...testCase.verification,
      classification: 'test_error',
    };
    testCase.defect = null;
    this.#counts(run);
    return { testCase, run };
  }

  async finish(
    runId: string,
    input: { summary: string },
    caller: RunCaller,
  ): ReturnType<RunTools['finish']> {
    this.#note('finish', runId, input, caller);
    const run = this.#run(runId);
    const cases = [...this.cases.values()].filter((testCase) => testCase.runId === runId);
    for (const testCase of cases)
      if (testCase.result === null) {
        testCase.result = 'inconclusive';
        testCase.state = 'finished';
      }
    this.#counts(run);
    run.state = 'completed';
    run.summary = input.summary;
    run.finishedAt = now();
    run.durationMs = 65_000;
    run.result =
      run.counts.failed > 0
        ? 'failed'
        : run.counts.total > 0 && run.counts.passed === run.counts.total
          ? 'passed'
          : 'inconclusive';
    return { run, cases };
  }

  async open(runId: string, url: string, caller: RunCaller): ReturnType<RunTools['open']> {
    this.#note('open', runId, url, caller);
    const run = this.#run(runId);
    return {
      step: this.#step(run, 'browser.open', 'browser', caller),
      ...this.#envelope(),
      page: this.page,
    };
  }

  async observe(
    runId: string,
    input: Parameters<RunTools['observe']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['observe']> {
    this.#note('observe', runId, input, caller);
    const run = this.#run(runId);
    return {
      step: this.#step(run, 'browser.observe', 'observation', caller),
      ...this.#envelope(),
      page: this.observation,
    };
  }

  async act(
    runId: string,
    action: Parameters<RunTools['act']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['act']> {
    this.#note('act', runId, action, caller);
    const run = this.#run(runId);
    const step = this.#step(run, 'browser.act', 'browser', caller);
    if (this.problem !== null) {
      const problem = this.problem;
      this.problem = null;
      return { step: { ...step, status: 'failed' }, ...this.#envelope(), page: null, problem };
    }
    return { step, ...this.#envelope(), page: this.page, problem: null };
  }

  async assertUi(
    runId: string,
    input: Parameters<RunTools['assertUi']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['assertUi']> {
    this.#note('assertUi', runId, input, caller);
    const run = this.#run(runId);
    const step = this.#step(run, 'browser.assert', 'assertion', caller);
    const assertions = this.#assertions(run, step, [
      { type: `ui.${input.spec.type}`, description: input.description },
    ]);
    return { step, ...this.#envelope(), assertions };
  }

  async screenshot(
    runId: string,
    input: Parameters<RunTools['screenshot']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['screenshot']> {
    this.#note('screenshot', runId, input, caller);
    const run = this.#run(runId);
    const step = this.#step(run, 'browser.screenshot', 'evidence', caller);
    return {
      step,
      ...this.#envelope(),
      evidence: this.#evidence(run, step, 'screenshot', input.title),
    };
  }

  async closeBrowser(runId: string, caller: RunCaller): ReturnType<RunTools['closeBrowser']> {
    this.#note('closeBrowser', runId, null, caller);
    const run = this.#run(runId);
    return { step: this.#step(run, 'browser.close', 'control', caller), ...this.#envelope() };
  }

  async request(
    runId: string,
    input: Parameters<RunTools['request']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['request']> {
    this.#note('request', runId, input, caller);
    const run = this.#run(runId);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(input.spec.method) && !run.environment.allowWrites)
      throw new ExecutionRefusal('writes_not_allowed', 'Bu ortam yalnız okumaya izinli');
    const step = this.#step(run, 'http.request', 'http', caller);
    const assertions =
      input.assertions.length > 0
        ? this.#assertions(
            run,
            step,
            input.assertions.map((spec) => ({
              type: `api.${spec.type}`,
              description: `${input.description} · ${spec.type}`,
            })),
          )
        : [];
    return {
      step,
      ...this.#envelope(),
      assertions,
      exchange: this.exchange,
      evidence: this.#evidence(run, step, 'http_exchange', input.description),
    };
  }

  async loadOpenApi(
    runId: string,
    source: Parameters<RunTools['loadOpenApi']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['loadOpenApi']> {
    this.#note('loadOpenApi', runId, source, caller);
    const run = this.#run(runId);
    return {
      step: this.#step(run, 'http.openapi', 'control', caller),
      ...this.#envelope(),
      title: 'Pazar API',
      version: '1.0.0',
      operations: [
        {
          method: 'GET',
          path: '/api/listings',
          operationId: 'listListings',
          summary: 'İlanları listeler',
          requiresAuth: false,
          responses: ['200'],
        },
        {
          method: 'POST',
          path: '/api/listings',
          operationId: null,
          summary: null,
          requiresAuth: true,
          responses: ['201', '400', '401'],
        },
      ],
    };
  }

  async compare(
    runId: string,
    input: Parameters<RunTools['compare']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['compare']> {
    this.#note('compare', runId, input, caller);
    const run = this.#run(runId);
    const step = this.#step(run, 'test.compare', 'assertion', caller);
    const assertions = this.#assertions(run, step, [
      { type: `compare.${input.match ?? 'equals'}`, description: input.description },
    ]);
    return { step, ...this.#envelope(), assertions };
  }

  async verify(
    runId: string,
    input: Parameters<RunTools['verify']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['verify']> {
    this.#note('verify', runId, input, caller);
    const run = this.#run(runId);
    const testCase = this.cases.get(input.caseId);
    if (!testCase) throw new ExecutionRefusal('invalid_state', 'Böyle bir test yok');
    if (testCase.result !== 'failed')
      throw new ExecutionRefusal('invalid_state', 'Yalnız başarısız test doğrulanır');
    const verification: FailureVerification = {
      attempts: input.attempts,
      failures: Math.min(this.verification.failures, input.attempts),
      reproducibility: this.verification.reproducibility,
      classification: this.verification.classification,
      note: 'Kayıtlı adımlar yeniden yürütüldü',
      verifiedAt: now(),
    };
    testCase.verification = verification;
    if (verification.classification === 'flaky') testCase.result = 'inconclusive';
    if (verification.classification === 'technical') testCase.result = 'error';
    this.#counts(run);
    return {
      step: this.#step(run, 'test.verify', 'verification', caller),
      ...this.#envelope(),
      testCase,
      verification,
    };
  }

  async reportDefect(
    runId: string,
    caseId: string,
    defect: Parameters<RunTools['reportDefect']>[2],
    caller: RunCaller,
  ): ReturnType<RunTools['reportDefect']> {
    this.#note('reportDefect', runId, { caseId, defect }, caller);
    this.#run(runId);
    const testCase = this.cases.get(caseId);
    if (testCase?.verification?.classification !== 'product_defect')
      throw new ExecutionRefusal(
        'invalid_state',
        'Hata kaydı yalnız product_defect sınıfındaki test için alınır',
      );
    testCase.defect = {
      ...defect,
      environment: 'Pazar (yerel) · http://127.0.0.1:8930',
      reproducibility: testCase.verification.reproducibility,
      evidenceIds: ['ev-1', 'ev-2'],
    };
    return { testCase };
  }

  async judgement(
    runId: string,
    input: Parameters<RunTools['judgement']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['judgement']> {
    this.#note('judgement', runId, input, caller);
    const run = this.#run(runId);
    const step = this.#step(run, 'test.judgement', 'assertion', caller);
    const saved = this.assertionStatus;
    this.assertionStatus = ['inconclusive'];
    const assertions = this.#assertions(
      run,
      step,
      [{ type: 'judgement', description: input.description }],
      'ai_judgement',
    );
    this.assertionStatus = saved;
    return { step, ...this.#envelope(), assertions };
  }

  waitForInput(runId: string, questionId: string): void {
    this.#note('waitForInput', runId, questionId, null);
    this.waiting.push({ runId, questionId });
    const run = this.runs.get(runId);
    if (run) run.state = 'waiting_for_input';
  }

  /** Addresses `checkEnvironment` refuses as `environment_forbidden`. */
  readonly forbidden = new Set<string>();

  async checkEnvironment(baseUrl: string): Promise<void> {
    this.calls.push({ method: 'checkEnvironment', runId: null, input: baseUrl, caller: null });
    if (this.forbidden.has(baseUrl.replace(/\/+$/, '')))
      throw new ExecutionRefusal(
        'environment_forbidden',
        "Bu adres Studio'nun kendisine ait; test ortamı olamaz.",
      );
  }

  resumeAfterInput(
    questionId: string,
    answers: Parameters<RunTools['resumeAfterInput']>[1],
  ): Promise<InputReceipt> {
    this.calls.push({ method: 'resumeAfterInput', runId: null, input: questionId, caller: null });
    this.resumed.push({ questionId, answers });
    const approvals: InputReceipt['approvals'] = [];
    for (const answer of answers)
      if (answer.kind === 'environment' && answer.value !== 'deny' && answer.baseUrl) {
        this.environments.add(answer.baseUrl.replace(/\/+$/, ''));
        this.allowWrites = answer.value === 'allow';
        approvals.push({ id: answer.id, baseUrl: answer.baseUrl, allowWrites: this.allowWrites });
      }
    const waiting = this.waiting.find((entry) => entry.questionId === questionId);
    const run = waiting ? this.runs.get(waiting.runId) : undefined;
    if (run && run.state === 'waiting_for_input') run.state = 'running';
    const saved: NonNullable<InputReceipt['saved']> = [];
    for (const answer of answers) {
      const target = answer.secretName ? this.vaultTargets.get(answer.secretName) : undefined;
      if (answer.saveTo !== undefined && target)
        saved.push({
          id: answer.id,
          environmentId: target.environmentId,
          environmentName: target.environmentName,
          entry: target.entry,
          overwrote: target.overwrites,
        });
    }
    return Promise.resolve({ approvals, rollback: () => {}, saved });
  }

  vaultTarget(_asker: unknown, secretName: string): Promise<VaultTarget | null> {
    return Promise.resolve(this.vaultTargets.get(secretName) ?? null);
  }

  async agentRunEnded(
    agentRunId: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    reason: string | null,
    cause?: { usageLimit?: { resetsAt: string | null } },
  ): Promise<void> {
    this.ended.push({ agentRunId, outcome, reason, ...(cause !== undefined ? { cause } : {}) });
  }
}
