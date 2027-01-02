import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  AgentDefinition,
  AgentQuestion,
  AgentRun,
  ConflictKind,
  MessageError,
  MessageUsage,
  ProviderKind,
  StudioTool,
  TaskType,
  ToolCallRecord,
  ToolInfo,
} from '@studio/contracts';
import { ToolCallOutcome, ToolErrorCode } from '@studio/contracts';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type {
  AgentStepInput,
  InputReceipt,
  RunGraphBinding,
  RunTools,
} from '../execution/engine-api.ts';
import { currentActor, mayWriteVault } from '../identity/actor.ts';
import { REFERENCE, SecretVault, secretRefs } from '../execution/secrets.ts';
import { criteriaSection } from '../jira/criteria.ts';
import { allowsExternalModel } from '../jira/policy.ts';
import { withoutQaResults } from '../jira/qa-results.ts';
import type { JiraToolPort } from '../jira/tools.ts';
import type { Logger } from '../logger.ts';
import type { CapacityGate } from '../capacity.ts';
import { redact } from '../providers/redact.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { AIProvider, RuntimeEvent, ToolSpec, TurnProfile } from '../providers/types.ts';
import { noteUsageLimit, withUsageLimit } from '../providers/usage-limit.ts';
import type { SeenUsageLimit } from '../providers/usage-limit.ts';
import { parseAgentFile } from './agent-file.ts';
import { EXTERNAL_MODEL, withContext } from './context-contributors.ts';
import type { ContextContributors } from './context-contributors.ts';
import type { AgentService } from './catalog.ts';
import type { DraftService } from './drafts.ts';
import type { QuestionsStore } from './drafts-store.ts';
import { NULL_SINK } from './ports.ts';
import type {
  AgentTurns,
  BeginRunInput,
  ConversationSender,
  GraphTaskRef,
  KnowledgePlanPort,
  PreparedAgentRef,
  TurnAsker,
  TurnRefusalInput,
  RunBudget,
  RunHandle,
  RunOutcome,
  RunSkills,
  SkillPort,
  TaskRunBinding,
  ToolRunContext,
  ToolSink,
} from './ports.ts';
import { buildSystemPrompt } from './prompt.ts';
import { APPROVE_OPTION, approvalChoice, DECLINE_OPTION } from './save-approval.ts';
import type { ApprovalDecision } from './save-approval.ts';
import type { PromptSkill, WithheldTool } from './prompt.ts';
import type { RunsStore } from './runs-store.ts';
import { EXECUTION_TOOL_IDS } from './run-tools.ts';
import {
  CONVERSATION_ONLY_TOOLS,
  delegateWithheldReason,
  NOT_FOR_DELEGATES,
} from './tool-catalog.ts';
import type { ToolCatalog } from './tool-catalog.ts';
import { newInstructionMarker } from './target-text.ts';
import { buildTools } from './tools.ts';
import type { StoredConversation } from './tools.ts';
import { PausableTimer } from './clock-holds.ts';
import { ExternalToolWatch, hungToolMessage } from './tool-watch.ts';
import type { ClockHolds } from './clock-holds.ts';
import { namedSkill } from './skill-pass-through.ts';
import { RUN_MARK_ENV, serverPipeReaders } from './pipe-readers.ts';
import {
  changedSkills,
  outFiles,
  parseSkillResult,
  playwrightMcp,
  secretsPipe,
  prepareSkillWorkspace,
  removeSkillWorkspace,
  skillModeOnly,
  workspaceSkills,
} from './skill-workspace.ts';
import type { SkillSessionPlan } from './skill-session.ts';
import { AskWaiters } from './ask-wait.ts';
import {
  requestIssueText,
  withVaultRestart,
  writeAccountsFile,
  type SkillVaultPlan,
} from './skill-vault.ts';
import { VAULT_FIRST_TOOLS, withVaultFirst, type VaultFirstPort } from './vault-first.ts';
import { DEFAULT_SKILL_DENY_PATHS } from '../providers/credential-guard.ts';
import type { SkillSessionControl } from '../providers/types.ts';
import type {
  McpCommand,
  SecretsPipe,
  SkillModeSettings,
  SkillWorkspace,
} from './skill-workspace.ts';
import type { ExternalMcpPort, McpRunRole, RunExternalMcp } from '../mcp/service.ts';
import { BRIDGE_SERVER } from '../device-bridge/index.ts';
import type { RunBridge } from '../device-bridge/index.ts';

/** K-379: the device bridge, as the runtime uses it (wired in `app.ts`). */
export interface DeviceBridgeRunPort {
  /**
   * The bridge of a run's owner; null when the run is not a mobile one, nobody owns it, or it
   * keeps today's path (a registered `mobile` connection and no computer of the owner's on
   * record). Throws when the run needs a device and none of the owner's computers can give one.
   */
  forRun(input: {
    runId: string;
    conversationId: string;
    mobile: boolean;
    text: string;
    /** The run already has a `mobile` connection of the installation's own (K-372). */
    ownMobile: boolean;
    allowedOrigins: () => readonly string[];
    mask: (text: string) => string;
  }): RunBridge | null;
  /**
   * K-391: the refusal `forRun` would throw for a mobile run of this person right now, without
   * binding anything; null when it would not (or cannot be told before the run exists).
   */
  precheck?(input: {
    userId: string;
    text: string;
    ownMobile: boolean;
    device: TurnAsker['device'];
  }): Error | null;
  /**
   * Düzeltme 8: lines for the prompt of the agent that hands the work out (it drives no device
   * itself): the person's choice of device and app, or the names of the uploaded test apps.
   * Empty: nothing to tell.
   */
  dispatchNote?(input: { conversationId: string }): string;
}

const originOf = (address: string): string => {
  try {
    return new URL(address).origin;
  } catch {
    return '';
  }
};

/** A run's external servers with the bridge's `mobile` in place of any other of that name. */
function withBridge(own: RunExternalMcp | null, bridge: RunBridge | null): RunExternalMcp | null {
  if (bridge === null) return own;
  if (own === null) return { profile: bridge.profile, prompt: bridge.prompt };
  const mine = (server: string): boolean => server === BRIDGE_SERVER;
  const vaultInput = own.profile.vaultInput;
  return {
    prompt: own.prompt + '\n' + bridge.prompt,
    profile: {
      names: [...own.profile.names.filter((name) => !mine(name)), BRIDGE_SERVER],
      async launch() {
        const { [BRIDGE_SERVER]: _replaced, ...rest } = await own.profile.launch();
        return { ...rest, ...(await bridge.profile.launch()) };
      },
      allows: (server, tool) =>
        mine(server) ? bridge.profile.allows(server, tool) : own.profile.allows(server, tool),
      mask: (text) => bridge.profile.mask(own.profile.mask(text)),
      hidden: [...(own.profile.hidden ?? []), ...(bridge.profile.hidden ?? [])],
      vaultInput: (server, tool) =>
        mine(server)
          ? bridge.profile.vaultInput?.(server, tool) === true
          : vaultInput?.(server, tool) === true,
      promptAfterLaunch: () =>
        [own.profile.promptAfterLaunch?.() ?? '', bridge.profile.promptAfterLaunch?.() ?? '']
          .filter((text) => text !== '')
          .join('\n'),
    },
  };
}

export const DEFAULT_AGENT_ID = 'qa-orchestrator';

/** How long a stopped provider gets to release its process before the run is recorded. */
/** K-464: why a browser of the run has no vault, as the run's record says it. */
const VAULT_NOT_HANDED: Record<'refused' | 'unseen' | 'unknown', string> = {
  refused:
    'Kasa borusunu bu çalıştırmanın tarayıcı sunucusundan başka bir süreç açtı; hesap bilgisi kimseye verilmedi.',
  unseen: 'Kasa borusunu açan süreç görülemedi; hesap bilgisi verilmedi, tarayıcı kasasız başladı.',
  unknown:
    'Bu sistemde kasa borusunu kimin okuduğu doğrulanamıyor; hesap bilgisi verilmedi, tarayıcı kasasız başladı.',
};
const PROVIDER_DRAIN_MS = 4000;
const CANCEL_WAIT_MS = 10_000;
const BLOCKING_STATES = new Set([
  'not_installed',
  'authentication_required',
  'not_configured',
  'unsupported',
]);

/**
 * Studio's own wording of a failed call's code, for the call record (FAZ 7.1, D-05). Fixed
 * texts only: the tool's result text may carry target or Jira content and is never recorded.
 */
const FAILURE_REASONS: Record<string, string> = {
  no_live_run: 'canlı test koşusu yok',
  invalid_input: 'girdi geçersiz',
  technical_error: 'teknik hata (ürün hatası değil)',
  cancelled: 'çalıştırma durduruldu',
  locator_problem: 'öğe bulunamadı ya da birden çok eşleşti',
  refused_not_owner: 'koşuyu yalnız onu açan ajan kapatabilir',
  refused_run_not_active: 'koşu canlı değil',
  refused_no_open_case: 'açık test yok',
  refused_invalid_state: 'koşu ya da test bu işlemi şu an kabul etmiyor',
  refused_environment_unknown: 'adres onaylı bir ortama ait değil',
  refused_environment_forbidden: 'adres test edilemez',
  refused_environment_unreachable: 'ortam yanıt vermiyor',
  refused_writes_not_allowed: 'ortam veri değiştirmeye izinli değil',
  refused_limit_reached: 'koşu tavanı aşıldı',
  refused_run_exists: 'konuşmada zaten canlı bir koşu var',
  refused_too_many_runs: 'eşzamanlı koşu sınırı dolu',
  refused_not_repeatable: 'test modelsiz yinelenemiyor',
  refused_secret_unknown: 'gizli girdi kasada yok',
};

export function failureReason(code: string): string | null {
  if (Object.hasOwn(FAILURE_REASONS, code)) return FAILURE_REASONS[code]!;
  return code.startsWith('refused_') ? 'koşu motoru reddetti' : null;
}

/** An agent that was checked and may run on `providerKind`. Only `prepare*` creates one. */
export interface PreparedAgent extends PreparedAgentRef {
  readonly definition: AgentDefinition;
  /** Display name for the run record. */
  readonly name: string;
  readonly revision: number;
  readonly withoutTools: boolean;
}

export interface StandaloneRunRequest {
  agentId: string;
  input: string;
  taskType?: TaskType | undefined;
  /** Replaces the definition's skill assignment for this run. */
  skills?: string[] | undefined;
  model?: string | undefined;
  /**
   * The model of the run (or conversation) this run is started for. Used when `model` is not
   * given and the agent has no usable preference of its own; without it the provider default
   * would be picked silently.
   */
  fallbackModel?: string | null | undefined;
  /** Added to the definition's skill assignment for this run (run-scoped skills). */
  extraSkills?: string[] | undefined;
  /** Run the unsaved `agent` draft with this id instead of the saved definition. */
  draftId?: string | undefined;
  providerKind?: ProviderKind | undefined;
  conversationId?: string | null;
  messageId?: string | null;
  parentRunId?: string | null;
  outputSchema?: Record<string, unknown> | undefined;
  withoutTools?: boolean;
  depth?: number;
  /** Delegated run: the top-level run of the chain (a test run belongs to it). */
  rootRunId?: string;
  /** Delegated run: the knowledge skill sets of the runs above it (K-235, parent first). */
  inheritedKnowledgeSkills?: ReadonlyArray<readonly string[]>;
  sink?: ToolSink;
  /** Aborting it cancels the run (a delegating run that was itself stopped). */
  signal?: AbortSignal;
  /** FAZ 8: a task graph task's run (the scheduler starts it; K-250). */
  graph?: GraphTaskRef | undefined;
  /**
   * FAZ 8 (K-258, K-265): the graph task binding of the run's execution tools: the task's own
   * test run. The scheduler gives it for a task's run; a delegating task run passes its own on.
   */
  graphTask?: TaskRunBinding | undefined;
  /** FAZ 8: the most tools the run may be offered (narrowing only, see `BeginRunInput`). */
  toolAllowList?: readonly StudioTool[] | undefined;
  budget?: RunBudget | undefined;
}

/**
 * FAZ 8 (K-246): where the answer to a graph task's `task.needs_input` question goes. Such a
 * question is answered from its card only; the answer restarts that task, it does not become a
 * conversation message (no turn starts; the conversation may be busy meanwhile).
 */
export interface GraphQuestionPort {
  /**
   * The question was answered: `lines` is the answer as the restarted task reads it, `declined`
   * the names of the secrets the user said they do not have.
   */
  answered(question: AgentQuestion, lines: readonly string[], declined: readonly string[]): void;
  /** The question was closed without an answer (dismissed, superseded). */
  dismissed(question: AgentQuestion): void;
  /** K-354: when the task's wait for this question ends (epoch ms); null when it does not wait. */
  waitingUntil?(questionId: string): number | null;
}

/**
 * FAZ 8 (K-258, K-265): a graph task's own run opens and closes its task's test run; a
 * delegate otherwise never gets these (the run belongs to the agent that delegated).
 */
const TASK_RUN_TOOLS: readonly StudioTool[] = ['run.start', 'run.finish'];
const DEVICE_USE_TOOL: StudioTool = 'device.use';

/** FAZ 8: a graph task's run is offered this in place of `user.ask` (K-246). */
const GRAPH_INPUT_TOOL: StudioTool = 'task.needs_input';

/** Standalone and delegated runs that may be in flight at once, unless configured otherwise. */
export const DEFAULT_MAX_AGENT_RUNS = 4;
/** K-419: how often, and for how long at most, a standalone start waits for memory. */
const MEMORY_RECHECK_MS = 2000;
const DEFAULT_MEMORY_WAIT_MS = 10 * 60 * 1000;

type StopReason = 'user' | 'timeout' | 'shutdown';

/** Why a parent's signal was aborted, when the parent said so (`controller.abort(reason)`). */
function stopReasonOf(signal: AbortSignal): StopReason | null {
  const reason: unknown = signal.reason;
  return reason === 'user' || reason === 'timeout' || reason === 'shutdown' ? reason : null;
}

export interface AgentRuntimeOptions {
  agents: AgentService;
  skills: SkillPort;
  runs: RunsStore;
  drafts: DraftService;
  questions: QuestionsStore;
  registry: ProviderRegistry;
  bus: EventBus;
  logger: Logger;
  /** Which tools work on this server; `useExecution` switches the execution tools on. */
  tools: ToolCatalog;
  /** The execution engine, when it exists before the runtime does (else `useExecution`). */
  execution?: RunTools | undefined;
  /** Whether the conversation is answering right now (a question cannot be answered then). */
  conversationBusy?: ((conversationId: string) => boolean) | undefined;
  /** Most standalone + delegated runs in flight at once; one more is refused, not queued. */
  maxConcurrentRuns?: number | undefined;
  /** K-419: the container's memory; a standalone start that does not fit waits for it. */
  capacity?: CapacityGate | undefined;
  /** K-419: longest wait for memory before the start is refused with the reason (tests shorten it). */
  memoryWaitMs?: number | undefined;
  /** C-03 (K-131): a run's time limit stops while the test run of its chain is paused or waiting. */
  clocks?: ClockHolds | undefined;
  /** K-161: context contributors; none registered (or absent) leaves every run as it was. */
  context?: ContextContributors | undefined;
  /**
   * K-330 (`STUDIO_GUARDS`): absent = guards on (every limit and gate as in FAZ 8). With guards
   * off executor runs go into skill mode (`skill-workspace.ts`) and no run has turn, time or
   * tool-call budgets.
   */
  skillMode?: SkillModeSettings | undefined;
}

/**
 * K-330: the tools that make an agent an EXECUTOR for skill mode: it runs tests itself
 * (`run.case`, `browser.*`, `http.*`, `test.*`). `run.start` / `run.finish` alone (the
 * orchestrator owns the run) do not.
 */
export const SKILL_MODE_EXECUTOR_TOOLS: readonly string[] = EXECUTION_TOOL_IDS.filter(
  (id) => id !== 'run.start' && id !== 'run.finish',
);

/**
 * K-330b: the only Studio tools an executor keeps in skill mode (guards off). Everything else is
 * Claude's own (built-in tools, Playwright MCP, `bin/jira-oku`, `bin/hindsight-ara`). `run.start`
 * and `run.finish` are always there (the executor records its own run); so is `account.acquire`
 * (K-333: "ajan gerektiğinde çağırabilir"; offered only while a definition is loaded); the rest
 * only when the definition lists them.
 */
export const SKILL_MODE_STUDIO_TOOLS: readonly StudioTool[] = [
  'knowledge.recall',
  // K-347: the manager's documents reach a task by label and title; this reads one.
  'knowledge.source',
  'run.start',
  'run.case',
  'run.finish',
  'user.ask',
  'account.acquire',
  // Not in `SKILL_MODE_ALWAYS`: only an executor whose definition lists it installs builds.
  'app.acquire',
];

/** K-330b / K-333: the skill-mode Studio tools every executor gets, whatever its definition. */
export const SKILL_MODE_ALWAYS: readonly StudioTool[] = [
  'run.start',
  'run.finish',
  'account.acquire',
];

/** K-330b: the Studio tools of a skill-mode executor with this definition. */
export function skillModeTools(allowed: readonly StudioTool[]): StudioTool[] {
  return SKILL_MODE_STUDIO_TOOLS.filter(
    (id) => SKILL_MODE_ALWAYS.includes(id) || allowed.includes(id),
  );
}

/** K-330: the step kind a recorded external tool gets in the test run. */
function externalStepKind(tool: string): 'browser' | 'observation' | 'control' {
  if (/^playwright(-mobil)?:/.test(tool)) return 'browser';
  return tool === 'Skill' || tool === 'TodoWrite' || tool === 'Task' ? 'control' : 'observation';
}

/** One answer of `POST /api/questions/:id/answer` (`AnswerQuestionRequest.answers[]`). */
export interface QuestionAnswer {
  id: string;
  /** `text`, `secret`: the value. `environment`: `allow` | `allow_read_only` | `deny`. */
  value: string;
  /** Multiple choice: the chosen options; `value` is ignored when given. */
  values?: string[] | undefined;
  /** `secret` only: the user does not have it. No value goes with it. */
  declined?: true | undefined;
}

/**
 * What closing a question stores on one of its items: the choice of an approval (K-179), or that
 * the user does not have the secret (never a value).
 */
type ItemDecision = ApprovalDecision | 'declined';

export interface QuestionAnswered {
  question: AgentQuestion;
  /**
   * The user message that carries the (secret-free) answer, and the agent answer it started.
   * FAZ 8: null for a graph task's question (the answer goes to the task, K-246).
   */
  userMessageId: string | null;
  assistantMessageId: string | null;
}

/** Test runs whose run-scoped skills are remembered; the oldest is dropped beyond this. */
const RUN_SKILLS_KEPT = 200;

const ENVIRONMENT_DECISIONS = ['allow', 'allow_read_only', 'deny'];

/**
 * A run that cannot start, as a 409 whose kind the client can read:
 * `details[0] = { path: 'kind', message: 'run_limit' | 'agent_unusable' }`.
 */
function runConflict(
  kind: Extract<ConflictKind, 'run_limit' | 'agent_unusable'>,
  message: string,
): AppError {
  return new AppError('conflict', 409, message, [{ path: 'kind', message: kind }]);
}

/** The lower of a definition's own limit and a narrowing one (FAZ 8 task budget, K-250). */
function narrowed(own: number, budget: number | undefined): number {
  return budget !== undefined && budget > 0 ? Math.min(own, budget) : own;
}

/**
 * FAZ 8 (K-250): a task's tool call budget. A call beyond it is refused with the reason and is
 * not executed; the model is told to finish with what it has.
 */
export function withToolBudget(tools: ToolSpec[], max: number | undefined): ToolSpec[] {
  if (max === undefined || max <= 0) return tools;
  let calls = 0;
  return tools.map((spec) => ({
    ...spec,
    run: async (args) => {
      calls += 1;
      if (calls > max)
        return {
          text: `Bu görevin araç çağrısı bütçesi (${max}) doldu; çağrı ÇALIŞTIRILMADI. Başka araç çağırma: elindekiyle işi bitir, yapamadığını açıkça yaz.`,
          isError: true,
          code: 'budget_tool_calls',
        };
      return spec.run(args);
    },
  }));
}

interface ActiveRun {
  controller: AbortController;
  stopReason: StopReason | null;
  /** The run was stopped because the run (or turn) that started it was. */
  stoppedByParent: boolean;
  /** K-429: stopped by an administrator who is not the owner of the work (roles on). */
  stoppedByAdministrator?: boolean;
  /** K-419: what the memory of its process is set aside under. */
  seat: object;
  done: Promise<AgentRun>;
}

/** D-06: what a run that waited for a superseded answer's question is closed with. */
export const SUPERSEDED_RUN_REASON =
  'Soruyu soran yanıt, ileti düzenlendiği ya da yanıt yeniden denendiği için geçersiz kaldı; koşu durduruldu.';

/**
 * Runs agents. A run gets its own system prompt (the whole definition plus the full text of
 * its skills), only the tools that are both in its definition and working in this version,
 * and its own provider session. Every run is recorded: what it was given, what it called,
 * what it answered.
 */
/**
 * K-385: what a tool call was aimed at, for the step record. In a bridged run (K-379) the device
 * is at the person's computer: a device of the same name beside the server must not lend its
 * app's version, so the app is left out there and the agent writes the version.
 */
export function stepTarget(
  event: { device?: string | undefined; app?: string | undefined; width?: number | undefined },
  bridged: boolean,
): NonNullable<AgentStepInput['target']> {
  return {
    ...(event.device !== undefined ? { device: event.device } : {}),
    ...(event.app !== undefined && !bridged ? { app: event.app } : {}),
    ...(event.width !== undefined ? { width: event.width } : {}),
  };
}

export class AgentRuntime implements AgentTurns {
  readonly #agents: AgentService;
  readonly #skills: SkillPort;
  readonly #runs: RunsStore;
  readonly #drafts: DraftService;
  readonly #questions: QuestionsStore;
  readonly #registry: ProviderRegistry;
  readonly #bus: EventBus;
  readonly #logger: Logger;
  readonly #tools: ToolCatalog;
  readonly #conversationBusy: (conversationId: string) => boolean;
  #execution: RunTools | null = null;
  #jira: JiraToolPort | null = null;
  #knowledgePlan: KnowledgePlanPort | null = null;
  #conversations: ConversationSender | null = null;
  #graphQuestions: GraphQuestionPort | null = null;
  /** K-352: `user.ask` calls waiting for their answer (skill mode). */
  readonly #askWaiters = new AskWaiters();
  /** Questions being answered through `answerQuestionDirect` right now. */
  readonly #answering = new Set<string>();
  /** What an `answerQuestionDirect` answer adds to the question's items, until it is stored. */
  readonly #decisions = new Map<string, Map<string, ItemDecision>>();
  /** Test run id → the skills it was opened with for that run only (`run.start` `skills`). */
  readonly #runSkillNames = new Map<string, string[]>();
  readonly #runSkills: RunSkills = {
    set: (testRunId, names) => {
      this.#runSkillNames.delete(testRunId);
      if (names.length === 0) return;
      this.#runSkillNames.set(testRunId, [...new Set(names)]);
      for (const oldest of this.#runSkillNames.keys()) {
        if (this.#runSkillNames.size <= RUN_SKILLS_KEPT) break;
        this.#runSkillNames.delete(oldest);
      }
    },
    forConversation: (conversationId, graph) => {
      if ((conversationId === null && !graph) || !this.#execution) return [];
      // FAZ 8 (K-265): inside a graph task, the task's own test run.
      const live = this.#execution.activeFor({ conversationId, graph: graph ?? null });
      return live ? [...(this.#runSkillNames.get(live.id) ?? [])] : [];
    },
  };
  readonly #active = new Map<string, ActiveRun>();
  readonly #maxRuns: number;
  readonly #capacity: CapacityGate | undefined;
  readonly #memoryWaitMs: number;
  /** Runs that hold a slot but are not in `#active` yet (still being prepared). */
  #starting = 0;
  /**
   * K-466: runs whose device is being made ready. They have no provider process yet, and one that
   * waits in line for its device is not counted as if it had.
   */
  readonly #unstarted = new Map<string, RunBridge>();
  /**
   * Per conversation (FAZ 8, K-265: per graph task inside a graph, each task has its own test
   * run): the tail of the delegations to executing agents (K-125).
   */
  #executorQueue = new Map<string, Promise<void>>();
  #closing = false;
  readonly #clocks: ClockHolds | undefined;
  readonly #context: ContextContributors | undefined;
  readonly #skillMode: SkillModeSettings | undefined;
  /** K-330b: `bin/jira-oku` tokens of the live skill-mode runs. */
  readonly #skillTokens = new Map<string, { runId: string; conversationId: string | null }>();
  /** K-332: the user's external MCP connections; null = none wired. */
  #externalMcp: ExternalMcpPort | null = null;
  /** K-379: the device bridge of a mobile run's owner; null = none on this installation. */
  #deviceBridge: DeviceBridgeRunPort | null = null;

  constructor(options: AgentRuntimeOptions) {
    this.#agents = options.agents;
    this.#skills = options.skills;
    this.#runs = options.runs;
    this.#drafts = options.drafts;
    this.#questions = options.questions;
    this.#registry = options.registry;
    this.#bus = options.bus;
    this.#logger = options.logger;
    this.#maxRuns = Math.max(1, options.maxConcurrentRuns ?? DEFAULT_MAX_AGENT_RUNS);
    this.#capacity = options.capacity;
    this.#memoryWaitMs = options.memoryWaitMs ?? DEFAULT_MEMORY_WAIT_MS;
    this.#tools = options.tools;
    this.#conversationBusy = options.conversationBusy ?? (() => false);
    this.#clocks = options.clocks;
    this.#context = options.context;
    this.#skillMode = options.skillMode;
    if (options.execution) this.useExecution(options.execution);
  }

  /**
   * Wires the execution engine: from now on the execution tools are available to the agents
   * whose definition lists them, and every top-level run reports its end to the engine.
   * `null` detaches it: the execution tools are unavailable again.
   */
  /** Wires the read-only Jira tools (FAZ 7); `null` makes them unavailable again. */
  useJira(jira: JiraToolPort | null): void {
    this.#jira = jira;
    this.#tools.jira = jira !== null;
  }

  /** FAZ 7.4: the knowledge refs of `plan.submit` (K-226); `null` leaves refs unresolved. */
  useKnowledge(knowledge: KnowledgePlanPort | null): void {
    this.#knowledgePlan = knowledge;
  }

  /** K-379: the device bridge (`device-bridge/index.ts`); `null` detaches it. */
  useDeviceBridge(port: DeviceBridgeRunPort | null): void {
    this.#deviceBridge = port;
  }

  /**
   * K-391: the refusal the run's start would end in (see `forRun` below), asked before the
   * conversation is stored. Null whenever the start itself must decide.
   */
  turnRefusal(input: TurnRefusalInput): Error | null {
    const port = this.#deviceBridge;
    if (port === null || port.precheck === undefined || input.userId === null) return null;
    const prepared = input.agent as PreparedAgent;
    if (prepared.withoutTools || prepared.providerKind !== 'claude-local') return null;
    const { definition } = prepared;
    if (!definition.capabilities.includes('mobile_testing')) return null;
    const own = this.#externalMcpFor(definition, prepared.providerKind, prepared.withoutTools);
    return port.precheck({
      userId: input.userId,
      text: input.text,
      ownMobile: own?.profile.names.includes(BRIDGE_SERVER) === true,
      device: input.device ?? null,
    });
  }

  /** K-332 (FAZ 9 B): external MCP connections (`mcp/service.ts`); `null` detaches them. */
  useExternalMcp(port: ExternalMcpPort | null): void {
    this.#externalMcp = port;
  }

  /**
   * K-332: the external MCP servers of one run (policy and scope are the service's). Only on the
   * Claude Code provider and for a run with tools.
   */
  #externalMcpFor(
    definition: { id: string; allowedTools: readonly string[] },
    providerKind: ProviderKind,
    withoutTools: boolean,
  ): RunExternalMcp | null {
    if (this.#externalMcp === null || withoutTools || providerKind !== 'claude-local') return null;
    const role: McpRunRole = definition.allowedTools.some((id) =>
      SKILL_MODE_EXECUTOR_TOOLS.includes(id),
    )
      ? 'executor'
      : definition.allowedTools.includes('agent.run')
        ? 'orchestrator'
        : 'other';
    try {
      return this.#externalMcp.forRun({ agentId: definition.id, role });
    } catch (err) {
      this.#logger.warn(
        { agentId: definition.id, errorName: err instanceof Error ? err.name : typeof err },
        'external MCP connections could not be read; the run starts without them',
      );
      return null;
    }
  }

  useExecution(execution: RunTools | null): void {
    this.#execution = execution;
    this.#tools.execution = execution !== null;
  }

  /** E-04: what a save approval is read from; null when the engine cannot tell. */
  #storedConversation(): StoredConversation | null {
    const conversations = this.#conversations;
    if (!conversations?.turnRequest || !conversations.userText) return null;
    return {
      turnRequest: (conversationId, messageId) =>
        conversations.turnRequest!(conversationId, messageId),
      userText: (conversationId, messageId) => conversations.userText!(conversationId, messageId),
    };
  }

  /** Wires the conversation engine, which `answerQuestionDirect` continues the conversation with. */
  useConversations(conversations: ConversationSender): void {
    this.#conversations = conversations;
  }

  get activeCount(): number {
    return this.#active.size;
  }

  /** K-419: runs in flight (with the ones being prepared) and the count setting. */
  load(): { active: number; limit: number } {
    return { active: this.#running(), limit: this.#maxRuns };
  }

  /** K-330: the guards in force (`STUDIO_GUARDS`); `on` without skill-mode settings. */
  get guards(): 'off' | 'on' {
    return this.#skillMode?.guards() ?? 'on';
  }

  /** The server is shutting down: no new run starts (FAZ 8: the scheduler reads it). */
  get closing(): boolean {
    return this.#closing;
  }

  /** FAZ 8 (K-246): the task graph scheduler, which graph task questions are answered to. */
  useGraphQuestions(port: GraphQuestionPort | null): void {
    this.#graphQuestions = port;
  }

  /* ------------------------------ checks ------------------------------ */

  defaultAgentId(providerKind: ProviderKind): string | null {
    try {
      this.prepare(DEFAULT_AGENT_ID, providerKind);
      return DEFAULT_AGENT_ID;
    } catch {
      return null;
    }
  }

  /**
   * K-330b: a conversation message that asks to run a named library skill, on a turn of an
   * orchestrator (an agent that delegates) in skill mode, goes straight to an executor with that
   * skill: the server's fast path (DECISIONS K-330b). Null when it does not apply; the turn then
   * runs as usual (the orchestrator's own guidance also passes the request through verbatim).
   */
  skillPassThrough(input: {
    agentId: string;
    providerKind: ProviderKind;
    text: string;
  }): { agent: PreparedAgentRef; skill: string } | null {
    if (this.guards !== 'off' || this.#skillMode === undefined) return null;
    if (input.providerKind !== 'claude-local') return null;
    const turnAgent = this.#agents.load(input.agentId)?.parsed.definition;
    if (!turnAgent || !turnAgent.allowedTools.includes('agent.run')) return null;
    const names = this.#skills
      .list()
      .filter((skill) => skill.valid && !skill.archived)
      .map((skill) => skill.summary.name);
    const skill = namedSkill(input.text, names);
    if (skill === null) return null;
    // The executor: one the skill is assigned to, else the UI expert, else any executor.
    const executors = this.#agents
      .loadAll()
      .flatMap((agent) => (agent.valid && agent.parsed.definition ? [agent.parsed.definition] : []))
      .filter(
        (definition) =>
          definition.status === 'enabled' &&
          definition.allowedTools.some((id) => SKILL_MODE_EXECUTOR_TOOLS.includes(id)),
      );
    const ordered = [
      ...executors.filter((definition) => definition.skills.includes(skill)),
      ...executors.filter((definition) => definition.id === 'ui-test-expert'),
      ...executors,
    ];
    for (const definition of ordered) {
      try {
        return { agent: this.prepare(definition.id, input.providerKind), skill };
      } catch {
        // not runnable on this provider now: the next one
      }
    }
    return null;
  }

  /**
   * K-330b (S15-2): what `bin/jira-oku <KEY>` prints for a live skill-mode run: the issue and its
   * comments, read GET-only through Studio's Jira connection, human QA result comments left out.
   * Null for an unknown token (the run ended or never existed).
   */
  /** K-342: whether a token belongs to a live skill-mode run (`bin/hindsight-ara` through Studio). */
  skillTokenLive(token: string): boolean {
    return this.#skillTokens.has(token);
  }

  /**
   * K-441: the live skill-mode run a token belongs to, with its workspace: where `bin/kaynaklar`
   * has the issue's sources written. Null for an unknown token.
   */
  skillRun(
    token: string,
  ): { runId: string; conversationId: string | null; workspace: string } | null {
    const owner = this.#skillTokens.get(token);
    const root = this.#skillMode?.workspaceRoot;
    if (!owner || root === undefined) return null;
    return { ...owner, workspace: path.join(root, owner.runId) };
  }

  async skillJira(token: string, key: string, signal?: AbortSignal): Promise<string | null> {
    const owner = this.#skillTokens.get(token);
    const jira = this.#jira;
    if (!owner || !jira) return null;
    const conversationId = owner.conversationId ?? undefined;
    const read = await jira.readIssue({ ref: key, conversationId, signal });
    const policy = jira.contentPolicy(read.connectionId);
    if (!allowsExternalModel(policy))
      return `# ${read.issueKey}\nBu Jira bağlantısının içerik politikası kayıt metninin modele gitmesine izin vermiyor; yalnız kimlik verilebilir.`;
    const related = await jira.related({
      issueKey: read.issueKey,
      connectionId: read.connectionId,
      kinds: ['comments', 'links', 'subtasks'],
      conversationId,
      signal,
      all: true,
    });
    const { comments, hidden } = withoutQaResults(related.comments);
    const issue = read.issue;
    const lines = [
      `# ${read.issueKey} · ${issue.summary}`,
      `Durum: ${issue.status ?? '?'} · Tür: ${issue.issueType ?? '?'} · Öncelik: ${issue.priority ?? '?'}`,
      ...(issue.components.length > 0 ? [`Bileşenler: ${issue.components.join(', ')}`] : []),
      ...(issue.labels.length > 0 ? [`Etiketler: ${issue.labels.join(', ')}`] : []),
      ...(related.links.length > 0
        ? [
            `Bağlı kayıtlar: ${related.links.map((l) => `${l.key} (${l.status ?? '?'}) ${l.summary}`).join(' | ')}`,
          ]
        : []),
      ...(related.subtasks.length > 0
        ? [
            `Alt işler: ${related.subtasks.map((l) => `${l.key} (${l.status ?? '?'}) ${l.summary}`).join(' | ')}`,
          ]
        : []),
      `Oluşturma: ${issue.created ?? '?'} · Güncelleme: ${issue.updated}`,
      '',
      '## Açıklama',
      issue.description.trim() !== '' ? issue.description : '(açıklama yok)',
      '',
      ...criteriaSection(read.criteria, jira.derivedCriteria(owner.conversationId, read)),
      `## Yorumlar (${comments.length})`,
      ...comments.flatMap((comment) => [
        '',
        `### ${comment.created ?? '?'} · ${comment.author ?? '?'}`,
        comment.body,
      ]),
      ...(hidden > 0 ? ['', `(İnsan QA sonuç yorumu çıkarıldı: ${hidden})`] : []),
      ...(related.truncated.comments
        ? ['', '(Yorumların bir kısmı gösterilmedi: sınır 200.)']
        : []),
    ];
    return lines.join('\n');
  }

  #checked(
    definition: AgentDefinition,
    providerKind: ProviderKind,
    meta: { name: string; revision: number; withoutTools: boolean },
  ): PreparedAgent {
    const provider = this.#registry.get(providerKind);
    if (!provider) throw new AppError('provider_unavailable', 503, 'Bu sağlayıcı kullanılamıyor');
    const tools = meta.withoutTools
      ? []
      : definition.allowedTools.filter((id) => this.#tools.isAvailable(id));
    if (tools.length > 0 && !provider.capabilities().toolUse)
      throw runConflict(
        'agent_unusable',
        `"${definition.name}" ajanı araç kullanıyor (${tools.join(', ')}); bu sağlayıcıda (${providerKind}) araç kullanımı yok. Ajanı araç destekleyen bir sağlayıcıyla çalıştırın.`,
      );
    const models = this.#registry.status(providerKind)?.models ?? [];
    const preferredModel =
      definition.model !== null &&
      (models.length === 0 || models.some((model) => model.id === definition.model))
        ? definition.model
        : null;
    return { agentId: definition.id, providerKind, preferredModel, definition, ...meta };
  }

  /**
   * K-178: the definition version of an agent revision, only while that revision is still the
   * saved one (a run record keeps the revision, not the version).
   */
  #versionOf(agentId: string, revision: number): string | undefined {
    try {
      const agent = this.#agents.load(agentId);
      if (!agent || agent.record.revision !== revision || !agent.parsed.definition)
        return undefined;
      return agent.definition.version;
    } catch {
      return undefined;
    }
  }

  /**
   * The saved agent, checked: it exists, its definition is valid, it is enabled, and the
   * provider can give it its tools. Anything else is a 409 that says why.
   */
  prepare(
    agentId: string,
    providerKind: ProviderKind,
    options: { withoutTools?: boolean } = {},
  ): PreparedAgent {
    const agent = this.#agents.load(agentId);
    if (!agent) throw runConflict('agent_unusable', `"${agentId}" kimliğinde bir ajan yok`);
    if (!agent.valid || !agent.parsed.definition)
      throw runConflict(
        'agent_unusable',
        `"${agentId}" ajanının tanımı geçersiz (${agent.summary.errorCount} hata); düzeltilmeden çalıştırılamaz`,
      );
    if (agent.definition.status !== 'enabled')
      throw runConflict(
        'agent_unusable',
        `"${agent.definition.name}" ajanı ${agent.definition.status === 'archived' ? 'arşivde' : 'devre dışı'}; çalıştırılamaz`,
      );
    return this.#checked(agent.definition, providerKind, {
      name: agent.definition.name,
      revision: agent.record.revision,
      withoutTools: options.withoutTools ?? false,
    });
  }

  /** An unsaved `agent` draft, checked the same way; the saved file plays no part. */
  prepareDraft(draftId: string, agentId: string, providerKind: ProviderKind): PreparedAgent {
    const draft = this.#drafts.get(draftId);
    if (draft.kind !== 'agent' || draft.name !== agentId)
      throw new ConflictError('Bu taslak bu ajanın taslağı değil');
    if (draft.status === 'discarded') throw new ConflictError('Bu taslak atılmış');
    const parsed = parseAgentFile(draft.content, { expectedId: agentId });
    if (!parsed.valid || !parsed.definition)
      throw new ConflictError('Taslak geçersiz; düzeltilmeden çalıştırılamaz');
    return this.#checked(parsed.definition, providerKind, {
      name: `${parsed.definition.name} (taslak ${draft.iteration})`,
      revision: draft.baseRevision ?? 1,
      withoutTools: false,
    });
  }

  /* ------------------------------ one run ------------------------------ */

  #publish(input: Parameters<EventBus['publish']>[0]): void {
    try {
      this.#bus.publish(input);
    } catch (err) {
      this.#logger.error({ err, type: input.type }, 'could not publish an agent event');
    }
  }

  begin(input: BeginRunInput): RunHandle {
    // A run whose set-up throws leaves nothing behind: no vault pipe (file, timer, text; K-464,
    // K6), and no device that the person's next test would wait for (K-466).
    const pipes: SecretsPipe[] = [];
    const held: { bridge: RunBridge | null } = { bridge: null };
    try {
      return this.#begin(input, pipes, held);
    } catch (err) {
      for (const pipe of pipes) pipe.close();
      held.bridge?.release();
      throw err;
    }
  }

  #begin(
    input: BeginRunInput,
    pipes: SecretsPipe[],
    held: { bridge: RunBridge | null },
  ): RunHandle {
    const prepared = input.agent as PreparedAgent;
    const { definition } = prepared;
    const runId = input.runId ?? randomUUID();
    const depth = input.depth ?? 0;
    const conversationId = input.conversationId;
    const withoutTools = input.withoutTools ?? prepared.withoutTools;

    /* skills: only what really goes into the prompt is recorded as used */
    const skills: PromptSkill[] = [];
    const skillVersions = new Map<string, string | null>();
    const skipped: NonNullable<AgentRun['skippedSkills']> = [];
    for (const ref of [...new Set(input.skillsOverride ?? definition.skills)]) {
      const skill = this.#skills.get(ref);
      // FAZ 8 (K-247, K-265): a pinned version (`name@rev`, `draft:<id>@<n>`) is that text, under
      // the skill's own name (the run record, the prompt and the knowledge privacy mode use it).
      const name = skill && ref.includes('@') ? skill.summary.name : ref;
      if (!skill) skipped.push({ name: ref.slice(0, 64), reason: 'missing' });
      else if (!skill.valid) skipped.push({ name, reason: 'invalid' });
      else if (skill.archived) skipped.push({ name, reason: 'archived' });
      else if (!skills.some((other) => other.name === name)) {
        skills.push({ name, revision: skill.revision, markdown: skill.markdown });
        skillVersions.set(name, skill.summary.version ?? null);
      }
    }

    // K-330: guards off = no budgets; an executor (it runs tests itself) on the Claude Code
    // provider works in skill mode: its own workspace, native skills, built-in tools, Playwright.
    const guards = this.guards;
    const guardsOff = guards === 'off';
    const skillSettings = this.#skillMode;
    // K-250: a graph task's allow-list only narrows the definition; it never adds a tool.
    const allow = input.toolAllowList ? new Set(input.toolAllowList) : null;
    const taskRun = input.graph !== undefined && input.graphTask !== undefined;
    let workspace: SkillWorkspace | null = null;
    // K-330b: the token `bin/jira-oku` reads Jira through Studio with, while this run lives.
    let jiraToken: string | null = null;
    // K-347: the work item's key and module, added to the specialist's own searches.
    let searchAnchor: string[] = [];
    try {
      searchAnchor = skillSettings?.searchAnchor?.(conversationId, input.input) ?? [];
    } catch {
      searchAnchor = [];
    }
    if (
      guardsOff &&
      skillSettings !== undefined &&
      !withoutTools &&
      prepared.providerKind === 'claude-local' &&
      definition.allowedTools.some(
        (id) =>
          SKILL_MODE_EXECUTOR_TOOLS.includes(id) &&
          this.#tools.isAvailable(id) &&
          (allow === null || allow.has(id)),
      )
    ) {
      try {
        const studioUrl = skillSettings.studioUrl?.() ?? null;
        const knowledgeProxy =
          skillSettings.knowledgeThroughStudio === true && Boolean(skillSettings.knowledgeUrl);
        if (studioUrl !== null && (this.#jira !== null || knowledgeProxy)) {
          jiraToken = randomBytes(24).toString('hex');
          this.#skillTokens.set(jiraToken, { runId, conversationId });
        }
        workspace = prepareSkillWorkspace({
          root: skillSettings.workspaceRoot,
          runId,
          skills: workspaceSkills(skills, (name, file) => this.#skills.readFile(name, file)),
          knowledgeUrl: skillSettings.knowledgeUrl ?? null,
          knowledgeAnchor: searchAnchor,
          ...(skillSettings.knowledgeBankPrefix !== undefined
            ? { knowledgeBankPrefix: skillSettings.knowledgeBankPrefix }
            : {}),
          knowledgeProxy:
            knowledgeProxy && jiraToken !== null && studioUrl !== null
              ? { url: studioUrl, token: jiraToken }
              : null,
          jira:
            jiraToken !== null && studioUrl !== null && this.#jira !== null
              ? { url: studioUrl, token: jiraToken }
              : null,
        });
      } catch (err) {
        this.#logger.warn(
          {
            runId,
            agentId: definition.id,
            errorName: err instanceof Error ? err.name : typeof err,
          },
          'skill-mode workspace could not be prepared; the run keeps Studio tools only',
        );
        workspace = null;
        if (jiraToken !== null) this.#skillTokens.delete(jiraToken);
        jiraToken = null;
      }
    }

    // K-331: a skill written for skill mode (Bash, Playwright MCP; `studio-mode: skill`) is not
    // given to a run outside it (guards on, another provider): its steps would name tools that
    // run does not have.
    if (workspace === null)
      for (let i = skills.length - 1; i >= 0; i -= 1)
        if (skillModeOnly(skills[i]!.markdown)) skills.splice(i, 1);

    /* tools: definition ∩ working in this version, minus what this context cannot serve */
    const withheld: WithheldTool[] = [];
    const candidates: StudioTool[] = [];
    // K-330b: in skill mode the executor keeps only Studio's recording, knowledge and question
    // tools (no `browser.*`, `http.*`, `test.verify` / `judgement` / `compare`, no replay); it opens
    // and closes its own run also when another agent gave it the work.
    const offeredIds: readonly StudioTool[] = withoutTools
      ? []
      : workspace !== null
        ? skillModeTools(definition.allowedTools)
        : definition.allowedTools;
    for (const id of offeredIds) {
      const info = this.#tools.info(id);
      if (!info?.available) continue;
      if (allow && !allow.has(id) && !(workspace !== null && TASK_RUN_TOOLS.includes(id))) continue;
      // FAZ 8 (K-265): a graph task's own run owns its task's test run (`run.start`,
      // `run.finish`); everything else a delegate is not offered stays withheld.
      if (
        depth > 0 &&
        NOT_FOR_DELEGATES.includes(id) &&
        !((taskRun || workspace !== null) && TASK_RUN_TOOLS.includes(id)) &&
        // K-354: in skill mode a question waits for its answer inside the call (K-352), so the
        // expert given the work can ask the user itself (a one-time code) without ending its
        // run. A graph task asks through `task.needs_input` instead (below).
        !(
          id === 'user.ask' &&
          workspace !== null &&
          input.graph === undefined &&
          conversationId !== null &&
          this.guards === 'off' &&
          (this.#skillMode?.askWaitMs ?? 0) > 0
        )
      )
        withheld.push({ tool: info, reason: delegateWithheldReason(id) });
      else if (conversationId === null && CONVERSATION_ONLY_TOOLS.includes(id))
        withheld.push({ tool: info, reason: 'yalnız sohbet içinde kullanılabilir' });
      else candidates.push(id);
    }
    // K-390: a mobile run that may be driven through the device bridge can move to the other
    // platform's device (`device.use`), whatever its definition lists: a job often names both.
    if (
      !withoutTools &&
      this.#deviceBridge !== null &&
      this.guards === 'off' &&
      conversationId !== null &&
      prepared.providerKind === 'claude-local' &&
      definition.capabilities.includes('mobile_testing') &&
      !candidates.includes(DEVICE_USE_TOOL) &&
      this.#tools.isAvailable(DEVICE_USE_TOOL)
    )
      candidates.push(DEVICE_USE_TOOL);
    // K-246: a graph task asks the user through its parent; an agent whose definition may ask
    // (`user.ask`, withheld from delegates) gets `task.needs_input` in its place.
    if (
      !withoutTools &&
      input.graph !== undefined &&
      depth > 0 &&
      (allow === null || allow.has(GRAPH_INPUT_TOOL)) &&
      !candidates.includes(GRAPH_INPUT_TOOL) &&
      (definition.allowedTools.includes('user.ask') ||
        definition.allowedTools.includes(GRAPH_INPUT_TOOL)) &&
      this.#tools.isAvailable(GRAPH_INPUT_TOOL)
    )
      candidates.push(GRAPH_INPUT_TOOL);
    let usedSkills: Array<{ name: string; revision: number }> = [];
    // K-235: ONE skill set decides the knowledge privacy mode for the context step and the tools
    // alike: every valid assigned skill, also one the prompt budget drops below (the strictest
    // mode over the larger set never loosens), capped by the runs above this one.
    const knowledgeSkills = {
      own: skills.map((skill) => skill.name),
      inherited: input.inheritedKnowledgeSkills ?? [],
    };
    const instructionMarker = newInstructionMarker();
    // The caller's choice, then the agent's own preference, then the model of whoever asked
    // for this run. Only when all three are silent does the provider's default decide.
    const requestedModel = input.model ?? prepared.preferredModel ?? input.fallbackModel ?? null;
    // FAZ 8 (K-265): the task's own run is the top of the task's test run (`taskAgentRunId`).
    const graphTask: TaskRunBinding | null = input.graphTask
      ? { ...input.graphTask, taskAgentRunId: input.graphTask.taskAgentRunId ?? runId }
      : null;
    const context: ToolRunContext = {
      conversationId,
      messageId: input.messageId,
      runId,
      rootRunId: input.rootRunId ?? runId,
      origin: {
        task: input.input,
        agent: { id: definition.id, name: definition.name, version: definition.version },
        skills: () =>
          usedSkills.map((skill) => ({
            name: skill.name,
            version: skillVersions.get(skill.name) ?? null,
            revision: skill.revision,
          })),
      },
      agentId: definition.id,
      providerKind: prepared.providerKind,
      depth,
      signal: input.signal,
      sink: input.sink,
      model: requestedModel,
      runSkills: this.#runSkills,
      instructionMarker,
      knowledgeSkills,
      ...(input.graph !== undefined ? { graph: input.graph } : {}),
      ...(graphTask !== null ? { graphTask } : {}),
      guards,
    };
    const builtTools = buildTools(candidates, context, {
      skills: this.#skills,
      agents: this.#agents,
      drafts: this.#drafts,
      questions: this.#questions,
      // K-352: with guards off a question waits for its answer inside the call.
      ...(this.guards === 'off' && (this.#skillMode?.askWaitMs ?? 0) > 0
        ? {
            askWait: {
              ms: this.#skillMode!.askWaitMs!,
              wait: (questionId: string, signal: AbortSignal) =>
                this.#askWaiters.wait(questionId, this.#skillMode!.askWaitMs!, signal),
            },
          }
        : {}),
      bus: this.#bus,
      catalog: this.#tools,
      execution: this.#execution,
      jira: this.#jira,
      knowledgePlan: this.#knowledgePlan,
      delegate: (request) =>
        this.#oneExecutorAtATime(request.agentId, request.parent, () =>
          this.run({
            agentId: request.agentId,
            input: request.task,
            taskType: request.taskType,
            providerKind: request.parent.providerKind,
            conversationId: request.parent.conversationId,
            messageId: request.parent.messageId,
            parentRunId: request.parent.runId,
            depth: request.parent.depth + 1,
            rootRunId: request.parent.rootRunId,
            sink: request.parent.sink,
            signal: request.parent.signal,
            // Its own model when the definition names a usable one, else the parent's: never the
            // provider default while the conversation runs on a chosen model.
            fallbackModel: request.parent.model,
            extraSkills: this.#delegatedRunSkills(
              request.agentId,
              request.parent.conversationId,
              request.parent.graphTask ?? null,
            ),
            // FAZ 8 (K-265): an expert working for a graph task works in the task's test run.
            ...(request.parent.graphTask ? { graphTask: request.parent.graphTask } : {}),
            // K-235: never more permissive than the run that delegates (nor the runs above it).
            inheritedKnowledgeSkills: [
              request.parent.knowledgeSkills.own,
              ...request.parent.knowledgeSkills.inherited,
            ],
          }),
        ),
      assertRunnable: (agentId, ctx) => void this.prepare(agentId, ctx.providerKind),
      conversation: this.#storedConversation(),
    });
    // K-330: no tool-call budget with guards off.
    const builtAndBudgeted = guardsOff
      ? builtTools
      : withToolBudget(builtTools, input.budget?.maxToolCalls);
    const offered = builtAndBudgeted.map((tool) => tool.id as StudioTool);
    // K-330: Playwright MCP with the proxy of the environment the run works in (its live test
    // run's, else the one proxied environment there is).
    const liveAtStart = (() => {
      try {
        return this.#execution?.activeFor({ conversationId, graph: graphTask }) ?? null;
      } catch {
        return null;
      }
    })();
    // K-330a (#502): the vault reaches Playwright MCP through a pipe (never disk), so the agent
    // can log in in its own browser by the secret's NAME. K-330b: two browsers as in Claude (S14):
    // `playwright` (1440×900) and `playwright-mobil` (mobile emulation). #508 (S16): one pipe per
    // server. #514: with no live test run yet (the K-330b fast path: the executor opens its run
    // itself), the vault of the environments the REQUEST targets (the request and the Jira issue
    // it names; never the skill's text) plus the conversation's answered secrets; none matches =
    // no vault, the prompt lists the environments. #509: every start of a server reads its pipe
    // (only that server may), so a restart keeps the vault.
    const execution = this.#execution;
    // K-361: the text the target environment is read from (the request, then its Jira issue too).
    let vaultText = input.input;
    const vaultPlan: Promise<SkillVaultPlan> | null =
      workspace !== null && skillSettings !== undefined && execution !== null
        ? (async (): Promise<SkillVaultPlan> => {
            if (liveAtStart !== null)
              return {
                source: 'run',
                environments: [
                  { name: liveAtStart.environment.name, baseUrl: liveAtStart.environment.baseUrl },
                ],
                entries: execution.skillSecrets?.(liveAtStart.id) ?? [],
              };
            const issue = await requestIssueText(
              this.#jira,
              input.input,
              conversationId,
              input.signal,
            ).catch(() => '');
            if (issue !== '') vaultText = `${input.input}\n${issue}`;
            const found = execution.skillEnvironmentVault?.({ conversationId, text: vaultText });
            if (!found) return { source: 'none', environments: [], entries: [] };
            const entries = await found.values.catch(() => [] as Array<[string, string]>);
            return {
              source: found.environments.length > 0 || entries.length > 0 ? 'environment' : 'none',
              environments: found.environments.map((e) => ({ name: e.name, baseUrl: e.baseUrl })),
              entries,
            };
          })().catch((): SkillVaultPlan => ({ source: 'none', environments: [], entries: [] }))
        : null;
    // K-464: the run's agent process is started with this mark; only a reader below it is the
    // run's own browser server (`serverPipeReaders`).
    const runMark = randomBytes(16).toString('hex');
    /** K-464: set once the run's record exists; why a browser has no vault, for a person. */
    let noteVault: ((pipe: string, cause: 'refused' | 'unseen' | 'unknown') => void) | null = null;
    // K-351 (`STUDIO_SKILL_STORAGE_STATE`, default off): the browser starts with the stored session
    // of the run's environment and keeps saving it. The environment is the live test run's, else
    // the ONE environment the request targets; with none or several, the shared session.
    let session: SkillSessionPlan | null = null;
    if (workspace !== null && skillSettings?.sessions !== undefined) {
      // Known when the browser is configured (now): the live run's environment, else what the
      // request's own text names. An environment named only by the Jira issue is read later
      // (the vault waits for it; the browser's start-up options cannot).
      let sessionBase: string | null = liveAtStart?.environment.baseUrl ?? null;
      if (sessionBase === null && execution !== null) {
        const targeted =
          execution.skillEnvironmentVault?.({ conversationId, text: input.input })?.environments ??
          [];
        if (targeted.length === 1) sessionBase = targeted[0]!.baseUrl;
      }
      try {
        // No single environment is known yet (a graph task's text, a request that names none or
        // several): the shared session, so the login of such a run is kept too.
        session =
          sessionBase !== null
            ? skillSettings.sessions.forEnvironment(sessionBase)
            : skillSettings.sessions.shared();
        this.#logger.info(
          {
            runId,
            session: session === null ? 'none' : sessionBase !== null ? 'environment' : 'shared',
            loaded: session?.load ?? false,
          },
          'stored browser session',
        );
      } catch (err) {
        this.#logger.warn(
          { runId, errorName: err instanceof Error ? err.name : typeof err },
          'the stored browser session could not be prepared; the run starts without one',
        );
      }
    }
    // K-355: where this run's browsers write the live view's frames.
    const framePlan = (mobile: boolean) =>
      skillSettings?.frames?.plan({
        agentRunId: runId,
        rootRunId: input.rootRunId ?? runId,
        mobile,
      }) ?? null;
    const browserServer = (mobile: boolean) => {
      if (workspace === null || skillSettings === undefined) return null;
      const pipeName = mobile ? '.playwright-secrets-mobil' : '.playwright-secrets';
      // K-464: the command of this pipe's server, known once it is built (the pipe comes first).
      let command: McpCommand | null = null;
      let reason: string | null = null;
      const check =
        skillSettings.pipeReaders === undefined
          ? serverPipeReaders({
              server: () => command,
              mark: runMark,
              onRefusal: (why) => (reason = why),
            })
          : (skillSettings.pipeReaders ?? undefined);
      const pipe =
        vaultPlan !== null
          ? secretsPipe(
              workspace.dir,
              { names: [], values: vaultPlan.then((plan) => plan.entries) },
              1,
              pipeName,
              {
                check,
                onRefused: () => {
                  this.#logger.warn(
                    { runId, agentId: definition.id, pipe: pipeName, reason },
                    'a reader other than its browser server opened a vault pipe; nothing was handed over',
                  );
                  noteVault?.(pipeName, 'refused');
                },
                // K-461: the reader was there but never identified; its server has no vault.
                // K-464: `unknown` = nothing on this system can tell who reads.
                onUnidentified: (cause) => {
                  this.#logger.warn(
                    { runId, agentId: definition.id, pipe: pipeName, cause },
                    'the reader of a vault pipe could not be identified; nothing was handed over',
                  );
                  noteVault?.(pipeName, cause);
                },
              },
            )
          : null;
      // K-464 (K6): known to the run before anything else can throw.
      if (pipe !== null) pipes.push(pipe);
      const server = (skillSettings.playwright ?? playwrightMcp)({
        workspace: workspace.dir,
        proxy: liveAtStart?.environment.proxy ?? skillSettings.defaultProxy?.() ?? null,
        ...(pipe !== null ? { secretsFile: pipe.path } : {}),
        ...(mobile ? { mobile: true } : {}),
        ...(session !== null ? { session } : {}),
        ...(framePlan(mobile) !== null ? { frames: framePlan(mobile)! } : {}),
      });
      command = server;
      if (pipe !== null && server === null) {
        pipe.close();
        pipes.splice(pipes.indexOf(pipe), 1);
      }
      return server;
    };
    const playwright = browserServer(false);
    const playwrightMobile = playwright !== null ? browserServer(true) : null;
    const browserServers = [
      ...(playwright !== null ? ['playwright'] : []),
      ...(playwrightMobile !== null ? ['playwright-mobil'] : []),
    ];
    /** #509: the names the browsers hold; the session's control once it runs. */
    const served: { names: readonly string[] } = { names: [] };
    let sessionControl: SkillSessionControl | null = null;
    // K-418: the run the turn opens keeps the accounts the turn started with, so a later turn of
    // the same run has them too (its environment's own vault may be empty).
    const adopting =
      workspace !== null && execution?.skillAdopt !== undefined
        ? builtAndBudgeted.map((spec): ToolSpec =>
            spec.id !== 'run.start'
              ? spec
              : {
                  ...spec,
                  run: async (args) => {
                    const result = await spec.run(args);
                    const live =
                      result.isError === true
                        ? null
                        : execution.activeFor({ conversationId, graph: graphTask });
                    if (live) execution.skillAdopt!(live.id, [...planValues]);
                    return result;
                  },
                },
          )
        : builtAndBudgeted;
    const restartable =
      workspace !== null && pipes.length > 0 && execution !== null
        ? adopting.map((spec) =>
            spec.id !== 'run.start'
              ? spec
              : withVaultRestart(spec, {
                  pipes,
                  servers: browserServers,
                  served,
                  control: () => sessionControl,
                  runVault: () => {
                    const live = execution.activeFor({ conversationId, graph: graphTask });
                    return live ? (execution.skillSecrets?.(live.id) ?? []) : [];
                  },
                  onRestart: (info) =>
                    this.#logger.info(
                      { runId, agentId: definition.id, ...info },
                      'skill-mode browser servers restarted with the test run vault',
                    ),
                }),
          )
        : adopting;
    const environments = (() => {
      try {
        return skillSettings?.environments?.() ?? [];
      } catch {
        return [];
      }
    })();
    // K-361 (vault first): a secret question is asked only for what the vault does not hold. The
    // vault is read again at that moment (a secret stored after this run started is in it); what
    // it holds reaches the run before the tool says "use it": the live run's vault (engine), and
    // in skill mode the reference table too. A name the browsers did not get when they started is
    // typed by reference (K-354: the value is put in place as the typing call leaves, and masked
    // in what the browser echoes); the browsers are not restarted, their pages stay.
    /** The vault as read by the last secret question (memory only; gone with the turn). */
    let vaultNow: Array<[string, string]> = [];
    /** The entries handed over that the browsers do not mask themselves (not in their pipes). */
    const lateVault = new SecretVault();
    const skillDir = workspace?.dir ?? null;
    const vaultFirst: VaultFirstPort | null =
      execution !== null && execution.vaultNow !== undefined
        ? {
            names: async () => {
              const entries = await execution.vaultNow!({
                conversationId,
                graph: graphTask,
                text: vaultText,
              });
              vaultNow = entries ?? [];
              return entries === null ? null : entries.map(([name]) => name);
            },
            onHeld: (info) =>
              this.#logger.info(
                { runId, agentId: definition.id, ...info },
                'secret question answered from the vault',
              ),
            ...(skillDir !== null
              ? {
                  adopted: async (names: readonly string[]): Promise<string> => {
                    const have = new Set(served.names);
                    const late = vaultNow.filter(
                      ([name]) => names.includes(name) && !have.has(name),
                    );
                    for (const [name, value] of vaultNow) planValues.set(name, value);
                    for (const [name, value] of late) lateVault.set(name, value);
                    if (pipes.length === 0 || late.length === 0) return '';
                    // No restart (the pages and the session stay): the typing tools of the
                    // run's own browsers take the reference, as for an answered secret (K-354).
                    return `Tarayıcıda ${late.map(([name]) => `\`${name}\``).join(', ')} için alana ADI değil başvuruyu yaz (\`{{secret:AD}}\`; yalnız \`browser_type\` ve \`browser_fill_form\` alır): bu girdi tarayıcı başladıktan sonra kasaya eklendi. Tarayıcı yeniden başlatılmadı; sayfaların ve oturumun yerinde.`;
                  },
                }
              : {}),
          }
        : null;
    const tools =
      vaultFirst === null
        ? restartable
        : restartable.map((spec) =>
            VAULT_FIRST_TOOLS.includes(spec.id) ? withVaultFirst(spec, vaultFirst) : spec,
          );
    const promptInput = (plan: SkillVaultPlan | null): Parameters<typeof buildSystemPrompt>[0] => ({
      definition,
      skills,
      offeredTools: offered.flatMap((id): ToolInfo[] => {
        const info = this.#tools.info(id);
        return info ? [info] : [];
      }),
      unavailableTools: definition.allowedTools.flatMap((id): ToolInfo[] => {
        const info = this.#tools.info(id);
        return info && !info.available ? [info] : [];
      }),
      withheldTools: withheld,
      delegated: depth > 0,
      graphTask: depth > 0 && taskRun,
      instructionMarker,
      structuredOutput: input.outputSchema !== undefined,
      ...(guardsOff && workspace === null ? { guardsOff: true } : {}),
      ...(workspace !== null
        ? {
            skillMode: {
              workspace: workspace.dir,
              playwright: playwright !== null,
              playwrightMobile: playwrightMobile !== null,
              ...(playwright !== null && session !== null
                ? { storedSession: session.load ? ('loaded' as const) : ('empty' as const) }
                : {}),
              ...(playwright !== null && plan !== null
                ? { playwrightSecrets: plan.entries.map(([name]) => name).sort() }
                : {}),
              hindsight: Boolean(skillSettings?.knowledgeUrl),
              ...(searchAnchor.length > 0 ? { searchAnchor } : {}),
              jira: jiraToken !== null && this.#jira !== null,
              environments,
              // K-331 (#513) and #514: where the accounts come from (known once the plan is).
              ...(plan !== null ? { vault: plan, credentialGuard: true } : {}),
            },
          }
        : {}),
    });
    const built = buildSystemPrompt(promptInput(null));
    usedSkills = built.usedSkills;
    // K-332: the external MCP servers in this run's scope, named in its prompt.
    const ownExternalMcp = this.#externalMcpFor(definition, prepared.providerKind, withoutTools);
    // K-379: a mobile run of somebody whose computer is connected drives the device there. The
    // call throws (409, the sentence for the person) when the run cannot have a device now.
    const bridge =
      this.#deviceBridge !== null &&
      !withoutTools &&
      prepared.providerKind === 'claude-local' &&
      conversationId !== null
        ? this.#deviceBridge.forRun({
            runId,
            conversationId,
            mobile: definition.capabilities.includes('mobile_testing'),
            text: input.input,
            ownMobile: ownExternalMcp?.profile.names.includes(BRIDGE_SERVER) === true,
            allowedOrigins: () => {
              try {
                const live = this.#execution?.activeFor({ conversationId, graph: null }) ?? null;
                return live === null ? [] : [originOf(live.environment.baseUrl)];
              } catch {
                return [];
              }
            },
            // The live test run's vault: what the device shows back never carries a value.
            mask: (shown) => {
              try {
                const live = this.#execution?.activeFor({ conversationId, graph: null }) ?? null;
                return live !== null && this.#execution?.maskFor
                  ? this.#execution.maskFor(live.id, shown)
                  : shown;
              } catch {
                return shown;
              }
            },
          })
        : null;
    held.bridge = bridge;
    const externalMcp = withBridge(ownExternalMcp, bridge);
    // Düzeltme 8: the agent that hands the work out is told what the person chose for the
    // mobile test, or which test apps exist, so that an app's name is not taken for a web page.
    let dispatchNote = '';
    if (
      bridge === null &&
      conversationId !== null &&
      !withoutTools &&
      this.#deviceBridge?.dispatchNote !== undefined &&
      definition.allowedTools.includes('agent.run')
    )
      try {
        dispatchNote = this.#deviceBridge.dispatchNote({ conversationId });
      } catch (err) {
        this.#logger.warn(
          { runId, errorName: err instanceof Error ? err.name : typeof err },
          'mobile note could not be built',
        );
      }
    const withNotes = (base: string): string =>
      (externalMcp !== null ? `${base}\n${externalMcp.prompt}` : base) +
      (dispatchNote === '' ? '' : '\n' + dispatchNote);
    const maskExternal = (text: string): string => externalMcp?.profile.mask(text) ?? text;
    for (const name of built.droppedSkills) skipped.push({ name, reason: 'too_large' });
    if (skipped.length > 0)
      this.#logger.warn(
        { runId, agentId: definition.id, skipped },
        'assigned skills not given to the run',
      );

    const run: AgentRun = {
      id: runId,
      agentId: definition.id,
      agentName: prepared.name,
      agentRevision: prepared.revision,
      conversationId,
      messageId: input.messageId,
      parentRunId: input.parentRunId,
      taskType: input.taskType ?? 'general',
      input: input.input,
      status: 'running',
      skills: built.usedSkills,
      ...(skipped.length > 0 ? { skippedSkills: skipped } : {}),
      tools: offered,
      providerKind: prepared.providerKind,
      model: requestedModel,
      output: null,
      structuredOutput: null,
      error: null,
      toolCalls: [],
      usage: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      ...(input.graph !== undefined
        ? { graphId: input.graph.graphId, graphTaskId: input.graph.taskId }
        : {}),
    };
    this.#runs.insert(run);

    const envelope = { sessionId: conversationId, runId, agentId: definition.id };
    const runRef = {
      runId,
      agentId: definition.id,
      conversationId,
      messageId: input.messageId,
      parentRunId: input.parentRunId,
    };
    // A delegated run's calls belong to the run, not to the message of the agent that delegated.
    const top = input.parentRunId === null;
    const toolRef = {
      conversationId: top ? conversationId : null,
      messageId: top ? input.messageId : null,
      runId,
    };
    // The live test run this agent run works in, for the view model's partitioning. Read when
    // an event is published; `seenTestRun` keeps the last one, so the events that close a call
    // or the run after `run.finish` still name the run they belonged to.
    let seenTestRun: string | null = null;
    const liveTestRun = (): string | null => {
      if ((conversationId === null && graphTask === null) || !this.#execution) return null;
      try {
        // FAZ 8 (K-265): a graph task's events belong to the task's own test run.
        const live = this.#execution.activeFor({ conversationId, graph: graphTask });
        if (live) seenTestRun = live.id;
        return live?.id ?? null;
      } catch {
        return null;
      }
    };
    /** testRunId of each open tool call: the run it started in. */
    const callTestRun = new Map<string, string | null>();
    /** K-385: what each open external call works on (told by its start only). */
    const callTarget = new Map<string, NonNullable<AgentStepInput['target']>>();
    let notedDevice = '';
    this.#publish({
      type: 'agent.run.started',
      ...envelope,
      payload: { ...runRef, testRunId: liveTestRun() },
    });

    let output = '';
    /** A tool ran since the last text: the next text is a new paragraph, not the same sentence. */
    let textBroken = false;
    let model = run.model;
    let structured: unknown = null;
    const calls: ToolCallRecord[] = [];
    let finished: AgentRun | null = null;
    // K-464: a browser that got no vault is on the run's own record, once per pipe and cause.
    const vaultNoted = new Set<string>();
    noteVault = (pipe, cause) => {
      if (finished !== null || vaultNoted.has(pipe + ' ' + cause)) return;
      vaultNoted.add(pipe + ' ' + cause);
      const at = new Date().toISOString();
      calls.push({
        id: `vault-${randomUUID()}`,
        tool: 'vault.pipe',
        status: 'failed',
        summary: `Kasa tarayıcıya verilmedi (${pipe.endsWith('-mobil') ? 'playwright-mobil' : 'playwright'})`,
        detail: VAULT_NOT_HANDED[cause],
        code: `vault_pipe_${cause}`,
        startedAt: at,
        finishedAt: at,
      });
      try {
        this.#runs.saveProgress(runId, calls, model);
      } catch (err) {
        this.#logger.warn({ err, runId }, 'could not save run progress');
      }
    };

    const closeCall = (
      call: ToolCallRecord,
      status: ToolCallRecord['status'],
      detail: string | null,
      code?: string,
      outcome?: ToolCallOutcome,
    ) => {
      call.status = status;
      call.detail = detail;
      if (code !== undefined) call.code = code;
      // K-333: only an outcome of the agreed shape is kept (the tool's own fields, no value).
      if (outcome !== undefined && ToolCallOutcome.safeParse(outcome).success)
        call.outcome = outcome;
      call.finishedAt = new Date().toISOString();
      // `run.start` begins outside a run and ends inside the one it opened.
      const testRunId = callTestRun.get(call.id) ?? liveTestRun();
      callTestRun.delete(call.id);
      const ref = { ...toolRef, toolUseId: call.id, tool: call.tool, testRunId };
      if (status === 'completed')
        this.#publish({ type: 'tool.completed', ...envelope, payload: ref });
      else if (status === 'denied')
        this.#publish({
          type: 'tool.denied',
          ...envelope,
          payload: { ...ref, reason: detail ?? '' },
        });
      else
        this.#publish({
          type: 'tool.failed',
          ...envelope,
          payload: { ...ref, message: detail ?? '', ...(code !== undefined ? { code } : {}) },
        });
    };

    const record = (event: RuntimeEvent): void => {
      if (finished) return;
      if (event.type === 'text') {
        if (textBroken && output !== '' && event.text !== '' && !/\s$/.test(output))
          output += /^\s/.test(event.text) ? '' : '\n\n';
        if (event.text !== '') textBroken = false;
        output += event.text;
      } else if (event.type === 'model') model = event.model;
      else if (event.type === 'structured') structured = event.value;
      else if (event.type === 'tool') {
        textBroken = true;
        // K-355: which screen (its browser, a device) the run drove last, for the live view.
        if (event.external === true && event.phase === 'started')
          skillSettings?.frames?.note({
            agentRunId: runId,
            rootRunId: input.rootRunId ?? runId,
            tool: event.tool,
            device: event.device,
          });
        if (event.external === true && event.phase === 'started')
          callTarget.set(event.toolUseId, stepTarget(event, bridge !== null));
        let call = calls.find((c) => c.id === event.toolUseId);
        if (!call) {
          call = {
            id: event.toolUseId.slice(0, 128),
            tool: event.tool.slice(0, 120),
            status: 'running',
            summary: maskExternal(event.summary).slice(0, 300),
            detail: null,
            startedAt: new Date().toISOString(),
            finishedAt: null,
          };
          calls.push(call);
          const testRunId = liveTestRun();
          callTestRun.set(call.id, testRunId);
          if (event.phase === 'started')
            this.#publish({
              type: 'tool.started',
              ...envelope,
              payload: {
                ...toolRef,
                toolUseId: call.id,
                tool: call.tool,
                summary: call.summary,
                testRunId,
              },
            });
        }
        if (event.external === true && event.phase !== 'started' && event.phase !== 'denied') {
          // K-330: Claude's own tool or Playwright MCP: the output is the record (masked by the
          // provider); it also becomes a step of the live test run, with its images as evidence.
          const testRunId = callTestRun.get(call.id) ?? liveTestRun();
          // K-332: an external connection's secret values never reach the record.
          const output = maskExternal(event.output ?? '');
          closeCall(
            call,
            event.phase === 'completed' ? 'completed' : 'failed',
            output === '' ? null : output.replace(/\s+/g, ' ').trim().slice(0, 600),
          );
          const execution = this.#execution;
          // K-390: the device a bridged run drives now is on the run's record (it may change).
          const driven = bridge?.device() ?? null;
          // Düzeltme 8: the app's version is known only once the run opened that app, so the
          // key carries it: the device is written again when the version arrives.
          const drivenApp = driven === null ? null : (bridge?.appVersion(driven.platform) ?? null);
          const drivenKey =
            driven === null ? '' : testRunId + ' ' + driven.id + ' ' + (drivenApp ?? '');
          if (testRunId !== null && driven !== null && notedDevice !== drivenKey) {
            notedDevice = drivenKey;
            try {
              execution?.noteRunDevice?.(testRunId, {
                platform: driven.platform,
                name: driven.name,
                osVersion: driven.osVersion ?? null,
                kind: driven.kind,
                // K-391: the test app Studio put on it, from the uploaded file.
                appVersion: drivenApp ?? undefined,
              });
            } catch (err) {
              this.#logger.warn(
                { runId, errorName: err instanceof Error ? err.name : typeof err },
                'run device could not be recorded',
              );
            }
          }
          if (testRunId !== null && execution?.recordAgentStep)
            execution
              .recordAgentStep(
                testRunId,
                {
                  tool: call.tool,
                  kind: externalStepKind(call.tool),
                  title: call.summary,
                  status: event.phase === 'completed' ? 'succeeded' : 'failed',
                  startedAt: call.startedAt,
                  finishedAt: call.finishedAt ?? new Date().toISOString(),
                  target: callTarget.get(event.toolUseId),
                  output: output === '' ? null : output,
                  ...(event.images !== undefined && event.images.length > 0
                    ? { images: event.images }
                    : {}),
                },
                definition.id,
              )
              .catch((err: unknown) =>
                this.#logger.warn(
                  { runId, errorName: err instanceof Error ? err.name : typeof err },
                  'external tool step could not be recorded',
                ),
              );
          callTarget.delete(event.toolUseId);
        } else if (event.phase === 'completed')
          closeCall(call, 'completed', null, undefined, event.outcome);
        else if (event.phase === 'failed') {
          // Only a code of the agreed shape is kept: never text that came from outside.
          const code =
            event.code !== undefined && ToolErrorCode.safeParse(event.code).success
              ? event.code
              : undefined;
          const why = code !== undefined ? failureReason(code) : null;
          closeCall(
            call,
            'failed',
            code !== undefined
              ? `Araç çağrısı başarısız oldu [${code}]${why !== null ? `: ${why}` : ''}`
              : 'Araç çağrısı başarısız oldu',
            code,
            event.outcome,
          );
          this.#logger.info(
            {
              runId,
              agentId: definition.id,
              tool: call.tool,
              toolUseId: call.id,
              code: code ?? null,
            },
            'tool call failed',
          );
        } else if (event.phase === 'denied')
          closeCall(
            call,
            'denied',
            'Ajanın bu araç için izni yok ya da araç bu sürümde yok; çağrı çalıştırılmadı',
          );
        try {
          this.#runs.saveProgress(runId, calls, model);
        } catch (err) {
          this.#logger.warn({ err, runId }, 'could not save run progress');
        }
      }
    };

    const finish = (outcome: RunOutcome): AgentRun => {
      if (finished) return finished;
      // K-464 (K6): first, so that nothing below can throw past it (it used to follow the
      // store's write).
      for (const pipe of pipes) pipe.close();
      for (const call of calls)
        if (call.status === 'running')
          closeCall(call, 'failed', 'Çalıştırma bitti; araç tamamlanmadı');
      const error = outcome.status === 'failed' ? outcome.error : null;
      const usage: MessageUsage | null = outcome.status === 'completed' ? outcome.usage : null;
      this.#runs.finish(runId, {
        status: outcome.status,
        model,
        output: output === '' && outcome.status !== 'completed' ? null : output,
        structuredOutput: outcome.status === 'completed' ? structured : null,
        error,
        toolCalls: calls,
        usage,
        finishedAt: new Date().toISOString(),
      });
      finished = this.#runs.get(runId) ?? run;
      const endRef = { ...runRef, testRunId: liveTestRun() ?? seenTestRun };
      // K-391: a bridged run that could not go on (the computer did not come back, the test app
      // was not installed) ends its test run as blocked, with the sentence for the person.
      const stopped = bridge?.blocked() ?? null;
      const stillLive = liveTestRun();
      if (stopped !== null && stillLive !== null && this.#execution?.blockRun)
        // Not awaited: the engine remembers the reason at once, so the close that follows the
        // end of this agent run (`agentRunEnded`) keeps it.
        this.#execution
          .blockRun(stillLive, stopped)
          .catch((err: unknown) =>
            this.#logger.warn(
              { runId, errorName: err instanceof Error ? err.name : typeof err },
              'blocked test run could not be closed',
            ),
          );
      bridge?.release();
      if (jiraToken !== null) this.#skillTokens.delete(jiraToken);
      if (workspace !== null) this.#harvest(workspace, endRef.testRunId, definition.id, input);
      if (outcome.status === 'completed')
        this.#publish({ type: 'agent.run.completed', ...envelope, payload: endRef });
      else if (outcome.status === 'failed')
        this.#publish({
          type: 'agent.run.failed',
          ...envelope,
          payload: { ...endRef, error: outcome.error },
        });
      else
        this.#publish({
          type: 'agent.run.cancelled',
          ...envelope,
          payload: { ...endRef, reason: outcome.status === 'cancelled' ? 'user' : 'shutdown' },
        });
      // FAZ 8 (K-265): a graph task's run is the top of its task's test run.
      if (top || input.graph !== undefined)
        this.#runEnded(
          runId,
          outcome.status,
          outcome.status === 'failed'
            ? outcome.error.message
            : outcome.status === 'cancelled'
              ? // K-429: the owner does not read an administrator's stop as their own.
                this.#active.get(runId)?.stoppedByAdministrator === true
                ? 'Bir yönetici durdurdu'
                : 'Kullanıcı durdurdu'
              : outcome.status === 'interrupted'
                ? 'Sunucu kapandı'
                : null,
          // #653: the cause the failure names, so the test run records it instead of the text.
          outcome.status === 'failed' && outcome.error.usageLimit !== undefined
            ? { usageLimit: outcome.error.usageLimit }
            : undefined,
        );
      return finished;
    };

    // K-341: the values of this run's vault plan (memory only; gone with the turn).
    const planValues = new Map<string, string>();
    const profile: TurnProfile = {
      systemPrompt: withNotes(built.prompt),
      tools,
      ...(externalMcp !== null ? { externalMcp: externalMcp.profile } : {}),
      // K-330: no turn limit with guards off (the agent definition's limit is not enforced).
      ...(guardsOff
        ? {}
        : { maxTurns: narrowed(definition.limits.maxTurns, input.budget?.maxTurns) }),
      ...(input.outputSchema !== undefined ? { outputSchema: input.outputSchema } : {}),
      ...(workspace !== null
        ? {
            skillMode: {
              cwd: workspace.dir,
              // K-464: the agent process carries the run's mark (`serverPipeReaders`).
              processEnv: { [RUN_MARK_ENV]: runMark },
              mcpServers: {
                ...(playwright !== null ? { playwright } : {}),
                ...(playwrightMobile !== null ? { 'playwright-mobil': playwrightMobile } : {}),
              },
              // K-331 (#513): no credential file reaches the model's context.
              guard: {
                workspace: workspace.dir,
                paths: [
                  ...(skillSettings?.denyPaths ?? DEFAULT_SKILL_DENY_PATHS),
                  // K-351: the stored browser sessions are cookies; never read by a run.
                  ...(skillSettings?.sessions !== undefined ? [skillSettings.sessions.dir] : []),
                ],
                pipes: pipes.map((pipe) => pipe.path),
                onDenied: (info: { tool: string; rule: string }) =>
                  this.#logger.warn(
                    { runId, agentId: definition.id, ...info },
                    'skill-mode credential guard refused a tool call',
                  ),
              },
              // #509: lets Studio restart the browser servers after `run.start`.
              onSession: (control: SkillSessionControl) => {
                sessionControl = control;
              },
              // K-341: vault values for the external tools their connection lists.
              resolveSecrets: (text: string) => {
                const testRunId = liveTestRun();
                const fromRun =
                  testRunId !== null
                    ? (this.#execution?.resolveFor?.(testRunId, text) ?? null)
                    : null;
                if (fromRun !== null && 'text' in fromRun) return fromRun;
                // No live run, or a name it does not hold: the vault this run was started with.
                const missing = secretRefs(text).find((name) => !planValues.has(name));
                if (missing !== undefined) return { unknown: missing };
                return {
                  text: text.replace(REFERENCE, (all: string, kind: string, name: string) =>
                    kind === 'secret' ? (planValues.get(name) ?? all) : all,
                  ),
                };
              },
              onVaultInput: (info) =>
                this.#logger.info(
                  { runId, agentId: definition.id, ...info },
                  'skill-mode vault input decision',
                ),
              // The live test run's vault, read when a call is recorded.
              mask: (text: string): string => {
                const testRunId = liveTestRun();
                const execution = this.#execution;
                // K-361: also what a secret question took from the vault with no run live.
                return lateVault.mask(
                  testRunId !== null && execution?.maskFor
                    ? execution.maskFor(testRunId, text)
                    : text,
                );
              },
            },
          }
        : {}),
    };
    // K-161: only with a registered contributor; none is registered by default.
    const contributors = this.#context;
    // K-330b (S15-6): no automatic recall in skill mode; the skill asks Hindsight itself.
    // #514 / K-331: a skill-mode run waits (before its session starts) for its vault plan: the
    // prompt then names the accounts, `hesaplar.md` lists them, the pipes hand the values over.
    const skillContext =
      workspace !== null && vaultPlan !== null
        ? async (): Promise<TurnProfile> => {
            const plan = await vaultPlan;
            served.names = plan.entries.map(([name]) => name);
            for (const [name, value] of plan.entries) planValues.set(name, value);
            try {
              writeAccountsFile(workspace.dir, plan, environments);
            } catch (err) {
              this.#logger.warn(
                { runId, errorName: err instanceof Error ? err.name : typeof err },
                'skill-mode accounts file could not be written',
              );
            }
            this.#logger.info(
              {
                runId,
                agentId: definition.id,
                vault: plan.source,
                environments: plan.environments.length,
                names: plan.entries.length,
              },
              'skill-mode vault planned',
            );
            const rebuilt = buildSystemPrompt(promptInput(plan)).prompt;
            return {
              ...profile,
              // K-332: the external MCP list survives the K-331a rebuild.
              systemPrompt: withNotes(rebuilt),
            };
          }
        : undefined;
    const contextRequest = () => ({
      runId,
      agentId: definition.id,
      conversationId,
      taskType: input.taskType ?? ('general' as const),
      task: input.input,
      depth,
      providerKind: prepared.providerKind,
      externalModel: EXTERNAL_MODEL[prepared.providerKind],
      rootRunId: input.rootRunId ?? runId,
      skills: [...knowledgeSkills.own],
      inheritedSkills: knowledgeSkills.inherited,
      tools: [...candidates],
      // K-255: a graph task gets its slice of the graph's briefing (no recall).
      ...(input.graph !== undefined ? { graph: input.graph } : {}),
    });
    // K-347: a skill-mode graph task is told which documents the manager worked from (label and
    // title). Company knowledge alone is asked, and it makes no recall (K-330b stays).
    const briefingDocuments =
      contributors && contributors.size > 0 && workspace !== null && input.graph !== undefined
        ? async (base: TurnProfile, signal: AbortSignal): Promise<TurnProfile> => {
            try {
              const assembled = await contributors.assemble(
                { ...contextRequest(), briefingDocuments: true },
                signal,
                ['company-knowledge'],
              );
              return withContext(base, assembled);
            } catch (err) {
              this.#logger.warn(
                { runId, errorName: err instanceof Error ? err.name : typeof err },
                'manager documents could not be listed for the task',
              );
              return base;
            }
          }
        : undefined;
    const skillContextualize =
      skillContext !== undefined || briefingDocuments !== undefined
        ? async (signal: AbortSignal): Promise<TurnProfile> => {
            const base = skillContext !== undefined ? await skillContext() : profile;
            return briefingDocuments !== undefined ? briefingDocuments(base, signal) : base;
          }
        : undefined;
    const gather =
      skillContextualize ??
      (contributors && contributors.size > 0 && workspace === null
        ? async (signal: AbortSignal): Promise<TurnProfile> => {
            try {
              const assembled = await contributors.assemble(contextRequest(), signal);
              return withContext(profile, assembled);
            } catch (err) {
              this.#logger.warn(
                { runId, errorName: err instanceof Error ? err.name : typeof err },
                'agent context could not be assembled',
              );
              return profile;
            }
          }
        : undefined);
    const contextualize =
      bridge !== null
        ? async (signal: AbortSignal): Promise<TurnProfile> => {
            await this.#readyDevice(runId, bridge, signal);
            return gather ? gather(signal) : profile;
          }
        : gather;
    return {
      runId,
      agentId: definition.id,
      profile,
      // K-330: no time limit with guards off; the user stops the run.
      maxDurationMs: guardsOff
        ? Number.POSITIVE_INFINITY
        : narrowed(definition.limits.maxDurationMs, input.budget?.maxDurationMs),
      record,
      finish,
      delegatedUsage: () =>
        this.#runs.delegatedUsage(runId, (agentId, revision) => this.#versionOf(agentId, revision)),
      ...(contextualize ? { contextualize } : {}),
    };
  }

  /**
   * K-330: the end of a skill-mode run. Skills the agent created or changed are offered back to
   * the library as drafts of the conversation (co-authoring; never published by themselves), its
   * report files are attached to the test run it worked in, and the workspace is removed.
   */
  #harvest(
    workspace: SkillWorkspace,
    testRunId: string | null,
    agentId: string,
    input: Pick<BeginRunInput, 'conversationId' | 'messageId' | 'sink'>,
  ): void {
    const conversationId = input.conversationId;
    try {
      for (const skill of changedSkills(workspace)) {
        if (conversationId === null) break;
        const { draft } = this.#drafts.writeAsAgent({
          conversationId,
          kind: 'skill',
          name: skill.name,
          content: skill.markdown,
          title: skill.name,
          messageId: input.messageId,
          agentId,
          summary: skill.created
            ? 'Skill kipinde ajanın oluşturduğu skill'
            : 'Skill kipinde ajanın güncellediği skill',
        });
        input.sink?.addPart({
          type: 'draft_ref',
          draftId: draft.id,
          kind: draft.kind,
          iteration: draft.iteration,
        });
      }
    } catch (err) {
      this.#logger.warn(
        { agentId, errorName: err instanceof Error ? err.name : typeof err },
        'skill-mode skills could not be offered as drafts',
      );
    }
    const files = outFiles(workspace);
    const execution = this.#execution;
    // K-330b: the skill's own result (`out/**\/sonuc.json`): its verdict is the run's agent
    // verdict, and its scenarios become the run's cases when the agent recorded none. Synchronous,
    // before the engine hears that the agent run ended (it may still close the run).
    if (testRunId !== null && execution?.importSkillResult)
      for (const file of files) {
        if (file.name !== 'sonuc.json' && !file.name.endsWith('/sonuc.json')) continue;
        const result = parseSkillResult(file.name, file.data.toString('utf8'));
        if (result === null) continue;
        try {
          execution.importSkillResult(testRunId, result, agentId);
        } catch (err) {
          this.#logger.warn(
            { agentId, errorName: err instanceof Error ? err.name : typeof err },
            'skill result could not be recorded',
          );
        }
        break;
      }
    void (async () => {
      if (testRunId !== null && execution?.attachAgentFile)
        for (const file of files)
          await execution.attachAgentFile(
            testRunId,
            {
              title: file.mediaType.startsWith('image/')
                ? `Ajan ekran görüntüsü: out/${file.name}`
                : `Ajan raporu: out/${file.name}`,
              mediaType: file.mediaType,
              extension: file.extension,
              data: file.data,
            },
            agentId,
          );
    })()
      .catch((err: unknown) =>
        this.#logger.warn(
          { agentId, errorName: err instanceof Error ? err.name : typeof err },
          'skill-mode report files could not be attached',
        ),
      )
      .finally(() => removeSkillWorkspace(workspace));
  }

  /* ------------------------------ standalone runs ------------------------------ */

  /**
   * Starts a run outside any conversation turn: an ephemeral provider session that sees only
   * `input`. Resolves as soon as the run is recorded as running; `done` resolves when it ends.
   */
  async start(request: StandaloneRunRequest): Promise<{ run: AgentRun; done: Promise<AgentRun> }> {
    if (this.#closing) throw new AppError('provider_unavailable', 503, 'Sunucu kapanıyor');
    await this.#awaitMemory(request.signal);
    // Each run is a provider process of its own. One over the cap is refused with the reason,
    // never queued: a queued run would look like it is running while nothing happens.
    // K-466: a run that waits for its owner's device has no process and keeps nobody else out.
    if (this.#running() >= this.#maxRuns)
      throw runConflict(
        'run_limit',
        `Aynı anda en çok ${this.#maxRuns} ajan çalıştırması yürütülebilir ve hepsi dolu. Süren bir çalıştırmanın bitmesini bekleyin ya da birini durdurun, sonra yeniden deneyin.`,
      );
    this.#starting += 1;
    // K-419: the new process has not grown into its memory yet; the next start counts it already.
    const seat = {};
    this.#capacity?.reserve('agent', seat);
    let held = true;
    const release = (): void => {
      if (held) this.#starting -= 1;
      held = false;
    };
    try {
      return await this.#start(request, seat, release);
    } finally {
      // The run never started (it was refused while being prepared).
      release();
    }
  }

  /**
   * K-419 (#651): waits until the container's memory takes one more provider process. With no
   * run at all a run always starts. The wait is bounded: after it the start is refused with the
   * reason, as a full house is. Between the last look and the reservation nothing is awaited, so
   * two starts cannot both take the last place.
   */
  async #awaitMemory(signal: AbortSignal | undefined, self?: string): Promise<void> {
    const capacity = this.#capacity;
    if (!capacity) return;
    const fits = (): boolean => this.#running(self) === 0 || capacity.fits('agent');
    if (fits()) return;
    const until = Date.now() + this.#memoryWaitMs;
    this.#logger.info({ active: this.#active.size }, 'agent run waits for memory');
    while (!fits()) {
      if (signal?.aborted) throw new ConflictError('Çalıştırma başlamadan durduruldu');
      if (Date.now() >= until)
        throw runConflict(
          'run_limit',
          'Sunucunun belleği yeni bir ajan çalıştırmasına yetmiyor ve beklerken yer açılmadı. Süren bir çalıştırmanın bitmesini bekleyin ya da birini durdurun, sonra yeniden deneyin.',
        );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, MEMORY_RECHECK_MS);
        function done(): void {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        }
        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }

  /** The runs that have (or are about to have) a provider process, without `self`. */
  #running(self?: string): number {
    return (
      [...this.#active.keys()].filter(
        (id) => id !== self && this.#unstarted.get(id)?.waiting() !== true,
      ).length + this.#starting
    );
  }

  /**
   * The device of a mobile run, before its provider process starts and while its time limits
   * stand still: an emulator that has to be started, or an app that has to be installed, takes
   * longer than a provider may be silent. K-466: while another test of the same person has the
   * device the run waits for its turn here. There is no upper limit, as in the line for a run
   * slot (K-415): it ends with the turn, with the sentence why there will be none (`blocked`), or
   * when the run is stopped.
   */
  async #readyDevice(runId: string, bridge: RunBridge, signal: AbortSignal): Promise<void> {
    this.#unstarted.set(runId, bridge);
    let waited: boolean;
    try {
      waited = await bridge.prepare(signal);
    } finally {
      this.#unstarted.delete(runId);
    }
    if (!waited || signal.aborted || bridge.blocked() !== null) return;
    // K-419: its process starts only now. The device is its own already, so a server that stays
    // full does not send it away.
    try {
      await this.#awaitMemory(signal, runId);
    } catch (err) {
      // Stopped while it waited: there is no process to set memory aside for.
      if (signal.aborted) return;
      this.#logger.warn(
        { runId, errorName: err instanceof Error ? err.name : typeof err },
        'a run that waited for its device starts although memory is short',
      );
    }
    this.#capacity?.reserve('agent', this.#active.get(runId)?.seat);
  }

  /** `entered` is called at the moment the run is counted in `#active` instead. */
  async #start(
    request: StandaloneRunRequest,
    seat: object,
    entered: () => void,
  ): Promise<{ run: AgentRun; done: Promise<AgentRun> }> {
    const saved = this.#agents.load(request.agentId);
    const kind =
      request.providerKind ?? saved?.parsed.definition?.provider ?? this.#registry.defaultKind;
    const prepared =
      request.draftId !== undefined
        ? this.prepareDraft(request.draftId, request.agentId, kind)
        : this.prepare(request.agentId, kind, { withoutTools: request.withoutTools ?? false });
    const provider = await this.#usableProvider(kind);
    if (request.signal?.aborted) throw new ConflictError('Çalıştırma başlamadan durduruldu');

    const controller = new AbortController();
    const handle = this.begin({
      agent: prepared,
      conversationId: request.conversationId ?? null,
      messageId: request.messageId ?? null,
      parentRunId: request.parentRunId ?? null,
      input: request.input,
      taskType: request.taskType,
      model: request.model ?? null,
      fallbackModel: request.fallbackModel ?? null,
      skillsOverride:
        request.skills ??
        (request.extraSkills !== undefined && request.extraSkills.length > 0
          ? [...prepared.definition.skills, ...request.extraSkills]
          : undefined),
      outputSchema: request.outputSchema,
      withoutTools: request.withoutTools ?? false,
      depth: request.depth ?? 0,
      ...(request.rootRunId !== undefined ? { rootRunId: request.rootRunId } : {}),
      ...(request.inheritedKnowledgeSkills !== undefined
        ? { inheritedKnowledgeSkills: request.inheritedKnowledgeSkills }
        : {}),
      sink: request.sink ?? NULL_SINK,
      signal: controller.signal,
      ...(request.graph !== undefined ? { graph: request.graph } : {}),
      ...(request.graphTask !== undefined ? { graphTask: request.graphTask } : {}),
      ...(request.toolAllowList !== undefined ? { toolAllowList: request.toolAllowList } : {}),
      ...(request.budget !== undefined ? { budget: request.budget } : {}),
    });
    const run = this.#runs.get(handle.runId)!;
    if (request.parentRunId)
      (request.sink ?? NULL_SINK).addPart({
        type: 'agent_run',
        runId: handle.runId,
        agentId: handle.agentId,
      });
    const active: ActiveRun = {
      controller,
      stopReason: null,
      stoppedByParent: false,
      seat,
      done: Promise.resolve(run),
    };
    entered();
    this.#active.set(handle.runId, active);
    active.done = this.#drive(provider, handle, active, request, run.model).finally(() =>
      this.#active.delete(handle.runId),
    );
    return { run, done: active.done };
  }

  /**
   * The run-scoped skills of the conversation's live test run, for an agent that can execute
   * in it. An agent without any execution tool (a reviewer, an analyst) does not get them.
   */
  #delegatedRunSkills(
    agentId: string,
    conversationId: string | null,
    graph: RunGraphBinding | null = null,
  ): string[] {
    const names = this.#runSkills.forConversation(conversationId, graph);
    if (names.length === 0) return [];
    const tools = this.#agents.load(agentId)?.parsed.definition?.allowedTools ?? [];
    const executes = tools.some((tool) => (EXECUTION_TOOL_IDS as readonly string[]).includes(tool));
    return executes ? names : [];
  }

  /**
   * Delegations to agents that can execute, one at a time per conversation (K-125, FAZ 7.1
   * D-02). The engine keeps one open case per run and writes every step to it: two experts
   * working in the same live run at once would write into each other's case. A second
   * `agent.run` issued in the same turn waits here until the first expert's run has ended;
   * agents without an execution tool (reviewers, analysts) still run in parallel.
   */
  async #oneExecutorAtATime<T>(
    agentId: string,
    parent: ToolRunContext,
    start: () => Promise<T>,
  ): Promise<T> {
    if (!this.#executes(agentId)) return start();
    const key = parent.graphTask
      ? `task:${parent.graphTask.graphId}/${parent.graphTask.graphTaskId}`
      : (parent.conversationId ?? parent.rootRunId);
    const before = this.#executorQueue.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = before.then(() => mine);
    this.#executorQueue.set(key, tail);
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void =>
          reject(new ConflictError('Çalıştırma başlamadan durduruldu (sırada bekliyordu)'));
        if (parent.signal.aborted) return onAbort();
        parent.signal.addEventListener('abort', onAbort, { once: true });
        void before.then(() => {
          parent.signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return await start();
    } finally {
      release();
      if (this.#executorQueue.get(key) === tail) this.#executorQueue.delete(key);
    }
  }

  /** The saved agent carries an execution tool that works on this server. */
  #executes(agentId: string): boolean {
    const tools = this.#agents.load(agentId)?.parsed.definition?.allowedTools ?? [];
    return tools.some(
      (tool) =>
        (EXECUTION_TOOL_IDS as readonly string[]).includes(tool) && this.#tools.isAvailable(tool),
    );
  }

  /** Starts a run and waits for its end. Never rejects once the run has started. */
  async run(request: StandaloneRunRequest): Promise<AgentRun> {
    const { done } = await this.start(request);
    return done;
  }

  async #usableProvider(kind: ProviderKind): Promise<AIProvider> {
    const provider = this.#registry.get(kind);
    if (!provider) throw new AppError('provider_unavailable', 503, 'Bu sağlayıcı kullanılamıyor');
    const status = await this.#registry.current(kind);
    if (BLOCKING_STATES.has(status.state))
      throw new AppError('provider_unavailable', 503, status.detail ?? 'Sağlayıcı bağlı değil');
    return provider;
  }

  async #drive(
    provider: AIProvider,
    handle: RunHandle,
    active: ActiveRun,
    request: StandaloneRunRequest,
    model: string | null,
  ): Promise<AgentRun> {
    const { signal } = active.controller;
    const stop = (reason: StopReason): void => {
      active.stopReason ??= reason;
      active.controller.abort(active.stopReason);
    };
    // The run ends the way its parent did: stopped by the user, out of time, or shut down.
    // A parent that gave no reason was stopped by someone (a closed HTTP request, a test).
    const onParentAbort = (): void => {
      if (active.stopReason === null) active.stoppedByParent = true;
      stop(
        (request.signal ? stopReasonOf(request.signal) : null) ??
          (this.#closing ? 'shutdown' : 'user'),
      );
    };
    if (request.signal?.aborted) onParentAbort();
    else request.signal?.addEventListener('abort', onParentAbort, { once: true });
    // C-03 (K-131): the chain's clock (its root run) stops while its test run is paused/waiting.
    // FAZ 8 (K-265): a graph task's chain follows the task's test run (its own run is the top).
    const clockKey = request.graphTask
      ? (request.graphTask.taskAgentRunId ?? handle.runId)
      : (request.rootRunId ?? handle.runId);
    const timer = new PausableTimer(
      handle.maxDurationMs,
      () => stop('timeout'),
      this.#clocks?.isHeld(clockKey) ?? false,
    );
    // K-394: the run's time limit does not run while its context is gathered (below).
    let gathering = false;
    const unwatch = this.#clocks?.watch(clockKey, (held) => timer.follow(held || gathering));
    const aborted = new Promise<'aborted'>((resolve) => {
      if (signal.aborted) resolve('aborted');
      else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    });

    // K-356: an external MCP call that never returns (a closed browser) ends the run.
    let hungTool: string | null = null;
    const toolWatch = new ExternalToolWatch(this.#skillMode?.externalToolMs ?? 300_000, (tool) => {
      hungTool ??= tool;
      stop('timeout');
    });

    let done: { usage: MessageUsage | null } | null = null;
    let failure: MessageError | null = null;
    let usageLimit: SeenUsageLimit | null = null;
    let iterator: AsyncIterator<RuntimeEvent> | undefined;
    try {
      // K-161: registered context contributors, inside the run's time limit and cancellation.
      // A run stopped meanwhile goes on like one stopped before its start (aborted signal).
      // K-394: the step has its own limit (a knowledge recall: up to two minutes); the run's
      // own time starts counting again when it is over.
      gathering = handle.contextualize !== undefined;
      if (gathering) timer.follow(true);
      let profile: TurnProfile;
      try {
        profile = handle.contextualize ? await handle.contextualize(signal) : handle.profile;
      } finally {
        if (gathering) {
          gathering = false;
          timer.follow(this.#clocks?.isHeld(clockKey) ?? false);
        }
      }
      // K-419: its process starts only now, perhaps long after it was let in (an emulator takes
      // minutes to start): what is set aside for it stands from here until it has grown.
      if (!signal.aborted) this.#capacity?.reserve('agent', active.seat);
      const stream = provider.stream({
        conversationId: `run-${handle.runId}`,
        prompt: request.input,
        model,
        session: { id: null, resumeAt: null },
        // Isolation: a run sees its task and nothing else.
        history: [],
        profile,
        ephemeral: true,
        signal,
      });
      iterator = stream[Symbol.asyncIterator]();
      while (!signal.aborted) {
        const next = await Promise.race([iterator.next(), aborted]);
        if (next === 'aborted' || next.done) break;
        const event = next.value;
        toolWatch.note(event);
        handle.record(event);
        if (event.type === 'rate_limit') {
          usageLimit = noteUsageLimit(usageLimit, event);
          this.#registry.noteRateLimit(provider.kind, {
            status: event.status,
            type: event.limitType,
            resetsAt: event.resetsAt,
          });
        } else if (event.type === 'done') done = { usage: event.usage };
        // #653: a refusal for the usage limit names it, with the reset time when known.
        else if (event.type === 'error')
          failure = withUsageLimit(event.error, usageLimit, this.#registry.status(provider.kind));
        if (done || failure) break;
      }
    } catch (err) {
      this.#logger.error(
        {
          runId: handle.runId,
          errorName: err instanceof Error ? err.name : typeof err,
          reason: redact(err instanceof Error ? err.message : String(err), 500),
        },
        'provider stream threw during an agent run',
      );
      failure = {
        code: 'internal',
        message: 'Sağlayıcı beklenmedik bir hata verdi.',
        retryable: true,
      };
    } finally {
      timer.clear();
      toolWatch.clear();
      unwatch?.();
      request.signal?.removeEventListener('abort', onParentAbort);
    }
    if (iterator?.return) {
      const released = iterator.return().then(
        () => true,
        () => true,
      );
      await Promise.race([
        released,
        new Promise<false>((resolve) =>
          setTimeout(() => resolve(false), PROVIDER_DRAIN_MS).unref(),
        ),
      ]);
    }

    let outcome: RunOutcome;
    if (done) outcome = { status: 'completed', usage: done.usage };
    else if (active.stopReason === 'user') outcome = { status: 'cancelled' };
    else if (active.stopReason === 'shutdown') outcome = { status: 'interrupted' };
    else if (active.stopReason === 'timeout')
      outcome = {
        status: 'failed',
        error: {
          code: 'timeout',
          message: active.stoppedByParent
            ? 'Bu işi veren çalıştırma süre sınırını aştı; iş tamamlanmadan durduruldu.'
            : hungTool !== null
              ? hungToolMessage(hungTool, `${Math.round(toolWatch.limitMs / 1000)} sn`)
              : `Ajan süre sınırını aştı (${Math.round(handle.maxDurationMs / 1000)} sn).`,
          retryable: true,
        },
      };
    else
      outcome = {
        status: 'failed',
        error: failure ?? {
          code: 'provider_unavailable',
          message: 'Yanıt tamamlanmadan akış kesildi.',
          retryable: true,
        },
      };
    if (outcome.status === 'completed') this.#registry.noteSuccess(provider.kind);
    else if (outcome.status === 'failed' && active.stopReason === null)
      this.#registry.noteFailure(provider.kind, outcome.error);
    try {
      return handle.finish(outcome);
    } catch (err) {
      this.#logger.error({ err, runId: handle.runId }, 'could not record the end of an agent run');
      return this.#runs.get(handle.runId)!;
    }
  }

  /**
   * Stops a running standalone run. Idempotent: a finished run is returned as it is. K-429:
   * `by` is `administrator` when the person who stops it is not the owner of the work.
   */
  async cancel(runId: string, by: 'owner' | 'administrator' = 'owner'): Promise<AgentRun> {
    const run = this.#runs.get(runId);
    if (!run) throw new NotFoundError('Çalıştırma bulunamadı');
    const active = this.#active.get(runId);
    if (!active) {
      if (run.status === 'running' && run.messageId !== null && run.parentRunId === null)
        throw new ConflictError('Bu çalıştırma bir sohbet yanıtına ait; yanıtı sohbetten durdurun');
      return run;
    }
    if (active.stopReason === null && by === 'administrator') active.stoppedByAdministrator = true;
    active.stopReason ??= 'user';
    active.controller.abort(active.stopReason);
    await Promise.race([
      active.done,
      new Promise((resolve) => setTimeout(resolve, CANCEL_WAIT_MS).unref()),
    ]);
    return this.#runs.get(runId) ?? run;
  }

  /** Marks a run nobody is driving any more (healed turn) as interrupted. */
  abandon(runId: string): void {
    if (this.#active.has(runId)) return;
    const run = this.#runs.get(runId);
    if (!run || run.status !== 'running') return;
    this.#interrupt(run);
  }

  #interrupt(run: AgentRun): void {
    const now = new Date().toISOString();
    const changed = this.#runs.finish(run.id, {
      status: 'interrupted',
      model: run.model,
      output: run.output,
      structuredOutput: null,
      error: null,
      toolCalls: run.toolCalls.map((call) =>
        call.status === 'running'
          ? {
              ...call,
              status: 'failed',
              detail: 'Sunucu kapandı; araç tamamlanmadı',
              finishedAt: now,
            }
          : call,
      ),
      usage: null,
      finishedAt: now,
    });
    if (!changed) return;
    if (run.parentRunId === null || typeof run.graphId === 'string')
      this.#runEnded(run.id, 'interrupted', 'Sunucu kapandı');
    this.#publish({
      type: 'agent.run.cancelled',
      sessionId: run.conversationId,
      runId: run.id,
      agentId: run.agentId,
      payload: {
        runId: run.id,
        agentId: run.agentId,
        conversationId: run.conversationId,
        messageId: run.messageId,
        parentRunId: run.parentRunId,
        reason: 'shutdown',
      },
    });
  }

  /** Startup: a run still `running` belongs to a process that died; it becomes `interrupted`. */
  recover(): number {
    const stale = this.#runs.listRunning().filter((run) => !this.#active.has(run.id));
    for (const run of stale) this.#interrupt(run);
    return stale.length;
  }

  /**
   * The server is going down. Called BEFORE the conversation engine stops its turns, so no
   * new run starts and a run that ends because its turn was stopped is recorded as
   * `interrupted`, not as cancelled by the user.
   */
  beginShutdown(): void {
    this.#closing = true;
  }

  async shutdown(timeoutMs = 5000): Promise<void> {
    this.#closing = true;
    const runs = [...this.#active.values()];
    for (const run of runs) {
      run.stopReason ??= 'shutdown';
      run.controller.abort(run.stopReason);
    }
    await Promise.race([
      Promise.allSettled(runs.map((run) => run.done)),
      new Promise((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }

  /** Tells the execution engine that a top-level run is over, whatever the outcome. */
  #runEnded(
    runId: string,
    outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted',
    reason: string | null,
    cause?: { usageLimit?: { resetsAt: string | null } },
  ): void {
    const execution = this.#execution;
    if (!execution) return;
    const failed = (err: unknown): void =>
      this.#logger.error({ err, runId, outcome }, 'execution engine could not close the test run');
    try {
      execution.agentRunEnded(runId, outcome, reason, cause).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /* ------------------------------ questions ------------------------------ */

  question(id: string): AgentQuestion {
    const question = this.#questions.get(id);
    if (!question) throw new NotFoundError('Soru bulunamadı');
    return this.withWaiting(question);
  }

  /** K-352: live state for the card: it answers directly while the asker waits in its call. */
  withWaiting(question: AgentQuestion): AgentQuestion {
    if (question.status !== 'open') return question;
    const own = this.#askWaiters.deadline(question.id);
    if (own !== null)
      return { ...question, waiting: true, waitingUntil: new Date(own).toISOString() };
    // K-354: a graph task's question waits in the scheduler; `waiting` stays the chat path's flag
    // (graph questions are answered directly anyway), the deadline is given for both.
    const graph = question.graphId
      ? (this.#graphQuestions?.waitingUntil?.(question.id) ?? null)
      : null;
    return graph !== null ? { ...question, waitingUntil: new Date(graph).toISOString() } : question;
  }

  checkQuestion(conversationId: string, questionId: string, text?: string): void {
    const question = this.#questions.get(questionId);
    if (!question || question.conversationId !== conversationId)
      throw new NotFoundError('Soru bulunamadı');
    if (question.status !== 'open') throw new ConflictError('Bu soru zaten kapatılmış');
    // K-246: a graph task's question goes to that task, never into the conversation as a turn.
    if (question.graphId)
      throw new ConflictError(
        'Bu soru bir görev grafiğindeki alt ajanın sorusu; ileti olarak yanıtlanamaz. Yanıt soru kartından verilmelidir.',
      );
    if (this.#answering.has(questionId)) return;
    // A message that carries the answer as its text would put a secret into the conversation.
    if (question.questions.some((item) => item.kind !== 'text'))
      throw new ConflictError(
        'Bu soru gizli girdi ya da ortam onayı içeriyor; ileti olarak yanıtlanamaz. Yanıt soru kartından verilmelidir.',
      );
    // K-179: an approval is decided by the option chosen; the message must BE that option.
    if (question.questions.some((item) => item.approval !== undefined)) {
      if (question.questions.length > 1)
        throw new ConflictError(
          'Bu soru bir kayıt onayı içeriyor; ileti olarak yanıtlanamaz. Yanıt soru kartından verilmelidir.',
        );
      if (text === undefined || approvalChoice(text) === null)
        throw new ValidationError([
          {
            path: 'body.text',
            message: `Kayıt onayı sorusunun yanıtı "${APPROVE_OPTION}" ya da "${DECLINE_OPTION}" olmalı`,
          },
        ]);
    }
  }

  /** The run that waited for this question goes on (the answers themselves are not passed). */
  #resumeRun(question: AgentQuestion, dismissed: boolean): void {
    if (question.testRunId === null || !this.#execution) return;
    const failed = (err: unknown): void =>
      this.#logger.warn({ err, questionId: question.id }, 'could not resume the test run');
    try {
      // Dismissed: nobody will answer; the engine closes a run that is left without a driver.
      const pending = this.#execution.resumeAfterInput(question.id, [], { dismissed });
      if (pending) pending.catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  #closeQuestion(
    id: string,
    status: 'answered' | 'dismissed',
    messageId: string | null,
    /** False: the run is over, there is nothing to resume. */
    resume = true,
    /** By item id: what is stored with the answer (the card shows it). */
    decisions: ReadonlyMap<string, ItemDecision> = new Map(),
  ): AgentQuestion {
    const question = this.question(id);
    const items =
      status === 'answered' && decisions.size > 0
        ? question.questions.map((item) => {
            const decision = decisions.get(item.id);
            if (decision === 'declined') return { ...item, declined: true as const };
            return item.approval && decision
              ? { ...item, approval: { ...item.approval, decision } }
              : item;
          })
        : undefined;
    if (this.#questions.close(id, status, messageId, items)) {
      // K-352: an asker waiting in its call learns that nobody will answer.
      if (status === 'dismissed') this.#askWaiters.settle(id, { kind: 'dismissed' });
      // Answered through `answerQuestionDirect`: the run was resumed there, with the answers.
      if (resume && !this.#answering.has(id)) this.#resumeRun(question, status === 'dismissed');
      // K-246: nobody will answer a graph task's question any more; its task ends.
      if (status === 'dismissed' && question.graphId && this.#graphQuestions)
        try {
          this.#graphQuestions.dismissed(question);
        } catch (err) {
          this.#logger.warn(
            { err, questionId: id },
            'graph scheduler could not take the dismissal',
          );
        }
      this.#publish({
        type: 'question.answered',
        sessionId: question.conversationId,
        payload: {
          questionId: id,
          conversationId: question.conversationId,
          status,
          testRunId: question.testRunId,
          messageId: question.messageId,
          answerMessageId: messageId,
        },
      });
    }
    return this.question(id);
  }

  answerQuestion(questionId: string, messageId: string, text?: string): void {
    // Through `answerQuestionDirect`: the decisions come from the structured answers. Through a
    // message (`checkQuestion` let it pass): the single approval item's option is the text.
    let decisions = this.#decisions.get(questionId);
    if (!decisions) {
      const question = this.#questions.get(questionId);
      const item = question?.questions.length === 1 ? question.questions[0] : undefined;
      const choice = item?.approval && text !== undefined ? approvalChoice(text) : null;
      decisions = item && choice ? new Map([[item.id, choice]]) : new Map();
    }
    this.#closeQuestion(questionId, 'answered', messageId, true, decisions);
  }

  supersede(conversationId: string, messageIds: readonly string[]): number {
    const superseded = new Set(messageIds);
    // A save decision carried by a replaced answer no longer decides anything (K-180 rule).
    try {
      this.#questions.supersedeDecisions(conversationId, messageIds, new Date().toISOString());
    } catch (err) {
      this.#logger.warn({ err, conversationId }, 'could not mark superseded save decisions');
    }
    const open = this.#questions
      .listByConversation(conversationId)
      .filter((question) => question.status === 'open' && superseded.has(question.messageId));
    for (const question of open) {
      try {
        this.#closeQuestion(question.id, 'dismissed', null, false);
      } catch (err) {
        this.#logger.warn({ err, questionId: question.id }, 'could not dismiss the question');
      }
      if (question.testRunId === null || !this.#execution) continue;
      const failed = (err: unknown): void =>
        this.#logger.warn({ err, questionId: question.id }, 'could not end the waiting run');
      try {
        const pending = this.#execution.resumeAfterInput(question.id, [], {
          dismissed: true,
          cancelReason: SUPERSEDED_RUN_REASON,
        });
        if (pending) pending.catch(failed);
      } catch (err) {
        failed(err);
      }
    }
    return open.length;
  }

  dismissQuestion(questionId: string): AgentQuestion {
    return this.#closeQuestion(questionId, 'dismissed', null);
  }

  /**
   * The test run is over (finished by any agent, stopped, failed, closed without a driver, or
   * found dead at startup): every question it asked that is still open is dismissed, once, and
   * `question.answered` says so. A later answer gets 409; an answer that is being applied right
   * now fails at its send and takes back what it changed (secrets it parked included).
   * A question that belongs to no run is never touched.
   */
  dismissRunQuestions(testRunId: string): number {
    return this.#dismissAll(this.#questions.listOpenByRun(testRunId));
  }

  /** Startup: questions left open by an earlier process although their run has ended. */
  dismissEndedRunQuestions(): number {
    return this.#dismissAll(this.#questions.listOpenOfEndedRuns());
  }

  #dismissAll(questions: readonly AgentQuestion[]): number {
    for (const question of questions)
      try {
        this.#closeQuestion(question.id, 'dismissed', null, false);
      } catch (err) {
        this.#logger.warn({ err, questionId: question.id }, 'could not dismiss the question');
      }
    return questions.length;
  }

  /**
   * Answers a question of any kind (`POST /api/questions/:id/answer`) and continues the
   * conversation. Secret values go to the execution engine's in-memory vault and nowhere else:
   * the user message that continues the conversation, the events and the provider prompt only
   * say THAT a secret was given, or that the user does not have it (`declined`: the engine is
   * told nothing about it). An environment decision goes to the engine's environment
   * registry the same way. 404 unknown question, 409 not open / conversation busy, 400 invalid.
   */
  async answerQuestionDirect(
    questionId: string,
    answers: readonly QuestionAnswer[],
  ): Promise<QuestionAnswered> {
    const question = this.question(questionId);
    if (question.status !== 'open') throw new ConflictError('Bu soru zaten kapatılmış');
    const graphPort = question.graphId ? this.#graphQuestions : null;
    if (question.graphId && !graphPort)
      throw new AppError('internal_error', 500, 'Görev grafiği zamanlayıcısı bağlı değil');
    if (!question.graphId && !this.#conversations)
      throw new AppError('internal_error', 500, 'Soru yanıtı için konuşma motoru bağlı değil');
    const special = question.questions.some((item) => item.kind !== 'text');
    if (special && !this.#execution)
      throw new ConflictError(
        'Bu soru gizli girdi ya da ortam onayı içeriyor; yürütme motoru olmadan yanıtlanamaz',
      );
    if (this.#answering.has(questionId)) throw new ConflictError('Bu soru şu an yanıtlanıyor');

    const invalid: Array<{ path: string; message: string }> = [];
    const decisions = new Map<string, ItemDecision>();
    const lines: string[] = [];
    const resume: Parameters<RunTools['resumeAfterInput']>[1] = [];
    /** Lines (by position) that report an environment approval, written from its real result. */
    const approvals = new Map<number, { id: string; baseUrl: string }>();
    /** K-369: lines (by position) of the secrets to store, written from what really happened. */
    const saves = new Map<number, { id: string; name: string }>();
    /** The secrets the user does not have: told to the agent, kept nowhere. */
    const declined: string[] = [];
    // K-360: an ordinary (MCP) user's answer reaches the run only, never the shared vault.
    // K-427: nor does that of a person who is not an administrator, where there are some.
    const mayStore = mayWriteVault(currentActor());
    for (const [index, answer] of answers.entries())
      if (!question.questions.some((item) => item.id === answer.id))
        invalid.push({
          path: `body.answers.${index}.id`,
          message: 'Bu soruda böyle bir madde yok',
        });
    for (const item of question.questions) {
      const given = answers.filter((answer) => answer.id === item.id);
      const path = `body.answers.${item.id}`;
      if (given.length !== 1) {
        invalid.push({
          path,
          message: given.length === 0 ? 'Bu madde yanıtlanmadı' : 'Madde iki kez yanıtlandı',
        });
        continue;
      }
      const answer = given[0]!;
      if (answer.declined === true && item.kind !== 'secret') {
        invalid.push({ path, message: 'Yalnız gizli girdi "bende yok" diye yanıtlanabilir' });
        continue;
      }
      if (item.kind === 'secret') {
        if (answer.declined === true && (answer.value !== '' || (answer.values ?? []).length > 0)) {
          invalid.push({ path, message: 'Gizli girdi hem verilip hem "bende yok" denemez' });
          continue;
        }
        if ((answer.value === '' && answer.declined !== true) || item.secretName === undefined) {
          invalid.push({ path, message: 'Gizli girdi boş olamaz' });
          continue;
        }
        if (answer.declined === true) {
          // Not in `resume`: the vaults, the parked secrets and the run stay as they are.
          declined.push(item.secretName);
          decisions.set(item.id, 'declined');
          // Every line of this kind starts the same way, a one-time code's too.
          lines.push(
            `Gizli girdi verilmedi: ${item.secretName} (${item.oneTime === true ? 'tek kullanımlık kod; ' : ''}kullanıcıda yok). Yeniden isteme; ona bağlı senaryoları "engelli" say, kalanları sürdür.`,
          );
          continue;
        }
        // K-369: a durable secret is stored in the vault the item names; a one-time code never.
        const vault = item.oneTime === true ? undefined : item.vault;
        resume.push({
          id: item.id,
          kind: 'secret',
          value: answer.value,
          secretName: item.secretName,
          ...(vault !== undefined && mayStore ? { saveTo: vault.environmentId } : {}),
        });
        if (vault !== undefined) saves.set(lines.length, { id: item.id, name: item.secretName });
        lines.push(
          item.oneTime === true
            ? `Tek kullanımlık kod verildi: ${item.secretName} (kasaya kaydedilmez)`
            : `Gizli girdi verildi: ${item.secretName}`,
        );
      } else if (item.kind === 'environment') {
        if (!ENVIRONMENT_DECISIONS.includes(answer.value) || item.environment === undefined) {
          invalid.push({ path, message: 'Ortam yanıtı allow, allow_read_only ya da deny olmalı' });
          continue;
        }
        const { baseUrl } = item.environment;
        resume.push({ id: item.id, kind: 'environment', value: answer.value, baseUrl });
        // What an approval really did is only known once the engine applied it (below).
        if (answer.value !== 'deny') approvals.set(lines.length, { id: item.id, baseUrl });
        lines.push(`Ortam onaylanmadı: ${baseUrl}`);
      } else {
        const value = (
          answer.values !== undefined ? answer.values.join(', ') : answer.value
        ).trim();
        if (value === '') {
          invalid.push({ path, message: 'Yanıt boş olamaz' });
          continue;
        }
        if (item.approval) {
          // K-179: one of the two options, as chosen; the decision is stored with the answer.
          const choice = answer.values === undefined ? approvalChoice(value) : null;
          if (choice === null) {
            invalid.push({
              path,
              message: `Kayıt onayı yanıtı "${APPROVE_OPTION}" ya da "${DECLINE_OPTION}" olmalı`,
            });
            continue;
          }
          decisions.set(item.id, choice);
        }
        resume.push({ id: item.id, kind: 'text', value });
        lines.push(question.questions.length > 1 ? `${item.text}\n→ ${value}` : value);
      }
    }
    if (invalid.length > 0) throw new ValidationError(invalid);
    // A graph task's answer does not start a turn: the conversation may be busy meanwhile.
    // K-352: nor does the answer to a question whose asker waits in its call (that turn is the
    // one keeping the conversation busy): it is handed to the call.
    const claim = graphPort ? null : this.#askWaiters.claim(questionId);
    if (!graphPort && claim === null && this.#conversationBusy(question.conversationId))
      throw new ConflictError('Konuşma şu an yanıt üretiyor; yanıt bitince yeniden deneyin');

    this.#answering.add(questionId);
    if (decisions.size > 0) this.#decisions.set(questionId, decisions);
    let receipt: InputReceipt | undefined;
    try {
      // Before the next turn starts: its first tool call may already need the secret.
      if (this.#execution && (special || question.testRunId !== null))
        receipt = (await this.#execution.resumeAfterInput(questionId, resume)) ?? undefined;
      // "Approved" is said only for an environment that is registered, with the write
      // permission it really has (a production environment never gains writes).
      for (const [position, asked] of approvals) {
        const done = receipt?.approvals.find((entry) => entry.id === asked.id);
        if (!done)
          throw new AppError(
            'environment_forbidden',
            409,
            `${asked.baseUrl} için ortam onayı kaydedilemedi; soru açık kaldı.`,
          );
        lines[position] =
          `Ortam onaylandı: ${asked.baseUrl} (${done.allowWrites ? 'veri değiştirmeye izin var' : 'yalnız okuma'})`;
      }
      // K-369: "stored" is said only for what the vault really took.
      for (const [position, asked] of saves) {
        const done = receipt?.saved?.find((entry) => entry.id === asked.id);
        lines[position] = done
          ? `Gizli girdi verildi: ${asked.name} ("${done.environmentName}" kasasında \`${done.entry}\` ${done.overwrote ? 'güncellendi' : 'olarak kaydedildi'})`
          : `Gizli girdi verildi: ${asked.name} (kasaya kaydedilmedi: yalnız bu koşuda kullanılır)`;
      }
      if (graphPort) {
        // K-246: the task takes the answer first (it refuses when it no longer waits), then the
        // question closes; only that task restarts.
        graphPort.answered(question, lines, declined);
        const closed = this.#closeQuestion(questionId, 'answered', null, false, decisions);
        return { question: closed, userMessageId: null, assistantMessageId: null };
      }
      if (claim !== null) {
        const closed = this.#closeQuestion(questionId, 'answered', null, false, decisions);
        claim.deliver({ kind: 'answered', lines, declined });
        return { question: closed, userMessageId: null, assistantMessageId: null };
      }
      const sent = await this.#conversations!.send(question.conversationId, {
        text: lines.join('\n'),
        clientRequestId: `answer-${questionId}`,
        questionId,
      });
      return {
        question: this.question(questionId),
        userMessageId: sent.userMessage.id,
        assistantMessageId: sent.assistantMessage.id,
      };
    } catch (err) {
      // The answer did not reach the conversation and the question was not answered: what the
      // answer already changed (approved environment, secrets, resumed run) is taken back, so
      // an open question never stands next to an approval it did not deliver.
      if (this.#questions.get(questionId)?.status !== 'answered') receipt?.rollback();
      // K-352: the asker goes on waiting (the answer was refused, not given).
      claim?.release();
      throw err;
    } finally {
      this.#answering.delete(questionId);
      this.#decisions.delete(questionId);
    }
  }
}
