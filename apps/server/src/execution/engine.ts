/**
 * The execution engine: run state machine, step/assertion/evidence recording and the tools the
 * agents call (`RunTools`). Rules: `docs/EXECUTION.md`. Results are derived in `verdict.ts`;
 * nothing here lets a model write `passed` or `failed`.
 */
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_BROWSER_CONFIG,
  HttpExchangeContent,
  isRunTerminal,
  mergeRunSourceNotes,
  mergeRunSources,
  sameProxy,
  REVIEW_MAX_REVERIFY_CASES,
  REVIEW_MAX_ROUNDS,
  RUN_DEVICE_NAME_MAX,
  RUN_DEVICE_OS_MAX,
  RUN_SOURCE_NOTES_MAX,
  RUN_SOURCES_MAX,
  RunDevice,
  TestPlatform,
} from '@studio/contracts';
import type {
  AgentRunVerdict,
  AgentRunVerdictValue,
  AppVersion,
  Assertion,
  AssertionStatus,
  BrowserAction,
  BrowserConfig,
  Environment,
  Evidence,
  EvidenceType,
  ExecutionEventInput,
  FailureVerification,
  Json,
  LiveFrame,
  RecordedAction,
  Reproducibility,
  RerunRequest,
  RunDataScope,
  RunInstruction,
  RunAppBuild,
  RunSource,
  RunSourceNote,
  RunKnowledge,
  RunLimits,
  RunState,
  RunQueueState,
  RunStep,
  Target,
  TestCase,
  TestResult,
  TestRun,
} from '@studio/contracts';
import {
  AppError,
  ConflictError,
  NotFoundError,
  RoleForbiddenError,
  ValidationError,
} from '../errors.ts';
import { currentActor } from '../identity/actor.ts';
import type { Roles } from '../identity/roles.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import type { CapacityGate } from '../capacity.ts';
import { vaultNameFor } from '../agents/vault-first.ts';
import { ensurePrivateDir } from '../paths.ts';
import { redactKeepLines } from '../providers/redact.ts';
import { ENVIRONMENT_ADMIN_ONLY, ExecutionRefusal } from './engine-api.ts';
import { browserNamedIn, judgeMeasurement, measureToolOf, pickMeasurement } from './measured.ts';
import type { MeasureBrowser, MeasureExpect, MeasureSource, MeasureTool } from './measured.ts';
import type {
  AgentStepInput,
  AssertionEnvelope,
  CaseInput,
  CaseReportInput,
  InputReceipt,
  VaultTarget,
  ParallelLimits,
  ReverifyOutcome,
  ReverifyRefusedCode,
  ReverifyRequest,
  RunCaller,
  RunGraphBinding,
  RunLookup,
  RunTools,
  StepEnvelope,
} from './engine-api.ts';
import { DataScopeLocks, DataScopeWaitAborted, graphTaskHolder } from './data-scope.ts';
import { environmentsNamedIn, namesSomeHost } from './environment-names.ts';
import type { EnvironmentService, ReachabilityProbe } from './environments.ts';
import { EvidenceLimitError } from './evidence-store.ts';
import type { EvidenceStore, NewEvidence } from './evidence-store.ts';
import {
  environmentOrigins,
  httpOriginOf,
  isWriteMethod,
  narrowablePolicy,
  resolveAgainst,
} from './policy.ts';
import type { NarrowablePolicy } from './policy.ts';
import { LocatorError } from './ports.ts';
import { isSensitivePath, maskRecordedAction, maskRecordedUrl } from './recording.ts';
import type {
  ActResult,
  ApiAssertionOutcome,
  BrowserEngine,
  BrowserSession,
  CallOptions,
  HttpEngine,
  HttpExchange,
  HttpSession,
  LiveFrameData,
  RawEvidence,
} from './ports.ts';
import {
  assertionKey,
  createSessionDriver,
  evaluateCompare,
  looseSegments,
  looseSetupProblemText,
  looseSideEffects,
  planReplay,
  readPath,
  NO_OPENAPI_LOAD,
  openApiLoadProblem,
  openApiLoadText,
  replayBlocker,
  replayCase,
  setupProblemText,
  usesEarlierVariable,
  ReplayTechnicalError,
  openApiSource,
  usesEarlierOpenApi,
} from './replay.ts';
import type { LooseSegment, ReplayDriver, ReplayOutcome } from './replay.ts';
import {
  MASKED_VALUE,
  secretRefs,
  SecretVault,
  varRefs,
  vaultSessionBearer,
  vaultSessionCookies,
} from './secrets.ts';
import { isSensitiveHeader } from './http/mask.ts';
import {
  isExpectationPlaceholder,
  normalizeReportFields,
  parseAppVersion,
} from './report-fields.ts';
import { unreachableReason } from './environment-reason.ts';
import { usageLimitReason } from './usage-limit-reason.ts';
import type { CaseReportFields } from './report-fields.ts';
import { encodeRunSources, reportFieldColumns } from './store.ts';
import type { CompareRecord, ReplayableStep, RunStore, StepReplay } from './store.ts';
import { browserPlatform, devicePlatform, DrivenSurfaces } from './surfaces.ts';
import {
  applyVerification,
  classifyAttempts,
  deriveCaseResult,
  deriveRunResult,
  deriveUnfinishedCase,
} from './verdict.ts';
import type { AttemptOutcome, CaseFacts, Derived } from './verdict.ts';

/** K-330: how long an ended agent run's masker is kept for its report files. */
const RETIRED_MASK_MS = 10 * 60 * 1000;
export const DEFAULT_RUN_LIMITS: RunLimits = {
  maxDurationMs: 30 * 60 * 1000,
  maxSteps: 400,
  maxEvidenceBytes: 200 * 1024 * 1024,
};
const FRAMES_KEPT = 8;
const RESTART_REASON = 'Sunucu yeniden başladı; tarayıcı oturumu sürdürülemez.';

function adminMustRegister(origin: string): ExecutionRefusal {
  return new ExecutionRefusal(
    ENVIRONMENT_ADMIN_ONLY,
    `${origin} kayıtlı bir test ortamı değil. Bu kurulumda ortamı yalnız yönetici ekler: koşu açılmadı. Kişiye, bir yöneticiden bu adresi Ortamlar ekranına eklemesini istemesini söyle.`,
    { baseUrl: origin },
  );
}

export interface ExecutionEngineOptions {
  store: RunStore;
  evidence: EvidenceStore;
  environments: EnvironmentService;
  bus: EventBus;
  logger: Logger;
  browser: BrowserEngine;
  http: HttpEngine;
  dataDir: string;
  probe: ReachabilityProbe;
  /** Stops the agent run that drives a run the user stopped. */
  cancelAgentRun(agentRunId: string): Promise<void> | void;
  /** A run reached a terminal state (by any path, startup recovery included). */
  onRunEnded?(runId: string): void;
  /**
   * C-03 (K-131): stops the time limits of the agent chain whose root run is `agentRunId` until
   * the returned function is called. Held while the run is paused or waits for input.
   */
  holdAgentClock?(agentRunId: string): () => void;
  maxConcurrentRuns: number;
  /** K-419: the container's memory; a start that does not fit waits in the slot queue. */
  capacity?: CapacityGate | undefined;
  /** FAZ 8 (K-259): live runs per conversation; default 1 (K-058). Clamped to `maxConcurrentRuns`. */
  maxLiveRunsPerConversation?: number;
  /** FAZ 8 (K-259): live runs per task graph; default `maxConcurrentRuns`. */
  maxConcurrentExecutors?: number;
  /**
   * F-03 (K-141): longest uninterrupted stay in `paused` / `waiting_for_input`; then the run is
   * cancelled. Default `DEFAULT_RUN_HOLD_LIMIT_MS`.
   */
  holdLimitMs?: number;
  limits: RunLimits;
  /**
   * K-320: the environments' own vaults. A run starts with its environment's secrets in its
   * in-memory vault (an answered or parked secret of the same name replaces it).
   */
  environmentSecrets?: {
    values(environmentId: string): Promise<Map<string, string>>;
    /** #508: names already read in this process (synchronous, for the executor's prompt). */
    knownNames?(environmentId: string): string[];
    /** K-369: an answered secret is stored (and, when the answer is taken back, restored). */
    names?(environmentId: string): Promise<string[]>;
    set?(environmentId: string, name: string, value: string): Promise<void>;
    delete?(environmentId: string, name: string): Promise<boolean>;
  };
  /**
   * K-330 (`STUDIO_GUARDS`): read on every decision; absent = `on`. `off`: the environment's
   * origin allow-list and write switch are not enforced (production stays read-only), the
   * agent's own verdict is the result (`verdictSource: 'agent'`).
   */
  guards?: (() => 'off' | 'on') | undefined;
  /**
   * K-429: the installation's roles; absent = none. A Test mühendisi's work registers no
   * environment and opens no write permission, and its run starts only against an address an
   * administrator registered (in both guard modes: `start` is the one way a run opens).
   */
  roles?: Pick<Roles, 'limits' | 'limitsWork' | 'record'> | undefined;
  /** K-359: the knowledge settings in force for a conversation; written on its runs' records. */
  knowledgeOf?(conversationId: string): RunKnowledge | null;
  /** The mobile builds an agent run has installed so far; written on the test run it starts. */
  appBuildsOf?(agentRunId: string): RunAppBuild[];
  /** K-441: the sources read for the caller before its test run existed (`SourcesService`). */
  sourcesOf?(caller: { agentRunId: string | null; conversationId: string | null }): {
    sources: RunSource[];
    notes: RunSourceNote[];
  };
  /** K-385: the version of an app installed on a device; null when it cannot be read. */
  appVersion?(target: { device: string; app: string }): Promise<string | null>;
}

/** `TestRun.appBuilds` holds at most this many. */
const APP_BUILDS_MAX = 20;

export const DEFAULT_RUN_HOLD_LIMIT_MS = 120 * 60 * 1000;
/** A-02: how long shutdown waits for runs to close before it kills the browser under them. */
export const SHUTDOWN_RUNS_TIMEOUT_MS = 8000;
/** After the browser was killed: what the run closes still get to write their final state. */
export const SHUTDOWN_FORCED_CLOSE_MS = 1500;

/** True when `promise` settled within `ms`, false when the time ran out first. */
async function raceTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, ms));
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A secret answered before its run exists waits this long for the run, then is forgotten. */
export const PARKED_SECRET_TTL_MS = 10 * 60 * 1000;
/** How long a closed run's vault waits for dropped step bodies before it is cleared anyway. */
const VAULT_DRAIN_MS = 10_000;

/**
 * FAZ 8 (#381, K-300): how long a graph's secrets outlive a graph whose scheduler never said it
 * was over (the scheduler forgets them when the graph closes; this is only the backstop).
 */
export const GRAPH_SECRET_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * FAZ 8 (#381, K-300): the secrets of one task graph, for every task run of it. Memory only,
 * like a run's vault; an entry with an origin goes only to runs against that origin.
 */
interface GraphSecrets {
  entries: { origin: string | null; values: Map<string, string> }[];
  timer: NodeJS.Timeout;
}

/** Secrets answered while the conversation has no live run. Memory only. */
interface ParkedSecrets {
  /** The environment the question was about; null when the question named none. */
  origin: string | null;
  expiresAt: number;
  values: Map<string, string>;
  timer: NodeJS.Timeout;
}

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

interface LiveRun {
  /** K-391: the run cannot go on (the sentence for the person); it closes as blocked. */
  blockedWhy?: string;
  readonly id: string;
  readonly mode: TestRun['mode'];
  readonly conversationId: string | null;
  /** FAZ 8: the graph task the run belongs to; null for a conversation-level run. */
  readonly graph: { graphId: string; graphTaskId: string } | null;
  /** FAZ 8: the run's data scope (K-258); null outside a graph task. */
  readonly scope: RunDataScope | null;
  /** Holder name of the data-scope lock this run took (`write` scopes only); null: none. */
  readonly scopeHolder: string | null;
  /** The agent run driving it; null once that run ended while the run waits for the user. */
  agentRunId: string | null;
  /**
   * The agent run whose `run.start` opened it (memory only). In skill mode a delegated expert
   * opens the run itself while the run still belongs to the top-level agent run: it may close
   * what it opened.
   */
  openerRunId?: string | null;
  /** K-330b: the skill's own verdict (`sonuc.json`), used when the run closes without one. */
  skillVerdict?: AgentRunVerdict | null;
  currentAgentId: string | null;
  readonly environment: Environment;
  /** Computed at start; only ever narrowed while the run lives (C-06, K-142). */
  readonly policy: NarrowablePolicy;
  readonly config: BrowserConfig;
  readonly limits: RunLimits;
  readonly vault: SecretVault;
  readonly abort: AbortController;
  readonly workDir: string;
  state: RunState;
  browser: BrowserSession | null;
  /**
   * Added to the browser session's own frame numbers: a session counts from 1, the run's
   * published sequence keeps growing over a closed and reopened browser.
   */
  frameOffset: number;
  /** The highest frame sequence of the run so far (offset included). */
  frameHigh: number;
  http: HttpSession | null;
  /** Sessions opened for verification replays; closed with the run. */
  readonly extraSessions: Set<BrowserSession>;
  chain: Promise<unknown>;
  inFlight: boolean;
  pauseRequested: boolean;
  paused: boolean;
  resume: Deferred | null;
  /** State to return to after `paused` / `waiting_for_input`. */
  resumeTo: RunState;
  waiting: string | null;
  caseId: string | null;
  /**
   * K-340: the open case's last Playwright MCP measurements (`browser_evaluate`,
   * `browser_network_requests`), as recorded from the provider's stream: the newest of each
   * tool, by its name, so that the two browsers' measurements stay apart (K-434). Cleared with
   * the case.
   */
  readonly measurements: Map<string, Measurement>;
  /** K-385: the browsers and devices driven so far, by the run and by its open case. */
  readonly surfaces: DrivenSurfaces;
  /** K-385: the page's current width: the run's setting until a `viewport` action changes it. */
  viewWidth: number;
  /** K-385: apps whose version was already read (`device app`), once per run. */
  readonly appsRead: Set<string>;
  /**
   * Recorded actions as they were given, for steps whose stored record had a literal credential
   * masked. Memory only: `test.verify` can replay them while the run lives, nothing later can.
   */
  readonly rawActions: Map<string, RecordedAction>;
  /** Unmasked JSON responses by step id, for `test.compare`. Memory only. */
  readonly responses: Map<string, Json | undefined>;
  /**
   * Browser session state (cookies, localStorage) at the start of each case, so a verification
   * replay starts where the case started (a login from an earlier case). Memory only.
   */
  readonly caseStates: Map<string, unknown>;
  /**
   * The HTTP session's variables (`{{var:…}}`, unmasked) at the start of each case, so a
   * verification replay knows what earlier cases extracted. Memory only, same lifetime.
   */
  readonly caseVariables: Map<string, unknown>;
  /** Step bodies still running; a body dropped by the end of the run is in here until it settles. */
  readonly bodies: Set<Promise<unknown>>;
  lastUrl: string | null;
  passwordFilled: boolean;
  stepsUsed: number;
  /** When the duration ceiling is reached, while the clock runs. */
  deadline: number;
  /** What is left of the ceiling while the clock is stopped (paused, waiting); null while it runs. */
  heldMs: number | null;
  timer: NodeJS.Timeout | null;
  /** F-03: ends the run when it stays paused / waiting longer than `holdLimitMs`. */
  holdTimer: NodeJS.Timeout | null;
  /** Releases the agent clock held while the run is paused or waiting (C-03); null when none. */
  agentClock: (() => void) | null;
  ended: boolean;
  /** Resolved when the run is fully closed (sessions shut, final state written). */
  readonly closed: Deferred;
  /** What a tool call that was cut off by the end of the run is told. */
  endRefusal: ExecutionRefusal | null;
}

interface StepMeta {
  kind: RunStep['kind'];
  tool: string;
  title: string;
  /** The tool records assertions: an open case is required. */
  needsCase?: boolean;
  /** Attach the step to this case instead of the open one (`test.verify`). */
  caseId?: string;
}

interface Measurement extends MeasureTool {
  stepId: string;
  caseId: string;
  title: string;
  succeeded: boolean;
  output: string;
  evidenceIds: string[];
}

interface StepContext {
  live: LiveRun;
  stepId: string;
  caseId: string | null;
  agentId: string | null;
  options: CallOptions;
  /** Set by the body; written when the step finishes. */
  action: RecordedAction | null;
  replay: StepReplay | null;
  /**
   * The action as given, when the body itself kept a literal out of `action` (a value typed
   * into a password field). Memory only, for `test.verify` while the run lives.
   */
  rawAction: RecordedAction | null;
  brittle: boolean;
  /** Technical failure that does not throw (locator problem, no HTTP response). */
  failure: string | null;
}

interface CloseOptions {
  state: 'completed' | 'cancelled' | 'failed' | 'error';
  reason: string | null;
  summary?: string | null;
  /** Result of a case that is still open. */
  open(facts: CaseFacts): Derived;
  refusal?: ExecutionRefusal;
  /** K-330 (guards off): the agent's own run verdict from `run.finish`. */
  agentVerdict?: AgentRunVerdict | null;
}

/** K-330: the agent's run verdict as a stored run result (`partial` has no result of its own). */
export function verdictResult(verdict: AgentRunVerdictValue): TestResult {
  return verdict === 'partial' ? 'inconclusive' : verdict;
}

/**
 * K-330 (guards off): a run's result from its cases when the agent gave no run verdict. A case
 * the agent withdrew (`retract`, classification `test_error`) does not count (#498).
 */
export function agentModeRunResult(
  cases: readonly Pick<TestCase, 'result' | 'verification'>[],
): TestResult {
  const counted = cases.filter((c) => c.verification?.classification !== 'test_error');
  return deriveRunResult(counted.map((c) => c.result));
}

/** K-330: what a case closed with the agent's own `outcome` is (guards off). */
export type AgentCaseOutcome = 'passed' | 'failed' | 'blocked' | 'skipped' | 'inconclusive';

function abortError(): Error {
  const err = new Error('İşlem iptal edildi');
  err.name = 'AbortError';
  return err;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => {});
      reject(abortError());
      return;
    }
    const onAbort = (): void => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function describeTarget(target: Target | undefined): string {
  if (!target) return '';
  const l = target.locator;
  let text: string;
  if ('role' in l) text = l.name !== undefined ? `${l.role} "${l.name}"` : l.role;
  else if ('label' in l) text = `etiket "${l.label}"`;
  else if ('testId' in l) text = `testId "${l.testId}"`;
  else if ('placeholder' in l) text = `yer tutucu "${l.placeholder}"`;
  else if ('text' in l) text = `metin "${l.text}"`;
  else text = `css "${l.css}"`;
  return target.nth !== undefined ? `${text} [${target.nth}]` : text;
}

/** Step title of a browser action. Typed values are never part of it. */
function describeAction(action: BrowserAction): string {
  const target = 'target' in action ? describeTarget(action.target) : '';
  switch (action.action) {
    case 'goto':
      return `git: ${maskRecordedUrl(action.url).value}`;
    case 'press':
      return `tuş ${action.key}${target ? ` → ${target}` : ''}`;
    case 'scroll':
      return `kaydır (${action.to})${target ? ` → ${target}` : ''}`;
    case 'wait':
      return `bekle (${action.until})${target ? ` → ${target}` : ''}`;
    case 'dialog':
      return `iletişim kutusu: ${action.accept ? 'kabul' : 'reddet'}`;
    case 'upload':
      return `dosya yükle (${action.fileName}) → ${target}`;
    case 'viewport':
      return `görünüm ${action.viewport.width}×${action.viewport.height}`;
    case 'switch_page':
      return `sayfa ${action.index}`;
    case 'reload':
      return 'yenile';
    case 'back':
      return 'geri';
    default:
      return `${action.action} → ${target}`;
  }
}

/**
 * An assertion on a credential (a field or header that is sensitive by name) is recorded
 * without the expected literal: only whether it matched.
 */
function hideCredential(outcome: ApiAssertionOutcome): ReplayOutcome {
  const { spec } = outcome;
  const sensitive =
    (spec.type === 'field_equals' && isSensitivePath(spec.path)) ||
    (spec.type === 'header' && isSensitiveHeader(spec.name));
  if (!sensitive) return outcome;
  const literal = typeof spec.expected === 'string' && spec.expected !== '' ? spec.expected : null;
  return {
    ...outcome,
    expected: MASKED_VALUE,
    reason:
      outcome.reason !== null && literal !== null
        ? outcome.reason.split(literal).join(MASKED_VALUE)
        : outcome.reason,
  };
}

/** The largest inline OpenAPI document kept with its step for a later replay. */
const OPENAPI_KEPT_CHARS = 256 * 1024;

const usesCss = (target: Target | undefined): boolean =>
  target !== undefined &&
  ('css' in target.locator || (target.within !== undefined && 'css' in target.within));

const toFacts = (
  steps: readonly { step: RunStep }[],
  assertions: readonly { assertion: Assertion }[],
): CaseFacts => ({
  steps: steps.map(({ step }) => ({
    id: step.id,
    index: step.index,
    status: step.status,
    error: step.error,
  })),
  assertions: assertions.map(({ assertion }) => assertion),
});

/** K-348: the requirement ids the cases of a run are linked to; a withdrawn case does not count. */
export function coveredRequirementIds(
  cases: ReadonlyArray<Pick<TestCase, 'requirementIds' | 'verification'>>,
): string[] {
  return [
    ...new Set(
      cases
        .filter((c) => c.verification?.classification !== 'test_error')
        .flatMap((c) => c.requirementIds ?? []),
    ),
  ];
}

/** K-415: one conversation's place in the queue for a run slot. */
/** K-419: how often a start that waits for memory looks again. */
const SLOT_RECHECK_MS = 2000;

interface SlotWaiter {
  conversationId: string;
  since: string;
  wake: (() => void) | null;
}

export class ExecutionEngine implements RunTools {
  readonly #o: ExecutionEngineOptions;
  readonly #store: RunStore;
  readonly #live = new Map<string, LiveRun>();
  /** Last frame of recent runs; kept after the browser context closed (memory only). */
  readonly #frames = new Map<string, LiveFrameData>();
  /** Runs whose kept frame was captured after a secret was typed. */
  readonly #sensitiveFrames = new Set<string>();
  /** K-355: the agent run that opened each test run, kept after it ends (for the live view). */
  readonly #openers = new Map<string, string>();
  /** Secrets answered before the conversation's run exists, by conversation. */
  readonly #parked = new Map<string, ParkedSecrets[]>();
  /** FAZ 8 (#381, K-300): secrets shared by the task runs of one graph, by graph. */
  readonly #graphSecrets = new Map<string, GraphSecrets>();
  /** FAZ 8 (K-258): writers of one data scope one at a time; readers free. */
  readonly #locks = new DataScopeLocks();
  /** K-259: reverify rounds reserved while their replays are being started, by source run. */
  readonly #reverifying = new Map<string, number>();
  /**
   * K-415 (#647): conversations whose run waits for a free slot, first come first served. A
   * conversation's `run.start` is not refused when every slot is taken: it waits here, visibly
   * (`queueOf`), and opens by itself when a run ends.
   */
  readonly #slotQueue: SlotWaiter[] = [];
  /** K-415: slots promised to a start that has not recorded its run yet. */
  #slotsHeld = 0;

  /**
   * K-330: the vault masker of an agent run that has just ended, by run: the agent's report files
   * arrive when its agent run ends, after `run.finish`. In memory only, for `RETIRED_MASK_MS`.
   */
  readonly #retiredMasks = new Map<
    string,
    { mask: (text: string) => string; surfaces: DrivenSurfaces; until: number }
  >();

  #retiredMask(runId: string): ((text: string) => string) | null {
    const now = Date.now();
    for (const [id, entry] of this.#retiredMasks)
      if (entry.until < now) this.#retiredMasks.delete(id);
    return this.#retiredMasks.get(runId)?.mask ?? null;
  }

  /** K-330: guards are off (skill mode). */
  get #guardsOff(): boolean {
    return this.#o.guards?.() === 'off';
  }

  constructor(options: ExecutionEngineOptions) {
    this.#o = options;
    this.#store = options.store;
    options.environments.onChange((id, environment) => this.#environmentChanged(id, environment));
  }

  /**
   * C-06 (K-142): the environment of live runs was saved or removed. A widening (more origins,
   * writes allowed) does nothing to a run that already started. A narrowing (writes off, kind
   * `production`, an origin dropped) or a removal applies at once (the sessions read the same
   * policy object on every request) and the run is then ended `cancelled` with the reason: it
   * was started under a permission the user has taken back.
   */
  #environmentChanged(environmentId: string, environment: Environment | null): void {
    for (const live of this.#live.values()) {
      if (live.ended || live.environment.id !== environmentId) continue;
      let reason: string;
      if (environment === null) {
        live.policy.revoke();
        reason = `Ortam "${live.environment.name}" silindi; koşu durduruldu.`;
      } else {
        const next = this.#o.environments.policyFor(environment);
        const writesTaken = live.policy.allowWrites && !next.allowWrites;
        const dropped = environmentOrigins(live.environment).filter(
          (origin) => live.policy.allows(origin) && !next.allows(origin),
        );
        // K-316: the open sessions were built on the old transport; none goes on over a proxy
        // (or a direct line) the user has changed.
        const proxyChanged = !sameProxy(live.environment.proxy, environment.proxy);
        if (!writesTaken && dropped.length === 0 && !proxyChanged) continue;
        if (proxyChanged) live.policy.revoke();
        else live.policy.narrow(next);
        const what = [
          ...(writesTaken ? ['veri değiştirme izni kaldırıldı'] : []),
          ...(dropped.length > 0 ? [`izinli kökenlerden çıkarıldı: ${dropped.join(', ')}`] : []),
        ].join('; ');
        reason = proxyChanged
          ? `Ortam "${environment.name}" ağ vekili değişti; koşu durduruldu.`
          : `Ortam "${environment.name}" daraltıldı (${what}); koşu durduruldu.`;
      }
      this.#o.logger.info(
        { runId: live.id, environmentId },
        'environment changed under a live run',
      );
      this.#close(live, {
        state: 'cancelled',
        reason,
        refusal: new ExecutionRefusal('run_not_active', reason),
        open: () => ({ result: 'cancelled', reason }),
      }).catch((err: unknown) =>
        this.#o.logger.error(
          { err, runId: live.id },
          'run could not be ended after an environment change',
        ),
      );
    }
  }

  /* ------------------------------ plumbing ------------------------------ */

  #publish(input: ExecutionEventInput): void {
    try {
      this.#o.bus.publish(input);
    } catch (err) {
      this.#o.logger.error({ err, type: input.type }, 'run event could not be published');
    }
  }

  #run(id: string): TestRun {
    const run = this.#store.getRun(id);
    if (!run) throw new NotFoundError('Koşu bulunamadı');
    return run;
  }

  #requireLive(runId: string): LiveRun {
    const live = this.#live.get(runId);
    if (!live || live.ended)
      throw (
        live?.endRefusal ??
        new ExecutionRefusal('run_not_active', 'Bu koşu açık değil (bitmiş ya da hiç başlamamış).')
      );
    return live;
  }

  #assertLive(live: LiveRun): void {
    if (live.ended)
      throw live.endRefusal ?? new ExecutionRefusal('run_not_active', 'Koşu sona erdi.');
  }

  /** A pending pause is not touched here: it is cleared where the pause begins or is taken back. */
  #setState(live: LiveRun, state: RunState, reason: string | null = null): void {
    live.state = state;
    this.#store.updateRun(live.id, { state, state_reason: reason });
    this.#clock(live);
    this.#publishState(live.id);
  }

  #armTimer(live: LiveRun, ms: number): void {
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(() => {
      const total = live.limits.maxDurationMs;
      const minutes = Math.round(total / 60_000);
      this.#failLimit(
        live,
        `Süre tavanı aşıldı (${minutes >= 1 ? `${minutes} dk` : `${total} ms`}).`,
      ).catch((err: unknown) =>
        this.#o.logger.error({ err, runId: live.id }, 'run could not be closed at its time limit'),
      );
    }, ms);
    live.timer.unref();
  }

  /** The duration ceiling counts executing time: the clock stops in `paused` and `waiting_for_input`. */
  #clock(live: LiveRun): void {
    if (live.ended) return;
    const held = live.state === 'paused' || live.state === 'waiting_for_input';
    if (held && live.agentClock === null && live.agentRunId !== null)
      live.agentClock = this.#o.holdAgentClock?.(live.agentRunId) ?? null;
    else if (!held) this.#releaseAgentClock(live);
    if (held && live.heldMs === null) {
      live.heldMs = Math.max(0, live.deadline - Date.now());
      if (live.timer) clearTimeout(live.timer);
      live.timer = null;
      this.#armHoldTimer(live);
    } else if (!held && live.heldMs !== null) {
      const left = live.heldMs;
      live.heldMs = null;
      live.deadline = Date.now() + left;
      this.#armTimer(live, left);
      this.#clearHoldTimer(live);
    }
  }

  /**
   * F-03 (K-141): the duration ceiling stops while a run is held, so a forgotten pause or an
   * unanswered question would keep its slot, browser context and vault forever. Held this long
   * without a break, the run is cancelled with the reason (open cases `cancelled`, questions
   * dismissed by `onRunEnded`), and a driving agent call is stopped like a user stop.
   */
  #armHoldTimer(live: LiveRun): void {
    this.#clearHoldTimer(live);
    const limit = this.#o.holdLimitMs ?? DEFAULT_RUN_HOLD_LIMIT_MS;
    live.holdTimer = setTimeout(() => {
      live.holdTimer = null;
      if (live.ended) return;
      const minutes = Math.round(limit / 60_000);
      const span = minutes >= 1 ? `${minutes} dk` : `${limit} ms`;
      const reason =
        live.state === 'waiting_for_input'
          ? `Koşu ${span} boyunca kullanıcı yanıtını bekledi; bekleme sınırı aşıldığı için iptal edildi.`
          : `Koşu ${span} boyunca duraklatılmış kaldı; bekleme sınırı aşıldığı için iptal edildi.`;
      const agentRunId = live.agentRunId;
      this.#close(live, {
        state: 'cancelled',
        reason,
        refusal: new ExecutionRefusal('run_not_active', reason),
        open: () => ({ result: 'cancelled', reason }),
      })
        .then(async () => {
          if (agentRunId !== null) await this.#o.cancelAgentRun(agentRunId);
        })
        .catch((err: unknown) =>
          this.#o.logger.error({ err, runId: live.id }, 'held run could not be cancelled'),
        );
    }, limit);
    live.holdTimer.unref();
  }

  #clearHoldTimer(live: LiveRun): void {
    if (live.holdTimer) clearTimeout(live.holdTimer);
    live.holdTimer = null;
  }

  #releaseAgentClock(live: LiveRun): void {
    const release = live.agentClock;
    live.agentClock = null;
    release?.();
  }

  #publishState(runId: string): void {
    const run = this.#store.getRun(runId);
    if (!run) return;
    this.#publish({
      type: 'run.state',
      sessionId: run.conversationId,
      runId,
      payload: {
        runId,
        conversationId: run.conversationId,
        state: run.state,
        pausePending: run.pausePending,
        result: run.result,
        agentRunId: run.agentRunId,
        ...(run.partialPass === true ? { partialPass: true } : {}),
      },
    });
  }

  #publishCase(live: LiveRun, caseId: string): void {
    const testCase = this.#store.getCase(caseId);
    if (!testCase) return;
    this.#publish({
      type: 'run.case.updated',
      sessionId: live.conversationId,
      runId: live.id,
      payload: {
        runId: live.id,
        caseId,
        state: testCase.state,
        result: testCase.result,
        agentId: testCase.agentId,
      },
    });
  }

  #exclusive<T>(live: LiveRun, fn: () => Promise<T>): Promise<T> {
    const run = live.chain.then(fn, fn);
    live.chain = run.catch(() => {});
    return run;
  }

  /** Between tool calls: a requested pause takes effect here and holds the call until resumed. */
  async #gate(live: LiveRun, signal: AbortSignal, agentRunId: string | null = null): Promise<void> {
    this.#assertLive(live);
    if (live.pauseRequested && !live.paused) this.#enterPaused(live);
    if (!(live.paused && live.resume)) return;
    // C-03: the calling agent's clock stops while its call waits here (it may not be the run's
    // recorded driver yet, e.g. the first call of the turn that follows an answer).
    const release = agentRunId !== null ? (this.#o.holdAgentClock?.(agentRunId) ?? null) : null;
    try {
      while (live.paused && live.resume) {
        await raceAbort(live.resume.promise, signal);
        this.#assertLive(live);
      }
    } finally {
      release?.();
    }
  }

  #enterPaused(live: LiveRun): void {
    live.pauseRequested = false;
    live.paused = true;
    live.resume = deferred();
    if (live.state !== 'paused') live.resumeTo = live.state;
    this.#store.updateRun(live.id, { pause_pending: 0 });
    this.#setState(live, 'paused');
  }

  /** A tool call means the agent is executing: planning and waiting are over. */
  #markRunning(live: LiveRun): void {
    if (live.state === 'planning' || live.state === 'waiting_for_input') {
      if (live.waiting !== null) {
        live.waiting = null;
        this.#store.updateRun(live.id, { question_id: null });
      }
      this.#setState(live, 'running');
    }
  }

  #adopt(live: LiveRun, caller: RunCaller): string | null {
    const agentId = caller.agentId === '' ? null : caller.agentId;
    if (live.agentRunId === null && caller.agentRunId !== null) {
      live.agentRunId = caller.agentRunId;
      this.#store.updateRun(live.id, { agent_run_id: caller.agentRunId });
    }
    if (agentId !== live.currentAgentId) {
      live.currentAgentId = agentId;
      this.#store.updateRun(live.id, { current_agent_id: agentId });
      this.#join(live, caller);
    }
    return agentId;
  }

  /**
   * An agent that works in the run without having opened it (a delegated expert) is added to
   * the run's agents, with the skills in its prompt: `skills` answers "what does the current
   * agent carry" for every agent of the run, not only for the one that started it.
   */
  #join(live: LiveRun, caller: RunCaller): void {
    const agent = caller.agent;
    if (!agent || agent.id !== caller.agentId) return;
    const run = this.#store.getRun(live.id);
    if (!run || run.agents.some((known) => known.id === agent.id)) return;
    const carried = (caller.skills ?? []).filter(
      (skill) => !run.skills.some((s) => s.agentId === agent.id && s.name === skill.name),
    );
    this.#store.updateRun(live.id, {
      agents_json: JSON.stringify([...run.agents, agent]),
      skills_json: JSON.stringify([
        ...run.skills,
        ...carried.map((skill) => ({ ...skill, agentId: agent.id })),
      ]),
    });
    this.#publishState(live.id);
  }

  #envelope(live: LiveRun): Omit<StepEnvelope, 'step'> {
    const instructions = live.ended
      ? []
      : this.#store.closeQueuedInstructions(live.id, 'delivered', new Date().toISOString());
    for (const instruction of instructions) this.#publishInstruction(live, instruction);
    return {
      instructions,
      budget: {
        stepsLeft: Math.max(0, live.limits.maxSteps - live.stepsUsed),
        msLeft: live.heldMs ?? Math.max(0, live.deadline - Date.now()),
      },
    };
  }

  #publishInstruction(
    live: { id: string; conversationId: string | null },
    i: RunInstruction,
  ): void {
    this.#publish({
      type: 'run.instruction',
      sessionId: live.conversationId,
      runId: live.id,
      payload: { runId: live.id, instructionId: i.id, status: i.status },
    });
  }

  async #failLimit(live: LiveRun, reason: string): Promise<ExecutionRefusal> {
    const refusal = new ExecutionRefusal('limit_reached', `${reason} Koşu sonlandırıldı.`);
    await this.#close(live, {
      state: 'failed',
      reason,
      refusal,
      open: () => ({ result: 'error', reason }),
    });
    return refusal;
  }

  /**
   * Stores evidence; passing the run's byte ceiling fails the run. Null once the run ended: a
   * step body the end of the run dropped writes nothing. `closing` is the closing sequence
   * itself (logs, trace, test definitions).
   */
  async #saveEvidence(
    live: LiveRun,
    input: Omit<NewEvidence, 'runId'>,
    closing = false,
  ): Promise<Evidence | null> {
    if (live.ended && !closing) return null;
    const textual = /json|text\//.test(input.mediaType);
    let evidence: Evidence;
    try {
      evidence = this.#o.evidence.write(
        {
          ...input,
          runId: live.id,
          title: live.vault.mask(input.title),
          data: textual
            ? Buffer.from(live.vault.mask(input.data.toString('utf8')), 'utf8')
            : input.data,
          metadata: live.vault.maskDeep(input.metadata ?? {}),
        },
        live.limits.maxEvidenceBytes,
      );
    } catch (err) {
      if (!(err instanceof EvidenceLimitError)) throw err;
      if (live.ended) return null;
      throw await this.#failLimit(
        live,
        `Kanıt tavanı aşıldı (${live.limits.maxEvidenceBytes} bayt).`,
      );
    }
    this.#publish({
      type: 'run.evidence.added',
      sessionId: live.conversationId,
      runId: live.id,
      payload: {
        runId: live.id,
        evidenceId: evidence.id,
        type: evidence.type,
        caseId: evidence.caseId,
        stepId: evidence.stepId,
        agentId: evidence.agentId,
      },
    });
    return evidence;
  }

  #rawEvidence(
    ctx: StepContext,
    raw: RawEvidence,
    extra: { forAssertion?: boolean; sensitive?: boolean } = {},
  ): Promise<Evidence | null> {
    return this.#saveEvidence(ctx.live, {
      caseId: ctx.caseId,
      stepId: ctx.stepId,
      agentId: ctx.agentId,
      type: raw.type,
      title: raw.title,
      mediaType: raw.mediaType,
      extension: raw.extension,
      data: raw.data,
      sensitive: raw.sensitive === true || extra.sensitive === true,
      metadata: raw.metadata,
      forAssertion: extra.forAssertion,
    });
  }

  #recordAssertion(
    ctx: Pick<StepContext, 'live' | 'stepId' | 'caseId'>,
    ordinal: number,
    outcome: ReplayOutcome,
    evidenceIds: string[],
    source: Assertion['source'] = 'deterministic',
  ): Assertion {
    const { live } = ctx;
    // Nothing is written to a run that ended under this call.
    this.#assertLive(live);
    if (ctx.caseId === null) throw new ExecutionRefusal('no_open_case', 'Açık test yok.');
    const assertion: Assertion = {
      id: randomUUID(),
      runId: live.id,
      caseId: ctx.caseId,
      stepId: ctx.stepId,
      type: outcome.type.slice(0, 60),
      description: live.vault.mask(outcome.description).slice(0, 500),
      expected: live.vault.maskDeep(outcome.expected ?? null),
      actual: live.vault.maskDeep(outcome.actual ?? null),
      status: outcome.status,
      source,
      failureReason:
        outcome.reason === null ? null : live.vault.mask(outcome.reason).slice(0, 1000),
      evidenceIds,
      createdAt: new Date().toISOString(),
    };
    this.#store.insertAssertion(assertion, ordinal);
    this.#publish({
      type: 'run.assertion.recorded',
      sessionId: live.conversationId,
      runId: live.id,
      payload: {
        runId: live.id,
        caseId: assertion.caseId,
        assertionId: assertion.id,
        status: assertion.status,
        stepId: assertion.stepId,
      },
    });
    return assertion;
  }

  #publishStep(
    live: LiveRun,
    step: Pick<RunStep, 'id' | 'caseId' | 'index' | 'status' | 'agentId' | 'kind' | 'tool'>,
  ): void {
    this.#publish({
      type: 'run.step.updated',
      sessionId: live.conversationId,
      runId: live.id,
      stepId: step.id,
      payload: {
        runId: live.id,
        stepId: step.id,
        caseId: step.caseId,
        index: step.index,
        status: step.status,
        agentId: step.agentId,
        kind: step.kind,
        tool: step.tool,
      },
    });
  }

  /**
   * One recorded tool call: waits for its turn and for a pause to end, checks the ceilings,
   * records the step, runs the body with an abortable signal and finishes the step whatever
   * happens. A requested pause takes effect as soon as the body is done.
   */
  #step<T>(
    runId: string,
    caller: RunCaller,
    meta: StepMeta,
    body: (ctx: StepContext) => Promise<T>,
  ): Promise<StepEnvelope & { value: T }> {
    const live = this.#requireLive(runId);
    return this.#exclusive(live, async () => {
      await this.#gate(live, caller.signal, caller.agentRunId);
      const agentId = this.#adopt(live, caller);
      if (live.stepsUsed >= live.limits.maxSteps)
        throw await this.#failLimit(live, `Adım tavanı aşıldı (${live.limits.maxSteps} adım).`);
      const caseId = meta.caseId ?? live.caseId;
      if (meta.needsCase && caseId === null)
        throw new ExecutionRefusal(
          'no_open_case',
          'Doğrulama kaydetmek için önce run.case ile bir test açın.',
        );
      this.#markRunning(live);

      const started = Date.now();
      const step: RunStep = {
        id: randomUUID(),
        runId,
        caseId,
        index: live.stepsUsed,
        kind: meta.kind,
        tool: meta.tool,
        title: live.vault.mask(meta.title).slice(0, 300),
        agentId,
        // Written when the step finishes: an unmasked value must never reach the database.
        action: null,
        status: 'running',
        error: null,
        brittle: false,
        startedAt: new Date(started).toISOString(),
        finishedAt: null,
        durationMs: null,
        evidenceIds: [],
      };
      live.stepsUsed += 1;
      this.#store.insertStep(step, null);
      this.#store.updateRun(runId, { current_step: step.title });
      this.#publishStep(live, step);

      const signal = AbortSignal.any([caller.signal, live.abort.signal]);
      const ctx: StepContext = {
        live,
        stepId: step.id,
        caseId,
        agentId,
        options: {
          signal,
          resolve: (text) => {
            // A body that outlived its run gets no secret.
            this.#assertLive(live);
            return live.vault.resolve(text);
          },
        },
        action: null,
        replay: null,
        rawAction: null,
        brittle: false,
        failure: null,
      };
      const finish = (status: RunStep['status'], error: string | null): void => {
        const finishedAt = Date.now();
        // A literal credential never reaches the record; the action as given stays in memory.
        const recorded = ctx.action === null ? null : maskRecordedAction(ctx.action);
        let replay = ctx.replay;
        if (ctx.action !== null && recorded?.masked) {
          live.rawActions.set(step.id, ctx.action);
          replay = { ...replay, masked: true };
        } else if (ctx.rawAction !== null) live.rawActions.set(step.id, ctx.rawAction);
        this.#store.updateStep(step.id, {
          status,
          error: error === null ? null : live.vault.mask(error).slice(0, 2000),
          action_json:
            recorded === null ? null : JSON.stringify(live.vault.maskDeep(recorded.value)),
          replay_json: replay === null ? null : JSON.stringify(live.vault.maskDeep(replay)),
          brittle: ctx.brittle ? 1 : 0,
          finished_at: new Date(finishedAt).toISOString(),
          duration_ms: finishedAt - started,
        });
        this.#publishStep(live, { ...step, status });
      };

      live.inFlight = true;
      let value: T;
      try {
        const running = (async () => body(ctx))();
        const settled = (): void => void live.bodies.delete(running);
        live.bodies.add(running);
        running.then(settled, settled);
        value = await raceAbort(running, signal);
        if (live.ended) throw abortError();
        finish(ctx.failure === null ? 'succeeded' : 'failed', ctx.failure);
      } catch (err) {
        if (live.ended) {
          // The run was stopped or failed under this call; its steps are closed with it.
          await live.closed.promise;
          throw live.endRefusal ?? new ExecutionRefusal('run_not_active', 'Koşu durduruldu.');
        }
        if (signal.aborted) finish('cancelled', null);
        else finish('failed', err instanceof Error ? err.message : 'Bilinmeyen hata');
        throw err;
      } finally {
        live.inFlight = false;
        if (!live.ended && live.pauseRequested) this.#enterPaused(live);
      }
      const recorded = this.#store.getStep(step.id) ?? step;
      return { step: recorded, ...this.#envelope(live), value };
    });
  }

  /* ------------------------------ sessions ------------------------------ */

  async #browser(live: LiveRun): Promise<BrowserSession> {
    const session = await this.#browserSession(live);
    // K-385: every browser tool and every replay comes through here.
    live.surfaces.note(
      browserPlatform({ mobile: live.config.mobile, width: live.viewWidth }),
      live.caseId !== null,
    );
    return session;
  }

  async #browserSession(live: LiveRun): Promise<BrowserSession> {
    if (live.browser && !live.browser.closed) return live.browser;
    if (live.browser) {
      // F-01 (K-134): the session went away without the run closing it (Chromium crashed or
      // was killed). What it recorded is kept as evidence, the step that found it fails with
      // the reason, and the agent is told: a new session starts empty (no login, no page).
      this.#o.logger.warn({ runId: live.id }, 'browser session ended unexpectedly');
      await this.#closeBrowser(live, {
        caseId: live.caseId,
        stepId: null,
        agentId: live.currentAgentId,
      });
      throw new ExecutionRefusal(
        'browser_crashed',
        'Tarayıcı oturumu beklenmedik biçimde kapandı (tarayıcı çöktü ya da durduruldu); sayfa, giriş ve çerezler kayboldu. Oturumun konsol ve ağ kayıtları kanıt olarak saklandı; iz kaydı kurtarılamadı. Bir sonraki tarayıcı aracı yeni ve boş bir oturum açar: gerekiyorsa girişi yeniden yapın.',
      );
    }
    ensurePrivateDir(live.workDir);
    const session = await this.#o.browser.createSession({
      runId: live.id,
      config: live.config,
      policy: live.policy,
      workDir: live.workDir,
    });
    if (live.ended) {
      await session.close().catch(() => {});
      throw live.endRefusal ?? new ExecutionRefusal('run_not_active', 'Koşu sona erdi.');
    }
    live.browser = session;
    live.viewWidth = live.config.viewport.width;
    // Fixed for this session: the frames of an earlier session of the run stay below it (also
    // of one that went away without being closed here).
    live.frameOffset = live.frameHigh;
    const offset = live.frameOffset;
    session.onFrame((frame) => {
      const sequence = offset + frame.sequence;
      live.frameHigh = Math.max(live.frameHigh, sequence);
      this.#publishFrame(live, { ...frame, sequence }, this.#sensitive(live, session), true);
    });
    return session;
  }

  /** Ephemeral: reaches the stream, never the persisted log. `sequence` is the run's own. */
  #publishFrame(
    live: LiveRun,
    frame: Omit<LiveFrameData, 'jpeg'>,
    sensitive: boolean,
    browserOpen: boolean,
  ): void {
    try {
      this.#o.bus.publishEphemeral({
        type: 'run.frame',
        sessionId: live.conversationId,
        runId: live.id,
        payload: {
          runId: live.id,
          sequence: frame.sequence,
          capturedAt: frame.capturedAt,
          url: maskRecordedUrl(frame.url).value.slice(0, 2000),
          title: frame.title.slice(0, 300),
          sensitive,
          browserOpen,
        },
      });
    } catch (err) {
      this.#o.logger.debug({ err }, 'frame event dropped');
    }
  }

  /** A session's frame with the run's sequence instead of the session's own. */
  #runFrame(live: LiveRun, session: BrowserSession): LiveFrameData | null {
    const frame = session.frame();
    if (!frame) return null;
    const sequence = live.frameOffset + frame.sequence;
    live.frameHigh = Math.max(live.frameHigh, sequence);
    return { ...frame, sequence };
  }

  #http(live: LiveRun): HttpSession {
    live.http ??= this.#o.http.createSession({ runId: live.id, policy: live.policy });
    live.surfaces.note('api', live.caseId !== null);
    return live.http;
  }

  #keepFrame(runId: string, frame: LiveFrameData | null, sensitive: boolean): void {
    if (!frame) return;
    this.#frames.delete(runId);
    this.#frames.set(runId, frame);
    if (sensitive) this.#sensitiveFrames.add(runId);
    else this.#sensitiveFrames.delete(runId);
    while (this.#frames.size > FRAMES_KEPT) {
      const oldest = this.#frames.keys().next().value;
      if (oldest === undefined) break;
      this.#frames.delete(oldest);
      this.#sensitiveFrames.delete(oldest);
    }
  }

  /**
   * A secret was resolved or a password field was filled in this session: screenshots, frames
   * and the trace taken from it may show what cannot be masked in an image.
   */
  #sensitive(live: LiveRun, session: BrowserSession | null): boolean {
    return live.passwordFilled || session?.sensitive === true;
  }

  /** Closes the run's browser context and stores its logs and trace as evidence. */
  async #closeBrowser(
    live: LiveRun,
    owner: { caseId: string | null; stepId: string | null; agentId: string | null },
    closing = false,
  ): Promise<void> {
    const session = live.browser;
    if (!session) return;
    live.browser = null;
    const sensitive = this.#sensitive(live, session);
    let logs: ReturnType<BrowserSession['logs']> | null = null;
    try {
      const last = this.#runFrame(live, session);
      this.#keepFrame(live.id, last, sensitive);
      // The next session of this run numbers its frames after everything this one produced.
      live.frameOffset = live.frameHigh;
      // Not a new frame: tells the stream that the picture it has is of a closed browser.
      if (last) {
        const { jpeg: _jpeg, ...meta } = last;
        this.#publishFrame(live, meta, sensitive, false);
      }
      logs = session.logs();
    } catch (err) {
      this.#o.logger.warn({ err, runId: live.id }, 'browser logs could not be read');
    }
    let trace: RawEvidence | null = null;
    try {
      trace = (await session.close()).trace;
    } catch (err) {
      this.#o.logger.warn({ err, runId: live.id }, 'browser session did not close cleanly');
    }
    const save = async (input: Omit<NewEvidence, 'runId'>): Promise<void> => {
      try {
        await this.#saveEvidence(live, input, closing);
      } catch (err) {
        // A ceiling passed by the closing evidence itself already ended the run.
        if (!(err instanceof ExecutionRefusal))
          this.#o.logger.warn({ err, runId: live.id }, 'closing evidence could not be stored');
      }
    };
    const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value, null, 2), 'utf8');
    if (logs && logs.console.length > 0)
      await save({
        ...owner,
        type: 'console',
        title: 'Konsol kayıtları',
        mediaType: 'application/json',
        extension: 'json',
        data: json({ entries: logs.console }),
        metadata: { entries: logs.console.length },
      });
    if (logs && logs.network.length > 0)
      await save({
        ...owner,
        type: 'network',
        title: 'Ağ kayıtları',
        mediaType: 'application/json',
        extension: 'json',
        // Addresses are recorded without user info and credential parameters.
        data: json({
          entries: logs.network.map((entry) => ({
            ...entry,
            url: maskRecordedUrl(entry.url).value,
          })),
        }),
        metadata: {
          entries: logs.network.length,
          blocked: logs.network.filter((entry) => entry.outcome === 'blocked').length,
        },
      });
    if (trace)
      await save({
        ...owner,
        type: 'trace',
        title: trace.title,
        mediaType: trace.mediaType,
        extension: trace.extension,
        data: trace.data,
        // What was typed after a secret was resolved cannot be removed from a trace.
        sensitive: trace.sensitive === true || sensitive,
        metadata: trace.metadata,
      });
    live.passwordFilled = false;
  }

  /** The address must belong to the run's environment. */
  #assertAllowed(live: LiveRun, url: string): string {
    const absolute = resolveAgainst(live.policy.baseUrl, live.vault.resolve(url));
    if (absolute === null || !live.policy.allows(absolute))
      throw new ExecutionRefusal(
        'environment_unknown',
        `Bu adres koşunun ortamına (${live.environment.baseUrl}) ait değil; koşu yalnız kayıtlı ortamın kökenlerine dokunabilir.`,
        { url: maskRecordedUrl(live.vault.mask(absolute ?? url)).value },
      );
    return absolute;
  }

  #sideEffect(ctx: StepContext): void {
    if (ctx.caseId === null) return;
    this.#store.updateCase(ctx.caseId, { has_side_effects: 1 });
  }

  /** What the agent sees of a page result: download bytes stay out, secrets are masked. */
  async #afterPage(ctx: StepContext, page: ActResult): Promise<ActResult> {
    const { live } = ctx;
    this.#assertLive(live);
    live.lastUrl = page.url;
    if (page.brittle) ctx.brittle = true;
    if (page.wroteData) this.#sideEffect(ctx);
    if (page.download) await this.#rawEvidence(ctx, page.download);
    return { ...live.vault.maskDeep({ ...page, download: null }), download: page.download };
  }

  /* ------------------------------ lifecycle ------------------------------ */

  /**
   * The conversation's live run at conversation level (K-058). A graph task's run is not it:
   * a conversation agent never joins (or ends) a run that belongs to a task of a graph.
   */
  active(conversationId: string): TestRun | null {
    for (const live of this.#live.values())
      if (
        live.conversationId === conversationId &&
        live.mode === 'agent' &&
        live.graph === null &&
        !live.ended
      )
        return this.#store.getRun(live.id) ?? null;
    return null;
  }

  /**
   * K-333: entries just sealed into an environment's vault (an acquired test account) reach the
   * live runs against that environment at once (their in-memory vaults mask them too). New runs
   * read the vault at start anyway. Returns how many runs got them.
   */
  adoptEnvironmentSecrets(environmentId: string, values: ReadonlyMap<string, string>): number {
    let n = 0;
    for (const live of this.#live.values()) {
      if (live.ended || live.environment.id !== environmentId) continue;
      for (const [name, value] of values) live.vault.set(name, value);
      n += 1;
    }
    return n;
  }

  /**
   * K-429: an account acquired for a Test mühendisi's work is not sealed in the vault: it reaches
   * only the live runs of that work against the environment (their in-memory vaults, which mask
   * it). With none live, the conversation's next run against the environment gets it (parked, in
   * memory, like an answered secret). Returns false when there is nowhere to put it.
   */
  adoptWorkSecrets(
    work: { conversationId: string | null; agentRunIds: readonly string[] },
    environmentId: string,
    values: ReadonlyMap<string, string>,
  ): boolean {
    let given = false;
    for (const live of this.#live.values()) {
      if (live.ended || live.environment.id !== environmentId) continue;
      const theirs =
        work.conversationId !== null
          ? live.conversationId === work.conversationId
          : live.agentRunId !== null && work.agentRunIds.includes(live.agentRunId);
      if (!theirs) continue;
      for (const [name, value] of values) live.vault.set(name, value);
      given = true;
    }
    if (given || work.conversationId === null) return given;
    let origin: ReturnType<typeof httpOriginOf>;
    try {
      origin = httpOriginOf(this.#o.environments.get(environmentId).baseUrl);
    } catch {
      return false;
    }
    this.#park(work.conversationId, origin, new Map(values));
    return true;
  }

  /** Does this work have somewhere to keep an acquired account (see `adoptWorkSecrets`)? */
  holdsWorkSecrets(
    work: { conversationId: string | null; agentRunIds: readonly string[] },
    environmentId: string,
  ): boolean {
    if (work.conversationId !== null) return true;
    return [...this.#live.values()].some(
      (live) =>
        !live.ended &&
        live.environment.id === environmentId &&
        live.agentRunId !== null &&
        work.agentRunIds.includes(live.agentRunId),
    );
  }

  /** FAZ 8 (K-258): the caller's run: its graph task's own run, else `active()`. */
  coveredRequirements(runId: string): string[] {
    return coveredRequirementIds(this.#store.listCases(runId));
  }

  caseTechniques(runId: string): string[] {
    return [
      ...new Set(
        this.#store
          .listCases(runId)
          .filter((c) => c.verification?.classification !== 'test_error')
          .map((c) => c.technique),
      ),
    ];
  }

  /** K-435: what the runs of one agent run recorded since a moment, oldest run first. */
  recordSince(agentRunId: string, since: string): { run: TestRun; cases: TestCase[] }[] {
    return this.#store
      .listRunsOfAgentRun(agentRunId)
      .map((run) => ({
        run,
        cases: this.#store
          .listCases(run.id)
          .filter(
            (c) =>
              c.finishedAt !== null &&
              c.finishedAt >= since &&
              c.verification?.classification !== 'test_error',
          ),
      }))
      .filter(({ cases }) => cases.length > 0);
  }

  activeFor(lookup: RunLookup): TestRun | null {
    const graph = lookup.graph ?? null;
    if (graph === null)
      return lookup.conversationId !== null ? this.active(lookup.conversationId) : null;
    const live = this.#taskRun(graph);
    return live ? (this.#store.getRun(live.id) ?? null) : null;
  }

  /**
   * A mobile build was installed (`app.acquire`) while a run is going: it is added to the run of
   * the same agent run, or to the one the caller works in (an answered question is a new agent run
   * in the same test run). Installing the same file on the same device again replaces its entry.
   */
  attachAppBuild(build: RunAppBuild, caller: RunLookup & { agentRunId: string }): void {
    const active = this.activeFor(caller)?.id;
    for (const live of this.#live.values()) {
      if (live.ended || live.mode !== 'agent') continue;
      if (live.agentRunId !== caller.agentRunId && live.id !== active) continue;
      const others = (this.#store.getRun(live.id)?.appBuilds ?? []).filter(
        (known) =>
          known.device !== build.device ||
          known.build.packageName !== build.build.packageName ||
          known.build.sha256 !== build.build.sha256,
      );
      this.#store.updateRun(live.id, {
        app_builds_json: JSON.stringify([...others, build].slice(-APP_BUILDS_MAX)),
      });
      this.#publishState(live.id);
    }
  }

  /**
   * K-441: the runs a reading of an issue's sources belongs to, asked when the reading BEGINS:
   * the live run of the same agent run, or the one the caller works in (as `attachAppBuild`).
   */
  sourceTargets(caller: RunLookup & { agentRunId: string }): string[] {
    const active = this.activeFor(caller)?.id;
    const out: string[] = [];
    for (const live of this.#live.values()) {
      if (live.ended || live.mode !== 'agent') continue;
      if (live.agentRunId === caller.agentRunId || live.id === active) out.push(live.id);
    }
    return out;
  }

  /**
   * K-441: an issue's sources were read (`bin/kaynaklar`); the reading is written on its runs.
   * The same source read again replaces its entry; the issue's note replaces the issue's earlier
   * one. Returns how many runs took it.
   *
   * `targets` are the runs the reading began in (`sourceTargets`). When there are any, the
   * reading is theirs alone, live or closed by now: a closed run's record is completed (its state
   * and its result are not touched) and no run opened meanwhile gets it. When there are none, the
   * live run of the same agent run takes it, or the one the caller works in when that run is for
   * this issue (or for none it knows of).
   */
  attachSources(
    reading: { issueKey: string; sources: RunSource[]; note: RunSourceNote | null },
    caller: RunLookup & { agentRunId: string },
    targets: readonly string[] = [],
  ): number {
    const write = (runId: string): boolean => {
      const run = this.#store.getRun(runId);
      if (!run) return false;
      const sources = mergeRunSources(run.sources ?? [], reading.sources);
      const notes = mergeRunSourceNotes(run.sourceNotes ?? [], reading.issueKey, reading.note);
      const next = encodeRunSources(sources, notes);
      if (next === encodeRunSources(run.sources ?? [], run.sourceNotes ?? [])) return true;
      this.#store.updateRun(runId, { sources_json: next });
      return true;
    };
    let taken = 0;
    if (targets.length > 0) {
      for (const runId of targets) {
        if (!write(runId)) continue;
        taken += 1;
        const live = this.#live.get(runId);
        // A closed run's state is not announced again: only its record is completed.
        if (live && !live.ended) this.#publishState(runId);
      }
      return taken;
    }
    const active = this.activeFor(caller)?.id;
    for (const live of this.#live.values()) {
      if (live.ended || live.mode !== 'agent') continue;
      if (live.agentRunId !== caller.agentRunId) {
        if (live.id !== active) continue;
        const key = this.#store.getRun(live.id)?.jiraKey ?? null;
        if (key !== null && key !== reading.issueKey) continue;
      }
      if (!write(live.id)) continue;
      this.#publishState(live.id);
      taken += 1;
    }
    return taken;
  }

  #taskRun(graph: { graphId: string; graphTaskId: string }): LiveRun | undefined {
    for (const live of this.#live.values())
      if (
        !live.ended &&
        live.mode === 'agent' &&
        live.graph?.graphId === graph.graphId &&
        live.graph.graphTaskId === graph.graphTaskId
      )
        return live;
    return undefined;
  }

  /** FAZ 8 (K-259): the effective concurrency ceilings (the engine's side of `ParallelPolicy`). */
  parallelLimits(): ParallelLimits {
    const maxTestRuns = this.#o.maxConcurrentRuns;
    return {
      maxTestRuns,
      maxConcurrentExecutors: Math.min(maxTestRuns, this.#o.maxConcurrentExecutors ?? maxTestRuns),
      maxLiveRunsPerConversation: Math.min(maxTestRuns, this.#o.maxLiveRunsPerConversation ?? 1),
    };
  }

  /** K-419: how many runs are live (with the starts that hold a slot) and how many wait. */
  load(): { live: number; queued: number; limit: number } {
    return {
      live: this.#live.size + this.#slotsHeld,
      queued: this.#slotQueue.length,
      limit: this.#o.maxConcurrentRuns,
    };
  }

  /**
   * K-415 (#647): where this conversation's run stands while every slot is taken; null when it
   * is not waiting. `ahead` counts the conversations before it, `running` the slots in use.
   */
  queueOf(conversationId: string): RunQueueState | null {
    const at = this.#slotQueue.findIndex((waiter) => waiter.conversationId === conversationId);
    if (at < 0) return null;
    return {
      ahead: at,
      running: this.#live.size + this.#slotsHeld,
      limit: this.#o.maxConcurrentRuns,
      since: this.#slotQueue[at]!.since,
      reason: this.#slotFree() ? 'memory' : 'slots',
    };
  }

  #slotFree(): boolean {
    return this.#live.size + this.#slotsHeld < this.#o.maxConcurrentRuns;
  }

  /**
   * K-419 (#651): whether the container's memory takes one more run. With no run at all a run
   * always starts: a high base use must not keep the queue waiting for ever.
   */
  #memoryFree(): boolean {
    const capacity = this.#o.capacity;
    if (!capacity || this.#live.size + this.#slotsHeld === 0) return true;
    return capacity.fits('run');
  }

  #wakeSlotQueue(): void {
    this.#slotQueue[0]?.wake?.();
    this.#lineChanged();
  }

  /** K-466: the conversations whose run waits for a slot. */
  waitingConversations(): string[] {
    return this.#slotQueue.map((waiter) => waiter.conversationId);
  }

  readonly #lineListeners = new Set<() => void>();

  /** K-466: called when a place in the line may have changed; returns the remover. */
  onLine(listener: () => void): () => void {
    this.#lineListeners.add(listener);
    return () => this.#lineListeners.delete(listener);
  }

  #lineChanged(): void {
    for (const listener of this.#lineListeners) listener();
  }

  /** K-415: takes a slot for a start that is about to record its run; the result gives it back. */
  #holdSlot(): () => void {
    this.#slotsHeld += 1;
    // K-419: the new run has not grown into its memory yet; the next start counts it already.
    this.#o.capacity?.reserve('run');
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.#slotsHeld -= 1;
      this.#wakeSlotQueue();
    };
  }

  /**
   * K-415 (#647): waits, in arrival order, until a run slot is free and holds it. The wait ends
   * with a refusal when the caller's turn is stopped. Nothing is recorded for a waiting start:
   * no run exists until its turn comes.
   */
  async #awaitSlot(conversationId: string, signal: AbortSignal): Promise<() => void> {
    const free = (): boolean => this.#slotFree() && this.#memoryFree();
    if (this.#slotQueue.length === 0 && free()) return this.#holdSlot();
    const waiter: SlotWaiter = { conversationId, since: new Date().toISOString(), wake: null };
    this.#slotQueue.push(waiter);
    this.#lineChanged();
    this.#o.logger.info(
      {
        conversationId,
        ahead: this.#slotQueue.length - 1,
        limit: this.#o.maxConcurrentRuns,
        reason: this.#slotFree() ? 'memory' : 'slots',
      },
      'test run waits for a free slot',
    );
    // K-419: memory frees without an event (a browser closes, a process ends), so a start that
    // waits for memory looks again by itself.
    const recheckMs = this.#o.capacity?.limited() ? SLOT_RECHECK_MS : null;
    try {
      while (!(this.#slotQueue[0] === waiter && free())) {
        await new Promise<void>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | null = null;
          const onAbort = (): void => {
            if (timer) clearTimeout(timer);
            reject(
              new ExecutionRefusal(
                'run_not_active',
                'Koşu açılmadı: boş yer için sırada beklerken çalıştırma durduruldu.',
              ),
            );
          };
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
          waiter.wake = (): void => {
            if (timer) clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve();
          };
          if (recheckMs !== null) timer = setTimeout(() => waiter.wake?.(), recheckMs);
        });
        waiter.wake = null;
      }
      return this.#holdSlot();
    } finally {
      const at = this.#slotQueue.indexOf(waiter);
      if (at >= 0) this.#slotQueue.splice(at, 1);
      this.#wakeSlotQueue();
    }
  }

  readonly #scopeWaiters = new Set<
    (graphId: string, graphTaskId: string, waiting: boolean) => void
  >();

  /**
   * #423 (K-291): called when a graph task's run starts and stops waiting for its data-scope lock
   * (the scheduler shows it as `waitingOn: 'data_scope'`); returns the remover.
   */
  onDataScopeWait(
    listener: (graphId: string, graphTaskId: string, waiting: boolean) => void,
  ): () => void {
    this.#scopeWaiters.add(listener);
    return () => this.#scopeWaiters.delete(listener);
  }

  #scopeWait(graph: { graphId: string; graphTaskId: string }, waiting: boolean): void {
    for (const listener of this.#scopeWaiters)
      try {
        listener(graph.graphId, graph.graphTaskId, waiting);
      } catch {
        // A listener's failure never changes the run.
      }
  }

  /** FAZ 8: data-scope holds and waits (ids and keys only), for the scheduler and tests. */
  dataScopes(): ReturnType<DataScopeLocks['snapshot']> {
    return this.#locks.snapshot();
  }

  /**
   * FAZ 8 (K-258): the scheduler (package A) takes a task's writer lock BEFORE it starts the
   * task's agent, so the task waits without a model turn (`waitingOn: 'data_scope'`). The run
   * the task opens takes the same lock again under the same holder (re-entrant). Returns false
   * (nothing taken) when another writer of an overlapping scope holds it or waits ahead.
   */
  tryAcquireDataScope(graph: RunGraphBinding): boolean {
    if (graph.dataScope === null) return true;
    return this.#locks.tryAcquire(
      graph.dataScope,
      graphTaskHolder(graph.graphId, graph.graphTaskId),
    );
  }

  /** Waits for the task's writer lock (see `tryAcquireDataScope`); rejects when `signal` fires. */
  acquireDataScope(graph: RunGraphBinding, signal?: AbortSignal): Promise<void> {
    if (graph.dataScope === null) return Promise.resolve();
    return this.#locks.acquire(
      graph.dataScope,
      graphTaskHolder(graph.graphId, graph.graphTaskId),
      signal,
    );
  }

  /** Gives back a lock taken with `tryAcquireDataScope` / `acquireDataScope`. */
  releaseDataScope(graph: RunGraphBinding): void {
    if (graph.dataScope === null) return;
    this.#locks.release(graph.dataScope, graphTaskHolder(graph.graphId, graph.graphTaskId));
  }

  #liveCount(match: (live: LiveRun) => boolean): number {
    let n = 0;
    for (const live of this.#live.values()) if (!live.ended && match(live)) n += 1;
    return n;
  }

  #openRun(
    run: TestRun,
    environment: Environment,
    scoped: {
      scope: RunDataScope | null;
      holder: string | null;
      readOnly?: boolean;
      /** K-320: the environment vault's values. */
      secrets?: ReadonlyMap<string, string>;
    } = {
      scope: null,
      holder: null,
    },
  ): LiveRun {
    const policy = narrowablePolicy(
      this.#guardsOff
        ? this.#o.environments.openPolicyFor(environment)
        : this.#o.environments.policyFor(environment),
    );
    // A reading task's run (and a reverify replay) never changes data, even where the
    // environment would allow it.
    if (scoped.scope?.access === 'read' || scoped.readOnly === true)
      policy.narrow({
        baseUrl: policy.baseUrl,
        allowWrites: false,
        allows: () => true,
        allowsStatic: () => true,
      });
    const live: LiveRun = {
      id: run.id,
      mode: run.mode,
      conversationId: run.conversationId,
      graph:
        typeof run.graphId === 'string' && typeof run.graphTaskId === 'string'
          ? { graphId: run.graphId, graphTaskId: run.graphTaskId }
          : null,
      scope: scoped.scope,
      scopeHolder: scoped.holder,
      agentRunId: run.agentRunId,
      currentAgentId: run.currentAgentId,
      environment,
      policy,
      config: run.browser,
      limits: run.limits,
      vault: new SecretVault(),
      abort: new AbortController(),
      workDir: path.join(this.#o.dataDir, 'workspaces', 'runs', run.id),
      state: run.state,
      browser: null,
      frameOffset: 0,
      frameHigh: 0,
      http: null,
      extraSessions: new Set(),
      chain: Promise.resolve(),
      inFlight: false,
      pauseRequested: false,
      paused: false,
      resume: null,
      resumeTo: 'running',
      waiting: null,
      caseId: null,
      rawActions: new Map(),
      responses: new Map(),
      caseStates: new Map(),
      caseVariables: new Map(),
      bodies: new Set(),
      lastUrl: null,
      passwordFilled: false,
      stepsUsed: 0,
      measurements: new Map(),
      surfaces: new DrivenSurfaces(),
      viewWidth: run.browser.viewport.width,
      appsRead: new Set(),
      deadline: Date.now() + run.limits.maxDurationMs,
      heldMs: null,
      timer: null,
      holdTimer: null,
      agentClock: null,
      ended: false,
      closed: deferred(),
      endRefusal: null,
    };
    for (const [name, value] of scoped.secrets ?? []) live.vault.set(name, value);
    this.#armTimer(live, run.limits.maxDurationMs);
    this.#live.set(run.id, live);
    this.#publish({
      type: 'run.created',
      sessionId: run.conversationId,
      runId: run.id,
      payload: {
        runId: run.id,
        conversationId: run.conversationId,
        agentRunId: run.agentRunId,
      },
    });
    return live;
  }

  #newRun(input: {
    conversationId: string | null;
    agentRunId: string | null;
    title: string;
    task: string;
    mode: TestRun['mode'];
    rerunOf: string | null;
    agents: TestRun['agents'];
    skills: TestRun['skills'];
    environment: Environment;
    browser: BrowserConfig;
    currentAgentId: string | null;
    graph?: { graphId: string; graphTaskId: string } | null;
    scope?: RunDataScope | null;
    /** The run may not change data (a reading scope, a reverify replay). */
    readOnly?: boolean;
    reverifyRound?: number;
  }): TestRun {
    const e = input.environment;
    const run: TestRun = {
      id: randomUUID(),
      conversationId: input.conversationId,
      agentRunId: input.agentRunId,
      title: input.title.slice(0, 200),
      task: input.task.slice(0, 20_000),
      mode: input.mode,
      rerunOf: input.rerunOf,
      state: 'created',
      pausePending: false,
      stateReason: null,
      result: null,
      agents: input.agents,
      skills: input.skills,
      environment: {
        id: e.id,
        name: e.name,
        baseUrl: e.baseUrl,
        kind: e.kind,
        // K-330: with guards off the environment's write switch is not enforced.
        allowWrites:
          (e.allowWrites || this.#guardsOff) &&
          e.kind !== 'production' &&
          input.scope?.access !== 'read' &&
          input.readOnly !== true,
        proxy: e.proxy ?? null,
      },
      browser: input.browser,
      limits: this.#o.limits,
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
      currentAgentId: input.currentAgentId,
      currentCaseId: null,
      currentStep: null,
      summary: null,
      hasSensitiveEvidence: false,
      ...(input.graph
        ? { graphId: input.graph.graphId, graphTaskId: input.graph.graphTaskId }
        : {}),
      ...(input.scope ? { dataScope: input.scope } : {}),
      ...this.#knowledgeOf(input.conversationId),
      ...this.#appBuildsOf(input.agentRunId),
      ...this.#sourcesOf(input.agentRunId, input.conversationId),
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
    };
    this.#store.insertRun(
      run,
      input.reverifyRound !== undefined ? { reverifyRound: input.reverifyRound } : {},
    );
    return run;
  }

  /** K-359: what the run record says about knowledge; nothing when it cannot be told. */
  #knowledgeOf(conversationId: string | null): { knowledge?: RunKnowledge } {
    if (conversationId === null || !this.#o.knowledgeOf) return {};
    try {
      const knowledge = this.#o.knowledgeOf(conversationId);
      return knowledge ? { knowledge } : {};
    } catch {
      return {};
    }
  }

  #appBuildsOf(agentRunId: string | null): { appBuilds?: RunAppBuild[] } {
    const builds = (agentRunId !== null && this.#o.appBuildsOf?.(agentRunId)) || [];
    return builds.length > 0 ? { appBuilds: builds.slice(-APP_BUILDS_MAX) } : {};
  }

  /** K-441: what was read before the run was opened; nothing when nothing was. */
  #sourcesOf(
    agentRunId: string | null,
    conversationId: string | null,
  ): { sources?: RunSource[]; sourceNotes?: RunSourceNote[] } {
    // A saved test replayed by a person looked at no source; those waiting are an agent's.
    if (agentRunId === null) return {};
    // A source list is never worth a run that does not open.
    const read = (): { sources: RunSource[]; notes: RunSourceNote[] } => {
      try {
        return this.#o.sourcesOf?.({ agentRunId, conversationId }) ?? { sources: [], notes: [] };
      } catch {
        return { sources: [], notes: [] };
      }
    };
    const { sources, notes } = read();
    return {
      ...(sources.length > 0 ? { sources: sources.slice(-RUN_SOURCES_MAX) } : {}),
      ...(notes.length > 0 ? { sourceNotes: notes.slice(-RUN_SOURCE_NOTES_MAX) } : {}),
    };
  }

  #dropParked(conversationId: string, entry: ParkedSecrets): void {
    clearTimeout(entry.timer);
    entry.values.clear();
    const left = (this.#parked.get(conversationId) ?? []).filter((other) => other !== entry);
    if (left.length > 0) this.#parked.set(conversationId, left);
    else this.#parked.delete(conversationId);
  }

  /** Keeps secrets for the conversation's next run against `origin`, for a limited time. */
  #park(conversationId: string, origin: string | null, values: Map<string, string>): ParkedSecrets {
    const entry: ParkedSecrets = {
      origin,
      expiresAt: Date.now() + PARKED_SECRET_TTL_MS,
      values,
      timer: setTimeout(() => this.#dropParked(conversationId, entry), PARKED_SECRET_TTL_MS),
    };
    entry.timer.unref();
    this.#parked.set(conversationId, [...(this.#parked.get(conversationId) ?? []), entry]);
    return entry;
  }

  /**
   * Parked secrets go to the run of the same conversation, and only when the run's environment
   * is the one the question was about (a question that named no environment binds to the
   * conversation alone). Expired ones are dropped.
   * FAZ 8 (#381, K-300): a graph task's run hands them to its graph instead, so every task run
   * of that graph gets them (not only the first one to start); then it takes the graph's.
   */
  #adoptParked(live: LiveRun): void {
    if (live.conversationId === null) return;
    const origins = environmentOrigins(live.environment);
    for (const entry of this.#parked.get(live.conversationId) ?? []) {
      if (entry.expiresAt <= Date.now()) {
        this.#dropParked(live.conversationId, entry);
        continue;
      }
      if (entry.origin !== null && !origins.includes(entry.origin)) continue;
      if (live.graph !== null)
        this.#addGraphSecrets(live.graph.graphId, entry.origin, new Map(entry.values));
      else for (const [name, value] of entry.values) live.vault.set(name, value);
      this.#dropParked(live.conversationId, entry);
    }
    if (live.graph === null) return;
    for (const entry of this.#graphSecrets.get(live.graph.graphId)?.entries ?? []) {
      if (entry.origin !== null && !origins.includes(entry.origin)) continue;
      for (const [name, value] of entry.values) live.vault.set(name, value);
    }
  }

  /**
   * FAZ 8 (#381, K-300): keeps secrets for every task run of the graph (memory only) and gives
   * them to its runs that are already live. Returns how to take them back.
   */
  #addGraphSecrets(
    graphId: string,
    origin: string | null,
    values: Map<string, string>,
  ): () => void {
    let held = this.#graphSecrets.get(graphId);
    if (!held) {
      const timer = setTimeout(() => this.forgetGraphSecrets(graphId), GRAPH_SECRET_TTL_MS);
      timer.unref();
      held = { entries: [], timer };
      this.#graphSecrets.set(graphId, held);
    }
    const entry = { origin, values };
    held.entries.push(entry);
    const given: Array<{ live: LiveRun; name: string }> = [];
    for (const live of this.#live.values()) {
      if (live.ended || live.graph?.graphId !== graphId) continue;
      if (origin !== null && !environmentOrigins(live.environment).includes(origin)) continue;
      for (const [name, value] of values) {
        if (!live.vault.has(name)) given.push({ live, name });
        live.vault.set(name, value);
      }
    }
    return () => {
      for (const { live, name } of given) if (!live.ended) live.vault.delete(name);
      const now = this.#graphSecrets.get(graphId);
      if (!now) return;
      now.entries = now.entries.filter((other) => other !== entry);
      entry.values.clear();
      if (now.entries.length === 0) this.forgetGraphSecrets(graphId);
    };
  }

  /**
   * FAZ 8 (#381, K-300): the NAMES of the secrets a task run of the graph would get (the graph's
   * own and those still parked for its conversation). Never the values.
   */
  graphSecretNames(graphId: string, conversationId: string | null = null): string[] {
    const names = new Set<string>();
    for (const entry of this.#graphSecrets.get(graphId)?.entries ?? [])
      for (const name of entry.values.keys()) names.add(name);
    if (conversationId !== null)
      for (const entry of this.#parked.get(conversationId) ?? [])
        if (entry.expiresAt > Date.now()) for (const name of entry.values.keys()) names.add(name);
    return [...names].sort();
  }

  /** FAZ 8 (#381, K-300): the graph is over; its secrets are forgotten (live runs keep theirs). */
  forgetGraphSecrets(graphId: string): void {
    const held = this.#graphSecrets.get(graphId);
    if (!held) return;
    clearTimeout(held.timer);
    for (const entry of held.entries) entry.values.clear();
    this.#graphSecrets.delete(graphId);
  }

  /**
   * `preparing`: is the environment answering? If not the run ends `failed`, open cases
   * `blocked`. Null: it answers. Otherwise the reason the run did not start (K-399: with why the
   * address did not answer, when the probe could tell).
   */
  async #prepare(live: LiveRun): Promise<string | null> {
    this.#setState(live, 'preparing');
    const probed = await this.#o
      .probe(live.environment.baseUrl, live.abort.signal, live.environment.proxy ?? null)
      .catch(() => false);
    if (live.ended) return unreachableReason(live.environment.baseUrl);
    if (probed === true) return null;
    const reason = unreachableReason(
      live.environment.baseUrl,
      probed === false ? null : probed.cause,
    );
    await this.#close(live, {
      state: 'failed',
      reason,
      open: () => ({ result: 'blocked', reason }),
    });
    return reason;
  }

  async start(
    input: Parameters<RunTools['start']>[0],
    caller: RunCaller,
  ): Promise<{ run: TestRun }> {
    const graph = caller.graph ?? null;
    const limits = this.parallelLimits();
    // K-415 (#647): a conversation's own run waits for a slot instead of being refused; a graph
    // task is still refused, its scheduler keeps the order.
    const queues = graph === null && caller.conversationId !== null;
    const assertFree = (slots: 'checked' | 'waited-for' | 'held' = 'checked'): void => {
      if (graph !== null && this.#taskRun(graph))
        throw new ExecutionRefusal(
          'run_exists',
          'Bu görevin zaten süren bir koşusu var; önce onu run.finish ile bitirin.',
        );
      if (graph === null && caller.conversationId !== null && this.active(caller.conversationId))
        throw new ExecutionRefusal(
          'run_exists',
          'Bu konuşmada zaten süren bir koşu var; önce onu run.finish ile bitirin.',
        );
      if (
        slots !== 'waited-for' &&
        this.#live.size + this.#slotsHeld - (slots === 'held' ? 1 : 0) >= this.#o.maxConcurrentRuns
      )
        throw new ExecutionRefusal(
          'too_many_runs',
          `Aynı anda en çok ${this.#o.maxConcurrentRuns} koşu yürütülebilir; sürenlerden biri bitince yeniden deneyin.`,
        );
      if (
        caller.conversationId !== null &&
        this.#liveCount((l) => l.mode === 'agent' && l.conversationId === caller.conversationId) >=
          limits.maxLiveRunsPerConversation
      )
        throw new ExecutionRefusal(
          'conversation_run_limit',
          `Bu konuşmada aynı anda en çok ${limits.maxLiveRunsPerConversation} koşu yürütülebilir; sürenlerden biri bitince yeniden deneyin.`,
        );
      if (
        graph !== null &&
        this.#liveCount((l) => l.graph?.graphId === graph.graphId) >= limits.maxConcurrentExecutors
      )
        throw new ExecutionRefusal(
          'executor_limit',
          `Bu görev grafiğinde aynı anda en çok ${limits.maxConcurrentExecutors} görev koşu yürütebilir; zamanlayıcı sırayı bekletir.`,
        );
    };
    assertFree(queues ? 'waited-for' : 'checked');
    const environment = await this.#o.environments.resolveForRun(input.baseUrl).catch((err) => {
      // K-429: a Test mühendisi's run opens only against a registered environment, and the
      // refusal says who can register it (nobody is sent to an approval they cannot give).
      if (
        err instanceof ExecutionRefusal &&
        err.code === 'environment_unknown' &&
        this.#o.roles?.limitsWork({
          conversationId: caller.conversationId,
          agentRunId: caller.agentRunId,
        }) === true
      )
        throw adminMustRegister(
          typeof err.details.baseUrl === 'string' ? err.details.baseUrl : input.baseUrl,
        );
      throw err;
    });
    const secrets = await this.#environmentSecrets(environment.id);
    assertFree(queues ? 'waited-for' : 'checked'); // the address check waited (DNS): another start may have come first
    // FAZ 8 (K-258): the task's data scope, and its writer lock before anything is recorded.
    let scope: RunDataScope | null = null;
    let holder: string | null = null;
    if (graph !== null) {
      const writable = environment.allowWrites && environment.kind !== 'production';
      const declared = graph.dataScope;
      if (declared !== null && declared.environmentId !== environment.id)
        throw new ExecutionRefusal(
          'data_scope_mismatch',
          `Bu görevin veri kapsamı başka bir ortamın (${declared.environmentId}); ${environment.baseUrl} için koşu açılamaz. Görev yalnız planlandığı ortamda yürür.`,
          { environmentId: environment.id },
        );
      // A task planned without a scope that still opens a run gets the most cautious one: the
      // whole environment, writing where writes are allowed.
      const wanted: RunDataScope = declared ?? {
        environmentId: environment.id,
        account: null,
        access: 'write',
      };
      // Nothing can change data where writes are not allowed: such a run only reads.
      scope = writable ? wanted : { ...wanted, access: 'read' };
      if (scope.access === 'write') {
        holder = graphTaskHolder(graph.graphId, graph.graphTaskId);
        // #423 (K-291): a run that must wait for the lock says so; the graph shows the task
        // waiting on its data scope instead of plainly running.
        const waits = !this.#locks.tryAcquire(scope, holder);
        if (waits) this.#scopeWait(graph, true);
        try {
          if (waits) await this.#locks.acquire(scope, holder, caller.signal);
        } catch (err) {
          if (err instanceof DataScopeWaitAborted)
            throw new ExecutionRefusal(
              'run_not_active',
              'Koşu açılmadı: veri kapsamı kilidi beklenirken çalıştırma durduruldu.',
            );
          throw err;
        } finally {
          if (waits) this.#scopeWait(graph, false);
        }
        try {
          assertFree(); // slots may have filled while the lock was awaited
        } catch (err) {
          this.#locks.release(scope, holder);
          throw err;
        }
      }
    }
    // K-415: from here to the recorded run nothing is awaited, so the held slot cannot be lost.
    const slot = queues ? await this.#awaitSlot(caller.conversationId!, caller.signal) : null;
    let run: TestRun;
    let live: LiveRun;
    try {
      if (slot !== null) assertFree('held'); // the conversation may have opened a run meanwhile
      run = this.#newRun({
        conversationId: caller.conversationId,
        agentRunId: caller.agentRunId,
        title: input.title,
        task: input.task,
        mode: 'agent',
        rerunOf: null,
        agents: [input.agent],
        skills: input.skills.map((skill) => ({
          ...skill,
          agentId: skill.agentId !== undefined ? skill.agentId : input.agent.id,
        })),
        environment,
        browser: {
          ...DEFAULT_BROWSER_CONFIG,
          ...(input.viewport ? { viewport: input.viewport } : {}),
          mobile: input.mobile ?? false,
          headless: input.headed !== true,
        },
        currentAgentId: caller.agentId === '' ? null : caller.agentId,
        graph: graph !== null ? { graphId: graph.graphId, graphTaskId: graph.graphTaskId } : null,
        scope,
      });
      live = this.#openRun(run, environment, { scope, holder, secrets });
      live.openerRunId = caller.runId ?? null;
      if (caller.runId !== undefined && caller.runId !== null) {
        this.#openers.set(run.id, caller.runId);
        while (this.#openers.size > 500) this.#openers.delete(this.#openers.keys().next().value!);
      }
    } catch (err) {
      // Nothing was opened: the lock this start took must not outlive it.
      if (scope !== null && holder !== null) this.#locks.release(scope, holder);
      throw err;
    } finally {
      slot?.(); // the run is live now (or was not opened): the slot is counted there
    }
    const unreachable = await this.#prepare(live);
    if (unreachable !== null)
      throw new ExecutionRefusal(
        'environment_unreachable',
        `${unreachable}. Koşu başlatılamadı; uygulamanın çalıştığını doğrulayın.`,
        // The run is recorded (failed while preparing): the caller can point at it.
        { baseUrl: environment.baseUrl, runId: run.id },
      );
    // Only a run that really started takes the parked secrets: a failed start leaves them.
    this.#adoptParked(live);
    // The run is open and nothing was executed yet: the agent is planning its cases.
    this.#store.updateRun(run.id, { started_at: new Date().toISOString() });
    this.#setState(live, 'planning');
    return { run: this.#run(run.id) };
  }

  async beginCase(
    runId: string,
    input: CaseInput,
    caller: RunCaller,
  ): Promise<{ testCase: TestCase } & Omit<StepEnvelope, 'step'>> {
    const live = this.#requireLive(runId);
    return this.#exclusive(live, async () => {
      await this.#gate(live, caller.signal, caller.agentRunId);
      const agentId = this.#adopt(live, caller);
      if (live.caseId !== null)
        throw new ExecutionRefusal(
          'invalid_state',
          'Açık bir test var; yenisini açmadan önce run.case (action: end) ile kapatın.',
          { caseId: live.caseId },
        );
      // Where the case starts from: a verification replay begins with the same session.
      let state: unknown;
      const session = live.browser;
      if (session && !session.closed)
        try {
          state = await raceAbort(session.storageState(), caller.signal);
        } catch (err) {
          if (caller.signal.aborted) throw err;
          this.#o.logger.warn({ err, runId }, 'session state could not be read at case start');
        }
      this.#assertLive(live);
      this.#markRunning(live);
      const testCase = this.#insertCase(live, input, agentId, 'running', null);
      if (state !== undefined) live.caseStates.set(testCase.id, state);
      if (live.http) live.caseVariables.set(testCase.id, live.http.snapshot());
      live.caseId = testCase.id;
      live.measurements.clear();
      this.#store.updateRun(runId, { current_case_id: testCase.id });
      this.#publishCase(live, testCase.id);
      return { testCase, ...this.#envelope(live) };
    });
  }

  #insertCase(
    live: LiveRun,
    input: CaseInput,
    agentId: string | null,
    state: 'pending' | 'running',
    sourceCaseId: string | null,
  ): TestCase {
    const id = randomUUID();
    this.#store.insertCase({
      testCase: {
        id,
        runId: live.id,
        index: this.#store.nextCaseIndex(live.id),
        title: live.vault.mask(input.title).slice(0, 300),
        kind: input.kind,
        technique: input.technique,
        ...(input.tags !== undefined && input.tags.length > 0 ? { tags: input.tags } : {}),
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
        ...(input.testType !== undefined ? { testType: input.testType } : {}),
        requirement: input.requirement,
        scenarioId: input.scenarioId ?? null,
        requirementIds: input.requirementIds ?? [],
        expected: input.expected,
        state,
        result: null,
        resultReason: null,
        agentId,
        hasSideEffects: false,
        verification: null,
        defect: null,
        counts: { steps: 0, assertions: 0, passed: 0, failed: 0 },
        startedAt: state === 'running' ? new Date().toISOString() : null,
        finishedAt: null,
      },
      startUrl:
        state === 'running' && live.lastUrl !== null ? maskRecordedUrl(live.lastUrl).value : null,
      sourceCaseId,
    });
    return this.#store.getCase(id)!;
  }

  /**
   * K-385: the report fields of a case that is being closed: the agent's, masked and cut, with
   * the platform Studio saw (`surfaces.ts`). `open`: it is the case the tools worked in.
   */
  #reportFields(
    live: LiveRun,
    testCase: TestCase | undefined,
    report: CaseReportInput,
    open: boolean,
  ): CaseReportFields {
    const mask = (text: string): string => live.vault.mask(text);
    const fields = normalizeReportFields(report, mask);
    const claimed = fields.platform ?? testCase?.platform;
    const platform =
      testCase === undefined ? claimed : live.surfaces.platformOf(testCase.kind, claimed, open);
    const version = parseAppVersion(report.appVersion, mask);
    if (version !== undefined && platform !== undefined)
      this.#noteAppVersion(live.id, { platform, version, source: 'agent' });
    return { ...fields, ...(platform !== undefined ? { platform } : {}) };
  }

  /** One version per platform; what was read from the device is never replaced by a claim. */
  #noteAppVersion(runId: string, entry: AppVersion): void {
    const known = this.#store.getRun(runId)?.appVersions ?? [];
    const same = known.find((item) => item.platform === entry.platform);
    if (same?.source === 'device' && entry.source === 'agent') return;
    const next = [...known.filter((item) => item !== same), entry];
    const order = TestPlatform.options;
    next.sort((a, b) => order.indexOf(a.platform) - order.indexOf(b.platform));
    this.#store.updateRun(runId, { app_versions_json: JSON.stringify(next) });
  }

  /**
   * K-385: the version of the app a mobile tool just opened, read from the device in the
   * background. It may arrive after the run ended: the record is completed then.
   */
  #readAppVersion(live: LiveRun, device: string, app: string): void {
    const key = `${device} ${app}`;
    if (this.#o.appVersion === undefined || live.appsRead.has(key)) return;
    live.appsRead.add(key);
    void this.#o
      .appVersion({ device, app })
      .then((read) => {
        const version = parseAppVersion(read);
        // Asked again with the app's next call (it may not have been installed yet).
        if (version === undefined) live.appsRead.delete(key);
        if (version === undefined || !this.#store.getRun(live.id)) return;
        this.#noteAppVersion(live.id, {
          platform: devicePlatform(device),
          version,
          source: 'device',
        });
        this.#publishState(live.id);
      })
      .catch((err: unknown) =>
        this.#o.logger.debug({ err, runId: live.id }, 'app version could not be read'),
      );
  }

  /** Closes a case with a derived result and stores its definition (the recorded actions). */
  async #finishCase(
    live: LiveRun,
    caseId: string,
    derive: (facts: CaseFacts) => Derived,
    closing = false,
    /** K-330: written only with guards off (absent = engine on older and guards-on rows). */
    source: 'agent' | 'engine' | null = null,
    /** K-385: what the agent gave for the report. */
    report: CaseReportInput = {},
  ): Promise<TestCase> {
    const steps = this.#store.listCaseSteps(caseId);
    const derived = derive(toFacts(steps, this.#store.listCaseAssertions(caseId)));
    const record = this.#store.getCaseRecord(caseId);
    const now = new Date().toISOString();
    const fields = this.#reportFields(live, record?.testCase, report, live.caseId === caseId);
    this.#store.updateCase(caseId, {
      ...reportFieldColumns(fields),
      state: 'finished',
      result: derived.result,
      result_reason:
        derived.reason === null ? null : live.vault.mask(derived.reason).slice(0, 2000),
      ...(source !== null ? { verdict_source: source } : {}),
      ...(record?.testCase.startedAt === null ? { started_at: now } : {}),
      finished_at: now,
    });
    if (live.caseId === caseId) {
      live.caseId = null;
      live.measurements.clear();
      live.surfaces.endCase();
      this.#store.updateRun(live.id, { current_case_id: null });
    }
    const plan = planReplay(steps, record?.startUrl ?? null);
    if (record && plan.length > 0) {
      const c = record.testCase;
      try {
        const definition: Omit<NewEvidence, 'runId'> = {
          caseId,
          stepId: null,
          agentId: c.agentId,
          type: 'test_definition',
          title: `Test tanımı: ${c.title}`,
          mediaType: 'application/json',
          extension: 'json',
          data: Buffer.from(
            JSON.stringify(
              {
                case: {
                  id: c.id,
                  title: c.title,
                  kind: c.kind,
                  technique: c.technique,
                  requirement: c.requirement,
                  expected: c.expected,
                },
                actions: plan.flatMap((step) => (step.action ? [step.action] : [])),
                comparisons: plan.flatMap((step) => (step.compare ? [step.compare] : [])),
                startUrl: record.startUrl,
              },
              null,
              2,
            ),
            'utf8',
          ),
          metadata: { actions: plan.length },
        };
        await this.#saveEvidence(live, definition, closing);
      } catch (err) {
        if (!(err instanceof ExecutionRefusal))
          this.#o.logger.warn({ err, runId: live.id }, 'test definition could not be stored');
      }
    }
    this.#publishCase(live, caseId);
    return this.#store.getCase(caseId)!;
  }

  async endCase(
    runId: string,
    input: { outcome?: AgentCaseOutcome; reason?: string; report?: CaseReportInput },
    caller: RunCaller,
  ): Promise<{ testCase: TestCase } & Omit<StepEnvelope, 'step'>> {
    const live = this.#requireLive(runId);
    return this.#exclusive(live, async () => {
      await this.#gate(live, caller.signal, caller.agentRunId);
      this.#adopt(live, caller);
      const caseId = live.caseId;
      if (caseId === null) throw new ExecutionRefusal('no_open_case', 'Kapatılacak açık test yok.');
      if (input.outcome !== undefined && !input.reason?.trim())
        throw new ExecutionRefusal(
          'invalid_state',
          `"${input.outcome}" bildirmek için gerekçe (reason) zorunlu.`,
        );
      const agentOutcome = input.outcome;
      if (agentOutcome !== undefined && this.#guardsOff) {
        // K-330: the agent's own verdict; deterministic assertions stay as evidence only.
        const testCase = await this.#finishCase(
          live,
          caseId,
          (facts) => {
            const failed = facts.assertions.filter(
              (a) => a.source === 'deterministic' && a.status === 'failed',
            ).length;
            const passed = facts.assertions.filter(
              (a) => a.source === 'deterministic' && a.status === 'passed',
            ).length;
            const note =
              agentOutcome === 'passed' && failed > 0
                ? `Ajan kararı. Kayıtta ${failed} başarısız deterministik doğrulama var (kanıt olarak).`
                : agentOutcome === 'failed' && passed > 0 && failed === 0
                  ? `Ajan kararı. Kayıttaki ${passed} deterministik doğrulamanın hepsi geçti (kanıt olarak).`
                  : null;
            const reason = input.reason?.trim() ? input.reason.trim() : null;
            return {
              result: agentOutcome,
              reason: [reason, note].filter((part) => part !== null).join(' ') || null,
            };
          },
          false,
          'agent',
          input.report,
        );
        return { testCase, ...this.#envelope(live) };
      }
      if (agentOutcome === 'passed' || agentOutcome === 'failed')
        throw new ExecutionRefusal(
          'invalid_state',
          'Test sonucunu ajan yazamaz: "geçti" ve "kaldı" yalnız sunucunun ölçtüğü doğrulamalardan türetilir.',
        );
      const testCase = await this.#finishCase(
        live,
        caseId,
        (facts) => deriveCaseResult({ ...facts, outcome: agentOutcome, reason: input.reason }),
        false,
        this.#guardsOff ? 'engine' : null,
        input.report,
      );
      return { testCase, ...this.#envelope(live) };
    });
  }

  /**
   * K-340 (guards off): judges the open case's last Playwright MCP measurement against an
   * expectation and records it as a deterministic assertion on the measurement's own step. The
   * compared value is the tool output Studio recorded from the provider's stream, never text
   * the agent wrote. Refused with guards on (there `browser.assert` / `http.request` measure).
   */
  async checkMeasured(
    runId: string,
    input: {
      description: string;
      source?: MeasureSource | undefined;
      browser?: MeasureBrowser | undefined;
      expect: MeasureExpect;
    },
    caller: RunCaller,
  ): Promise<{
    assertion: Assertion;
    measured: { tool: MeasureSource; browser: MeasureBrowser | null; title: string };
  }> {
    const live = this.#requireLive(runId);
    if (!this.#guardsOff)
      throw new ExecutionRefusal(
        'invalid_state',
        'Ölçülen doğrulama yalnız skill kipinde vardır; burada browser.assert ya da http.request kullanın.',
      );
    // The most recent one it may mean: insertion order is refreshed on every measurement.
    const pick = () => pickMeasurement([...live.measurements.values()], input);
    // The measurement is recorded from the provider's stream, the check arrives as a tool call:
    // give a result that is still being written a moment to land. K-434: also when the check
    // names one browser and only the other one's measurement is there so far.
    const named = input.browser ?? browserNamedIn(input.description);
    const landed = (): boolean => {
      const found = pick();
      if (found === null || found === 'both') return found === 'both';
      return named === null || found.browser === null || found.browser === named;
    };
    for (let waited = 0; !landed() && waited < 10 && !caller.signal.aborted; waited += 1)
      await new Promise((resolve) => setTimeout(resolve, 200));
    return this.#exclusive(live, async () => {
      await this.#gate(live, caller.signal, caller.agentRunId);
      this.#adopt(live, caller);
      const caseId = live.caseId;
      if (caseId === null)
        throw new ExecutionRefusal('no_open_case', 'Açık test yok; önce run.case (begin).');
      const measurement = pick();
      if (measurement === 'both')
        throw new ExecutionRefusal(
          'invalid_state',
          "Bu testte iki tarayıcının da ölçümü var ve doğrulamanın hangisine ait olduğu belli değil; kaydedilmedi. `check.browser` ver: 'desktop' (`playwright`) ya da 'mobile' (`playwright-mobil`).",
        );
      if (measurement === null || measurement.caseId !== caseId) {
        // K-469: a check that gives a browser is never bound to a device's screen listing. When
        // the test holds one, say so: otherwise an agent that gave `browser` by mistake in an
        // app test is only told to measure the screen again, and goes round.
        const screenHint =
          input.browser !== undefined &&
          [...live.measurements.values()].some(
            (one) => one.source === 'screen' && one.caseId === caseId,
          )
            ? ' Cihaz ekranının ölçümü hiçbir tarayıcıya ait değildir; onu doğruluyorsan check.browser verme.'
            : '';
        throw new ExecutionRefusal(
          'invalid_state',
          `${input.browser === undefined ? 'Bu testte kayıtlı ölçüm yok.' : `Bu testte ${input.browser === 'mobile' ? 'mobil tarayıcının (`playwright-mobil`)' : 'masaüstü tarayıcısının (`playwright`)'} kayıtlı ölçümü yok.`} Önce ölç (web: Playwright MCP browser_evaluate ya da browser_network_requests; mobil: mobile_list_elements_on_screen), sonucu gör, sonra doğrula.${screenHint}`,
        );
      }
      const outcome = judgeMeasurement(measurement.source, measurement, input.expect);
      const ordinal = this.#store
        .listCaseAssertions(caseId)
        .filter((row) => row.assertion.stepId === measurement.stepId).length;
      const assertion = this.#recordAssertion(
        { live, caseId, stepId: measurement.stepId },
        ordinal,
        { ...outcome, description: input.description },
        measurement.evidenceIds,
      );
      return {
        assertion,
        measured: {
          tool: measurement.source,
          browser: measurement.browser,
          title: measurement.title,
        },
      };
    });
  }

  async finish(
    runId: string,
    input: {
      summary: string;
      /** K-330 (guards off): the agent's own run verdict; ignored with guards on. */
      verdict?: AgentRunVerdictValue | undefined;
      notes?: string | undefined;
      evidenceRefs?: string[] | undefined;
    },
    caller: RunCaller,
  ): Promise<{ run: TestRun; cases: TestCase[] }> {
    const live = this.#requireLive(runId);
    return this.#exclusive(live, async () => {
      // Only the run's owner closes it: the agent run that drives it (a driverless run waiting
      // for an answer goes to the next top-level agent). A delegated expert works in the run
      // but never ends it for the agent that gave it the work (FAZ 7.1, D-01). The agent run
      // that opened the run may close it too (canlı 25.12: an expert given the work opened the
      // run itself and was refused).
      const owner = live.agentRunId ?? caller.agentRunId;
      const opened =
        live.openerRunId !== undefined &&
        live.openerRunId !== null &&
        caller.runId === live.openerRunId;
      if (caller.runId !== undefined && caller.runId !== null && caller.runId !== owner && !opened)
        throw new ExecutionRefusal(
          'not_owner',
          'Koşuyu yalnız onu açan ya da süren ajan kapatabilir; bu koşuyu başka bir ajan açtı ve bu çağrı verilen işten geldi. Koşu açık kaldı.',
        );
      await this.#gate(live, caller.signal);
      this.#adopt(live, caller);
      const agentVerdict: AgentRunVerdict | null =
        this.#guardsOff && input.verdict !== undefined
          ? {
              verdict: input.verdict,
              notes: input.notes?.trim()
                ? live.vault.mask(input.notes.trim()).slice(0, 8000)
                : null,
              evidenceRefs: (input.evidenceRefs ?? [])
                .slice(0, 50)
                .map((ref) => live.vault.mask(ref).slice(0, 300)),
            }
          : null;
      await this.#close(live, {
        state: 'completed',
        reason: null,
        summary: live.vault.mask(input.summary).slice(0, 8000),
        open: (facts) => deriveCaseResult(facts),
        agentVerdict,
      });
      return { run: this.#run(runId), cases: this.#store.listCases(runId) };
    });
  }

  /**
   * The one way a run ends. Aborts what is in flight, closes the sessions (storing logs and
   * trace), closes open cases with the given policy and writes the final state. A result is
   * set only for `completed`.
   */
  async #close(live: LiveRun, options: CloseOptions): Promise<void> {
    if (live.ended) return;
    live.ended = true;
    live.endRefusal = options.refusal ?? null;
    if (live.timer) clearTimeout(live.timer);
    this.#clearHoldTimer(live);
    this.#releaseAgentClock(live);
    const closing = options.state === 'completed';
    if (closing) {
      live.state = 'verifying';
      this.#store.updateRun(live.id, { state: 'verifying', pause_pending: 0 });
      this.#publishState(live.id);
    }
    live.abort.abort();
    live.paused = false;
    live.pauseRequested = false;
    live.resume?.resolve();
    const now = (): string => new Date().toISOString();
    try {
      this.#store.cancelRunningSteps(live.id, now());
      const owner = { caseId: null, stepId: null, agentId: live.currentAgentId };
      await this.#closeBrowser(live, owner, true);
      for (const session of live.extraSessions) await session.close().catch(() => {});
      live.extraSessions.clear();
      for (const testCase of this.#store.listCases(live.id))
        if (testCase.state !== 'finished')
          await this.#finishCase(live, testCase.id, options.open, true);
      // K-385: a test closed before anything was driven belongs to the run's only screen too.
      const only = live.surfaces.only;
      if (only !== undefined)
        for (const testCase of this.#store.listCases(live.id))
          if (testCase.platform === undefined)
            this.#store.updateCase(testCase.id, { platform: only });
      for (const instruction of this.#store.closeQueuedInstructions(live.id, 'expired', now()))
        this.#publishInstruction(live, instruction);
    } catch (err) {
      this.#o.logger.error({ err, runId: live.id }, 'run did not close cleanly');
    } finally {
      const cases = this.#store.listCases(live.id);
      // K-330: with guards off the agent's verdict (or its cases' verdicts, withdrawn ones left
      // out) is the result; with guards on the server's derivation (K-265) as before.
      const agentMode = closing && this.#guardsOff && live.mode === 'agent';
      const verdict = agentMode ? (options.agentVerdict ?? live.skillVerdict ?? null) : null;
      this.#store.updateRun(live.id, {
        state: options.state,
        state_reason: options.reason === null ? null : options.reason.slice(0, 2000),
        pause_pending: 0,
        result: !closing
          ? null
          : verdict !== null
            ? verdictResult(verdict.verdict)
            : agentMode
              ? agentModeRunResult(cases)
              : deriveRunResult(cases.map((c) => c.result)),
        ...(agentMode
          ? {
              verdict_source:
                verdict !== null || cases.some((c) => c.verdictSource === 'agent')
                  ? 'agent'
                  : 'engine',
              agent_verdict_json: verdict === null ? null : JSON.stringify(verdict),
            }
          : {}),
        current_case_id: null,
        current_step: null,
        question_id: null,
        ...(options.summary !== undefined ? { summary: options.summary } : {}),
        finished_at: now(),
      });
      live.state = options.state;
      live.responses.clear();
      live.rawActions.clear();
      live.caseStates.clear();
      live.caseVariables.clear();
      if (live.mode === 'agent' && this.#guardsOff) {
        if (this.#retiredMasks.size >= 64)
          this.#retiredMasks.delete(this.#retiredMasks.keys().next().value!);
        this.#retiredMasks.set(live.id, {
          mask: live.vault.masker(),
          surfaces: live.surfaces,
          until: Date.now() + RETIRED_MASK_MS,
        });
      }
      this.#clearVault(live);
      // K-258: the next writer of the scope may go once this run's sessions are closed.
      if (live.scope !== null && live.scopeHolder !== null)
        this.#locks.release(live.scope, live.scopeHolder);
      this.#live.delete(live.id);
      this.#wakeSlotQueue(); // K-415: the first waiting conversation may open its run
      rmSync(live.workDir, { recursive: true, force: true });
      this.#publishState(live.id);
      this.#ended(live.id);
      live.closed.resolve();
      this.#o.logger.info({ runId: live.id, state: options.state }, 'test run ended');
    }
  }

  /**
   * A step body the end of the run dropped may still be masking what it produced: the vault is
   * cleared when those bodies have settled (or after a short wait, whichever is first).
   */
  #clearVault(live: LiveRun): void {
    if (live.bodies.size === 0) {
      live.vault.clear();
      return;
    }
    const timer = setTimeout(() => live.vault.clear(), VAULT_DRAIN_MS);
    timer.unref();
    void Promise.allSettled([...live.bodies]).then(() => {
      clearTimeout(timer);
      live.vault.clear();
    });
  }

  /* ------------------------------ browser tools ------------------------------ */

  async open(
    runId: string,
    url: string,
    caller: RunCaller,
  ): Promise<StepEnvelope & { page: ActResult }> {
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'browser', tool: 'browser.open', title: `aç: ${maskRecordedUrl(url).value}` },
      async (ctx) => {
        this.#assertAllowed(ctx.live, url);
        ctx.action = { type: 'browser', spec: { action: 'goto', url } };
        const session = await this.#browser(ctx.live);
        return this.#afterPage(ctx, await session.open(url, ctx.options));
      },
    );
    return { ...envelope, page: value };
  }

  async observe(
    runId: string,
    input: { scope?: Target; maxChars?: number },
    caller: RunCaller,
  ): ReturnType<RunTools['observe']> {
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'observation', tool: 'browser.observe', title: 'sayfayı gözle' },
      async (ctx) => {
        const session = await this.#browser(ctx.live);
        const page = await session.observe({ ...ctx.options, ...input });
        ctx.live.lastUrl = page.url;
        return ctx.live.vault.maskDeep(page);
      },
    );
    return { ...envelope, page: value };
  }

  /** Is the target a password field? Asked before a fill so the value can be kept out of the record. */
  async #isPasswordField(
    session: BrowserSession,
    target: Target,
    options: CallOptions,
  ): Promise<boolean> {
    try {
      return (await session.read(target, 'state', 'type', options)) === 'password';
    } catch {
      return false; // the fill itself reports what is wrong with the target
    }
  }

  async act(runId: string, action: BrowserAction, caller: RunCaller): ReturnType<RunTools['act']> {
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'browser', tool: 'browser.act', title: describeAction(action) },
      async (ctx) => {
        const { live } = ctx;
        if (action.action === 'goto') this.#assertAllowed(live, action.url);
        const session = await this.#browser(live);
        if (action.action === 'viewport') live.viewWidth = action.viewport.width;
        ctx.brittle = usesCss('target' in action ? action.target : undefined);
        let recorded: BrowserAction = action;
        if (
          action.action === 'fill' &&
          (await this.#isPasswordField(session, action.target, ctx.options))
        ) {
          live.passwordFilled = true;
          // A reference stays a reference; a literal value is never recorded.
          if (secretRefs(action.value).length === 0) {
            recorded = { ...action, value: MASKED_VALUE };
            ctx.replay = { masked: true };
            ctx.rawAction = { type: 'browser', spec: action };
          }
        }
        ctx.action = { type: 'browser', spec: recorded };
        try {
          const page = await this.#afterPage(ctx, await session.act(action, ctx.options));
          return { page, problem: null };
        } catch (err) {
          if (!(err instanceof LocatorError)) throw err;
          ctx.failure = err.problem.message;
          return { page: null, problem: live.vault.maskDeep(err.problem) };
        }
      },
    );
    return { ...envelope, ...value };
  }

  async assertUi(
    runId: string,
    input: Parameters<RunTools['assertUi']>[1],
    caller: RunCaller,
  ): Promise<AssertionEnvelope> {
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'assertion', tool: 'browser.assert', title: input.description, needsCase: true },
      async (ctx) => {
        const session = await this.#browser(ctx.live);
        ctx.action = { type: 'ui_assert', spec: input.spec, description: input.description };
        ctx.brittle = usesCss('target' in input.spec ? input.spec.target : undefined);
        const outcome = await session.assert(input.spec, ctx.options);
        const shot = outcome.screenshot
          ? await this.#rawEvidence(ctx, outcome.screenshot, {
              forAssertion: true,
              sensitive: this.#sensitive(ctx.live, session),
            })
          : null;
        if (outcome.status === 'error') ctx.failure = outcome.reason ?? 'Doğrulama ölçülemedi';
        return [
          this.#recordAssertion(
            ctx,
            0,
            {
              type: `ui.${input.spec.type}`,
              description: input.description,
              status: outcome.status,
              expected: outcome.expected,
              actual: outcome.actual,
              reason: outcome.reason,
            },
            shot ? [shot.id] : [],
          ),
        ];
      },
    );
    return { ...envelope, assertions: value };
  }

  async screenshot(
    runId: string,
    input: { title: string; fullPage: boolean },
    caller: RunCaller,
  ): Promise<StepEnvelope & { evidence: Evidence }> {
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'evidence', tool: 'browser.screenshot', title: input.title },
      async (ctx) => {
        const session = await this.#browser(ctx.live);
        const raw = await session.screenshot(input.title, input.fullPage, ctx.options);
        const evidence = await this.#rawEvidence(ctx, raw, {
          sensitive: this.#sensitive(ctx.live, session),
        });
        if (!evidence) throw new ExecutionRefusal('run_not_active', 'Koşu sona erdi.');
        return evidence;
      },
    );
    return { ...envelope, evidence: value };
  }

  async closeBrowser(runId: string, caller: RunCaller): Promise<StepEnvelope> {
    const { value: _value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'control', tool: 'browser.close', title: 'tarayıcıyı kapat' },
      (ctx) =>
        this.#closeBrowser(ctx.live, {
          caseId: ctx.caseId,
          stepId: ctx.stepId,
          agentId: ctx.agentId,
        }),
    );
    // Evidence was attached while the step closed; read it again with its evidence ids.
    return { ...envelope, step: this.#store.getStep(envelope.step.id) ?? envelope.step };
  }

  /* ------------------------------ HTTP tools ------------------------------ */

  async request(
    runId: string,
    input: Parameters<RunTools['request']>[1],
    caller: RunCaller,
  ): ReturnType<RunTools['request']> {
    const { spec } = input;
    const title = input.description || `${spec.method} ${maskRecordedUrl(spec.url).value}`;
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      {
        kind: 'http',
        tool: 'http.request',
        title,
        needsCase: input.assertions.length > 0,
      },
      async (ctx) => {
        const { live } = ctx;
        // K-321: a token request to the identity provider is a login, not a data change. An
        // address with a variable is only known later: the HTTP engine checks it there.
        const target =
          varRefs(spec.url).length === 0 ? resolveAgainst(live.policy.baseUrl, spec.url) : null;
        const authWrite =
          varRefs(spec.url).length > 0 ||
          (target !== null && live.policy.allowsAuthWrite?.(target) === true);
        if (isWriteMethod(spec.method) && !live.policy.allowWrites && !authWrite)
          throw new ExecutionRefusal(
            'writes_not_allowed',
            `Bu ortamda (${live.environment.name}) veri değiştiren istek kapalı: ${spec.method} gönderilmedi.`,
          );
        if (spec.useBrowserSession && live.environment.kind === 'production')
          throw new ExecutionRefusal(
            'browser_session_forbidden',
            `Üretim ortamında (${live.environment.name}) tarayıcı oturumunun kimliği HTTP isteğine aktarılmaz: istek gönderilmedi.`,
          );
        // An address with a variable reference is only known once the HTTP engine resolved it;
        // that engine applies the same policy to the final address and to every redirect.
        if (varRefs(spec.url).length === 0) this.#assertAllowed(live, spec.url);
        ctx.action = { type: 'http', spec, assertions: input.assertions };
        const http = this.#http(live);
        // Asked by the HTTP engine for the resolved address and again for every redirect hop.
        const exchange = await http.request(spec, {
          ...ctx.options,
          ...(spec.useBrowserSession ? this.#sessionAuth(live) : { cookieHeader: null }),
        });
        this.#assertLive(live);
        live.responses.set(ctx.stepId, exchange.response?.json);
        // A token request to an identity-provider origin is a sign-in, not a data write (K-323).
        if (
          exchange.wroteData &&
          live.policy.allowsAuthWrite?.(target ?? exchange.request.url) !== true
        )
          this.#sideEffect(ctx);
        if (exchange.failure !== null) ctx.failure = exchange.failure.message;

        const evidence = await this.#saveEvidence(live, {
          ...this.#exchangeEvidence(http, exchange, title),
          caseId: ctx.caseId,
          stepId: ctx.stepId,
          agentId: ctx.agentId,
        });
        if (!evidence) throw new ExecutionRefusal('run_not_active', 'Koşu sona erdi.');
        const assertions = http
          .check(exchange, input.assertions)
          .map((outcome, ordinal) =>
            this.#recordAssertion(ctx, ordinal, hideCredential(outcome), [evidence.id]),
          );
        // The unmasked JSON is for the engine's own checks only; it is not handed on.
        const shown: HttpExchange = live.vault.maskDeep({
          ...exchange,
          response: exchange.response ? { ...exchange.response, json: undefined } : null,
        });
        return { assertions, exchange: shown, evidence };
      },
    );
    return { ...envelope, ...value };
  }

  /**
   * K-325: where a `useBrowserSession` request of this run takes the logged-in user's auth from:
   * the run's own live browser and, for a graph task, the live browser of another task run of
   * the same graph and environment (the UI task that logged in). Only while that browser is
   * open; never after a run or its browser ended. Asked per hop address; an origin the run's
   * policy does not allow gets nothing.
   */
  #authBrowsers(live: LiveRun): BrowserSession[] {
    if (live.ended) return [];
    const open = (other: LiveRun): BrowserSession[] =>
      other.browser && !other.browser.closed ? [other.browser] : [];
    const own = open(live);
    const graphId = live.graph?.graphId;
    if (graphId === undefined) return own;
    const siblings = [...this.#live.values()].filter(
      (other) =>
        other !== live &&
        !other.ended &&
        other.graph?.graphId === graphId &&
        other.environment.id === live.environment.id,
    );
    return [...own, ...siblings.flatMap(open)];
  }

  /**
   * K-325: the cookie and `Authorization` sources of a `useBrowserSession` request. What they
   * hand on goes into the run's vault first (`browser_session:<origin>`), so every text the run
   * stores or shows masks it; the value itself never reaches the model, an event or the DB.
   */
  #sessionAuth(live: LiveRun): {
    cookieHeader: (url: string) => Promise<string | null>;
    authorizationHeader: (url: string) => Promise<string | null>;
  } {
    const first = async (
      url: string,
      read: (browser: BrowserSession) => Promise<string | null>,
    ): Promise<string | null> => {
      if (!live.policy.allows(url)) return null;
      for (const browser of this.#authBrowsers(live)) {
        const value = await read(browser);
        if (value) return value;
      }
      return null;
    };
    return {
      cookieHeader: async (url) => {
        const value = await first(url, (browser) => browser.cookieHeader(url));
        if (value) vaultSessionCookies(live.vault, new URL(url).origin, value);
        return value;
      },
      authorizationHeader: async (url) => {
        const value = await first(url, (browser) => browser.authorizationHeader(url));
        if (value) vaultSessionBearer(live.vault, new URL(url).origin, value);
        return value;
      },
    };
  }

  /** `http_exchange` evidence in the contract's shape, whatever the HTTP engine produced. */
  #exchangeEvidence(
    http: HttpSession,
    exchange: HttpExchange,
    title: string,
  ): Omit<NewEvidence, 'runId' | 'caseId' | 'stepId' | 'agentId'> {
    const raw = http.evidence(exchange, title);
    let data = raw.data;
    let conforms: boolean;
    try {
      conforms = HttpExchangeContent.safeParse(JSON.parse(raw.data.toString('utf8'))).success;
    } catch {
      conforms = false;
    }
    if (!conforms) {
      const { request, response, failure, durationMs, startedAt, browserSession } = exchange;
      const content: HttpExchangeContent = {
        ...(browserSession ? { browserSession } : {}),
        request,
        response: response
          ? {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
              body: response.body,
              sizeBytes: response.sizeBytes,
              truncated: response.truncated,
            }
          : null,
        failure,
        durationMs,
        startedAt,
      };
      data = Buffer.from(JSON.stringify(content, null, 2), 'utf8');
    }
    return {
      type: 'http_exchange',
      title: raw.title,
      mediaType: 'application/json',
      extension: 'json',
      data,
      sensitive: raw.sensitive,
      metadata: raw.metadata,
    };
  }

  async loadOpenApi(
    runId: string,
    source: { url: string } | { document: string },
    caller: RunCaller,
  ): ReturnType<RunTools['loadOpenApi']> {
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      {
        kind: 'http',
        tool: 'http.openapi',
        title:
          'url' in source ? `OpenAPI: ${maskRecordedUrl(source.url).value}` : 'OpenAPI belgesi',
      },
      (ctx) => {
        if ('url' in source) {
          this.#assertAllowed(ctx.live, source.url);
          // Kept so a replay can load the document again (a read).
          const recorded = maskRecordedUrl(source.url);
          ctx.replay = {
            openapi: { url: recorded.value },
            ...(recorded.masked ? { masked: true } : {}),
          };
        } else
          ctx.replay = {
            openapi: {
              document: source.document.length <= OPENAPI_KEPT_CHARS ? source.document : null,
            },
          };
        return this.#http(ctx.live).loadOpenApi(source, ctx.options);
      },
    );
    return { ...envelope, ...value };
  }

  /* ------------------------------ comparison, judgement ------------------------------ */

  async compare(
    runId: string,
    input: Parameters<RunTools['compare']>[1],
    caller: RunCaller,
  ): Promise<AssertionEnvelope> {
    const record: CompareRecord = {
      description: input.description,
      ui: input.ui,
      api: input.api,
      match: input.match ?? 'equals',
    };
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'assertion', tool: 'test.compare', title: input.description, needsCase: true },
      async (ctx) => {
        const { live } = ctx;
        if (!live.responses.has(input.api.stepId))
          throw new ExecutionRefusal(
            'invalid_state',
            'api.stepId bu koşudaki bir http.request adımı olmalı.',
            { stepId: input.api.stepId },
          );
        ctx.replay = { compare: record };
        ctx.brittle = usesCss(input.ui.target);
        const session = await this.#browser(live);
        const ui = await session.read(input.ui.target, input.ui.read, input.ui.name, ctx.options);
        this.#assertLive(live);
        const outcome = evaluateCompare(
          record,
          ui,
          readPath(live.responses.get(input.api.stepId), input.api.path),
        );
        if (outcome.status === 'error') ctx.failure = outcome.reason;
        const shot = await this.#rawEvidence(
          ctx,
          await session.screenshot(input.description, false, ctx.options),
          { forAssertion: true, sensitive: this.#sensitive(live, session) },
        );
        return [this.#recordAssertion(ctx, 0, outcome, shot ? [shot.id] : [])];
      },
    );
    return { ...envelope, assertions: value };
  }

  async judgement(
    runId: string,
    input: Parameters<RunTools['judgement']>[1],
    caller: RunCaller,
  ): Promise<AssertionEnvelope> {
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      { kind: 'assertion', tool: 'test.judgement', title: input.description, needsCase: true },
      (ctx) =>
        Promise.resolve([
          // A model's opinion: recorded apart, always `inconclusive`, never part of a result.
          this.#recordAssertion(
            ctx,
            0,
            {
              type: 'judgement',
              description: input.description,
              status: 'inconclusive',
              expected: null,
              actual: { verdict: input.verdict, reasoning: input.reasoning },
              reason: null,
            },
            [],
            'ai_judgement',
          ),
        ]),
    );
    return { ...envelope, assertions: value };
  }

  /* ------------------------------ verification ------------------------------ */

  async verify(
    runId: string,
    input: { caseId: string; attempts: number; allowSideEffects: boolean },
    caller: RunCaller,
  ): ReturnType<RunTools['verify']> {
    const target = this.#store.getCaseRecord(input.caseId);
    if (!target || target.testCase.runId !== runId)
      throw new ExecutionRefusal('invalid_state', 'Bu koşuda böyle bir test yok.');
    if (target.testCase.state !== 'finished' || target.testCase.result !== 'failed')
      throw new ExecutionRefusal(
        'invalid_state',
        'Yalnız bitmiş ve sonucu "failed" olan test yeniden doğrulanır.',
      );
    const { value, ...envelope } = await this.#step(
      runId,
      caller,
      {
        kind: 'verification',
        tool: 'test.verify',
        title: `yeniden doğrula: ${target.testCase.title}`,
        caseId: input.caseId,
      },
      async (ctx) => {
        const { live } = ctx;
        const back = live.state;
        this.#setState(live, 'verifying');
        try {
          const { verification, technical } = await this.#verifyCase(ctx, input);
          this.#assertLive(live);
          // Withdrawn by the user while the replay ran: the retraction stands.
          const current = this.#store.getCase(input.caseId);
          if (current && current.result !== 'failed') return { testCase: current, verification };
          const adjusted = applyVerification(
            { result: 'failed', reason: target.testCase.resultReason },
            verification,
            technical,
          );
          // K-330b: with guards off the replay is evidence only; the agent's result and reason
          // are never changed by a Studio step.
          this.#store.updateCase(input.caseId, {
            verification_json: JSON.stringify(verification),
            ...(this.#guardsOff
              ? {}
              : {
                  result: adjusted.result,
                  result_reason:
                    adjusted.reason === null
                      ? null
                      : live.vault.mask(adjusted.reason).slice(0, 2000),
                }),
          });
          this.#publishCase(live, input.caseId);
          return { testCase: this.#store.getCase(input.caseId)!, verification };
        } finally {
          if (!live.ended && live.state === 'verifying') this.#setState(live, back);
        }
      },
    );
    return { ...envelope, ...value };
  }

  /**
   * Replays a failed case without a model. Every attempt starts in a fresh context seeded with
   * the session state the case started from. An attempt reproduces the failure only when the
   * same assertion fails again with the same observed value; failing differently (another
   * status code, a missing element instead of a wrong text) says nothing about the recorded
   * failure and counts as a divergent, technical attempt.
   */
  async #verifyCase(
    ctx: StepContext,
    input: { caseId: string; attempts: number; allowSideEffects: boolean },
  ): Promise<{ verification: FailureVerification; technical: number }> {
    const { live } = ctx;
    const record = this.#store.getCaseRecord(input.caseId)!;
    // While the run lives, a step whose record was masked is replayed from the action as given.
    const plan = planReplay(this.#store.listCaseSteps(input.caseId), record.startUrl).map(
      (step) => {
        const raw = step.stepId === null ? undefined : live.rawActions.get(step.stepId);
        return step.masked && raw ? { ...step, action: raw, masked: false } : step;
      },
    );
    /** The recorded failures: assertion key → what was observed (as recorded, masked). */
    const observed = new Map<string, string>();
    for (const { assertion: a, ordinal } of this.#store.listCaseAssertions(input.caseId))
      if (a.source === 'deterministic' && a.status === 'failed')
        observed.set(assertionKey(a.stepId, ordinal), JSON.stringify(a.actual ?? null));
    const seen = (actual: Json): string => JSON.stringify(live.vault.maskDeep(actual ?? null));
    const blocker = replayBlocker(plan, {
      hasSideEffects: record.testCase.hasSideEffects,
      allowSideEffects: input.allowSideEffects,
      hasSecret: (name) => live.vault.has(name),
    });
    const verifiedAt = (): string => new Date().toISOString();
    if (blocker !== null)
      return {
        technical: 0,
        verification: {
          attempts: 0,
          failures: 0,
          reproducibility: 'not_verified',
          classification: 'inconclusive',
          note: blocker,
          verifiedAt: verifiedAt(),
        },
      };

    const seed = live.caseStates.get(input.caseId);
    const variables = live.caseVariables.get(input.caseId);
    const outcomes: AttemptOutcome[] = [];
    const lines: string[] = [];
    let shot: RawEvidence | null = null;
    const attempts = Math.min(5, Math.max(1, Math.trunc(input.attempts)));
    for (let n = 1; n <= attempts; n += 1) {
      let session: BrowserSession | null = null;
      let http: HttpSession | null = null;
      const id = randomUUID();
      const browser = async (): Promise<BrowserSession> => {
        if (!session) {
          ensurePrivateDir(live.workDir);
          session = await this.#o.browser.createSession({
            runId: id,
            config: { ...live.config, trace: false },
            policy: live.policy,
            workDir: live.workDir,
            ...(seed !== undefined ? { storageState: seed } : {}),
          });
          live.extraSessions.add(session);
        }
        return session;
      };
      const driver = createSessionDriver({
        browser,
        // Starts with the variables earlier cases had extracted when this case began.
        http: () =>
          (http ??= this.#o.http.createSession({
            runId: id,
            policy: live.policy,
            ...(variables !== undefined ? { variables } : {}),
          })),
        // An HTTP-only case that used the browser's cookies gets them from the seeded context.
        cookieBrowser: async () => (seed !== undefined ? browser() : session),
        // K-325: a bearer exists only once the page sent one; a seeded context that has not
        // loaded the app has none, so the run's own live session (same run) is asked next.
        authorization: async (url) => {
          if (live.environment.kind === 'production') return null;
          const own = session ? await session.authorizationHeader(url) : null;
          if (own) vaultSessionBearer(live.vault, new URL(url).origin, own);
          return own ?? this.#sessionAuth(live).authorizationHeader(url);
        },
        options: ctx.options,
      });
      try {
        const attempt = await replayCase(plan, driver, ctx.options.signal);
        const again = attempt.assertions.filter((a) => observed.has(a.key));
        const failedAgain = again.filter((a) => a.status === 'failed');
        const reproduced = failedAgain.find((a) => observed.get(a.key) === seen(a.actual));
        const divergent = reproduced ? undefined : failedAgain[0];
        const unmeasured = again.find((a) => a.status === 'error');
        const technical = reproduced
          ? null
          : divergent
            ? `${divergent.description}: farklı biçimde başarısız oldu (ilk koşuda gözlenen ${(observed.get(divergent.key) ?? '').slice(0, 120)}, yinelemede ${seen(divergent.actual).slice(0, 120)}); kayıtlı başarısızlığın yinelenmesi sayılmaz`
            : (attempt.technical ??
              (unmeasured
                ? `${unmeasured.description}: ${unmeasured.reason ?? 'ölçülemedi'}`
                : null));
        outcomes.push({ reproduced: reproduced !== undefined, technical });
        shot ??= reproduced?.screenshot ?? null;
        lines.push(
          `Yineleme ${n}: ${reproduced ? `başarısızlık yinelendi (${reproduced.description}: ${reproduced.reason ?? ''})` : technical !== null ? `teknik hata (${technical})` : 'başarısızlık görülmedi'}`,
        );
      } finally {
        const opened = session as BrowserSession | null;
        if (opened) {
          live.extraSessions.delete(opened);
          await opened.close().catch(() => {});
        }
      }
    }

    const { technical: technicalAttempts, ...classified } = classifyAttempts(outcomes);
    const firstTechnical = outcomes.find((o) => o.technical !== null)?.technical;
    const note =
      classified.classification === 'product_defect'
        ? `Başarısızlık ${classified.attempts} yinelemenin hepsinde aynı doğrulamada, aynı gözlemle yinelendi.`
        : classified.classification === 'flaky'
          ? `Başarısızlık ${classified.attempts} yinelemenin ${classified.failures} tanesinde görüldü${technicalAttempts > 0 ? `; ${technicalAttempts} yineleme teknik nedenle tamamlanamadı (${firstTechnical ?? 'bilinmiyor'})` : ''}.`
          : classified.classification === 'technical'
            ? `Doğrulanamadı; yineleme teknik nedenle tamamlanamadı: ${firstTechnical ?? 'bilinmiyor'}`
            : 'Başarısızlık yinelemelerde görülmedi.';
    await this.#saveEvidence(live, {
      caseId: input.caseId,
      stepId: ctx.stepId,
      agentId: ctx.agentId,
      type: 'log',
      title: 'Yeniden doğrulama kaydı',
      mediaType: 'text/plain',
      extension: 'txt',
      data: Buffer.from([...lines, '', note].join('\n'), 'utf8'),
      metadata: { attempts: classified.attempts, failures: classified.failures },
    });
    if (shot)
      await this.#rawEvidence({ ...ctx, caseId: input.caseId }, shot, { forAssertion: true });
    return {
      technical: technicalAttempts,
      verification: {
        ...classified,
        note: live.vault.mask(note).slice(0, 2000),
        verifiedAt: verifiedAt(),
      },
    };
  }

  reportDefect(
    runId: string,
    caseId: string,
    defect: Parameters<RunTools['reportDefect']>[2],
    caller: RunCaller,
  ): Promise<{ testCase: TestCase }> {
    const live = this.#requireLive(runId);
    this.#adopt(live, caller);
    const testCase = this.#store.getCase(caseId);
    if (!testCase || testCase.runId !== runId)
      return Promise.reject(new ExecutionRefusal('invalid_state', 'Bu koşuda böyle bir test yok.'));
    const verification = testCase.verification;
    if (verification?.classification !== 'product_defect')
      return Promise.reject(
        new ExecutionRefusal(
          'invalid_state',
          'Hata kaydı yalnız test.verify ile "product_defect" olarak sınıflanan test için yazılır.',
        ),
      );
    const evidenceIds = [
      ...new Set(
        this.#store
          .listCaseAssertions(caseId)
          .filter(({ assertion: a }) => a.source === 'deterministic' && a.status === 'failed')
          .flatMap(({ assertion }) => assertion.evidenceIds),
      ),
    ];
    this.#store.updateCase(caseId, {
      defect_json: JSON.stringify(
        live.vault.maskDeep({
          ...defect,
          environment: `${live.environment.name} (${live.environment.baseUrl})`,
          reproducibility: verification.reproducibility,
          evidenceIds,
        }),
      ),
    });
    this.#publishCase(live, caseId);
    return Promise.resolve({ testCase: this.#store.getCase(caseId)! });
  }

  /* ------------------------------ retraction ------------------------------ */

  /**
   * Withdraws the failure of a wrongly built test: the expectation was the mistake, not the
   * product. The engine cannot know that, so somebody says it, with a reason. Only
   * failed → inconclusive, once (afterwards the case is no longer `failed`). The failed
   * assertions and their evidence are not touched; a defect report is removed.
   */
  #retract(
    run: TestRun,
    caseId: string,
    reason: string,
  ): { testCase: TestCase } | { missing: true } | { problem: string } {
    const testCase = this.#store.getCase(caseId);
    if (!testCase || testCase.runId !== run.id) return { missing: true };
    if (testCase.state !== 'finished' || testCase.result !== 'failed')
      return {
        problem:
          'Yalnız bitmiş ve sonucu "failed" olan test geri çekilir (bir test en çok bir kez geri çekilir; "passed" test geri çekilmez).',
      };
    const text = reason.trim();
    if (text.length < 20)
      return {
        problem:
          'Geri çekme gerekçesi en az 20 karakter olmalı ve testte neyin yanlış olduğunu söylemeli.',
      };
    const previous = testCase.verification;
    const verification: FailureVerification = previous
      ? { ...previous, classification: 'test_error' }
      : {
          attempts: 0,
          failures: 0,
          reproducibility: 'not_verified',
          classification: 'test_error',
          note: 'Yineleme yapılmadan geri çekildi.',
          verifiedAt: new Date().toISOString(),
        };
    this.#store.updateCase(caseId, {
      result: 'inconclusive',
      result_reason: `Geri çekildi: ${text}`.slice(0, 2000),
      verification_json: JSON.stringify(verification),
      defect_json: null,
      // K-385: both spoke of the withdrawn result; the reason above is the report's line now.
      summary: null,
      product_question: null,
    });
    // A finished run's result was derived from its cases: derive it again.
    if (run.state === 'completed')
      this.#store.updateRun(run.id, {
        result: deriveRunResult(this.#store.listCases(run.id).map((c) => c.result)),
      });
    this.#publish({
      type: 'run.case.updated',
      sessionId: run.conversationId,
      runId: run.id,
      payload: {
        runId: run.id,
        caseId,
        state: 'finished',
        result: 'inconclusive',
        agentId: this.#store.getCase(caseId)?.agentId ?? null,
      },
    });
    this.#publishState(run.id);
    return { testCase: this.#store.getCase(caseId)! };
  }

  /** The agent withdraws its own mistaken failure (`run.case`, `action: 'retract'`). */
  retractCase(
    runId: string,
    caseId: string,
    reason: string,
    caller: RunCaller,
  ): Promise<{ testCase: TestCase; run: TestRun }> {
    const live = this.#requireLive(runId);
    if (live.mode !== 'agent' || caller.conversationId !== live.conversationId)
      return Promise.reject(
        new ExecutionRefusal(
          'invalid_state',
          'Bu koşunun testini yalnız koşuyu süren ajan geri çeker.',
        ),
      );
    return this.#exclusive(live, async () => {
      await this.#gate(live, caller.signal, caller.agentRunId);
      this.#adopt(live, caller);
      const outcome = this.#retract(this.#run(runId), caseId, live.vault.mask(reason));
      if ('missing' in outcome)
        throw new ExecutionRefusal('invalid_state', 'Bu koşuda böyle bir test yok.');
      if ('problem' in outcome) throw new ExecutionRefusal('invalid_state', outcome.problem);
      return { testCase: outcome.testCase, run: this.#run(runId) };
    });
  }

  /** The user withdraws a failure (`POST …/cases/:caseId/retract`); also after the run ended. */
  retractByUser(runId: string, caseId: string, reason: string): { run: TestRun; case: TestCase } {
    const live = this.#live.get(runId);
    const outcome = this.#retract(
      this.#run(runId),
      caseId,
      live ? live.vault.mask(reason) : reason,
    );
    if ('missing' in outcome) throw new NotFoundError('Test bulunamadı');
    if ('problem' in outcome) throw new ConflictError(outcome.problem);
    return { run: this.#run(runId), case: outcome.testCase };
  }

  /* ------------------------------ user input ------------------------------ */

  async checkEnvironment(
    baseUrl: string,
    work?: { conversationId: string | null; wantsWrites?: boolean },
  ): Promise<void> {
    const origin = await this.#o.environments.assertApprovable(baseUrl);
    // K-429: a Test mühendisi is not asked what their answer could not do.
    if (work === undefined || this.#o.roles?.limitsWork(work) !== true) return;
    const existing = this.#o.environments.find(origin);
    if (!existing) throw adminMustRegister(origin);
    if (work.wantsWrites === true && !existing.allowWrites && existing.kind !== 'production')
      throw new ExecutionRefusal(
        ENVIRONMENT_ADMIN_ONLY,
        `"${existing.name}" (${existing.baseUrl}) yalnız okumaya izinli ve yazma iznini yalnız yönetici açar. Bu kişi için onay sorulamaz.`,
        { baseUrl: existing.baseUrl },
      );
  }

  waitForInput(runId: string, questionId: string): void {
    const live = this.#requireLive(runId);
    if (live.state !== 'waiting_for_input' && live.state !== 'paused') live.resumeTo = live.state;
    live.waiting = questionId;
    this.#store.updateRun(runId, { question_id: questionId });
    if (!live.paused) this.#setState(live, 'waiting_for_input');
  }

  /**
   * The user answered (or dismissed) a question. Secrets go to the vault of the run that asked,
   * or are parked for the conversation's next run; an environment decision goes to the
   * environment registry; the run that waited goes on. Returns how to take all of it back.
   * Without an environment answer nothing here waits: the effects are in place on return.
   */
  async resumeAfterInput(
    questionId: string,
    answers: Parameters<RunTools['resumeAfterInput']>[1],
    options: { dismissed?: boolean; cancelReason?: string } = {},
  ): Promise<InputReceipt> {
    const conversationId = this.#store.questionConversation(questionId);
    const undo: (() => void)[] = [];
    const receipt: InputReceipt = {
      approvals: [],
      rollback: () => {
        for (const step of undo.splice(0).reverse())
          try {
            step();
          } catch (err) {
            this.#o.logger.error({ err, questionId }, 'an answer could not be taken back');
          }
      },
    };
    /** The environment the question was about: parked secrets are for that one only. */
    let origin: string | null = null;
    for (const answer of answers) {
      if (answer.kind !== 'environment' || answer.baseUrl === undefined) continue;
      origin ??= httpOriginOf(answer.baseUrl);
      if (answer.value !== 'allow' && answer.value !== 'allow_read_only') continue;
      const before = this.#o.environments.find(answer.baseUrl);
      // K-429: a Test mühendisi's "allow" neither registers an environment nor opens writes on
      // one. An answer that would change nothing (the environment is there, as permitted as the
      // answer asks) goes on; any other is refused as a whole and the question stays open.
      if (
        this.#o.roles?.limitsWork({ conversationId }) === true &&
        (!before ||
          (answer.value === 'allow' && !before.allowWrites && before.kind !== 'production'))
      ) {
        receipt.rollback();
        this.#o.roles.record('refused', {
          userId: currentActor()?.id ?? null,
          route: 'answer environment',
          targetId: before?.id ?? null,
        });
        throw new RoleForbiddenError(
          before
            ? `"${before.name}" ortamında veri değiştirme iznini yalnız yönetici açar. "Yalnız okuma" ya da "Reddet" yanıtını verebilirsin.`
            : `${origin ?? answer.baseUrl} kayıtlı bir test ortamı değil; ortamı bir yöneticinin eklemesi gerekir. Soruyu "Reddet" yanıtıyla kapatabilirsin.`,
        );
      }
      const approved = await this.#o.environments.approve(answer.baseUrl, answer.value === 'allow');
      if (!approved) {
        // Nothing of this answer takes effect: an approval that registers nothing is refused
        // as a whole, so nobody is told "approved". The question stays open (it can be denied).
        receipt.rollback();
        this.#o.logger.warn(
          { questionId },
          'environment approval for an address that cannot be one',
        );
        throw new AppError(
          'environment_forbidden',
          409,
          `${answer.baseUrl} test ortamı olamaz (Studio'nun kendi adresi ya da http(s) olmayan bir adres); onay kaydedilmedi. Soru açık kaldı: "Reddet" yanıtıyla kapatabilirsiniz.`,
        );
      }
      undo.push(() => this.#o.environments.revert(before, approved));
      receipt.approvals.push({
        id: answer.id,
        baseUrl: approved.baseUrl,
        allowWrites: approved.allowWrites && approved.kind !== 'production',
      });
    }
    // K-369: a durable secret is also written to the vault of the environment it was asked for.
    // The run gets it under the vault's name too: a run that started with the old value of that
    // entry goes on with the new one.
    const entries = new Map<string, string>();
    const secrets = this.#o.environmentSecrets;
    for (const answer of answers) {
      if (answer.kind !== 'secret' || answer.secretName === undefined) continue;
      if (answer.saveTo === undefined || !secrets?.set) continue;
      const found = await this.#vaultEntry(answer.saveTo, answer.secretName);
      if (found === null) continue;
      const { environment, entry, overwrites } = found;
      try {
        const before = overwrites ? (await secrets.values(environment.id)).get(entry) : undefined;
        await secrets.set(environment.id, entry, answer.value);
        undo.push(() => {
          const back =
            before === undefined
              ? (secrets.delete?.(environment.id, entry) ?? Promise.resolve(false))
              : secrets.set!(environment.id, entry, before);
          void back.catch((err: unknown) =>
            this.#o.logger.error(
              { questionId, reason: err instanceof Error ? err.name : 'error' },
              'a vault entry could not be put back',
            ),
          );
        });
        (receipt.saved ??= []).push({
          id: answer.id,
          environmentId: environment.id,
          environmentName: environment.name,
          entry,
          overwrote: overwrites,
        });
        entries.set(answer.id, entry);
      } catch (err) {
        // Never the value: only that it could not be stored. The run still gets the answer.
        this.#o.logger.warn(
          { questionId, reason: err instanceof Error ? err.name : 'error' },
          'an answered secret could not be stored in the environment vault',
        );
      }
    }
    // FAZ 8 (#381, K-300): a graph task's secret is the graph's: every task run of it (live now
    // or started later) gets it, the conversation's own run does not.
    const asker = this.#store.questionGraph(questionId);
    if (asker !== null) {
      const values = new Map<string, string>();
      for (const answer of answers)
        if (answer.kind === 'secret' && answer.secretName !== undefined) {
          values.set(answer.secretName, answer.value);
          const entry = entries.get(answer.id);
          if (entry !== undefined) values.set(entry, answer.value);
        }
      if (values.size > 0) {
        // Bound to the environment the task already runs against, when it has one.
        const ran = this.#store.listGraphRuns(asker.graphId, asker.graphTaskId)[0];
        const bound = origin ?? (ran ? httpOriginOf(ran.environment.baseUrl) : null);
        undo.push(this.#addGraphSecrets(asker.graphId, bound, values));
      }
      return receipt;
    }
    const live =
      [...this.#live.values()].find((l) => !l.ended && l.waiting === questionId) ??
      [...this.#live.values()].find(
        (l) =>
          !l.ended &&
          l.mode === 'agent' &&
          l.graph === null &&
          conversationId !== null &&
          l.conversationId === conversationId,
      );
    const parked = new Map<string, string>();
    for (const answer of answers) {
      if (answer.kind !== 'secret' || answer.secretName === undefined) continue;
      const name = answer.secretName;
      if (live) {
        const entry = entries.get(answer.id);
        for (const key of entry !== undefined && entry !== name ? [name, entry] : [name]) {
          const had = live.vault.has(key);
          const old = had ? live.vault.resolve(`{{secret:${key}}}`) : '';
          live.vault.set(key, answer.value);
          undo.push(() => (had ? live.vault.set(key, old) : live.vault.delete(key)));
        }
      } else parked.set(name, answer.value);
    }
    if (parked.size > 0 && conversationId !== null) {
      const entry = this.#park(conversationId, origin, parked);
      undo.push(() => this.#dropParked(conversationId, entry));
    }
    if (!live || live.waiting !== questionId) return receipt;

    if (options.cancelReason !== undefined) {
      // D-06: the message that asked was superseded; nobody will answer this question.
      const why = options.cancelReason;
      await this.#close(live, {
        state: 'cancelled',
        reason: why,
        refusal: new ExecutionRefusal('run_not_active', why),
        open: () => ({ result: 'cancelled', reason: why }),
      });
      return receipt;
    }
    if (options.dismissed === true && live.agentRunId === null) {
      // Nobody will answer and no agent turn is driving the run: it ends here, with its facts.
      const why = 'Koşunun beklediği soru yanıtsız kapatıldı; koşuyu sürdürecek ajan yok.';
      await this.#close(live, {
        state: 'completed',
        reason: why,
        open: (facts) => deriveUnfinishedCase(facts, `Test kapatılmadı: ${why}`),
      });
      return receipt;
    }
    live.waiting = null;
    this.#store.updateRun(live.id, { question_id: null });
    if (live.state === 'waiting_for_input')
      this.#setState(live, live.resumeTo === 'waiting_for_input' ? 'running' : live.resumeTo);
    undo.push(() => {
      if (live.ended) return;
      live.waiting = questionId;
      this.#store.updateRun(live.id, { question_id: questionId });
      if (!live.paused && live.state !== 'waiting_for_input') {
        live.resumeTo = live.state;
        this.#setState(live, 'waiting_for_input');
      }
    });
    return receipt;
  }

  /**
   * An agent turn ended. A run must not stay open without a driver: unless it waits for the
   * user's answer, the run this turn drove (or the driverless run of the turn's conversation)
   * is closed, with the reason.
   */
  async agentRunEnded(
    agentRunId: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    reason: string | null,
    cause?: { usageLimit?: { resetsAt: string | null } },
  ): Promise<void> {
    const all = [...this.#live.values()].filter((l) => !l.ended);
    let live = all.find((l) => l.agentRunId === agentRunId);
    if (!live) {
      // A run that resumed after an answer and was never touched by the turn that followed.
      const conversationId = this.#store.agentRunConversation(agentRunId);
      if (conversationId !== null)
        live = all.find(
          (l) =>
            l.mode === 'agent' &&
            l.graph === null &&
            l.agentRunId === null &&
            l.conversationId === conversationId,
        );
    }
    if (!live) return;
    if (live.blockedWhy !== undefined) return this.#closeBlocked(live);
    if (outcome === 'completed' && live.waiting !== null) {
      // The agent asked the user and ended its turn: the run stays open for the answer.
      if (live.agentRunId !== null) {
        live.agentRunId = null;
        this.#store.updateRun(live.id, { agent_run_id: null });
      }
      return;
    }
    const why =
      outcome === 'completed'
        ? 'Ajan koşuyu run.finish ile kapatmadan yanıtını bitirdi.'
        : outcome === 'cancelled'
          ? 'Ajan çalıştırması durduruldu.'
          : outcome === 'failed'
            ? // #653: a known cause is said in the engine's own words, which the report reads back.
              cause?.usageLimit !== undefined
              ? usageLimitReason(cause.usageLimit.resetsAt)
              : `Ajan çalıştırması başarısız oldu${reason ? `: ${reason}` : '.'}`
            : 'Ajan çalıştırması kesildi.';
    await this.#close(live, {
      state: outcome === 'completed' ? 'completed' : outcome === 'interrupted' ? 'error' : outcome,
      reason: live.vault.mask(why),
      open: (facts) =>
        outcome === 'cancelled'
          ? { result: 'cancelled', reason: why }
          : outcome === 'interrupted'
            ? { result: 'error', reason: why }
            : deriveUnfinishedCase(facts, `Test kapatılmadı: ${why}`),
    });
  }

  /* ------------------------------ K-330 skill mode ------------------------------ */

  skillSecrets(runId: string): Array<[string, string]> {
    const live = this.#live.get(runId);
    if (!live || live.ended) return [];
    return live.vault
      .names()
      .map((name): [string, string] => [name, live.vault.resolve(`{{secret:${name}}}`)])
      .filter(([, value]) => value !== '');
  }

  skillAdopt(runId: string, entries: ReadonlyArray<readonly [string, string]>): void {
    const live = this.#live.get(runId);
    if (!live || live.ended) return;
    for (const [name, value] of entries)
      if (value !== '' && !live.vault.has(name)) live.vault.set(name, value);
  }

  /**
   * #508 (K-330b fast path): the vault a skill-mode executor's Playwright MCP starts with when
   * no test run is live yet (the executor opens its run itself, later). #514: `text` is the
   * user's request and, when it names a Jira issue, that issue's text (never the skill's text).
   * The environments: those whose target host it names (base or extra origin, or its production
   * form: `test-x.example.com` ↔ `x.example.com`, `test.example.com` ↔ `www.example.com`), else
   * those whose distinctive name word it names ("Portal test" ↔ "portal"), else the only registered
   * one when the text names no address at all (K-428); none matches = no environment (the agent
   * chooses among the registered ones). The vault is theirs (K-320) plus the secrets the conversation
   * answered before a run existed (parked, kept for the run). Names now, for the prompt; values
   * only through the returned promise (they go to the pipe, nowhere else).
   */
  skillEnvironmentVault(lookup: { conversationId: string | null; text: string }): {
    environmentIds: string[];
    environments: Array<{ id: string; name: string; baseUrl: string }>;
    names: string[];
    values: Promise<Array<[string, string]>>;
  } | null {
    const secrets = this.#o.environmentSecrets;
    let environments: Environment[];
    try {
      environments = this.#o.environments.list().filter((e) => e.kind !== 'production');
    } catch {
      return null;
    }
    const knownNames = (id: string): string[] => secrets?.knownNames?.(id) ?? [];
    let chosen = environmentsNamedIn(lookup.text, environments);
    // K-428: a single registered environment is the one meant, unless the text is about an
    // address nobody registered (its vault is not for that site).
    if (chosen.length === 0 && environments.length === 1 && !namesSomeHost(lookup.text))
      chosen = environments;
    const origins = new Set(chosen.flatMap((environment) => environmentOrigins(environment)));
    const parked = (
      lookup.conversationId === null ? [] : (this.#parked.get(lookup.conversationId) ?? [])
    ).filter(
      (entry) =>
        entry.expiresAt > Date.now() && (entry.origin === null || origins.has(entry.origin)),
    );
    const names = new Set<string>();
    for (const environment of chosen)
      for (const name of knownNames(environment.id)) names.add(name);
    for (const entry of parked) for (const name of entry.values.keys()) names.add(name);
    if (names.size === 0 && (secrets === undefined || chosen.length === 0)) return null;
    const values = (async (): Promise<Array<[string, string]>> => {
      const out = new Map<string, string>();
      for (const environment of chosen)
        for (const [name, value] of await this.#environmentSecrets(environment.id))
          out.set(name, value);
      // An answered secret of the same name replaces the environment's (as in a run, K-320).
      for (const entry of parked) for (const [name, value] of entry.values) out.set(name, value);
      return [...out].filter(([, value]) => value !== '');
    })();
    return {
      environmentIds: chosen.map((environment) => environment.id),
      environments: chosen.map((e) => ({ id: e.id, name: e.name, baseUrl: e.baseUrl })),
      names: [...names].sort(),
      values,
    };
  }

  /** K-369: the environment (never production) and the entry an answered secret is stored as. */
  async #vaultEntry(
    environmentId: string,
    secretName: string,
  ): Promise<{ environment: Environment; entry: string; overwrites: boolean } | null> {
    const secrets = this.#o.environmentSecrets;
    if (!secrets?.set || !secrets.names) return null;
    let environment: Environment | undefined;
    try {
      environment = this.#o.environments.list().find((e) => e.id === environmentId);
    } catch {
      return null;
    }
    if (!environment || environment.kind === 'production') return null;
    try {
      const names = await secrets.names(environment.id);
      const held = vaultNameFor(secretName, names);
      return { environment, entry: held ?? secretName.toLowerCase(), overwrites: held !== null };
    } catch {
      return null;
    }
  }

  async vaultTarget(
    asker: { runId: string } | { graphId: string; graphTaskId: string },
    secretName: string,
  ): Promise<VaultTarget | null> {
    const run =
      'runId' in asker
        ? this.#store.getRun(asker.runId)
        : this.#store.listGraphRuns(asker.graphId, asker.graphTaskId)[0];
    if (!run) return null;
    const found = await this.#vaultEntry(run.environment.id, secretName);
    return found === null
      ? null
      : {
          environmentId: found.environment.id,
          environmentName: found.environment.name,
          entry: found.entry,
          overwrites: found.overwrites,
        };
  }

  async vaultNow(
    lookup: RunLookup & { text?: string | undefined },
  ): Promise<Array<[string, string]> | null> {
    const run = this.activeFor(lookup);
    const live = run ? this.#live.get(run.id) : undefined;
    if (live && !live.ended) {
      for (const [name, value] of await this.#environmentSecrets(live.environment.id))
        if (value !== '' && !live.ended && !live.vault.has(name)) live.vault.set(name, value);
      return this.skillSecrets(live.id);
    }
    if (lookup.text === undefined) return null;
    const found = this.skillEnvironmentVault({
      conversationId: lookup.conversationId,
      text: lookup.text,
    });
    if (!found) return null;
    return found.values.catch(() => null);
  }

  importSkillResult(
    runId: string,
    result: Parameters<NonNullable<RunTools['importSkillResult']>>[1],
    agentId: string | null,
  ): void {
    if (!this.#guardsOff) return;
    const run = this.#store.getRun(runId);
    if (!run || run.mode !== 'agent') return;
    const live = this.#live.get(runId);
    const mask = live
      ? (text: string) => live.vault.mask(text)
      : (this.#retiredMask(runId) ?? ((text: string) => text));
    const publishCase = (caseId: string): void => {
      const testCase = this.#store.getCase(caseId);
      if (!testCase) return;
      this.#publish({
        type: 'run.case.updated',
        sessionId: run.conversationId,
        runId,
        payload: {
          runId,
          caseId,
          state: testCase.state,
          result: testCase.result,
          agentId: testCase.agentId,
        },
      });
    };
    // The scenarios, only when the agent recorded no case of its own (never next to its cases).
    let imported = 0;
    if (
      result.cases.length > 0 &&
      this.#store.listCases(runId).length === 0 &&
      (live === undefined || live.caseId === null)
    ) {
      const now = new Date().toISOString();
      const surfaces = live?.surfaces ?? this.#retiredMasks.get(runId)?.surfaces;
      for (const c of result.cases) {
        const id = randomUUID();
        const fields = normalizeReportFields(c.report ?? {}, mask);
        const platform = surfaces?.platformOf('other', fields.platform, false) ?? fields.platform;
        const version = parseAppVersion(c.report?.appVersion, mask);
        if (version !== undefined && platform !== undefined)
          this.#noteAppVersion(runId, { platform, version, source: 'agent' });
        this.#store.insertCase({
          testCase: {
            id,
            runId,
            index: this.#store.nextCaseIndex(runId),
            title: mask(c.title).slice(0, 300),
            kind: 'other',
            technique: c.technique ?? 'other',
            ...(c.tags !== undefined && c.tags.length > 0 ? { tags: c.tags } : {}),
            // K-441: the source an expectation was taken from ("Ek: fiyat-tablosu.xlsx, sayfa 2").
            requirement: c.requirement ? mask(c.requirement).slice(0, 500) || null : null,
            scenarioId: null,
            // K-348: the criteria the skill's own result file names for the scenario.
            requirementIds: c.criteria ?? [],
            // K-396: a pointer ("görev metnindeki T12 beklentisi") is not an expectation; the
            // agent has ended, so it cannot be asked again here. The field stays empty.
            expected: isExpectationPlaceholder(c.expected)
              ? ''
              : mask(c.expected ?? '').slice(0, 2000),
            state: 'finished',
            result: null,
            resultReason: null,
            agentId,
            hasSideEffects: false,
            verification: null,
            defect: null,
            counts: { steps: 0, assertions: 0, passed: 0, failed: 0 },
            startedAt: now,
            finishedAt: null,
          },
          startUrl: null,
          sourceCaseId: null,
        });
        // The skill's own words are the reason; nothing of Studio's is added (K-330b).
        this.#store.updateCase(id, {
          ...reportFieldColumns({ ...fields, ...(platform !== undefined ? { platform } : {}) }),
          state: 'finished',
          result: c.outcome,
          result_reason: c.reason === null ? null : mask(c.reason).slice(0, 2000),
          verdict_source: 'agent',
          finished_at: now,
        });
        imported += 1;
        publishCase(id);
      }
    }
    const verdict: AgentRunVerdict | null =
      result.verdict === null
        ? null
        : {
            verdict: result.verdict.value,
            notes: [
              `Skill kararı: ${result.verdict.label} (out/${result.file})`,
              run.agentVerdict?.notes ?? null,
            ]
              .filter((part): part is string => part !== null && part !== '')
              .map((part) => mask(part))
              .join('\n')
              .slice(0, 8000),
            evidenceRefs: run.agentVerdict?.evidenceRefs ?? [],
          };
    if (live !== undefined && !live.ended) {
      // Still open (the agent did not call `run.finish`): the close uses it.
      if (verdict !== null) live.skillVerdict = verdict;
      return;
    }
    if (live !== undefined) return; // closing right now: its close reads the cases above
    if (run.state !== 'completed' || (verdict === null && imported === 0)) return;
    const cases = this.#store.listCases(runId);
    this.#store.updateRun(runId, {
      result:
        verdict !== null
          ? verdictResult(verdict.verdict)
          : run.agentVerdict
            ? run.result
            : agentModeRunResult(cases),
      verdict_source: 'agent',
      ...(verdict !== null ? { agent_verdict_json: JSON.stringify(verdict) } : {}),
    });
    this.#publishState(runId);
  }

  resolveFor(runId: string, text: string): { text: string } | { unknown: string } | null {
    const live = this.#live.get(runId);
    if (!live || live.ended) return null;
    const missing = secretRefs(text).find((name) => !live.vault.has(name));
    if (missing !== undefined) return { unknown: missing };
    return { text: live.vault.resolve(text) };
  }

  /** K-390: see `RunTools.noteRunDevice`. What does not fit the contract is left out. */
  blockRun(runId: string, reason: string): Promise<void> {
    const live = this.#live.get(runId);
    if (!live || live.ended) return Promise.resolve();
    // Remembered at once: whoever closes the run next (the end of its agent run) closes it so.
    live.blockedWhy ??= live.vault.mask(reason.replace(/\s+/g, ' ').trim()).slice(0, 2000);
    return this.#closeBlocked(live);
  }

  async #closeBlocked(live: LiveRun): Promise<void> {
    const why = live.blockedWhy ?? '';
    await this.#exclusive(live, async () => {
      if (live.ended) return;
      await this.#close(live, {
        state: 'completed',
        reason: null,
        summary: why,
        open: (facts) => deriveUnfinishedCase(facts, `Test kapatılmadı: ${why}`),
        agentVerdict: this.#guardsOff ? { verdict: 'blocked', notes: why, evidenceRefs: [] } : null,
      });
    });
  }

  noteRunDevice(runId: string, device: RunDevice & { appVersion?: string | undefined }): void {
    const live = this.#live.get(runId);
    if (!live || live.ended) return;
    const appVersion = parseAppVersion(device.appVersion);
    if (appVersion !== undefined)
      this.#noteAppVersion(runId, {
        platform: device.platform,
        version: appVersion,
        source: 'device',
      });
    const clip = (value: unknown, max: number): string =>
      typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max).trimEnd() : '';
    const parsed = RunDevice.safeParse({
      platform: device.platform,
      name: clip(device.name, RUN_DEVICE_NAME_MAX),
      osVersion: clip(device.osVersion, RUN_DEVICE_OS_MAX) || null,
      kind: device.kind,
    });
    if (!parsed.success) return;
    const entry = parsed.data;
    const known = this.#store.getRun(runId)?.devices ?? [];
    const next = [...known.filter((item) => item.platform !== entry.platform), entry];
    const order: readonly string[] = TestPlatform.options;
    next.sort((a, b) => order.indexOf(a.platform) - order.indexOf(b.platform));
    if (JSON.stringify(next) === JSON.stringify(known)) return;
    this.#store.updateRun(runId, { devices_json: JSON.stringify(next) });
    this.#publishState(runId);
  }

  maskFor(runId: string, text: string): string {
    const live = this.#live.get(runId);
    if (live) return live.vault.mask(text);
    return this.#retiredMask(runId)?.(text) ?? text;
  }

  async recordAgentStep(
    runId: string,
    input: AgentStepInput,
    agentId: string | null,
  ): Promise<RunStep | null> {
    const live = this.#live.get(runId);
    if (!live || live.ended) return null;
    return this.#exclusive(live, async () => {
      if (live.ended) return null;
      const started = Date.parse(input.startedAt);
      const finished = Date.parse(input.finishedAt);
      const step: RunStep = {
        id: randomUUID(),
        runId,
        caseId: live.caseId,
        index: live.stepsUsed,
        kind: input.kind,
        tool: input.tool.slice(0, 60),
        title: live.vault.mask(input.title).slice(0, 300),
        agentId,
        action: null,
        status: input.status,
        error: null,
        brittle: false,
        startedAt: input.startedAt,
        finishedAt: input.finishedAt,
        durationMs:
          Number.isFinite(started) && Number.isFinite(finished)
            ? Math.max(0, finished - started)
            : null,
        evidenceIds: [],
      };
      live.stepsUsed += 1;
      live.surfaces.noteTool({ tool: input.tool, ...input.target }, live.caseId !== null);
      if (input.target?.device && input.target.app && input.status === 'succeeded')
        this.#readAppVersion(live, input.target.device, input.target.app);
      this.#store.insertStep(step, null);
      this.#store.updateStep(step.id, {
        status: input.status,
        finished_at: input.finishedAt,
        duration_ms: step.durationMs,
      });
      this.#store.updateRun(runId, { current_step: step.title });
      const owner = { caseId: step.caseId, stepId: step.id, agentId };
      const saved: string[] = [];
      const keep = (evidence: Evidence | null): void => {
        if (evidence) saved.push(evidence.id);
      };
      try {
        if (input.output !== undefined && input.output !== null && input.output !== '')
          keep(
            await this.#saveEvidence(live, {
              ...owner,
              type: 'log',
              title: `${step.tool} çıktısı`,
              mediaType: 'text/plain',
              extension: 'txt',
              data: Buffer.from(input.output, 'utf8'),
              metadata: { source: 'agent_tool' },
            }),
          );
        for (const [index, image] of (input.images ?? []).slice(0, 4).entries())
          keep(
            await this.#saveEvidence(live, {
              ...owner,
              type: 'screenshot',
              title: `${step.tool} ekran görüntüsü${index > 0 ? ` ${index + 1}` : ''}`,
              mediaType: image.mediaType,
              extension: image.mediaType === 'image/jpeg' ? 'jpg' : 'png',
              data: image.data,
              metadata: { source: 'agent_tool' },
            }),
          );
      } catch (err) {
        if (!(err instanceof ExecutionRefusal))
          this.#o.logger.warn({ err, runId }, 'agent tool evidence could not be stored');
      }
      // K-340: what a later `run.case` check is judged against (the masked, recorded output).
      const measuredBy = measureToolOf(input.tool);
      if (measuredBy !== null && step.caseId !== null && step.caseId === live.caseId) {
        // Deleted first: a Map keeps a re-set key in its old place, and the last one is "latest".
        live.measurements.delete(input.tool);
        live.measurements.set(input.tool, {
          ...measuredBy,
          stepId: step.id,
          caseId: step.caseId,
          title: step.title,
          succeeded: input.status === 'succeeded',
          output: live.vault.mask(input.output ?? ''),
          evidenceIds: saved,
        });
      }
      this.#publishStep(live, step);
      return this.#store.getStep(step.id) ?? step;
    });
  }

  async attachAgentFile(
    runId: string,
    input: { title: string; mediaType: string; extension: string; data: Buffer },
    agentId: string | null,
  ): Promise<Evidence | null> {
    const live = this.#live.get(runId);
    if (!live || live.ended) {
      // The run was closed (`run.finish`) before the agent's run ended: the file still belongs
      // to it. Its vault is gone; the provider's masking was applied to what the agent wrote.
      const run = this.#store.getRun(runId);
      if (!run || run.mode !== 'agent') return null;
      const mask = this.#retiredMask(runId) ?? ((text: string) => text);
      try {
        const textual = /json|text\//.test(input.mediaType);
        const evidence = this.#o.evidence.write(
          {
            runId,
            caseId: null,
            stepId: null,
            agentId,
            type: input.mediaType.startsWith('image/')
              ? 'screenshot'
              : input.mediaType === 'application/json'
                ? 'summary'
                : 'log',
            title: redactKeepLines(mask(input.title), 200),
            mediaType: input.mediaType,
            extension: input.extension,
            data: textual
              ? Buffer.from(redactKeepLines(mask(input.data.toString('utf8')), 5_000_000), 'utf8')
              : input.data,
            metadata: { source: 'agent_workspace' },
          },
          run.limits.maxEvidenceBytes,
        );
        this.#publish({
          type: 'run.evidence.added',
          sessionId: run.conversationId,
          runId,
          payload: {
            runId,
            evidenceId: evidence.id,
            type: evidence.type,
            caseId: null,
            stepId: null,
            agentId: evidence.agentId,
          },
        });
        return evidence;
      } catch (err) {
        this.#o.logger.warn({ err, runId }, 'agent file could not be attached to the ended run');
        return null;
      }
    }
    try {
      return await this.#saveEvidence(live, {
        caseId: null,
        stepId: null,
        agentId,
        type: input.mediaType.startsWith('image/')
          ? 'screenshot'
          : input.mediaType === 'application/json'
            ? 'summary'
            : 'log',
        title: input.title.slice(0, 200),
        mediaType: input.mediaType,
        extension: input.extension,
        data: /json|text\//.test(input.mediaType)
          ? Buffer.from(redactKeepLines(input.data.toString('utf8'), 5_000_000), 'utf8')
          : input.data,
        metadata: { source: 'agent_workspace' },
      });
    } catch (err) {
      if (!(err instanceof ExecutionRefusal))
        this.#o.logger.warn({ err, runId }, 'agent file could not be attached');
      return null;
    }
  }

  /* ------------------------------ control ------------------------------ */

  #controllable(runId: string): LiveRun {
    const run = this.#run(runId);
    const live = this.#live.get(runId);
    if (!live || live.ended || isRunTerminal(run.state))
      throw new ConflictError('Koşu sona ermiş; bu işlem uygulanamaz');
    return live;
  }

  pause(runId: string): TestRun {
    const live = this.#controllable(runId);
    if (live.paused || live.pauseRequested) throw new ConflictError('Koşu zaten duraklatılıyor');
    // `preparing`: nothing is executing yet and the start sequence sets the next state itself.
    if (
      live.state === 'waiting_for_input' ||
      live.state === 'created' ||
      live.state === 'preparing'
    )
      throw new ConflictError('Koşu şu an duraklatılamaz');
    if (live.inFlight) {
      // Takes effect when the step in flight is done.
      live.pauseRequested = true;
      this.#store.updateRun(runId, { pause_pending: 1 });
      this.#publishState(runId);
    } else this.#enterPaused(live);
    return this.#run(runId);
  }

  resume(runId: string): TestRun {
    const live = this.#controllable(runId);
    if (live.paused) {
      live.paused = false;
      this.#store.updateRun(runId, { pause_pending: 0 });
      this.#setState(live, live.waiting !== null ? 'waiting_for_input' : live.resumeTo);
      live.resume?.resolve();
      live.resume = null;
    } else if (live.pauseRequested) {
      live.pauseRequested = false;
      this.#store.updateRun(runId, { pause_pending: 0 });
      this.#publishState(runId);
    } else throw new ConflictError('Koşu duraklatılmış değil');
    return this.#run(runId);
  }

  /**
   * K-429: `by` says who stopped it. `administrator`: not the run's owner (roles on); the owner
   * must not read it as their own stop. No name is given.
   */
  async stop(runId: string, by: 'owner' | 'administrator' = 'owner'): Promise<TestRun> {
    const live = this.#controllable(runId);
    const agentRunId = live.agentRunId;
    const reason =
      by === 'administrator' ? 'Bir yönetici koşuyu durdurdu.' : 'Kullanıcı koşuyu durdurdu.';
    await this.#close(live, {
      state: 'cancelled',
      reason,
      open: () => ({ result: 'cancelled', reason }),
    });
    if (agentRunId !== null)
      try {
        await this.#o.cancelAgentRun(agentRunId);
      } catch (err) {
        this.#o.logger.warn({ err, runId }, 'agent run could not be cancelled after stop');
      }
    return this.#run(runId);
  }

  /**
   * C-02 (K-130): the conversation is being deleted. Its live runs (also one that waits for
   * an answer or is paused, which no clock would ever end) are cancelled with the reason, which
   * frees their slots, browser contexts and vaults; secrets parked for the conversation are
   * dropped. The agent turn is stopped by the caller (the conversation engine).
   */
  async endForConversation(conversationId: string): Promise<number> {
    const reason = 'Konuşma silindi; koşu durduruldu.';
    const runs = [...this.#live.values()].filter(
      (live) => !live.ended && live.conversationId === conversationId,
    );
    await Promise.all(
      runs.map((live) =>
        this.#close(live, {
          state: 'cancelled',
          reason,
          open: () => ({ result: 'cancelled', reason }),
        }),
      ),
    );
    for (const entry of [...(this.#parked.get(conversationId) ?? [])])
      this.#dropParked(conversationId, entry);
    return runs.length;
  }

  /**
   * FAZ 8 §4 (K-258, `cancellation: 'cascade'`): the graph (or one task of it) was stopped. Lock
   * waits of its tasks end at once; its live runs are cancelled with the reason (sessions,
   * browser contexts and vaults are closed, open cases `cancelled`) and the agent runs driving
   * them are stopped; then whatever lock the scheduler still held for its tasks is dropped.
   * Runs of other graphs and of the conversation are not touched. Returns how many runs ended.
   */
  async cancelGraph(
    graphId: string,
    options: { graphTaskId?: string; reason?: string } = {},
  ): Promise<number> {
    const reason = options.reason ?? 'Görev grafiği durduruldu; koşu iptal edildi.';
    const mine = (holder: string): boolean =>
      options.graphTaskId !== undefined
        ? holder === graphTaskHolder(graphId, options.graphTaskId)
        : holder.startsWith(`task:${graphId}/`);
    this.#locks.rejectWaiters(mine);
    const runs = [...this.#live.values()].filter(
      (live) =>
        !live.ended &&
        live.graph?.graphId === graphId &&
        (options.graphTaskId === undefined || live.graph.graphTaskId === options.graphTaskId),
    );
    await Promise.all(
      runs.map(async (live) => {
        const agentRunId = live.agentRunId;
        await this.#close(live, {
          state: 'cancelled',
          reason,
          refusal: new ExecutionRefusal('run_not_active', reason),
          open: () => ({ result: 'cancelled', reason }),
        });
        if (agentRunId !== null)
          try {
            await this.#o.cancelAgentRun(agentRunId);
          } catch (err) {
            this.#o.logger.warn({ err, runId: live.id }, 'agent run could not be cancelled');
          }
      }),
    );
    this.#locks.dropHolders(mine);
    return runs.length;
  }

  addInstruction(runId: string, text: string): RunInstruction {
    const live = this.#controllable(runId);
    if (live.mode !== 'agent')
      throw new ConflictError('Modelsiz yeniden koşuda talimat verilecek ajan yok');
    const instruction: RunInstruction = {
      id: randomUUID(),
      runId,
      text,
      status: 'queued',
      createdAt: new Date().toISOString(),
      deliveredAt: null,
    };
    this.#store.insertInstruction(instruction);
    this.#publishInstruction(live, instruction);
    return instruction;
  }

  /* ------------------------------ rerun ------------------------------ */

  /** A new run that executes recorded actions without a model. Returns at once; runs in the background. */
  async rerun(sourceRunId: string, request: RerunRequest): Promise<TestRun> {
    const source = this.#run(sourceRunId);
    if (!isRunTerminal(source.state))
      throw new ConflictError('Koşu hâlâ sürüyor; bitince yeniden yürütülebilir');
    const all = this.#store.listCases(sourceRunId);
    let selected: TestCase[];
    if (request.caseIds !== undefined) {
      const unknown = request.caseIds.filter((id) => !all.some((c) => c.id === id));
      if (unknown.length > 0)
        throw new ValidationError([
          { path: 'body.caseIds', message: `Bu koşuda olmayan test: ${unknown.join(', ')}` },
        ]);
      selected = all.filter((c) => request.caseIds?.includes(c.id));
    } else
      selected =
        request.scope === 'failed'
          ? all.filter((c) => c.result === 'failed' || c.result === 'error')
          : all;
    const environment = await this.#replayEnvironment(source);
    const secrets = await this.#environmentSecrets(environment.id);
    if (selected.length === 0) throw new ConflictError('Yeniden yürütülecek test yok');
    // FAZ 6: the permission is judged against the environment as it is NOW, not as recorded.
    const allowSideEffects =
      request.allowSideEffects && environment.allowWrites && environment.kind !== 'production';
    const live = this.#startReplay(source, environment, selected, allowSideEffects, { secrets });
    return this.#run(live.id);
  }

  /**
   * K-320: the environment vault's values for a run that is about to open. A vault that cannot
   * be read (keychain refused) opens the run without them: the agent can still ask.
   */
  async #environmentSecrets(environmentId: string): Promise<Map<string, string>> {
    if (!this.#o.environmentSecrets) return new Map();
    try {
      return await this.#o.environmentSecrets.values(environmentId);
    } catch (err) {
      this.#o.logger.warn(
        { err: err instanceof Error ? err.name : 'unknown', environmentId },
        'environment vault could not be read',
      );
      return new Map();
    }
  }

  /** The source run's environment as registered now; 409 when it cannot be tested any more. */
  async #replayEnvironment(source: TestRun): Promise<Environment> {
    const assertFree = (): void => {
      if (this.#live.size + this.#slotsHeld >= this.#o.maxConcurrentRuns)
        throw new ConflictError(`Aynı anda en çok ${this.#o.maxConcurrentRuns} koşu yürütülebilir`);
    };
    assertFree();
    let environment: Environment;
    try {
      environment = await this.#o.environments.resolveForRun(source.environment.baseUrl);
    } catch (err) {
      if (!(err instanceof ExecutionRefusal)) throw err;
      throw new ConflictError(
        err.code === 'environment_forbidden'
          ? `Koşunun ortamı (${source.environment.baseUrl}) test edilemez: ${err.message}`
          : this.#o.roles?.limits(currentActor()) === true
            ? // K-429
              `Koşunun ortamı (${source.environment.baseUrl}) artık kayıtlı değil; ortamı bir yöneticinin eklemesi gerekir`
            : `Koşunun ortamı (${source.environment.baseUrl}) artık kayıtlı değil; önce ortamı ekleyin`,
      );
    }
    assertFree();
    return environment;
  }

  /** Records and opens a replay run of `selected` and runs it in the background. */
  #startReplay(
    source: TestRun,
    environment: Environment,
    selected: readonly TestCase[],
    allowSideEffects: boolean,
    extra: {
      reverifyRound?: number;
      graph?: RunGraphBinding | null;
      secrets?: ReadonlyMap<string, string>;
    },
  ): LiveRun {
    // A replay that may not change data only reads (K-258): recorded as such on a graph task.
    const graph = extra.graph ?? null;
    const scope: RunDataScope | null =
      graph !== null
        ? {
            environmentId: environment.id,
            account: source.dataScope?.account ?? null,
            access: 'read',
          }
        : null;
    const run = this.#newRun({
      conversationId: source.conversationId,
      agentRunId: null,
      title: `${source.title.slice(0, 180)} (yeniden)`,
      task: source.task,
      mode: 'replay',
      rerunOf: source.id,
      agents: source.agents,
      skills: source.skills,
      environment,
      browser: source.browser,
      currentAgentId: null,
      graph: graph !== null ? { graphId: graph.graphId, graphTaskId: graph.graphTaskId } : null,
      scope,
      readOnly: extra.reverifyRound !== undefined,
      ...(extra.reverifyRound !== undefined ? { reverifyRound: extra.reverifyRound } : {}),
    });
    const live = this.#openRun(run, environment, {
      scope,
      holder: null,
      ...(extra.secrets ? { secrets: extra.secrets } : {}),
      // A reverify replay never changes data, whatever the environment allows (K-259).
      readOnly: extra.reverifyRound !== undefined,
    });
    for (const c of selected) this.#insertCase(live, c, c.agentId, 'pending', c.id);
    void this.#replayRun(live, allowSideEffects).catch(async (err: unknown) => {
      if (live.ended) return;
      this.#o.logger.error({ err, runId: live.id }, 'replay run broke');
      const reason = 'Yeniden yürütme beklenmedik bir hatayla kesildi.';
      // A-07: a failing close must not become an unhandled rejection (it ends the process).
      await this.#close(live, {
        state: 'error',
        reason,
        open: () => ({ result: 'error', reason }),
      }).catch((closeErr: unknown) =>
        this.#o.logger.error({ err: closeErr, runId: live.id }, 'broken replay run did not close'),
      );
    });
    return live;
  }

  /**
   * FAZ 8 §12 (K-259): the independent review's controlled re-verification (package F's
   * `review.reverify`). Model-free and without side effects: each attempt is a recorded replay
   * run of the selected cases (`rerunOf` = the source run). The limits are the engine's too, so
   * no review/execution loop can form: per source run at most `REVIEW_MAX_ROUNDS` rounds (kept
   * in the database: a restart does not reset them), per round at most
   * `REVIEW_MAX_REVERIFY_CASES` cases. A refused request starts nothing and uses no round.
   * The source run's results are never changed here.
   */
  async reverify(request: ReverifyRequest): Promise<ReverifyOutcome> {
    const refuse = (code: ReverifyRefusedCode, detail: string): ReverifyOutcome => ({
      status: 'refused',
      refusedCode: code,
      detail,
      round: null,
      results: [],
      replayRunIds: [],
    });
    const source = this.#run(request.testRunId);
    if (!isRunTerminal(source.state))
      return refuse('run_live', 'Koşu sürüyor; yeniden doğrulama yalnız bitmiş koşuda yapılır.');
    const ids = [...new Set(request.caseIds)];
    if (ids.length === 0 || ids.length > REVIEW_MAX_REVERIFY_CASES)
      return refuse(
        'case_limit',
        `Bir turda 1–${REVIEW_MAX_REVERIFY_CASES} test yeniden doğrulanır (istenen ${ids.length}).`,
      );
    const all = this.#store.listCases(source.id);
    const selected: TestCase[] = [];
    for (const id of ids) {
      const found = all.find((c) => c.id === id);
      if (!found) throw new ExecutionRefusal('invalid_state', `Bu koşuda olmayan test: ${id}`);
      selected.push(found);
    }
    if (selected.some((c) => c.state !== 'finished'))
      return refuse('case_not_finished', 'Yalnız bitmiş test yeniden doğrulanır.');
    if (selected.some((c) => c.hasSideEffects))
      return refuse(
        'side_effects',
        'Veri değiştiren adımı olan test incelemede yeniden yürütülmez (yan etkisiz yineleme).',
      );
    if (selected.some((c) => c.result !== 'passed' && c.result !== 'failed'))
      return refuse(
        'case_not_finished',
        'Yalnız sonucu "passed" ya da "failed" olan test yeniden doğrulanır (ölçülecek bir sonuç yok).',
      );
    const reserved = this.#reverifying.get(source.id) ?? 0;
    const done = this.#store.reverifyRounds(source.id);
    if (done + reserved >= REVIEW_MAX_ROUNDS)
      return refuse(
        'round_limit',
        `Bu koşu için en çok ${REVIEW_MAX_ROUNDS} yeniden doğrulama turu yapılır.`,
      );
    const round = done + reserved + 1;
    this.#reverifying.set(source.id, reserved + 1);
    const attempts = Math.min(3, Math.max(1, Math.trunc(request.attempts ?? 1)));
    const replayRunIds: string[] = [];
    /** Per source case: replays that showed the source result, the opposite, or nothing. */
    const tally = new Map(selected.map((c) => [c.id, { same: 0, other: 0, ran: 0 }]));
    try {
      for (let n = 0; n < attempts; n += 1) {
        if (request.signal?.aborted) break;
        let environment: Environment;
        try {
          environment = await this.#replayEnvironment(source);
        } catch (err) {
          // No slot (or no environment) for a later attempt: the round keeps what it measured.
          if (n > 0 && err instanceof ConflictError) break;
          throw err;
        }
        const live = this.#startReplay(source, environment, selected, false, {
          reverifyRound: round,
          graph: request.graph ?? null,
          secrets: await this.#environmentSecrets(environment.id),
        });
        replayRunIds.push(live.id);
        const onAbort = (): void => {
          const reason = 'İnceleme durduruldu; yeniden doğrulama iptal edildi.';
          void this.#close(live, {
            state: 'cancelled',
            reason,
            open: () => ({ result: 'cancelled', reason }),
          }).catch(() => {});
        };
        request.signal?.addEventListener('abort', onAbort, { once: true });
        try {
          await live.closed.promise;
        } finally {
          request.signal?.removeEventListener('abort', onAbort);
        }
        for (const replayed of this.#store.listCases(live.id)) {
          const origin = this.#store.getCaseRecord(replayed.id)?.sourceCaseId ?? null;
          const entry = origin !== null ? tally.get(origin) : undefined;
          const original = selected.find((c) => c.id === origin);
          if (!entry || !original) continue;
          entry.ran += 1;
          const outcome = this.#reverifyOutcome(original, replayed);
          if (outcome === 'same') entry.same += 1;
          else if (outcome === 'other') entry.other += 1;
        }
      }
    } finally {
      const left = (this.#reverifying.get(source.id) ?? 1) - 1;
      if (left > 0) this.#reverifying.set(source.id, left);
      else this.#reverifying.delete(source.id);
    }
    const results = selected.map((c) => {
      const t = tally.get(c.id) ?? { same: 0, other: 0, ran: 0 };
      const measured = t.same + t.other;
      const reproducibility: Reproducibility =
        measured === 0
          ? 'not_verified'
          : t.other === 0
            ? 'consistent'
            : t.same === 0
              ? 'not_reproduced'
              : 'intermittent';
      return { caseId: c.id, reproducibility, attempts: t.ran };
    });
    const counts = results.reduce<Record<string, number>>((acc, r) => {
      acc[r.reproducibility] = (acc[r.reproducibility] ?? 0) + 1;
      return acc;
    }, {});
    return {
      status: 'done',
      refusedCode: null,
      detail: Object.entries(counts)
        .map(([key, n]) => `${key}: ${n}`)
        .join(', '),
      round,
      results,
      replayRunIds,
    };
  }

  /**
   * One replay of a source case, measured against the source result. `same`: a passed case
   * passed again, or a failed case failed again on the same deterministic check with the same
   * observation. `other`: the opposite result (a failure not seen again, or a pass that now
   * fails). `none`: nothing to measure (blocked, technical error, cancelled), or a failure in a
   * different way, which says nothing about the recorded one (as in `test.verify`).
   */
  #reverifyOutcome(original: TestCase, replayed: TestCase): 'same' | 'other' | 'none' {
    if (replayed.result !== 'passed' && replayed.result !== 'failed') return 'none';
    if (original.result === 'passed') return replayed.result === 'passed' ? 'same' : 'other';
    if (replayed.result === 'passed') return 'other';
    const failedChecks = (caseId: string): string[] =>
      this.#store
        .listCaseAssertions(caseId)
        .filter(({ assertion: a }) => a.source === 'deterministic' && a.status === 'failed')
        .map(
          ({ assertion: a }) => `${a.type}|${a.description}|${JSON.stringify(a.actual ?? null)}`,
        );
    const recorded = new Set(failedChecks(original.id));
    return failedChecks(replayed.id).some((key) => recorded.has(key)) ? 'same' : 'none';
  }

  async #replayRun(live: LiveRun, allowSideEffects: boolean): Promise<void> {
    const caller: RunCaller = {
      conversationId: live.conversationId,
      agentId: '',
      agentRunId: null,
      messageId: null,
      signal: live.abort.signal,
    };
    if ((await this.#prepare(live)) !== null) return;
    this.#store.updateRun(live.id, { started_at: new Date().toISOString() });
    this.#setState(live, 'running');

    // One session for the whole run, cases in source order: a later case finds the page, the
    // cookies and the HTTP responses its predecessors left, as it did when it was recorded.
    const driver = this.#recordingDriver(live, caller);
    // Each case replays its ORIGIN (`replayOrigin`: through reruns of reruns, the case an agent
    // recorded), with the origin run's earlier cases and OpenAPI loads as setup.
    const origins = new Map<
      string,
      {
        cases: TestCase[];
        openApiLoads: ReplayableStep[];
        /** Where each origin case's first step sits in the run (no step: -1). */
        firstStep: Map<string, number>;
        loose: LooseSegment[];
      }
    >();
    const originRun = (runId: string) => {
      let found = origins.get(runId);
      if (!found) {
        const cases = this.#store.listCases(runId);
        const firstStep = new Map(
          cases.map((c) => [c.id, this.#store.listCaseSteps(c.id)[0]?.step.index ?? -1] as const),
        );
        found = {
          cases,
          openApiLoads: this.#store.listOpenApiLoads(runId),
          firstStep,
          loose: looseSegments(this.#store.listLooseSteps(runId), [...firstStep.values()]),
        };
        origins.set(runId, found);
      }
      return found;
    };
    /** Out-of-case stretches of origin runs already repeated in this run (their first step id). */
    const looseDone = new Set<string>();
    /** Origin cases whose actions already ran in this run (as a case or as setup). */
    const done = new Set<string>();
    /** The origin `http.openapi` step whose document was loaded as setup, if any. */
    let loadedOpenApi: string | null = null;
    const finish = (
      caseId: string,
      result: 'blocked' | 'error',
      reason: string,
    ): Promise<TestCase> => this.#finishCase(live, caseId, () => ({ result, reason }));

    for (const pending of this.#store.listCases(live.id)) {
      if (live.ended) return;
      await this.#exclusive(live, () => this.#gate(live, live.abort.signal)).catch(() => {});
      if (live.ended) return;
      const record = this.#store.getCaseRecord(pending.id);
      const source = record?.sourceCaseId
        ? this.#store.replayOrigin(record.sourceCaseId)
        : undefined;
      this.#store.updateCase(pending.id, {
        state: 'running',
        started_at: new Date().toISOString(),
      });
      live.caseId = pending.id;
      this.#store.updateRun(live.id, { current_case_id: pending.id });
      this.#publishCase(live, pending.id);
      if (!source) {
        await finish(pending.id, 'blocked', 'Kaynak test kaydı bulunamadı.');
        continue;
      }
      // No start navigation is added: the session is continuous, so the case finds the page
      // its predecessors left (they run first, as cases or as setup).
      const plan = planReplay(this.#store.listCaseSteps(source.testCase.id), null);
      const blocker = replayBlocker(plan, {
        hasSideEffects: source.testCase.hasSideEffects,
        allowSideEffects,
        hasSecret: (name) => live.vault.has(name),
      });
      if (blocker !== null) {
        await finish(pending.id, 'blocked', blocker);
        continue;
      }
      // A case recorded in the middle of a session (a page was already open when it began, or
      // it uses a `{{var:…}}` an earlier case extracted) needs what came before it. Predecessors that are not part of this run are replayed
      // first as unrecorded setup; when that is not possible the case is blocked, not failed.
      let setupProblem: string | null = null;
      const {
        cases: sourceCases,
        openApiLoads,
        firstStep,
        loose,
      } = originRun(source.testCase.runId);
      if (source.startUrl !== null || usesEarlierVariable(plan)) {
        // K-322: what the agent did outside any case before it (opening the application,
        // signing in) is setup too, in run order with the earlier cases.
        const at = firstStep.get(source.testCase.id) ?? -1;
        const units: Array<
          { at: number; earlier: TestCase } | { at: number; segment: LooseSegment }
        > = [
          ...sourceCases
            .filter((earlier) => earlier.index < source.testCase.index && !done.has(earlier.id))
            .map((earlier) => ({ at: firstStep.get(earlier.id) ?? -1, earlier })),
          ...loose
            .filter((segment) => at >= 0 && segment.at < at && !looseDone.has(segment.key))
            .map((segment) => ({ at: segment.at, segment })),
        ].sort((a, b) => a.at - b.at);
        for (const unit of units) {
          if ('earlier' in unit) {
            setupProblem = await this.#replaySetup(live, unit.earlier, allowSideEffects);
            if (live.ended) return;
            if (setupProblem !== null) break;
            done.add(unit.earlier.id);
          } else {
            setupProblem = await this.#replayLoose(live, unit.segment, allowSideEffects);
            if (live.ended) return;
            if (setupProblem !== null) break;
            looseDone.add(unit.segment.key);
          }
        }
      }
      // A case that checks against an OpenAPI document loaded before it (in an earlier case or
      // outside any): that load is repeated first, unrecorded. Without the document the case
      // cannot be measured, so it is blocked, never failed or broken.
      if (setupProblem === null && usesEarlierOpenApi(plan)) {
        const firstIndex = this.#store.listCaseSteps(source.testCase.id)[0]?.step.index ?? 0;
        const load = openApiLoads.filter((entry) => entry.step.index < firstIndex).at(-1);
        if (!load) setupProblem = NO_OPENAPI_LOAD;
        else if (
          load.step.id !== loadedOpenApi &&
          // The case that loaded it already ran in this session (as a case or as setup).
          !(load.step.caseId !== null && done.has(load.step.caseId))
        ) {
          setupProblem = await this.#replayOpenApi(live, load);
          if (live.ended) return;
          if (setupProblem === null) loadedOpenApi = load.step.id;
        }
      }
      if (setupProblem !== null) {
        await finish(pending.id, 'blocked', setupProblem);
        continue;
      }
      done.add(source.testCase.id);
      let technical: string | null;
      try {
        technical = (await replayCase(plan, driver, live.abort.signal)).technical;
      } catch (err) {
        if (live.ended) return;
        throw err;
      }
      if (live.ended) return;
      await this.#finishCase(live, pending.id, (facts) => {
        const derived = deriveCaseResult(facts);
        return technical !== null && derived.result !== 'failed'
          ? { result: 'error', reason: `Yeniden yürütme teknik hatayla kesildi: ${technical}` }
          : derived;
      });
    }
    await this.#close(live, {
      state: 'completed',
      reason: null,
      open: (facts) => deriveCaseResult(facts),
    });
  }

  /** Loads again, unrecorded, the document a source `http.openapi` step loaded. Null: done. */
  async #replayOpenApi(live: LiveRun, load: ReplayableStep): Promise<string | null> {
    const why = (reason: string): string => openApiLoadText(load.step.title, reason);
    const source = openApiSource(load.step, load.replay);
    const problem = openApiLoadProblem(load);
    if (problem !== null) return problem;
    const signal = live.abort.signal;
    try {
      await this.#exclusive(live, async () => {
        this.#assertLive(live);
        if ('url' in source) this.#assertAllowed(live, source.url);
        await this.#http(live).loadOpenApi(source as { url: string } | { document: string }, {
          signal,
          resolve: (text) => live.vault.resolve(text),
        });
      });
      return null;
    } catch (err) {
      if (live.ended) return null;
      return why(live.vault.mask(err instanceof Error ? err.message : 'bilinmeyen hata'));
    }
  }

  /**
   * Replays a source case that is not part of the replay run, in the run's own sessions, to
   * bring them to the state the next case was recorded in. Nothing is recorded and its
   * assertions are not judged. Returns why it could not be done, or null.
   */
  async #replaySetup(
    live: LiveRun,
    earlier: TestCase,
    allowSideEffects: boolean,
  ): Promise<string | null> {
    const record = this.#store.getCaseRecord(earlier.id);
    const plan = planReplay(this.#store.listCaseSteps(earlier.id), record?.startUrl ?? null);
    if (plan.length === 0) return null;
    const why = (reason: string): string => setupProblemText(earlier.title, reason);
    const blocker = replayBlocker(plan, {
      hasSideEffects: earlier.hasSideEffects,
      allowSideEffects,
      hasSecret: (name) => live.vault.has(name),
    });
    if (blocker !== null) return why(blocker);
    const driver = createSessionDriver({
      browser: () => this.#browser(live),
      http: () => this.#http(live),
      cookieBrowser: () => Promise.resolve(live.browser),
      authorization: (url) =>
        live.environment.kind === 'production'
          ? Promise.resolve(null)
          : this.#sessionAuth(live).authorizationHeader(url),
      options: {
        signal: live.abort.signal,
        resolve: (text) => {
          this.#assertLive(live);
          return live.vault.resolve(text);
        },
      },
    });
    try {
      const attempt = await this.#exclusive(live, () =>
        replayCase(plan, driver, live.abort.signal),
      );
      if (live.browser && !live.browser.closed) live.lastUrl = live.browser.frame()?.url ?? null;
      return attempt.technical === null ? null : why(attempt.technical);
    } catch (err) {
      if (live.ended) return null;
      throw err;
    }
  }

  /**
   * Replays, unrecorded, a stretch of steps the origin run took outside any case (K-322). Its
   * write requests count as side effects; the environment's write policy still applies to the
   * browser. Returns why it could not be done, or null.
   */
  async #replayLoose(
    live: LiveRun,
    segment: LooseSegment,
    allowSideEffects: boolean,
  ): Promise<string | null> {
    const plan = planReplay(segment.steps, null);
    if (plan.length === 0) return null;
    const blocker = replayBlocker(plan, {
      hasSideEffects: looseSideEffects(plan),
      allowSideEffects,
      hasSecret: (name) => live.vault.has(name),
    });
    if (blocker !== null) return looseSetupProblemText(blocker);
    const driver = createSessionDriver({
      browser: () => this.#browser(live),
      http: () => this.#http(live),
      cookieBrowser: () => Promise.resolve(live.browser),
      // K-325 (#476): a replayed loose setup's requests carry the session's bearer too.
      authorization: (url) =>
        live.environment.kind === 'production'
          ? Promise.resolve(null)
          : this.#sessionAuth(live).authorizationHeader(url),
      options: {
        signal: live.abort.signal,
        resolve: (text) => {
          this.#assertLive(live);
          return live.vault.resolve(text);
        },
      },
    });
    try {
      const attempt = await this.#exclusive(live, () =>
        replayCase(plan, driver, live.abort.signal),
      );
      if (live.browser && !live.browser.closed) live.lastUrl = live.browser.frame()?.url ?? null;
      return attempt.technical === null ? null : looseSetupProblemText(attempt.technical);
    } catch (err) {
      if (live.ended) return null;
      throw err;
    }
  }

  /** Replays through the engine's own tools, so every action is recorded as a step of the run. */
  #recordingDriver(live: LiveRun, caller: RunCaller): ReplayDriver {
    const stepIds = new Map<string, string>();
    const technical = async <T>(run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (err) {
        if (live.ended || err instanceof ExecutionRefusal) throw err;
        throw new ReplayTechnicalError(err instanceof Error ? err.message : 'Bilinmeyen hata');
      }
    };
    const outcomes = (assertions: Assertion[]): ReplayOutcome[] =>
      assertions.map((a) => ({
        type: a.type,
        description: a.description,
        status: a.status,
        expected: a.expected,
        actual: a.actual,
        reason: a.failureReason,
      }));
    return {
      browser: async (spec) => {
        if (spec.action === 'goto') {
          await technical(() => this.open(live.id, spec.url, caller));
          return;
        }
        const result = await technical(() => this.act(live.id, spec, caller));
        if (result.problem) throw new ReplayTechnicalError(result.problem.message);
      },
      uiAssert: async (spec, description) =>
        outcomes(
          (await technical(() => this.assertUi(live.id, { description, spec }, caller))).assertions,
        ),
      http: async (recordedStepId, spec, assertions, title) => {
        const result = await technical(() =>
          this.request(live.id, { description: title, spec, assertions }, caller),
        );
        if (recordedStepId !== null) stepIds.set(recordedStepId, result.step.id);
        if (result.exchange.failure !== null)
          throw new ReplayTechnicalError(result.exchange.failure.message);
        return outcomes(result.assertions);
      },
      openapi: async (source) => {
        await technical(() => this.loadOpenApi(live.id, source, caller));
      },
      compare: async (record) => {
        const stepId = stepIds.get(record.api.stepId);
        if (stepId === undefined)
          throw new ReplayTechnicalError('Karşılaştırılan HTTP yanıtı bu yinelemede yok.');
        const result = await technical(() =>
          this.compare(
            live.id,
            {
              description: record.description,
              ui: record.ui,
              api: { stepId, path: record.api.path },
              match: record.match,
            },
            caller,
          ),
        );
        return outcomes(result.assertions);
      },
    };
  }

  /* ------------------------------ queries ------------------------------ */

  get(runId: string): TestRun {
    return this.#run(runId);
  }

  list(filter: { conversationId?: string | undefined; limit: number }): TestRun[] {
    return this.#store.listRuns(filter);
  }

  detail(runId: string): {
    run: TestRun;
    cases: TestCase[];
    questionId: string | null;
    frame: LiveFrame | null;
  } {
    const run = this.#run(runId);
    const live = this.#live.get(runId);
    const frame = this.frame(runId);
    const session = live?.browser ?? null;
    const browserOpen = session !== null && !session.closed;
    return {
      run,
      cases: this.#store.listCases(runId),
      questionId: live?.waiting ?? null,
      frame: frame
        ? {
            runId,
            sequence: frame.sequence,
            capturedAt: frame.capturedAt,
            url: maskRecordedUrl(frame.url).value.slice(0, 2000),
            title: frame.title.slice(0, 300),
            viewport: frame.viewport,
            sensitive: this.frameSensitive(runId),
            browserOpen,
          }
        : null,
    };
  }

  /** The latest frame: live while the browser context is open, the last one kept after. */
  frame(runId: string): LiveFrameData | null {
    const run = this.#live.get(runId);
    const session = run?.browser;
    let live: LiveFrameData | null;
    try {
      live = run && session && !session.closed ? this.#runFrame(run, session) : null;
    } catch {
      live = null;
    }
    return live ?? this.#frames.get(runId) ?? null;
  }

  /**
   * K-355: the agent runs a test run belongs to (its owner and the run that opened it), and
   * whether it is still going. The live view of a skill-mode run is found through them.
   */
  frameOwners(runId: string): { agentRunIds: string[]; live: boolean } {
    const run = this.#run(runId);
    const live = this.#live.get(runId);
    const opener = live?.openerRunId ?? this.#openers.get(runId) ?? null;
    const ids = [run.agentRunId, opener].filter((id): id is string => typeof id === 'string');
    return { agentRunIds: [...new Set(ids)], live: live !== undefined };
  }

  /** The frame `frame()` returns may show something secret (typed after a secret was resolved). */
  frameSensitive(runId: string): boolean {
    const live = this.#live.get(runId);
    const session = live?.browser;
    if (live && session && !session.closed) return this.#sensitive(live, session);
    return this.#sensitiveFrames.has(runId);
  }

  steps(
    runId: string,
    filter: { caseId?: string | undefined; after?: number | undefined; limit: number },
  ): { items: RunStep[]; hasMore: boolean } {
    this.#run(runId);
    const items = this.#store.listSteps(runId, { ...filter, limit: filter.limit + 1 });
    const hasMore = items.length > filter.limit;
    if (hasMore) items.pop();
    return { items, hasMore };
  }

  assertions(
    runId: string,
    filter: {
      caseId?: string | undefined;
      status?: AssertionStatus | undefined;
      after?: string | undefined;
      limit: number;
    },
  ): { items: Assertion[]; hasMore: boolean } {
    this.#run(runId);
    const items = this.#store.listAssertions(runId, { ...filter, limit: filter.limit + 1 });
    const hasMore = items.length > filter.limit;
    if (hasMore) items.pop();
    return { items, hasMore };
  }

  evidence(
    runId: string,
    filter: {
      caseId?: string | undefined;
      stepId?: string | undefined;
      type?: EvidenceType | undefined;
      after?: string | undefined;
      limit?: number | undefined;
    },
  ): Evidence[] {
    this.#run(runId);
    return this.#store.listEvidence(runId, filter);
  }

  instructions(runId: string): RunInstruction[] {
    this.#run(runId);
    return this.#store.listInstructions(runId);
  }

  /** FAZ 8: the runs of a graph, newest first (one task's when `graphTaskId` is given). */
  graphRuns(graphId: string, graphTaskId?: string): TestRun[] {
    return this.#store.listGraphRuns(graphId, graphTaskId);
  }

  /** Open sessions and live runs (resource checks, tests). */
  stats(): { liveRuns: number; browser: ReturnType<BrowserEngine['stats']> } {
    return { liveRuns: this.#live.size, browser: this.#o.browser.stats() };
  }

  /* ------------------------------ startup, shutdown ------------------------------ */

  /** Tells the outside that the run is over (its open questions are closed there). */
  #ended(runId: string): void {
    try {
      this.#o.onRunEnded?.(runId);
    } catch (err) {
      this.#o.logger.error({ err, runId }, 'the end of the run could not be announced');
    }
  }

  /** Startup: runs a dead process left live become `error`; nothing counts as completed. */
  recover(): number {
    const stale = this.#store.listLiveRunIds().filter((id) => !this.#live.has(id));
    const now = new Date().toISOString();
    for (const id of stale) {
      this.#store.transaction(() => {
        this.#store.cancelRunningSteps(id, now);
        for (const testCase of this.#store.listCases(id))
          if (testCase.state !== 'finished')
            this.#store.updateCase(testCase.id, {
              state: 'finished',
              result: 'error',
              result_reason: RESTART_REASON,
              finished_at: now,
            });
        this.#store.closeQueuedInstructions(id, 'expired', now);
        this.#store.updateRun(id, {
          state: 'error',
          state_reason: RESTART_REASON,
          pause_pending: 0,
          result: null,
          current_case_id: null,
          current_step: null,
          question_id: null,
          finished_at: now,
        });
      });
      this.#publishState(id);
      this.#ended(id);
    }
    return stale.length;
  }

  /** Shutdown: every live run ends `error`, every session and the browser are closed. */
  /**
   * Server shutdown: every live run is closed `error` with the reason. A-02 (K-143): closing a
   * run waits for its browser (trace stop, context close: tens of seconds at worst). After
   * `timeoutMs` the browser engine is shut down (Chromium killed), which makes those waits
   * return, and the closes get a short moment more to write their final state. A run still
   * not closed then is closed by the next start's recovery ("restarted").
   */
  async shutdown(timeoutMs = SHUTDOWN_RUNS_TIMEOUT_MS): Promise<void> {
    const reason = 'Sunucu kapandı; koşu tamamlanamadı.';
    const closing = Promise.allSettled(
      [...this.#live.values()].map((live) =>
        this.#close(live, {
          state: 'error',
          reason,
          open: () => ({ result: 'error', reason }),
        }),
      ),
    );
    const settled = await raceTimeout(closing, timeoutMs);
    if (!settled)
      this.#o.logger.warn(
        { timeoutMs, live: this.#live.size },
        'runs did not close in time; shutting the browser down under them',
      );
    for (const [conversationId, entries] of [...this.#parked])
      for (const entry of entries) this.#dropParked(conversationId, entry);
    await this.#o.browser.shutdown().catch((err: unknown) => {
      this.#o.logger.warn({ err }, 'browser engine did not shut down cleanly');
    });
    if (!settled && !(await raceTimeout(closing, SHUTDOWN_FORCED_CLOSE_MS)))
      this.#o.logger.error({ live: this.#live.size }, 'runs left open at shutdown');
  }
}
