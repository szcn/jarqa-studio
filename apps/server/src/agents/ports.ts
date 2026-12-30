import type {
  AgentRun,
  DefinitionIssue,
  DelegatedUsage,
  KnowledgeLogicalArea,
  MessagePart,
  MessageRole,
  ProviderKind,
  RevisionOrigin,
  SkillSummary,
  StudioTool,
  TaskType,
  TestPlan,
} from '@studio/contracts';
import type { RuntimeEvent, TurnProfile } from '../providers/types.ts';
import type { RunGraphBinding } from '../execution/engine-api.ts';

/* ------------------------------------------------------------------------------------------
 * What the agent runtime needs from the skill engine. The skill engine (SkillService) is
 * adapted to these in `skill-adapter.ts`; nothing else in `agents/` imports from `skills/`.
 * ---------------------------------------------------------------------------------------- */

export interface LoadedSkill {
  summary: SkillSummary;
  /** Full text of `SKILL.md`. */
  markdown: string;
  revision: number;
  /** No error-level issue. An invalid skill is never given to an agent. */
  valid: boolean;
  archived: boolean;
}

export interface SkillCatalog {
  /** Every skill, archived ones included. */
  list(): LoadedSkill[];
  get(name: string): LoadedSkill | undefined;
  /** The library ships a skill with this name (a user copy of it shadows the builtin). */
  hasBuiltin(name: string): boolean;
  /** A text file of the skill directory through the safe reader. Throws an AppError when refused. */
  readFile(name: string, path: string): string;
}

export interface SkillValidation {
  issues: DefinitionIssue[];
  valid: boolean;
  /** Display title read from the text; null when it could not be parsed. */
  title: string | null;
  /** K-179: the `allowed-tools` names the text lists (names only). */
  allowedTools?: string[] | undefined;
}

export interface SkillAuthoring {
  /** Parses and validates without saving. `expectedName` adds `name.mismatch` when it differs. */
  validate(markdown: string, expectedName: string): SkillValidation;
  /**
   * Atomic save. `baseRevision: null` creates the skill (409 when the name is taken), otherwise
   * a new revision is written (409 when stale). Invalid content is refused (400) and the file
   * stays untouched. Publishes `skill.changed`. Returns the revision now current.
   */
  save(input: {
    name: string;
    markdown: string;
    baseRevision: number | null;
    origin: RevisionOrigin;
    note: string | null;
  }): { revision: number };
  /** The same text with the frontmatter `name` replaced ("save under another name"). */
  rename(markdown: string, name: string): string;
  /** FAZ 8 §8: the body sections of a text with their line ranges (proposal hunk placement). */
  outline(markdown: string): Array<{ id: string; startLine: number; endLine: number }>;
}

export interface SkillPort extends SkillCatalog, SkillAuthoring {}

/* ------------------------------------------------------------------------------------------
 * Tool context: what a tool implementation may touch while it runs for one agent run.
 * ---------------------------------------------------------------------------------------- */

export interface HandoffRequest {
  agentId: string;
  reason: string;
  /**
   * The task the new agent starts with right after the handoff, without waiting for a user
   * message (recorded as a system message, never as a user message). Omitted: the new agent
   * answers the user's next message.
   */
  continueWith?: string | undefined;
}

/** Longest `continueWith` text of a handoff. */
export const HANDOFF_CONTINUE_MAX = 2000;

/** The answer being written. In a standalone run there is no message: the calls are no-ops. */
export interface ToolSink {
  /**
   * Adds a part to the assistant message (`draft_ref`, `question`, `agent_run`, `test_run`). A `draft_ref`
   * of a draft that already has a part in this message replaces it (newer iteration).
   */
  addPart(part: MessagePart): void;
  /**
   * The conversation goes to this agent when the current answer has completed. Returns whether
   * `continueWith` will be honoured: false when none was given, outside a conversation, and in
   * an answer that was itself started by a handoff (one automatic continuation per user message).
   */
  requestHandoff(request: HandoffRequest): { continues: boolean };
}

export const NULL_SINK: ToolSink = {
  addPart() {},
  requestHandoff: () => ({ continues: false }),
};

/** What a test run started by this agent run records about its origin (`run.start`). */
export interface RunOrigin {
  /** The task text of the agent run. */
  task: string;
  agent: { id: string; name: string; version: string | null };
  /** Skills whose text the run was really given. */
  skills(): { name: string; version: string | null; revision: number }[];
}

/**
 * FAZ 7.4 (K-226, K-229): what `plan.submit` asks the knowledge module. `resolve` checks a plan's
 * `knowledgeRefs` against the conversation's source labels and returns the plan with the
 * server-written `knowledgeSources` / `knowledgeBasis`, or the problems (an unknown label; a
 * scenario resting only on unverified or code knowledge marked `designed`). `link` stores the
 * scenario ↔ document links of the saved draft. Absent: knowledge is off; refs are left as given.
 */
export interface KnowledgePlanPort {
  resolve(conversationId: string, plan: TestPlan): { plan: TestPlan; issues: string[] };
  link(conversationId: string, draft: { id: string; iteration: number }, plan: TestPlan): void;
}

export interface ToolRunContext {
  conversationId: string | null;
  messageId: string | null;
  runId: string;
  /**
   * The top-level run of the delegation chain (itself for a top-level run). A test run belongs
   * to it: delegated experts work in the same live run and do not end it when they finish.
   */
  rootRunId: string;
  origin: RunOrigin;
  agentId: string;
  providerKind: ProviderKind;
  /** 0: started by the user or a conversation turn. 1: delegated through `agent.run`. */
  depth: number;
  /** Aborted when the run is cancelled; delegated runs stop with it. */
  signal: AbortSignal;
  sink: ToolSink;
  /**
   * The model this run was asked to use (the conversation's model, or the agent's own
   * preference); null when the provider's default decides. A delegated agent without a usable
   * model preference of its own runs on this one.
   */
  model: string | null;
  /**
   * Skills given to a test run for that run only (`run.start` `skills`): every agent that is
   * given work in the same live run gets their text without a permanent assignment.
   */
  runSkills: RunSkills;
  /**
   * Random per agent run (G-01, K-126): the user's live instructions reach this run only inside
   * `<studio_user_instruction marker="…">` blocks with this value, which only the run's system
   * prompt names. Text from the application under test cannot guess it.
   */
  instructionMarker: string;
  /**
   * FAZ 7.4 (K-235): the skills that decide the run's knowledge privacy mode. The context step
   * and the knowledge tools use this one set: every valid skill assigned to the run, also one the
   * prompt budget dropped (the strictest mode over the larger set never loosens). `inherited`
   * holds the same set of every run above this one in the delegation chain (parent first): a
   * delegated run is never more permissive than the run that delegated it.
   */
  knowledgeSkills: KnowledgeSkillScope;
  /**
   * FAZ 8 (K-246): the task graph task this run works on (a scheduler-started run); absent
   * otherwise. `task.needs_input` is offered only to such a run.
   */
  graph?: GraphTaskRef | undefined;
  /**
   * FAZ 8 (K-258): the graph task this run works for (package A sets it when it starts a task's
   * agent run, and passes it on to the experts that run delegates to). The execution tools then
   * open and use the TASK's own test run instead of the conversation's. Absent: conversation
   * level (K-058).
   */
  graphTask?: TaskRunBinding | null;
  /**
   * K-330 (`STUDIO_GUARDS`): `off` = skill mode; the run tools take the agent's own verdict
   * (`run.case` `outcome: passed|failed`, `run.finish` `verdict`). Absent = `on`.
   */
  guards?: 'off' | 'on' | undefined;
}

/**
 * FAZ 8 (K-258, K-265): a graph task's binding as its runs carry it. The runtime fills
 * `taskAgentRunId` with the task's own agent run when it starts it (the scheduler cannot know the
 * id before) and hands the same binding to the experts that run delegates to.
 */
export interface TaskRunBinding extends RunGraphBinding {
  /**
   * The task's own agent run. The task's test run belongs to it (`RunCaller.agentRunId`): it is
   * closed when that run ends, its clock is held while the test run waits, and stopping the test
   * run stops that run only (not the orchestrator's turn). Absent: the chain's root run.
   */
  taskAgentRunId?: string | undefined;
  /**
   * FAZ 8 (K-265, #360): the task's own knowledge queries (`TaskBudget.maxKnowledgeQueries`),
   * one counter for the task across its attempts and the experts it delegates to. The graph's
   * briefing (K-255) does not count against it. Absent: only the root run's budget applies.
   */
  knowledgeQueries?: KnowledgeQueryBudget | undefined;
  /**
   * #425 (K-292): the task's permitted knowledge areas (`allowedContext.knowledgeAreas`); its own
   * `knowledge.recall` is narrowed to them. Absent or empty: the conversation's areas (no task
   * restriction written).
   */
  knowledgeAreas?: readonly KnowledgeLogicalArea[] | undefined;
  /**
   * K-349: the task executes UI or API tests: its run does not close without at least one
   * invalid-input or boundary test (a case of technique `negative` / `boundary`, one named in
   * `run.finish`, or the reason there is none).
   */
  boundaryTestRequired?: boolean | undefined;
  /**
   * K-348: the acceptance criteria the task must cover. `run.finish` does not close the task's
   * run while one of them is mapped to no test and not declared untestable; `report` takes what
   * the closing run accounted for (stored on the task). Absent: no criteria were assigned.
   */
  criteria?:
    | {
        required: ReadonlyArray<{ id: string; text: string }>;
        report(report: {
          mapped: Array<{ id: string; tests: string[] }>;
          untestable: Array<{ id: string; reason: string }>;
        }): void;
      }
    | undefined;
}

/** A mutable query counter shared by every run of one graph task. */
export interface KnowledgeQueryBudget {
  readonly max: number;
  used: number;
}

/** FAZ 8: a task of a task graph (`TaskGraph.id`, `GraphTask.id`). */
export interface GraphTaskRef {
  graphId: string;
  taskId: string;
}

/**
 * FAZ 8 §3 §4 (K-250): what a graph task run is held to besides its definition. Every value
 * only narrows: the definition's own limit applies when it is lower.
 */
export interface RunBudget {
  maxTurns?: number | undefined;
  maxDurationMs?: number | undefined;
  /** Tool calls the run may make; one more is refused (not executed) with the reason. */
  maxToolCalls?: number | undefined;
}

/** FAZ 7.4 (K-235): see `ToolRunContext.knowledgeSkills`. */
export interface KnowledgeSkillScope {
  own: readonly string[];
  inherited: ReadonlyArray<readonly string[]>;
}

/** Run-scoped skills, kept per test run for as long as the server process lives. */
export interface RunSkills {
  /** Remembers the skill names a test run was opened with. */
  set(testRunId: string, names: readonly string[]): void;
  /**
   * The names for the conversation's live test run; empty when there is none. FAZ 8 (K-265):
   * inside a graph task, the task's own test run (`graph`), never the conversation's.
   */
  forConversation(conversationId: string | null, graph?: RunGraphBinding | null): string[];
}

/* ------------------------------------------------------------------------------------------
 * Engine ↔ runtime: how a conversation turn becomes an agent run.
 * ---------------------------------------------------------------------------------------- */

export type RunOutcome =
  | { status: 'completed'; usage: AgentRun['usage'] }
  | { status: 'failed'; error: NonNullable<AgentRun['error']> }
  | { status: 'cancelled' }
  /** The server is shutting down (or crashed): recorded as `interrupted`. */
  | { status: 'interrupted' };

export interface RunHandle {
  readonly runId: string;
  readonly agentId: string;
  readonly profile: TurnProfile;
  /** The agent's own time limit for the run. */
  readonly maxDurationMs: number;
  /** Every provider event of the run, in order. Keeps the run record (and tool events) current. */
  record(event: RuntimeEvent): void;
  /** Writes the end of the run and publishes it. Idempotent: only the first call counts. */
  finish(outcome: RunOutcome): AgentRun;
  /** D-04: what the runs it delegated (and theirs) used; null when it delegated nothing. */
  delegatedUsage(): DelegatedUsage | null;
  /**
   * K-161: the profile with the registered context contributors' blocks added. Present only
   * when at least one contributor is registered; the caller awaits it right before calling the
   * provider (its time counts against the run's limits) and uses the profile it returns.
   * Never rejects: a failing contributor is left out.
   */
  contextualize?(signal: AbortSignal): Promise<TurnProfile>;
}

export interface BeginRunInput {
  /** From `prepare()`; a run only starts from a checked agent. */
  agent: PreparedAgentRef;
  /** Chosen by the caller so the message row can point at the run before it starts. */
  runId?: string;
  conversationId: string | null;
  messageId: string | null;
  parentRunId: string | null;
  input: string;
  taskType?: TaskType | undefined;
  /** The model the caller asked for; null lets the agent's preference or the default decide. */
  model: string | null;
  /**
   * Used when neither `model` nor the agent's own preference names one: the model of the run
   * (or conversation) that asked for this run, so the provider default is never picked silently.
   */
  fallbackModel?: string | null | undefined;
  /** Replaces the definition's skill assignment for this run. */
  skillsOverride?: string[] | undefined;
  /** JSON Schema of a required structured result. */
  outputSchema?: Record<string, unknown> | undefined;
  /** Offer no tools at all (selection runs: they decide, they do not act). */
  withoutTools?: boolean;
  depth?: number;
  /** Delegated run: the top-level run of the chain. Defaults to the run itself. */
  rootRunId?: string;
  /** Delegated run: the knowledge skill sets of the runs above it (K-235, parent first). */
  inheritedKnowledgeSkills?: ReadonlyArray<readonly string[]>;
  sink: ToolSink;
  signal: AbortSignal;
  /** FAZ 8: the graph task this run works on (recorded on the run as `graphId`/`graphTaskId`). */
  graph?: GraphTaskRef | undefined;
  /**
   * FAZ 8 (K-258, K-265): the graph task binding the run's execution tools use (the task's own
   * test run). Set for the task's run (without `taskAgentRunId`: the run itself) and passed on to
   * the experts it delegates to.
   */
  graphTask?: TaskRunBinding | undefined;
  /**
   * FAZ 8 (K-250): the tools the run may be offered at most (narrowing only: a tool outside the
   * definition is never added). Absent: the definition decides alone.
   */
  toolAllowList?: readonly StudioTool[] | undefined;
  budget?: RunBudget | undefined;
}

/** Opaque outside the runtime; see `PreparedAgent` in runtime.ts. */
export interface PreparedAgentRef {
  readonly agentId: string;
  readonly providerKind: ProviderKind;
  /** The agent's own model preference when this provider offers it, else null. */
  readonly preferredModel: string | null;
}

/** K-391: who asks for a first turn, and what they chose for a bridged mobile test. */
export interface TurnAsker {
  userId: string | null;
  device?:
    | { computerId: string; deviceId?: string | undefined; appIds?: string[] | undefined }
    | null
    | undefined;
}
export interface TurnRefusalInput extends TurnAsker {
  agent: PreparedAgentRef;
  text: string;
}

/** The part of the agent runtime the conversation engine uses. */
export interface AgentTurns {
  /** The agent new conversations get when none is named; null when there is none to use. */
  defaultAgentId(providerKind: ProviderKind): string | null;
  /** Throws an AppError (404 / 409) when the agent cannot run on this provider right now. */
  prepare(agentId: string, providerKind: ProviderKind): PreparedAgentRef;
  begin(input: BeginRunInput): RunHandle;
  /**
   * K-330b: the executor and skill a message that asks to run a named skill goes to directly
   * (skill mode, an orchestrator's turn); null when the turn runs as usual.
   */
  skillPassThrough?(input: {
    agentId: string;
    providerKind: ProviderKind;
    text: string;
  }): { agent: PreparedAgentRef; skill: string } | null;
  /**
   * K-391: why a first turn of this agent could not start for this person right now (the device
   * bridge: no computer, no device), or null. Asked before anything is stored, so a refused
   * request leaves no conversation behind and can be sent again under the same request id.
   */
  turnRefusal?(input: TurnRefusalInput): Error | null;
  /** A run whose turn was closed without the engine finishing it (healed or crashed turn). */
  abandon(runId: string): void;
  /**
   * Throws (404 / 409) unless the question is an open question of this conversation; 400 when
   * `text` (the message that answers it) is not an option of a save approval question (K-179).
   */
  checkQuestion(conversationId: string, questionId: string, text?: string): void;
  /**
   * Marks the question answered by this user message and publishes `question.answered`. A save
   * approval stores the decision of the option `text` is (K-179).
   */
  answerQuestion(questionId: string, messageId: string, text?: string): void;
  /**
   * D-06 (K-144): these answers were superseded by an edit or a retry. Their open questions are
   * dismissed and a run that waits for one of them is cancelled with the reason. Returns how
   * many questions were closed.
   */
  supersede(conversationId: string, messageIds: readonly string[]): number;
}

/**
 * The part of the conversation engine the agent runtime uses to continue a conversation after
 * a question was answered through `answerQuestionDirect` (`ConversationEngine.send` fits).
 */
export interface ConversationSender {
  send(
    conversationId: string,
    request: { text: string; clientRequestId: string; questionId: string },
  ): Promise<{ userMessage: { id: string }; assistantMessage: { id: string } }>;
  /** E-04: the message an answer replies to (what the user said this turn); null if none. */
  turnRequest?(conversationId: string, assistantMessageId: string): TurnRequest | null;
  /** E-04: the text of a stored, not superseded user message; null otherwise. */
  userText?(conversationId: string, messageId: string): string | null;
}

/** E-04: the message a turn answers, as stored (`user`: typed or a question answer). */
export interface TurnRequest {
  messageId: string;
  role: MessageRole;
  text: string;
  createdAt: string;
}
