import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  DefinitionName,
  EXPERT_ROLES,
  StepExecutability,
  TaskSelection as TaskSelectionSchema,
  TaskType,
} from '@studio/contracts';
import type {
  AgentCapability,
  AgentPerformance,
  AgentSelectionRationale,
  AgentSummary,
  ExpertRole,
  GraphTask,
  MatchSignal,
  ProviderKind,
  SelectionMode,
  StudioTool,
  TaskGraph,
  TaskSelection,
} from '@studio/contracts';
import { AppError, BadRequestError, ConflictError, NotFoundError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import type { AgentService } from './catalog.ts';
import type { DraftService } from './drafts.ts';
import { isEmptyPerformance } from './performance.ts';
import type { AgentHistory } from './performance.ts';
import type { LoadedSkill, SkillCatalog } from './ports.ts';
import { buildRationale } from './selection-rationale.ts';
import type { RationaleDeps } from './selection-rationale.ts';
import { DEFAULT_AGENT_ID } from './runtime.ts';
import type { ToolCatalog } from './tool-catalog.ts';
import type { AgentRuntime } from './runtime.ts';

/* ------------------------------------------------------------------------------------------
 * Step 1 — signals. Rule-based matches between the task text and what the definitions say
 * about themselves. A signal is a matched criterion, never a score.
 * ---------------------------------------------------------------------------------------- */

/** Word stems (Turkish + English) that point at a task type. Matched at the start of a word. */
export const TASK_KEYWORDS: ReadonlyArray<{ type: TaskType; words: readonly string[] }> = [
  {
    type: 'requirement_analysis',
    words: [
      'gereksinim',
      'kabul ölçüt',
      'kabul kriter',
      'requirement',
      'acceptance criteria',
      'user story',
      'kullanıcı hikaye',
    ],
  },
  { type: 'test_scenario_generation', words: ['senaryo', 'test case', 'test durum', 'scenario'] },
  {
    type: 'test_plan_generation',
    words: ['test plan', 'test stratej', 'plan hazırla', 'plan oluştur', 'test strategy'],
  },
  {
    type: 'ui_test',
    words: [
      'arayüz',
      'ekran',
      'form',
      'sayfa',
      'buton',
      'düğme',
      'ui',
      'frontend',
      'screen',
      'page',
      'button',
      'tarayıcı',
      'browser',
    ],
  },
  {
    type: 'api_test',
    words: [
      'api',
      'endpoint',
      'uç nokta',
      'rest',
      'http',
      'istek',
      'yanıt kodu',
      'request',
      'response',
      'graphql',
      'webhook',
    ],
  },
  {
    type: 'ui_api_consistency',
    words: ['tutarlılık', 'consistency', 'arayüz ile api', 'ui ile api'],
  },
  {
    type: 'security_review',
    words: [
      'güvenlik',
      'security',
      'yetki',
      'kimlik doğrula',
      'authentication',
      'authorization',
      'xss',
      'csrf',
      'injection',
      'owasp',
      'zafiyet',
    ],
  },
  {
    type: 'accessibility_review',
    words: [
      'erişilebilirlik',
      'accessibility',
      'wcag',
      'a11y',
      'ekran okuyucu',
      'screen reader',
      'kontrast',
    ],
  },
  {
    type: 'skill_generation',
    words: [
      'skill oluştur',
      'skill yaz',
      'yeni skill',
      'skill üret',
      'create a skill',
      'new skill',
      'write a skill',
    ],
  },
  {
    type: 'skill_improvement',
    words: [
      'skill geliştir',
      'skill iyileştir',
      'skill güncelle',
      "skill'i geliştir",
      "skill'i iyileştir",
      "skill'i güncelle",
      'improve the skill',
      'update the skill',
    ],
  },
  {
    type: 'skill_review',
    words: ['skill incele', "skill'i incele", 'skill değerlendir', 'review the skill'],
  },
  {
    type: 'agent_creation',
    words: [
      'ajan oluştur',
      'yeni ajan',
      'ajan yaz',
      'ajan tanımla',
      'create an agent',
      'new agent',
    ],
  },
  { type: 'qa_review', words: ['gözden geçir', 'incele', 'review', 'denetle', 'kalite kontrol'] },
  {
    type: 'evidence_analysis',
    words: ['kanıt', 'evidence', 'ekran görüntü', 'log', 'günlük kayd'],
  },
  { type: 'reporting', words: ['rapor', 'report', 'özetle', 'summary'] },
  /* FAZ 8 §5 §6 (K-252): the new expert roles' task types. */
  {
    type: 'business_rule_analysis',
    words: ['iş kural', 'iş mantığ', 'business rule', 'business logic', 'domain rule'],
  },
  {
    type: 'regression_analysis',
    words: [
      'regresyon',
      'regression',
      'geçmiş hata',
      'geçmiş bug',
      'geçmişteki hata',
      'past defect',
      'historical defect',
      'defect history',
    ],
  },
  {
    type: 'impact_analysis',
    words: ['etki analiz', 'etkilen', 'değişikliğin etki', 'impact analysis', 'impact of'],
  },
];

/** Capabilities a task type calls for. */
export const TASK_CAPABILITIES: Readonly<Partial<Record<TaskType, readonly AgentCapability[]>>> = {
  requirement_analysis: ['requirement_analysis', 'acceptance_criteria'],
  test_scenario_generation: ['test_design'],
  test_plan_generation: ['test_planning', 'risk_analysis'],
  ui_test: ['ui_testing'],
  api_test: ['api_testing'],
  ui_api_consistency: ['ui_testing', 'api_testing'],
  security_review: ['security_review'],
  accessibility_review: ['accessibility_review'],
  skill_generation: ['skill_authoring'],
  skill_improvement: ['skill_authoring'],
  skill_review: ['skill_authoring', 'independent_review'],
  agent_creation: ['agent_authoring'],
  qa_review: ['independent_review'],
  evidence_analysis: ['evidence_analysis'],
  reporting: ['reporting'],
  /* FAZ 8 (K-252): the roles' capabilities, as `EXPERT_ROLES` names them. */
  business_rule_analysis: ['domain_knowledge', 'requirement_analysis'],
  regression_analysis: ['defect_history_analysis', 'risk_analysis'],
  impact_analysis: ['impact_analysis', 'risk_analysis'],
};

/**
 * FAZ 8 §5 §6 (K-252): the expert roles (`EXPERT_ROLES`) a task type is the work of. The role
 * names the agent (`EXPERT_ROLES[role].agentId`); whether that agent exists on this server is
 * the catalogue's answer, never assumed. `general` has none: the orchestrator decides.
 */
export const TASK_EXPERT_ROLES: Readonly<Partial<Record<TaskType, readonly ExpertRole[]>>> = {
  requirement_analysis: ['requirement_analyst'],
  test_scenario_generation: ['ui_test_expert', 'api_test_expert'],
  test_plan_generation: ['qa_orchestrator'],
  ui_test: ['ui_test_expert'],
  api_test: ['api_test_expert'],
  ui_api_consistency: ['ui_test_expert', 'api_test_expert'],
  security_review: ['security_qa_expert'],
  accessibility_review: ['ui_test_expert'],
  skill_generation: ['skill_architect'],
  skill_improvement: ['skill_architect'],
  skill_review: ['skill_architect', 'qa_reviewer'],
  agent_creation: ['skill_architect'],
  qa_review: ['qa_reviewer'],
  evidence_analysis: ['evidence_analyst'],
  reporting: ['report_agent'],
  business_rule_analysis: ['business_domain_expert'],
  regression_analysis: ['historical_defect_analyst'],
  impact_analysis: ['impact_analysis_agent'],
};

/** The expert agents a task type calls for (deterministic modules have none). */
export function expertAgentsFor(type: TaskType): string[] {
  const ids: string[] = [];
  for (const role of TASK_EXPERT_ROLES[type] ?? []) {
    const agentId = EXPERT_ROLES[role].agentId;
    if (agentId !== null && !ids.includes(agentId)) ids.push(agentId);
  }
  return ids;
}

/** Tools a task type needs to be EXECUTED (they work only with an execution engine). */
export const TASK_TOOLS: Readonly<Partial<Record<TaskType, readonly StudioTool[]>>> = {
  ui_test: ['browser.open', 'browser.act', 'browser.assert'],
  api_test: ['http.request'],
  ui_api_consistency: ['browser.open', 'http.request', 'test.compare'],
};

const DOMAIN_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  'web-ui': ['arayüz', 'ekran', 'form', 'sayfa', 'ui', 'frontend', 'tarayıcı'],
  api: ['api', 'endpoint', 'rest', 'http', 'graphql'],
  security: ['güvenlik', 'security', 'yetki', 'owasp'],
  accessibility: ['erişilebilirlik', 'accessibility', 'wcag', 'a11y'],
};

/**
 * Case folding that works for Turkish and English text alike: with Turkish rules "API" would
 * become "apı", with English rules "İSTEK" would not become "istek"; dotless ı is folded to i.
 */
function lower(text: string): string {
  return text.toLocaleLowerCase('tr').replace(/ı/g, 'i');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True when `word` starts a word of `text` (Turkish suffixes may follow it). */
function mentions(text: string, word: string): boolean {
  const needle = lower(word).trim();
  if (needle.length < 2) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(needle)}`, 'u').test(text);
}

export interface TaskSignals {
  /** Task types the text points at, each with the keyword that matched. */
  taskTypes: Array<{ type: TaskType; keyword: string }>;
  agents: Map<string, MatchSignal[]>;
  skills: Map<string, MatchSignal[]>;
}

function push(list: MatchSignal[], criterion: MatchSignal['criterion'], value: string): void {
  const clipped = value.slice(0, 120);
  if (!list.some((s) => s.criterion === criterion && s.value === clipped))
    list.push({ criterion, value: clipped });
}

/** Deterministic and explainable: the same task and catalogue always give the same signals. */
export function computeSignals(
  task: string,
  agents: readonly AgentSummary[],
  skills: readonly LoadedSkill[],
): TaskSignals {
  const text = lower(task);
  const taskTypes: TaskSignals['taskTypes'] = [];
  for (const entry of TASK_KEYWORDS) {
    const keyword = entry.words.find((word) => mentions(text, word));
    if (keyword !== undefined) taskTypes.push({ type: entry.type, keyword });
  }
  const types = new Set(taskTypes.map((t) => t.type));
  const capabilities = new Set<string>();
  const tools = new Set<string>();
  for (const type of types) {
    for (const capability of TASK_CAPABILITIES[type] ?? []) capabilities.add(capability);
    for (const tool of TASK_TOOLS[type] ?? []) tools.add(tool);
  }

  const agentSignals = new Map<string, MatchSignal[]>();
  for (const agent of agents) {
    const list: MatchSignal[] = [];
    for (const type of agent.supportedTasks) if (types.has(type)) push(list, 'task_type', type);
    for (const capability of agent.capabilities)
      if (capabilities.has(capability)) push(list, 'capability', capability);
    for (const tool of agent.allowedTools) if (tools.has(tool)) push(list, 'tool', tool);
    for (const phrase of agent.expertise) if (mentions(text, phrase)) push(list, 'keyword', phrase);
    if (mentions(text, agent.id) || mentions(text, agent.name)) push(list, 'keyword', agent.id);
    agentSignals.set(agent.id, list);
  }

  const skillSignals = new Map<string, MatchSignal[]>();
  for (const { summary } of skills) {
    const list: MatchSignal[] = [];
    for (const type of summary.taskTypes)
      if (types.has(type as TaskType)) push(list, 'task_type', type);
    if (summary.domain !== null) {
      const words = DOMAIN_KEYWORDS[lower(summary.domain)] ?? [];
      if (mentions(text, summary.domain) || words.some((word) => mentions(text, word)))
        push(list, 'domain', summary.domain);
    }
    for (const tag of summary.tags) if (mentions(text, tag)) push(list, 'tag', tag);
    for (const capability of summary.requiredCapabilities)
      if (capabilities.has(capability)) push(list, 'capability', capability);
    for (const agentId of summary.supportedAgents)
      if ((agentSignals.get(agentId)?.length ?? 0) > 0) push(list, 'supported_agent', agentId);
    if (mentions(text, summary.name) || mentions(text, summary.title))
      push(list, 'keyword', summary.name);
    skillSignals.set(summary.name, list);
  }
  return { taskTypes, agents: agentSignals, skills: skillSignals };
}

/* ------------------------------------------------------------------------------------------
 * Step 2 — the orchestrator agent chooses (one real, structured model call).
 * ---------------------------------------------------------------------------------------- */

/**
 * Longest text of each free field of a selection (the `TaskSelection` contract's limits). The
 * model is told every one of them, in the schema and in the prompt; a longer text is cut.
 */
export const SELECTION_LIMITS = {
  domain: 80,
  summary: 1200,
  reason: 600,
  responsibility: 400,
  capability: 80,
  impact: 400,
  purpose: 400,
  stepTitle: 200,
  stepNote: 400,
  requiredInformation: 300,
} as const;

const atMost = (max: number, what: string): string =>
  `${what} EN ÇOK ${max} karakter; daha uzunu sunucuda kesilir.`;

/**
 * What the orchestrator must return. The lengths are stated (descriptions), not demanded: a
 * text that still runs over is clipped afterwards instead of failing the whole selection.
 */
export const SelectionOutput = z.object({
  taskType: TaskType,
  domain: z.string().nullable().describe(atMost(SELECTION_LIMITS.domain, 'Alan adı ya da null.')),
  summary: z
    .string()
    .describe(atMost(SELECTION_LIMITS.summary, 'Seçimin kısa özeti (birkaç tümce).')),
  agents: z.array(
    z.object({
      id: z.string(),
      reason: z.string().describe(atMost(SELECTION_LIMITS.reason, 'Neden bu ajan.')),
      responsibility: z
        .string()
        .describe(atMost(SELECTION_LIMITS.responsibility, 'Ajanın bu görevdeki sorumluluğu.')),
    }),
  ),
  skills: z.array(
    z.object({
      name: z.string(),
      reason: z.string().describe(atMost(SELECTION_LIMITS.reason, 'Neden bu skill.')),
      agents: z.array(z.string()),
    }),
  ),
  missingCapabilities: z.array(
    z.object({
      capability: z.string().describe(atMost(SELECTION_LIMITS.capability, 'Yeteneğin adı.')),
      impact: z.string().describe(atMost(SELECTION_LIMITS.impact, 'Eksikliğin etkisi.')),
    }),
  ),
  missingSkills: z.array(
    z.object({
      name: z.string().describe('Küçük harf, rakam ve tire; en çok 64 karakter.'),
      purpose: z.string().describe(atMost(SELECTION_LIMITS.purpose, "Skill'in amacı.")),
    }),
  ),
  steps: z.array(
    z.object({
      title: z.string().describe(atMost(SELECTION_LIMITS.stepTitle, 'Adımın başlığı.')),
      agentId: z.string().nullable(),
      executability: StepExecutability,
      /** Whether doing the step means really driving a browser or sending HTTP requests. */
      execution: z.enum(['none', 'browser', 'http']),
      note: z.string().nullable().describe(atMost(SELECTION_LIMITS.stepNote, 'Not ya da null.')),
    }),
  ),
  requiredInformation: z.array(
    z.string().describe(atMost(SELECTION_LIMITS.requiredInformation, 'Tek bir soru.')),
  ),
});
export type SelectionOutput = z.infer<typeof SelectionOutput>;

export const SELECTION_OUTPUT_SCHEMA = z.toJSONSchema(SelectionOutput) as Record<string, unknown>;

/** Cuts a text the model wrote too long. The cut is marked, so it does not read as the end. */
const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

function slug(text: string): string | null {
  const candidate = lower(text)
    .replace(/[ıİ]/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return DefinitionName.safeParse(candidate).success ? candidate : null;
}

export interface SelectionCatalog {
  /** Enabled, valid agents. */
  agents: AgentSummary[];
  /** Valid, non-archived skills. */
  skills: LoadedSkill[];
  signals: TaskSignals;
  /** An execution engine is wired: browser and HTTP steps can really be done. */
  execution: boolean;
  /**
   * FAZ 8 §6 (K-252): each agent's verified past performance (counts); an agent without any
   * stored record is absent. Left out: no history is known (the prompt shows none).
   */
  performance?: ReadonlyMap<string, AgentPerformance>;
}

export interface CheckedSelection {
  /** Everything of `TaskSelection` the model decides, with unknown references removed. */
  selection: Omit<TaskSelection, 'id' | 'conversationId' | 'task' | 'createdAt'>;
  /** Why the output does not match the catalogue; empty when it does. */
  errors: string[];
}

/** Step 3 — the model's choice against the catalogue. Pure. */
export function checkSelection(
  raw: unknown,
  catalog: SelectionCatalog,
): CheckedSelection | { errors: string[] } {
  const parsed = SelectionOutput.safeParse(raw);
  if (!parsed.success)
    return {
      errors: parsed.error.issues
        .slice(0, 20)
        .map((issue) => `şema: ${issue.path.join('.') || '(kök)'}: ${issue.message}`),
    };
  const out = parsed.data;
  const errors: string[] = [];
  const agentById = new Map(catalog.agents.map((agent) => [agent.id, agent]));
  const skillByName = new Map(catalog.skills.map((skill) => [skill.summary.name, skill]));

  const agents: TaskSelection['agents'] = [];
  for (const chosen of out.agents) {
    const agent = agentById.get(chosen.id);
    if (!agent) {
      errors.push(`agents: "${clip(chosen.id, 80)}" katalogda çalıştırılabilir bir ajan değil`);
      continue;
    }
    if (agents.some((a) => a.agentId === agent.id)) continue;
    agents.push({
      agentId: agent.id,
      name: agent.name,
      reason: clip(chosen.reason, SELECTION_LIMITS.reason),
      signals: catalog.signals.agents.get(agent.id) ?? [],
      responsibility: clip(chosen.responsibility, SELECTION_LIMITS.responsibility),
    });
  }

  const skills: TaskSelection['skills'] = [];
  for (const chosen of out.skills) {
    const skill = skillByName.get(chosen.name);
    if (!skill) {
      errors.push(`skills: "${clip(chosen.name, 80)}" katalogda kullanılabilir bir skill değil`);
      continue;
    }
    if (skills.some((s) => s.skill === skill.summary.name)) continue;
    const users: string[] = [];
    for (const id of chosen.agents) {
      if (agentById.has(id)) users.push(id);
      else errors.push(`skills.${skill.summary.name}.agents: "${clip(id, 80)}" katalogda yok`);
    }
    skills.push({
      skill: skill.summary.name,
      title: skill.summary.title,
      reason: clip(chosen.reason, SELECTION_LIMITS.reason),
      signals: catalog.signals.skills.get(skill.summary.name) ?? [],
      agents: [...new Set(users)],
    });
  }

  const steps: TaskSelection['steps'] = out.steps.map((step, index) => {
    let agentId = step.agentId;
    if (agentId !== null && !agentById.has(agentId)) {
      errors.push(`steps.${index}.agentId: "${clip(agentId, 80)}" katalogda yok`);
      agentId = null;
    }
    if (step.execution !== 'none') {
      // Whatever the model says: a step that drives a browser or sends requests is blocked
      // when no engine can do it, or when its agent has no tool for it.
      const kind = step.execution === 'browser' ? 'Tarayıcı' : 'HTTP';
      const agent = agentId === null ? undefined : agentById.get(agentId);
      const usable = (tool: StudioTool): boolean =>
        agent !== undefined &&
        agent.allowedTools.includes(tool) &&
        !agent.unavailableTools.includes(tool);
      const reason = !catalog.execution
        ? `${kind} yürütmesi bu sunucuda yok (yürütme motoru bağlı değil).`
        : agent !== undefined &&
            !usable(step.execution === 'browser' ? 'browser.act' : 'http.request') &&
            !usable('agent.run')
          ? `"${agent.id}" ajanının ${kind} yürütme aracı yok.`
          : null;
      if (reason !== null)
        return {
          title: clip(step.title, SELECTION_LIMITS.stepTitle),
          agentId,
          executability: 'blocked' as const,
          note: clip(`${step.note ? `${step.note} — ` : ''}${reason}`, SELECTION_LIMITS.stepNote),
        };
    }
    return {
      title: clip(step.title, SELECTION_LIMITS.stepTitle),
      agentId,
      executability: step.executability,
      note: step.note === null ? null : clip(step.note, SELECTION_LIMITS.stepNote),
    };
  });

  const missingSkills: TaskSelection['missingSkills'] = [];
  for (const missing of out.missingSkills) {
    const name = slug(missing.name);
    // A skill that exists is not missing; the model is not asked to repair that.
    if (name === null || skillByName.has(name) || missingSkills.some((m) => m.name === name))
      continue;
    missingSkills.push({
      name,
      purpose: clip(missing.purpose, SELECTION_LIMITS.purpose),
      draftId: null,
    });
  }

  return {
    errors,
    selection: {
      taskType: out.taskType,
      domain:
        out.domain === null || out.domain.trim() === ''
          ? null
          : clip(out.domain.trim(), SELECTION_LIMITS.domain),
      summary: clip(out.summary, SELECTION_LIMITS.summary),
      agents,
      skills,
      missingCapabilities: out.missingCapabilities.map((item) => ({
        capability: clip(item.capability, SELECTION_LIMITS.capability),
        impact: clip(item.impact, SELECTION_LIMITS.impact),
      })),
      missingSkills,
      steps,
      requiredInformation: out.requiredInformation.map((item) =>
        clip(item, SELECTION_LIMITS.requiredInformation),
      ),
    },
  };
}

function selectionPrompt(task: string, catalog: SelectionCatalog): string {
  const { signals } = catalog;
  const view = {
    detectedTaskTypes: signals.taskTypes,
    agents: catalog.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      description: agent.description,
      capabilities: agent.capabilities,
      supportedTasks: agent.supportedTasks,
      skills: agent.skills,
      unavailableTools: agent.unavailableTools,
      signals: signals.agents.get(agent.id) ?? [],
      history: historyView(catalog.performance?.get(agent.id)),
    })),
    expertRoles: unique([...signals.taskTypes.map((entry) => entry.type)]).flatMap((type) =>
      (TASK_EXPERT_ROLES[type] ?? []).map((role) => {
        const agentId = EXPERT_ROLES[role].agentId;
        return {
          taskType: type,
          role,
          agentId,
          inCatalog: agentId !== null && catalog.agents.some((agent) => agent.id === agentId),
        };
      }),
    ),
    skills: catalog.skills.map(({ summary }) => ({
      name: summary.name,
      title: summary.title,
      description: summary.description,
      domain: summary.domain,
      tags: summary.tags,
      taskTypes: summary.taskTypes,
      supportedAgents: summary.supportedAgents,
      signals: signals.skills.get(summary.name) ?? [],
    })),
  };
  return [
    'GÖREV İÇİN AJAN VE SKILL SEÇİMİ',
    '',
    'Aşağıdaki görev için katalogdan ajan ve skill seç, gerekçeni yaz ve işi adımlara böl. Hiçbir şeyi çalıştırma, hiçbir ajana iş verme: yalnız seçimi yapılandırılmış sonuç olarak döndür.',
    '',
    'Kurallar:',
    '- `agents[].id` ve `skills[].name` YALNIZ katalogdaki değerlerden seçilir; katalogda olmayan bir kimlik uydurma.',
    '- `signals` kural tabanlı eşleşmelerdir, puan değildir; karar senindir, gerekçeni görevle ilişkilendirerek yaz.',
    '- Görev bir yetenek ya da skill gerektiriyor ve katalogda yoksa onu seçme; `missingCapabilities` / `missingSkills` içinde bildir.',
    '- Her adım için `execution`: adım gerçek tarayıcı sürmeyi gerektiriyorsa `browser`, gerçek HTTP isteği göndermeyi gerektiriyorsa `http`, analiz/tasarım/yazım/inceleme ise `none`.',
    '- `executability`: şimdi yapılabilir adım `ready`, kullanıcıdan bilgi (ortam adresi, hesap, beklenen sonuç) bekleyen `pending`, gereken aracı hiçbir ajanda bulunmayan `blocked`.',
    catalog.execution
      ? '- Bu sunucuda yürütme motoru VAR: tarayıcı ve HTTP adımları, ilgili araçları (`browser.*`, `http.*`) taşıyan ajana verilirse gerçekten yürütülebilir.'
      : '- Bu sunucuda yürütme motoru YOK: tarayıcı ve HTTP adımları yürütülemez (`blocked`).',
    '- Eksik bilgi varsa `requiredInformation` içinde soru olarak listele.',
    '- GEREKSİZ AJAN SEÇME. Görevi tek bir ajan yapabiliyorsa yalnız onu seç: basit görev tek ajanla yürür. Birden çok ajanı yalnız görev gerçekten ayrı uzmanlıklar istiyorsa seç (ör. UI ve API, gereksinim ve yürütme); o zaman iş uzmanlara paralel bir görev grafiğiyle dağıtılır. Seçtiğin her ajanın `responsibility` alanı ötekilerle örtüşmeyen bir iş olsun.',
    '- `expertRoles` algılanan görev türlerinin uzman rolleridir. Rolün ajanı katalogda yoksa (`inCatalog: false`) o ajanı seçme; gerekiyorsa `missingCapabilities` ile bildir.',
    '- `history` ajanın DOĞRULANMIŞ geçmişidir: saklı koşu ve test sayıları (puan değil); kaydı olmayan ajanda null. Uygunluğu yetenek, araç ve skill belirler; geçmişi yalnız eşit uygun adaylar arasında ayırt etmek için kullan ve hiç kaydı olmayan ajanı bu yüzden eleme.',
    `- UZUNLUK SINIRLARI (karakter; aşan metin sunucuda kesilir ve "…" ile biter, bu yüzden sınırın altında kal ve tümceyi tamamla): \`summary\` en çok ${SELECTION_LIMITS.summary}; \`agents[].reason\` ve \`skills[].reason\` en çok ${SELECTION_LIMITS.reason}; \`agents[].responsibility\` en çok ${SELECTION_LIMITS.responsibility}; \`steps[].title\` en çok ${SELECTION_LIMITS.stepTitle}; \`steps[].note\`, \`missingCapabilities[].impact\` ve \`missingSkills[].purpose\` en çok ${SELECTION_LIMITS.stepNote}; \`requiredInformation[]\` her soru en çok ${SELECTION_LIMITS.requiredInformation}; \`domain\` ve \`missingCapabilities[].capability\` en çok ${SELECTION_LIMITS.domain}. Özet bir özet olsun: ayrıntı gerekçelere ve adımlara yazılır.`,
    '',
    '<task>',
    task,
    '</task>',
    '',
    '<catalog>',
    JSON.stringify(view, null, 1),
    '</catalog>',
  ].join('\n');
}

const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

/** What the selection prompt says of an agent's history: counts only, null without any record. */
function historyView(performance: AgentPerformance | undefined): object | null {
  if (performance === undefined || isEmptyPerformance(performance)) return null;
  return {
    runs: performance.runs.total,
    completed: performance.runs.completed,
    failed: performance.runs.failed,
    cases: performance.cases.total,
    casesPassed: performance.cases.passed,
    casesFailed: performance.cases.failed,
    retracted: performance.cases.retracted,
    reviewDisputed: performance.reviews.disputed,
  };
}

/**
 * FAZ 8 §6 (K-252): how a selection is carried out. One agent (counting the agents its steps
 * name) is `single_agent`: no graph. More than one is `task_graph`: the work is split among the
 * experts as a task graph (`graph.submit`), which `TaskSelection.graphId` names once it exists.
 */
export function selectionMode(selection: Pick<TaskSelection, 'agents' | 'steps'>): SelectionMode {
  const ids = new Set<string>(selection.agents.map((agent) => agent.agentId));
  for (const step of selection.steps) if (step.agentId !== null) ids.add(step.agentId);
  return ids.size <= 1 ? 'single_agent' : 'task_graph';
}

/**
 * FAZ 8 (K-252): what the task graph scheduler (package A) asks of the planning side: the
 * rationale of a task's agent (computed again when the user changes the agent), the selection
 * a new graph comes from, and the link back from that selection to the graph.
 */
export interface GraphPlanningPort {
  rationale(task: GraphTask, providerKind: ProviderKind): AgentSelectionRationale | null;
  selectionId(conversationId: string | null): string | null;
  graphCreated(graph: Pick<TaskGraph, 'id' | 'conversationId' | 'selectionId' | 'createdAt'>): void;
}

export interface OrchestratorOptions {
  agents: AgentService;
  skills: SkillCatalog;
  runtime: AgentRuntime;
  drafts: DraftService;
  /** Provider of the conversation the selection belongs to; undefined when it does not exist. */
  conversationProvider(conversationId: string): ProviderKind | undefined;
  /**
   * Model of that conversation (null: none chosen). The selection call runs on it unless the
   * orchestrator agent names a usable model of its own; without a conversation the provider's
   * default decides.
   */
  conversationModel?(conversationId: string): string | null | undefined;
  logger: Logger;
  /** Which tools work on this server. */
  tools: ToolCatalog;
  /** FAZ 8 §6 (K-252): stored runs, for the verified past performance and the environments. */
  history?: AgentHistory | undefined;
  /** The provider a selection without a conversation runs on (the registry's default). */
  defaultProvider?: (() => ProviderKind) | undefined;
}

/**
 * Automatic agent and skill selection. Explainable in both halves: rule-based signals, then
 * the orchestrator agent's reasoned choice, which is checked against the catalogue. It never
 * runs the chosen agents.
 */
export class Orchestrator {
  readonly #options: OrchestratorOptions;

  constructor(options: OrchestratorOptions) {
    this.#options = options;
  }

  catalog(task: string): SelectionCatalog {
    const agents = this.#options.agents.list({ status: 'enabled' }).filter((agent) => agent.valid);
    const skills = this.#options.skills.list().filter((skill) => skill.valid && !skill.archived);
    const performance = new Map<string, AgentPerformance>();
    const history = this.#options.history;
    if (history)
      for (const agent of agents) {
        const counts = history.performance(agent.id);
        if (!isEmptyPerformance(counts)) performance.set(agent.id, counts);
      }
    return {
      agents,
      skills,
      signals: computeSignals(task, agents, skills),
      execution: this.#options.tools.execution,
      performance,
    };
  }

  /* ------------------------------------------------------------ FAZ 8 §6: rationale */

  /**
   * `GET /api/agents/:id/performance`: counts from the stored runs; zero counts when there are
   * none (never an estimate). 404 for an agent the catalogue does not know.
   */
  performance(agentId: string): AgentPerformance {
    if (!this.#options.agents.load(agentId)) throw new NotFoundError('Ajan bulunamadı');
    const history = this.#options.history;
    if (history) return history.performance(agentId);
    return {
      agentId,
      window: { from: null, to: new Date().toISOString() },
      runs: { total: 0, completed: 0, failed: 0, cancelled: 0, interrupted: 0 },
      cases: {
        total: 0,
        passed: 0,
        failed: 0,
        inconclusive: 0,
        blocked: 0,
        error: 0,
        retracted: 0,
      },
      reviews: { confirmed: 0, disputed: 0, inconclusive: 0 },
      medianDurationMs: null,
    };
  }

  #rationaleDeps(): RationaleDeps {
    const { tools, runtime, skills, history } = this.#options;
    return {
      isAvailable: (tool) => tools.isAvailable(tool),
      prepare: (agentId, kind) => runtime.prepare(agentId, kind),
      skill: (name) => skills.get(name),
      execution: tools.execution,
      environment: (id) => history?.environment(id) ?? null,
      anyWritableEnvironment: () => history?.anyWritableEnvironment() ?? false,
    };
  }

  #providerOf(conversationId: string | null): ProviderKind {
    const kind =
      conversationId === null ? undefined : this.#options.conversationProvider(conversationId);
    return kind ?? this.#options.defaultProvider?.() ?? 'claude-local';
  }

  /** The rationale of one selected agent: the task as a whole, the agent's part of it. */
  #selectionRationale(
    agent: AgentSummary,
    selection: Pick<TaskSelection, 'taskType' | 'domain' | 'skills' | 'conversationId'>,
    detected: readonly TaskType[],
    overridden: boolean,
  ): AgentSelectionRationale {
    const taskTypes = unique([selection.taskType, ...detected]);
    const own = taskTypes.filter((type) => agent.supportedTasks.includes(type));
    const conversationId = selection.conversationId;
    return buildRationale(
      {
        agent,
        taskTypes,
        domain: selection.domain,
        requiredCapabilities: taskTypes.flatMap((type) => TASK_CAPABILITIES[type] ?? []),
        // The tools of the agent's own part; all of the task's when it claims none of it.
        requiredTools: (own.length > 0 ? own : taskTypes).flatMap((type) => TASK_TOOLS[type] ?? []),
        skills: [
          ...selection.skills.filter((s) => s.agents.includes(agent.id)).map((s) => s.skill),
          ...agent.skills,
        ],
        providerKind: this.#providerOf(conversationId),
        fallbackModel:
          conversationId === null
            ? null
            : (this.#options.conversationModel?.(conversationId) ?? null),
        dataScope: null,
        performance: this.#options.history?.performance(agent.id) ?? null,
        overridden,
      },
      this.#rationaleDeps(),
    );
  }

  /** The graph side of planning (package A's scheduler calls it). */
  readonly planning: GraphPlanningPort = {
    rationale: (task, providerKind) => {
      try {
        const agent = this.#options.agents.load(task.agentId);
        if (!agent) return null;
        return buildRationale(
          {
            agent: agent.summary,
            taskTypes: [task.taskType],
            domain: null,
            requiredCapabilities: TASK_CAPABILITIES[task.taskType] ?? [],
            requiredTools: task.requiredTools,
            skills: task.requiredSkills.length > 0 ? task.requiredSkills : agent.summary.skills,
            providerKind,
            fallbackModel: null,
            dataScope: task.dataScope,
            performance: this.#options.history?.performance(task.agentId) ?? null,
            overridden: task.override !== null,
          },
          this.#rationaleDeps(),
        );
      } catch (err) {
        this.#options.logger.warn({ err, agentId: task.agentId }, 'graph task rationale failed');
        return null;
      }
    },
    selectionId: (conversationId) =>
      conversationId === null
        ? null
        : (this.#options.drafts.find(conversationId, 'selection', null)?.id ?? null),
    graphCreated: (graph) => {
      if (graph.selectionId === null || graph.conversationId === null) return;
      try {
        const draft = this.#options.drafts.get(graph.selectionId);
        const parsed = TaskSelectionSchema.safeParse(JSON.parse(draft.content));
        if (!parsed.success) return;
        const selection = parsed.data;
        // A graph planned before this selection was made is not its graph.
        if (selection.createdAt > graph.createdAt) return;
        this.#writeSelection(
          { ...selection, mode: 'task_graph', graphId: graph.id },
          draft.lastEditor ?? 'agent',
        );
      } catch (err) {
        this.#options.logger.warn({ err, graphId: graph.id }, 'selection could not be linked');
      }
    },
  };

  #writeSelection(selection: TaskSelection, author: 'agent' | 'user'): void {
    if (selection.conversationId === null) return;
    this.#options.drafts.write({
      conversationId: selection.conversationId,
      kind: 'selection',
      name: null,
      content: JSON.stringify(selection, null, 2),
      title: clip(selection.summary || 'Ajan ve skill seçimi', 200),
      id: selection.id,
      author,
    });
  }

  /**
   * `PUT /api/selections/:id/agents/:agentId`: the user replaces a selected agent. The new agent
   * must be in the catalogue and runnable on the conversation's provider. Its steps and skills
   * move to it; `override` names the agent that was SUGGESTED (going back to it clears it).
   */
  setAgent(selectionId: string, previousAgentId: string, agentId: string): TaskSelection {
    const draft = this.#options.drafts.get(selectionId);
    if (draft.kind !== 'selection') throw new NotFoundError('Seçim bulunamadı');
    const parsed = TaskSelectionSchema.safeParse(JSON.parse(draft.content));
    if (!parsed.success) throw new ConflictError('Seçim okunamadı; yeniden seçim yapın');
    const selection = parsed.data;
    if (selection.graphId !== null && selection.graphId !== undefined)
      throw new AppError(
        'conflict',
        409,
        'Bu seçimden görev grafiği kuruldu; ajanı grafiğin görevinden değiştirin',
        [{ path: 'kind', message: 'graph_started' }],
      );
    const index = selection.agents.findIndex((agent) => agent.agentId === previousAgentId);
    if (index < 0) throw new NotFoundError('Bu ajan seçimde yok');
    const current = selection.agents[index]!;
    if (agentId === previousAgentId) return selection;
    if (selection.agents.some((agent) => agent.agentId === agentId))
      throw new BadRequestError('Bu ajan seçimde zaten var');
    const loaded = this.#options.agents.load(agentId);
    if (!loaded) throw new NotFoundError('Ajan bulunamadı');
    try {
      this.#options.runtime.prepare(agentId, this.#providerOf(selection.conversationId));
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new ConflictError(`"${agentId}" ajanı çalıştırılamaz`);
    }
    const agent = loaded.summary;
    const suggested = current.override?.previousAgentId ?? current.agentId;
    const overridden = agentId !== suggested;
    const signals = computeSignals(selection.task, [agent], []);
    const detected = signals.taskTypes.map((entry) => entry.type);
    const replaced: TaskSelection['agents'][number] = {
      agentId: agent.id,
      name: agent.name,
      reason: overridden
        ? clip(`Kullanıcı seçti; önerilen ajan: ${suggested}.`, SELECTION_LIMITS.reason)
        : current.override
          ? 'Önerilen ajana geri dönüldü.'
          : current.reason,
      signals: signals.agents.get(agent.id) ?? [],
      responsibility: current.responsibility,
      rationale: this.#selectionRationale(agent, selection, detected, overridden),
      override: overridden ? { previousAgentId: suggested, at: new Date().toISOString() } : null,
    };
    const agents = selection.agents.map((each, i) => (i === index ? replaced : each));
    const swap = (id: string): string => (id === previousAgentId ? agentId : id);
    const steps = selection.steps.map((step) =>
      step.agentId === null ? step : { ...step, agentId: swap(step.agentId) },
    );
    const skills = selection.skills.map((skill) => ({
      ...skill,
      agents: unique(skill.agents.map(swap)),
    }));
    const next: TaskSelection = {
      ...selection,
      agents,
      steps,
      skills,
      mode: selectionMode({ agents, steps }),
      graphId: null,
    };
    this.#writeSelection(next, 'user');
    return next;
  }

  async #ask(
    input: string,
    conversationId: string | null,
    providerKind: ProviderKind | undefined,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const run = await this.#options.runtime.run({
      agentId: DEFAULT_AGENT_ID,
      input,
      taskType: 'general',
      outputSchema: SELECTION_OUTPUT_SCHEMA,
      withoutTools: true,
      conversationId,
      providerKind,
      fallbackModel:
        conversationId === null
          ? null
          : (this.#options.conversationModel?.(conversationId) ?? null),
      ...(signal ? { signal } : {}),
    });
    if (run.status === 'failed')
      throw new AppError(
        'provider_unavailable',
        503,
        `Yönlendirici ajan seçim yapamadı: ${run.error?.message ?? 'bilinmeyen hata'}`,
      );
    if (run.status !== 'completed') throw new ConflictError('Seçim tamamlanmadan durduruldu');
    if (run.structuredOutput !== null) return run.structuredOutput;
    try {
      return JSON.parse(run.output ?? '');
    } catch {
      return null;
    }
  }

  /** Aborting `signal` (the caller went away) stops the model call; nothing is written. */
  async select(
    task: string,
    conversationId?: string,
    signal?: AbortSignal,
  ): Promise<TaskSelection> {
    let providerKind: ProviderKind | undefined;
    if (conversationId !== undefined) {
      providerKind = this.#options.conversationProvider(conversationId);
      if (providerKind === undefined) throw new NotFoundError('Konuşma bulunamadı');
    }
    const catalog = this.catalog(task);
    const prompt = selectionPrompt(task, catalog);

    const first = await this.#ask(prompt, conversationId ?? null, providerKind, signal);
    let checked = checkSelection(first, catalog);
    if (checked.errors.length > 0) {
      // One controlled repair: the same question plus what was wrong. Never a loop.
      this.#options.logger.info(
        { errors: checked.errors.length },
        'selection needs one repair call',
      );
      const repair = [
        prompt,
        '',
        'ÖNCEKİ YANITIN KATALOGLA DOĞRULANAMADI. Hatalar:',
        ...checked.errors.slice(0, 20).map((error) => `- ${error}`),
        '',
        'Önceki yanıtın:',
        clip(JSON.stringify(first ?? null), 20_000),
        '',
        'Yalnız katalogdaki ajan kimliklerini ve skill adlarını kullanarak sonucu baştan üret.',
      ].join('\n');
      checked = checkSelection(
        await this.#ask(repair, conversationId ?? null, providerKind, signal),
        catalog,
      );
      if (checked.errors.length > 0)
        throw new AppError(
          'internal_error',
          502,
          `Yönlendirici ajanın seçimi düzeltme denemesinden sonra da katalogla uyuşmuyor: ${checked.errors.slice(0, 5).join('; ')}`,
        );
    }
    if (!('selection' in checked)) throw new AppError('internal_error', 502, 'Seçim okunamadı');
    if (signal?.aborted) throw new ConflictError('Seçim tamamlanmadan durduruldu');

    const drafts = this.#options.drafts;
    const id =
      (conversationId !== undefined
        ? drafts.find(conversationId, 'selection', null)?.id
        : undefined) ?? randomUUID();
    const base = { ...checked.selection, conversationId: conversationId ?? null };
    const detected = catalog.signals.taskTypes.map((entry) => entry.type);
    const agentById = new Map(catalog.agents.map((agent) => [agent.id, agent]));
    const selection: TaskSelection = {
      id,
      conversationId: conversationId ?? null,
      task,
      ...checked.selection,
      // FAZ 8 §6 (K-252): every chosen agent carries its deterministic rationale.
      agents: checked.selection.agents.map((chosen) => {
        const agent = agentById.get(chosen.agentId);
        return agent
          ? { ...chosen, rationale: this.#selectionRationale(agent, base, detected, false) }
          : chosen;
      }),
      createdAt: new Date().toISOString(),
      mode: selectionMode(checked.selection),
      graphId: null,
    };
    if (conversationId !== undefined) this.#writeSelection(selection, 'agent');
    return selection;
  }
}
