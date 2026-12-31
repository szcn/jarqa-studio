import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import type { ConversationStore } from '../db/conversations-store.ts';
import { DefinitionStore } from '../definitions/store.ts';
import type { EventBus } from '../events/bus.ts';
import type { RunTools } from '../execution/engine-api.ts';
import type { JiraToolPort } from '../jira/tools.ts';
import type { Logger } from '../logger.ts';
import type { Roles } from '../identity/roles.ts';
import type { CapacityGate } from '../capacity.ts';
import { ensurePrivateDir } from '../paths.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { SkillService } from '../skills/service.ts';
import { AGENT_FILE_NAME, agentVersionOf } from './agent-file.ts';
import { AgentService } from './catalog.ts';
import { DraftService } from './drafts.ts';
import { DraftsStore, QuestionsStore } from './drafts-store.ts';
import { Orchestrator } from './orchestration.ts';
import { AgentHistory } from './performance.ts';
import type { SkillPort } from './ports.ts';
import { RunsStore } from './runs-store.ts';
import type { ClockHolds } from './clock-holds.ts';
import { AgentRuntime } from './runtime.ts';
import { createSkillPort } from './skill-adapter.ts';
import type { SkillModeSettings } from './skill-workspace.ts';
import { ToolCatalog } from './tool-catalog.ts';
import type { ToolModule } from './tool-catalog.ts';
import { ContextContributors } from './context-contributors.ts';

export const AGENTS_DIR = 'agents';

/** Builtin agents live in `<libraryDir>/agents`, user agents in `<dataDir>/agents`. */
export function createAgentStore(dirs: { libraryDir: string; dataDir: string }): DefinitionStore {
  const userDir = path.join(dirs.dataDir, AGENTS_DIR);
  ensurePrivateDir(userDir);
  return new DefinitionStore({
    fileName: AGENT_FILE_NAME,
    label: 'Ajan',
    builtinDir: path.join(dirs.libraryDir, AGENTS_DIR),
    userDir,
    versionOf: agentVersionOf,
  });
}

export interface AgentSystemOptions {
  libraryDir: string;
  dataDir: string;
  sqlite: BetterSqlite3.Database;
  skills: SkillService;
  conversations: ConversationStore;
  registry: ProviderRegistry;
  bus: EventBus;
  logger: Logger;
  /**
   * The execution engine's tool face (`createExecution(...).tools`). Without it (and until
   * `useExecution` is called) the execution tools are listed as unavailable and never offered.
   */
  execution?: RunTools | undefined;
  /** Most standalone + delegated agent runs in flight at once. */
  maxAgentRuns?: number | undefined;
  /** K-419: the container's memory; absent: only the count setting applies. */
  capacity?: CapacityGate | undefined;
  /** C-03: the clocks the execution engine holds while a test run is paused or waiting. */
  clocks?: ClockHolds | undefined;
  /** K-330 (`STUDIO_GUARDS`): absent = guards on. */
  skillMode?: SkillModeSettings | undefined;
  /** K-429: the installation's roles; absent = none. */
  roles?: Roles | undefined;
}

/** Everything of the agent side, wired. One per app instance. */
export interface AgentSystem {
  readonly service: AgentService;
  readonly runtime: AgentRuntime;
  readonly drafts: DraftService;
  readonly runs: RunsStore;
  readonly questions: QuestionsStore;
  readonly orchestrator: Orchestrator;
  /** FAZ 8 §6 (K-252): verified past performance, read from the stored runs. */
  readonly history: AgentHistory;
  readonly skillPort: SkillPort;
  /** The tool catalogue as this server sees it (execution tools follow the engine). */
  readonly tools: ToolCatalog;
  /**
   * Wires the execution engine after construction (when the engine needs the agents first);
   * `null` detaches it.
   */
  useExecution(execution: RunTools | null): void;
  /** Wires the read-only Jira tools (FAZ 7); `null` detaches them. */
  useJira(jira: JiraToolPort | null): void;
  /**
   * K-161: what adds context to an agent run's system prompt before the provider is called.
   * Studio registers none (`app.ts`); an optional module registers its contributor here.
   */
  readonly context: ContextContributors;
  /**
   * K-162: an optional module's tools (catalogue entries, availability, specs), registered
   * once before any run starts. Studio registers none today.
   */
  registerToolModule(module: ToolModule): void;
}

export function createAgentSystem(options: AgentSystemOptions): AgentSystem {
  const { bus, logger } = options;
  // FAZ 8 §7: `draft:<id>@<iteration>` resolves through the drafts service, built below.
  let draftPins: DraftService | null = null;
  const skillPort = createSkillPort(options.skills, bus, () => draftPins);
  const tools = new ToolCatalog();
  const context = new ContextContributors({ logger });
  const service = new AgentService({
    store: createAgentStore(options),
    skills: skillPort,
    bus,
    tools,
  });

  // The skill side asks "which agents use this skill" once per skill while it builds a list.
  // The answer is derived from the agent files; it is kept for the current tick only, so one
  // list reads the agent files once and the next request sees every change.
  let bySkill: Map<string, string[]> | null = null;
  const agentsBySkill = (): Map<string, string[]> => {
    if (!bySkill) {
      bySkill = service.agentsBySkill();
      setImmediate(() => (bySkill = null));
    }
    return bySkill;
  };
  options.skills.setAgentLookup({
    assignedAgents: (skillName) => agentsBySkill().get(skillName) ?? [],
    knownAgents: () => service.ids(),
  });

  const runs = new RunsStore(options.sqlite);
  const history = new AgentHistory(options.sqlite);
  const questions = new QuestionsStore(options.sqlite);
  const drafts = new DraftService({
    store: new DraftsStore(options.sqlite),
    skills: skillPort,
    agents: service,
    bus,
    roles: options.roles,
  });
  draftPins = drafts;
  const runtime = new AgentRuntime({
    agents: service,
    skills: skillPort,
    runs,
    drafts,
    questions,
    registry: options.registry,
    bus,
    logger,
    tools,
    execution: options.execution,
    conversationBusy: (id) =>
      (options.conversations.getConversation(id)?.conversation.activeMessageId ?? null) !== null,
    maxConcurrentRuns: options.maxAgentRuns,
    capacity: options.capacity,
    clocks: options.clocks,
    context,
    skillMode: options.skillMode,
  });
  const orchestrator = new Orchestrator({
    agents: service,
    skills: skillPort,
    runtime,
    drafts,
    conversationProvider: (id) =>
      options.conversations.getConversation(id)?.conversation.providerKind,
    conversationModel: (id) => options.conversations.getConversation(id)?.conversation.model,
    logger,
    tools,
    history,
    defaultProvider: () => options.registry.defaultKind,
  });
  return {
    service,
    runtime,
    drafts,
    runs,
    questions,
    orchestrator,
    history,
    skillPort,
    tools,
    useExecution: (execution) => runtime.useExecution(execution),
    useJira: (jira) => runtime.useJira(jira),
    context,
    registerToolModule: (module) => tools.register(module),
  };
}
