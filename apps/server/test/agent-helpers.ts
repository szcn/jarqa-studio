import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AgentRun } from '@studio/contracts';
import type { StudioTool } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { chat } from './chat-helpers.ts';
import type { Chat, StartOptions } from './chat-helpers.ts';
import type { ToolResult, TurnInput } from '../src/providers/types.ts';
import { agentScript, ScriptedProvider } from './fake-provider.ts';
import type { AgentStep, Script } from './fake-provider.ts';
import { tempDir, waitFor } from './helpers.ts';
import { skillMd } from './skill-fixtures.ts';

/**
 * FAZ 8 (C0, K-245): tools that are in the contract but whose `ToolModule` is not registered yet.
 * The catalogue shows them as "Modülü bağlı değil" (unavailable, `mutating: true`) and never
 * offers them. Each package removes its own ids here when it registers its module.
 */
export const FAZ8_PENDING_TOOLS = [] as const satisfies readonly StudioTool[];

/** FAZ 8 package A (K-250): the task graph module's tools (registered by the app). */
export const GRAPH_MODULE_TOOLS = [
  'graph.submit',
  'task.needs_input',
] as const satisfies readonly StudioTool[];

/**
 * FAZ 8 F (K-257): tools registered but unavailable until a later package is wired. Empty since
 * the integration (K-265): `review.reverify` runs on the engine's re-verification (package G).
 */
export const FAZ8_UNWIRED_TOOLS = [] as const satisfies readonly StudioTool[];

export interface AgentMdOptions {
  title?: string;
  description?: string;
  tools?: string[];
  skills?: string[];
  status?: string;
  capabilities?: string[];
  tasks?: string[];
  version?: string;
  body?: string;
  /** Raw lines added at the top level of the frontmatter. */
  extra?: string;
  /** Raw lines added inside `studio:` (two-space indented). */
  studioExtra?: string;
}

/** A small, valid `AGENT.md`. Nothing here depends on `library/`. */
export function agentMd(id: string, options: AgentMdOptions = {}): string {
  const list = (items: string[] | undefined): string => `[${(items ?? []).join(', ')}]`;
  return `---
name: ${id}
description: ${options.description ?? `${id} deneme ajanı.`}
model: null
tools: ${list(options.tools)}
${options.extra ?? ''}studio:
  title: ${options.title ?? id}
  role: Deneme rolü
  version: ${options.version ?? '1.0.0'}
  status: ${options.status ?? 'enabled'}
  provider: null
  expertise: [Deneme uzmanlığı]
  capabilities: ${list(options.capabilities)}
  supported-tasks: ${list(options.tasks)}
  skills: ${list(options.skills)}
  inputs: [Görev metni]
  output-format: [Özet, Açık sorular]
  quality-criteria: [Her iddia dayanağıyla yazılır]
  evidence-requirements: [Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir]
  limits: { max-turns: 12, max-duration-ms: 60000 }
${options.studioExtra ?? ''}---

${options.body ?? `# ${id}\n\nDeneme yönergesi: görevi adım adım ele al.`}
`;
}

export const ALL_WORKING_TOOLS = [
  'skill.list',
  'skill.read',
  'skill.draft',
  'skill.save',
  'agent.list',
  'agent.read',
  'agent.draft',
  'agent.save',
  'agent.run',
  'conversation.handoff',
  'plan.submit',
  'user.ask',
];

export interface Library {
  libraryDir: string;
  agents: Record<string, string>;
  skills: Record<string, string>;
}

/** Writes a temporary builtin library and returns its directory. */
export function writeLibrary(
  agents: Record<string, string>,
  skills: Record<string, string>,
): string {
  const libraryDir = tempDir('studio-library-');
  for (const [id, markdown] of Object.entries(agents)) {
    mkdirSync(path.join(libraryDir, 'agents', id), { recursive: true });
    writeFileSync(path.join(libraryDir, 'agents', id, 'AGENT.md'), markdown);
  }
  for (const [name, markdown] of Object.entries(skills)) {
    mkdirSync(path.join(libraryDir, 'skills', name), { recursive: true });
    writeFileSync(path.join(libraryDir, 'skills', name, 'SKILL.md'), markdown);
  }
  return libraryDir;
}

export const FIXTURE_SKILLS: Record<string, string> = {
  'form-validation': skillMd('form-validation', {
    title: 'Form Validation',
    body: 'FORM-SKILL-GÖVDESİ: form alanlarının doğrulama kurallarını sına.',
    extra:
      '  studio-task-types: "ui_test"\n  studio-domain: web-ui\n  studio-tags: "form, doğrulama"\n',
  }),
  'api-contract': skillMd('api-contract', {
    title: 'API Contract',
    body: 'API-SKILL-GÖVDESİ: uç noktaların sözleşmesini sına.',
    extra: '  studio-task-types: "api_test"\n  studio-domain: api\n',
  }),
};

export function fixtureAgents(): Record<string, string> {
  return {
    'qa-orchestrator': agentMd('qa-orchestrator', {
      title: 'QA Orchestrator',
      tools: ALL_WORKING_TOOLS,
      capabilities: ['orchestration', 'task_understanding'],
      tasks: ['general'],
    }),
    'skill-architect': agentMd('skill-architect', {
      title: 'Skill Architect',
      tools: ['skill.list', 'skill.read', 'skill.draft', 'skill.save', 'user.ask'],
      capabilities: ['skill_authoring'],
      tasks: ['skill_generation', 'skill_improvement'],
    }),
    'ui-test-expert': agentMd('ui-test-expert', {
      title: 'UI Test Expert',
      tools: ['skill.list', 'skill.read', 'plan.submit', 'user.ask', 'agent.run', 'browser.open'],
      skills: ['form-validation'],
      capabilities: ['ui_testing', 'test_design'],
      tasks: ['ui_test', 'test_scenario_generation'],
    }),
    'plain-writer': agentMd('plain-writer', { title: 'Plain Writer', tools: [] }),
  };
}

export interface AgentChat extends Chat {
  libraryDir: string;
}

/** An app with a scripted, tool-capable provider and a temporary fixture library. */
export async function agentChat(
  options: StartOptions & {
    provider?: ScriptedProvider;
    agents?: Record<string, string>;
    skills?: Record<string, string>;
    libraryDir?: string;
  } = {},
): Promise<AgentChat> {
  const { agents, skills, libraryDir: given, provider = new ScriptedProvider(), ...rest } = options;
  provider.toolUse = true;
  const libraryDir = given ?? writeLibrary(agents ?? fixtureAgents(), skills ?? FIXTURE_SKILLS);
  const built = await chat({ provider, ...rest, config: { ...rest.config, libraryDir } });
  return { ...built, libraryDir };
}

export function runOf(app: FastifyInstance, runId: string): AgentRun {
  const run = app.studio.agents.runs.get(runId);
  if (!run) throw new Error(`run ${runId} not found`);
  return AgentRun.parse(run);
}

export async function runEnded(app: FastifyInstance, runId: string): Promise<AgentRun> {
  await waitFor(() => app.studio.agents.runs.get(runId)?.status !== 'running');
  return runOf(app, runId);
}

/** Which agent a provider call belongs to, read from its system prompt; null for plain chat. */
export function agentOf(input: TurnInput): string | null {
  return /# Ajan: .* \(`([a-z0-9-]+)`\)/.exec(input.profile?.systemPrompt ?? '')?.[1] ?? null;
}

/** Script: each agent plays its own steps (delegated runs reach the provider as nested calls). */
export function byAgent(
  provider: ScriptedProvider,
  steps: Record<string, AgentStep[] | ((input: TurnInput) => AgentStep[])>,
): Script {
  return (input, call) => {
    const mine = steps[agentOf(input) ?? ''];
    if (mine === undefined) return provider.echo(input);
    return agentScript(provider, typeof mine === 'function' ? mine(input) : mine)(input, call);
  };
}

/** Results the scripted calls of one tool got back, in order. */
export function resultsOf(provider: ScriptedProvider, tool: string): ToolResult[] {
  return provider.toolResults.flatMap((entry) =>
    entry.tool === tool && entry.result ? [entry.result] : [],
  );
}
