/**
 * FAZ 8 §6 (package B, K-252): why an agent was chosen for a task, as a structured, deterministic
 * explanation (`AgentSelectionRationale`). No model call and no score: every field is a check
 * against the catalogue, the provider, the tool catalogue, the environments and the stored runs.
 * The same inputs always give the same rationale.
 *
 *  - task types and the capabilities they call for (`TASK_CAPABILITIES`): matched and missing;
 *  - the tools the task needs (the task's own list and `TASK_TOOLS`): granted when the agent's
 *    definition lists them and they work on this server, missing otherwise;
 *  - model fit: the provider can give the agent its tools (`runtime.prepare`) and whether the
 *    definition's preferred model is used;
 *  - environment: whether the task executes, and the state of its environment;
 *  - permissions: data writes, user approvals, company knowledge;
 *  - skill compatibility;
 *  - verified past performance (counts, `AgentPerformance`); null when there is none.
 */
import type {
  AgentCapability,
  AgentPerformance,
  AgentSelectionRationale,
  AgentSummary,
  ProviderKind,
  RunDataScope,
  StudioTool,
  TaskType,
} from '@studio/contracts';
import { AgentCapability as Capability, DefinitionName } from '@studio/contracts';
import { isEmptyPerformance } from './performance.ts';
import type { LoadedSkill } from './ports.ts';
import { EXECUTION_TOOLS } from './tool-catalog.ts';

/** Tools that can change the target system's data (the engine still checks the environment). */
const DATA_WRITING_TOOLS: readonly StudioTool[] = ['browser.act', 'http.request'];
/** Tools whose effect is kept only after the user approves it (K-146). */
const APPROVAL_TOOLS: readonly StudioTool[] = ['skill.save', 'agent.save'];
const KNOWLEDGE_TOOL: StudioTool = 'knowledge.recall';

const SUMMARY_MAX = 200;
const SKILLS_MAX = 20;

export interface RationaleDeps {
  /** Whether a tool really works on this server now. */
  isAvailable(tool: StudioTool): boolean;
  /**
   * The provider can run the agent with its tools (`runtime.prepare`); the definition's model is
   * used when the provider offers it (`preferredModel`). Throws when it cannot run.
   */
  prepare(agentId: string, providerKind: ProviderKind): { preferredModel: string | null };
  skill(name: string): LoadedSkill | undefined;
  /** An execution engine is wired. */
  execution: boolean;
  /** A registered environment's write permission; null when it does not exist. */
  environment(id: string): { allowWrites: boolean } | null;
  anyWritableEnvironment(): boolean;
}

export interface RationaleInput {
  agent: AgentSummary;
  /** First the task's own type; `general` only counts when it is the only one. */
  taskTypes: readonly TaskType[];
  domain: string | null;
  /** Capabilities the task calls for (from its task types). */
  requiredCapabilities: readonly AgentCapability[];
  /** Tools the task needs (its own list and those of its task types). */
  requiredTools: readonly StudioTool[];
  /** Skills considered for the agent in this task (chosen for it, required or assigned). */
  skills: readonly string[];
  providerKind: ProviderKind;
  /** The model a run would fall back to when the definition names none (conversation model). */
  fallbackModel: string | null;
  /** The task's data scope (graph tasks); null when it names none. */
  dataScope: RunDataScope | null;
  performance: AgentPerformance | null;
  /** The user picked this agent instead of the suggested one. */
  overridden: boolean;
}

const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function skillVerdict(
  agent: AgentSummary,
  name: string,
  skill: LoadedSkill | undefined,
): AgentSelectionRationale['skills']['incompatible'][number]['reason'] | null {
  if (!skill) return 'missing';
  if (!skill.valid) return 'invalid';
  if (skill.archived) return 'archived';
  const supported = skill.summary.supportedAgents;
  if (supported.length > 0 && !supported.includes(agent.id) && !agent.skills.includes(name))
    return 'unsupported_agent';
  const required = skill.summary.requiredCapabilities.filter(
    (value): value is AgentCapability => Capability.safeParse(value).success,
  );
  if (required.some((capability) => !agent.capabilities.includes(capability)))
    return 'capability_gap';
  return null;
}

/** The short, readable sentence of a rationale (`summary`, at most 200 characters). */
export function rationaleSummary(
  rationale: Omit<AgentSelectionRationale, 'summary'>,
  overridden: boolean,
): string {
  const parts: string[] = [];
  if (overridden) parts.push('Kullanıcı seçti');
  const { matched, missing } = rationale.capabilities;
  const required = matched.length + missing.length;
  parts.push(
    required === 0
      ? 'Görev türü özel yetenek istemiyor'
      : `Yetenek ${matched.length}/${required}${matched.length > 0 ? `: ${matched.join(', ')}` : ''}`,
  );
  const tools = rationale.tools.granted.length + rationale.tools.missing.length;
  if (tools > 0) parts.push(`araç ${rationale.tools.granted.length}/${tools}`);
  if (rationale.model.fit === 'unsupported') parts.push('sağlayıcı araçlarını veremiyor');
  if (rationale.environment.status === 'missing') parts.push('ortam yok');
  else if (rationale.environment.status === 'needs_approval') parts.push('ortam onayı gerekir');
  parts.push(rationale.permissions.knowledge === true ? 'bilgi izni var' : 'bilgi izni yok');
  const performance = rationale.performance;
  if (performance === null) parts.push('geçmiş veri yok');
  else {
    const runs = `${performance.runs.total} koşu (${performance.runs.completed} tamam)`;
    const cases =
      performance.cases.total > 0
        ? `, ${performance.cases.passed}/${performance.cases.total} test geçti`
        : '';
    parts.push(`geçmiş: ${runs}${cases}`);
  }
  return clip(parts.join(' · '), SUMMARY_MAX);
}

/** Pure: the same input and deps give the same rationale. */
export function buildRationale(
  input: RationaleInput,
  deps: RationaleDeps,
): AgentSelectionRationale {
  const { agent } = input;
  const taskTypes = unique(input.taskTypes).filter(
    (type, _index, all) => type !== 'general' || all.length === 1,
  );

  const requiredCapabilities = unique(input.requiredCapabilities);
  const capabilities = {
    matched: requiredCapabilities.filter((c) => agent.capabilities.includes(c)),
    missing: requiredCapabilities.filter((c) => !agent.capabilities.includes(c)),
  };

  const usable = (tool: StudioTool): boolean =>
    agent.allowedTools.includes(tool) &&
    !agent.unavailableTools.includes(tool) &&
    deps.isAvailable(tool);
  const requiredTools = unique(input.requiredTools);
  const tools = {
    granted: requiredTools.filter(usable),
    missing: requiredTools.filter((tool) => !usable(tool)),
  };

  let model: AgentSelectionRationale['model'];
  try {
    const prepared = deps.prepare(agent.id, input.providerKind);
    model =
      prepared.preferredModel !== null
        ? { provider: input.providerKind, model: prepared.preferredModel, fit: 'preferred' }
        : { provider: input.providerKind, model: input.fallbackModel, fit: 'default' };
  } catch {
    model = { provider: input.providerKind, model: agent.model, fit: 'unsupported' };
  }

  const executes = requiredTools.some((tool) => EXECUTION_TOOLS.includes(tool));
  const scope = input.dataScope;
  const scopeEnvironment = scope === null ? null : deps.environment(scope.environmentId);
  let environment: AgentSelectionRationale['environment'];
  if (scope !== null)
    environment = {
      environmentId: scope.environmentId,
      status:
        scopeEnvironment === null || !deps.execution
          ? 'missing'
          : scope.access === 'write' && !scopeEnvironment.allowWrites
            ? 'needs_approval'
            : 'ready',
    };
  else if (!executes) environment = { status: 'not_needed', environmentId: null };
  // The environment is named (and approved by the user) when the run starts.
  else environment = { status: deps.execution ? 'needs_approval' : 'missing', environmentId: null };

  const canWriteData = DATA_WRITING_TOOLS.some(usable);
  const writes =
    scope !== null
      ? scope.access === 'write' && scopeEnvironment?.allowWrites === true && canWriteData
      : canWriteData && executes && deps.anyWritableEnvironment();
  const permissions = {
    writes,
    needsApproval: APPROVAL_TOOLS.some(usable) || environment.status === 'needs_approval',
    knowledge: usable(KNOWLEDGE_TOOL),
  };

  const compatible: string[] = [];
  const incompatible: AgentSelectionRationale['skills']['incompatible'] = [];
  const names = unique([...input.skills, ...agent.missingSkills]).filter(
    (name) => DefinitionName.safeParse(name).success,
  );
  for (const name of names) {
    const reason = skillVerdict(agent, name, deps.skill(name));
    if (reason === null) {
      if (compatible.length < SKILLS_MAX) compatible.push(name);
    } else if (incompatible.length < SKILLS_MAX) incompatible.push({ name, reason });
  }

  const performance =
    input.performance === null || isEmptyPerformance(input.performance) ? null : input.performance;

  const rest: Omit<AgentSelectionRationale, 'summary'> = {
    taskTypes,
    domain: input.domain,
    capabilities,
    model,
    tools,
    environment,
    permissions,
    skills: { compatible, incompatible },
    performance,
  };
  return { summary: rationaleSummary(rest, input.overridden), ...rest };
}
