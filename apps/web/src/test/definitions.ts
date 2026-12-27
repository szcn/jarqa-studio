import {
  AgentDefinition,
  AgentDetail,
  AgentQuestion,
  AgentRun,
  AgentSummary,
  ConversationWorkspace,
  DefinitionRevision,
  SkillDetail,
  SkillMetadata,
  SkillSummary,
  TaskSelection,
  TestPlan,
  ToolInfo,
  WorkspaceDraft,
} from '@studio/contracts';

const T0 = Date.parse('2026-12-19T08:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

/**
 * Test fixtures only: FAZ 3 entities as the server would return them. Every factory checks its
 * result against the contract schema, so a fixture can never drift from what the server sends.
 * Names here are deliberately not the built-in library's.
 */

export const SHA = 'a'.repeat(64);

export function revision(number = 1, over: Partial<DefinitionRevision> = {}): DefinitionRevision {
  return DefinitionRevision.parse({
    revision: number,
    version: `1.0.${number - 1}`,
    origin: 'user',
    note: null,
    sha256: SHA,
    createdAt: at(number),
    ...over,
  });
}

/* ---------------- skills ---------------- */

export function skillMarkdown(name = 'ornek-skill', title = 'Örnek skill'): string {
  return [
    '---',
    `name: ${name}`,
    'description: Test için örnek skill.',
    'metadata:',
    `  studio-title: ${title}`,
    '  studio-version: 1.0.0',
    '---',
    '',
    '## Amaç',
    '',
    'Örnek amaç.',
    '',
    '## İş akışı',
    '',
    '1. Girdiyi oku (zorunlu)',
    '2. Sonucu yaz',
    '',
  ].join('\n');
}

export function skillSummary(name = 'ornek-skill', over: Partial<SkillSummary> = {}): SkillSummary {
  return SkillSummary.parse({
    name,
    title: 'Örnek skill',
    description: 'Test için örnek skill.',
    version: '1.0.0',
    author: null,
    domain: null,
    tags: [],
    supportedAgents: [],
    requiredCapabilities: [],
    allowedTools: [],
    taskTypes: [],
    license: null,
    source: 'user',
    valid: true,
    errorCount: 0,
    warningCount: 0,
    archived: false,
    revision: 1,
    workflowStepCount: 2,
    assignedAgents: [],
    updatedAt: at(0),
    ...over,
  });
}

/** `SkillDefinition`: a skill with its file text, parsed document, issues and revisions. */
export function skillDetail(
  name = 'ornek-skill',
  over: Partial<Omit<SkillDetail, 'skill'>> & { skill?: Partial<SkillSummary> } = {},
): SkillDetail {
  const { skill: skillOver, ...rest } = over;
  const skill = skillSummary(name, skillOver);
  return SkillDetail.parse({
    skill,
    markdown: skillMarkdown(name, skill.title),
    document: {
      metadata: SkillMetadata.parse(skill),
      sections: [
        {
          id: 'amac',
          kind: 'purpose',
          heading: 'Amaç',
          level: 2,
          markdown: 'Örnek amaç.\n',
          startLine: 9,
          endLine: 12,
        },
        {
          id: 'is-akisi',
          kind: 'workflow',
          heading: 'İş akışı',
          level: 2,
          markdown: '1. Girdiyi oku (zorunlu)\n2. Sonucu yaz\n',
          startLine: 13,
          endLine: 16,
        },
      ],
      workflow: [
        { index: 0, title: 'Girdiyi oku', detail: '', required: true },
        { index: 1, title: 'Sonucu yaz', detail: '', required: false },
      ],
      unknownFrontmatterKeys: [],
      links: [],
    },
    issues: [],
    files: [{ path: 'SKILL.md', size: 240, kind: 'skill' }],
    revisions: Array.from({ length: skill.revision }, (_, index) => revision(index + 1)),
    ...rest,
  });
}

/* ---------------- agents ---------------- */

export function agentDefinition(
  id = 'ornek-ajan',
  over: Partial<AgentDefinition> = {},
): AgentDefinition {
  return AgentDefinition.parse({
    id,
    name: 'Örnek ajan',
    description: 'Test için örnek ajan.',
    role: 'Örnek rol',
    expertise: ['örnek uzmanlık'],
    instructions: 'Örnek yönerge.',
    capabilities: ['test_design'],
    supportedTasks: ['test_scenario_generation'],
    allowedTools: ['skill.list', 'skill.read'],
    skills: [],
    provider: null,
    model: null,
    inputs: [],
    outputFormat: [],
    qualityCriteria: [],
    evidenceRequirements: [],
    limits: { maxTurns: 20, maxDurationMs: 600_000 },
    version: '1.0.0',
    status: 'enabled',
    ...over,
  });
}

type AgentSummaryExtras = Pick<
  AgentSummary,
  | 'source'
  | 'valid'
  | 'errorCount'
  | 'warningCount'
  | 'revision'
  | 'unavailableTools'
  | 'missingSkills'
  | 'updatedAt'
>;

export function agentSummary(id = 'ornek-ajan', over: Partial<AgentSummary> = {}): AgentSummary {
  return AgentSummary.parse({
    // The summary schema drops `instructions`.
    ...agentDefinition(id),
    source: 'user',
    valid: true,
    errorCount: 0,
    warningCount: 0,
    revision: 1,
    unavailableTools: [],
    missingSkills: [],
    updatedAt: at(0),
    ...over,
  });
}

/** An agent as `GET /api/agents/:id` answers. `definition` changes show in `agent` as well. */
export function agentDetail(
  id = 'ornek-ajan',
  over: {
    definition?: Partial<AgentDefinition>;
    agent?: Partial<AgentSummaryExtras>;
    markdown?: string;
    issues?: AgentDetail['issues'];
    revisions?: AgentDetail['revisions'];
  } = {},
): AgentDetail {
  const definition = agentDefinition(id, over.definition);
  const agent = agentSummary(id, { ...definition, ...over.agent });
  return AgentDetail.parse({
    agent,
    definition,
    markdown:
      over.markdown ??
      `---\nid: ${id}\nname: ${definition.name}\n---\n\n${definition.instructions}\n`,
    issues: over.issues ?? [],
    revisions:
      over.revisions ?? Array.from({ length: agent.revision }, (_, index) => revision(index + 1)),
  });
}

export function agentRun(id = 'run-1', over: Partial<AgentRun> = {}): AgentRun {
  return AgentRun.parse({
    id,
    agentId: 'ornek-ajan',
    agentName: 'Örnek ajan',
    agentRevision: 1,
    conversationId: null,
    messageId: null,
    parentRunId: null,
    taskType: 'general',
    input: 'Örnek görev',
    status: 'running',
    skills: [],
    tools: ['skill.list', 'skill.read'],
    providerKind: 'claude-local',
    model: null,
    output: null,
    structuredOutput: null,
    error: null,
    toolCalls: [],
    usage: null,
    startedAt: at(0),
    finishedAt: null,
    ...over,
  });
}

export function toolInfo(
  id: ToolInfo['id'] = 'skill.read',
  over: Partial<ToolInfo> = {},
): ToolInfo {
  return ToolInfo.parse({
    id,
    title: id,
    description: 'Örnek araç.',
    available: true,
    mutating: false,
    plannedPhase: null,
    ...over,
  });
}

/* ---------------- orchestration: selection, plan, drafts, questions ---------------- */

export function taskSelection(
  id = 'draft-selection',
  over: Partial<TaskSelection> = {},
): TaskSelection {
  return TaskSelection.parse({
    id,
    conversationId: null,
    task: 'Örnek görev',
    taskType: 'test_scenario_generation',
    domain: null,
    summary: 'Örnek seçim özeti.',
    agents: [
      {
        agentId: 'ornek-ajan',
        name: 'Örnek ajan',
        reason: 'Görev türü eşleşiyor.',
        signals: [{ criterion: 'task_type', value: 'test_scenario_generation' }],
        responsibility: 'Senaryoları tasarlar.',
      },
    ],
    skills: [
      {
        skill: 'ornek-skill',
        title: 'Örnek skill',
        reason: 'Görev türü eşleşiyor.',
        signals: [{ criterion: 'task_type', value: 'test_scenario_generation' }],
        agents: ['ornek-ajan'],
      },
    ],
    missingCapabilities: [],
    missingSkills: [],
    steps: [
      { title: 'Senaryoları tasarla', agentId: 'ornek-ajan', executability: 'ready', note: null },
    ],
    requiredInformation: [],
    createdAt: at(0),
    ...over,
  });
}

export function testPlan(over: Partial<TestPlan> = {}): TestPlan {
  return TestPlan.parse({
    taskUnderstanding: 'Örnek görev anlayışı.',
    requirements: [{ id: 'R1', text: 'Örnek gereksinim.', testable: true, ambiguity: null }],
    scope: { inScope: ['Örnek kapsam'], outOfScope: [] },
    assumptions: [],
    requiredInformation: [],
    selectedAgents: ['ornek-ajan'],
    selectedSkills: ['ornek-skill'],
    scenarios: [
      {
        id: 'S1',
        title: 'Örnek senaryo',
        type: 'positive',
        priority: 'high',
        covers: ['R1'],
        preconditions: [],
        steps: ['Örnek adım'],
        expectedResult: 'Örnek beklenen sonuç.',
        state: 'designed',
        stateReason: null,
      },
    ],
    preconditions: [],
    dependencies: [],
    verificationStrategy: 'Örnek doğrulama yaklaşımı.',
    evidenceRequirements: [],
    risks: [],
    ...over,
  });
}

function draft(id: string, over: Partial<WorkspaceDraft>): WorkspaceDraft {
  return WorkspaceDraft.parse({
    id,
    conversationId: 'c1',
    kind: 'skill',
    name: null,
    title: 'Örnek taslak',
    content: '',
    previousContent: null,
    baseRevision: null,
    issues: [],
    valid: true,
    status: 'draft',
    iteration: 1,
    savedRevision: null,
    updatedAt: at(0),
    ...over,
  });
}

/** A new skill being written in the conversation; `content` is the `SKILL.md` text. */
export const skillDraft = (id = 'draft-skill', over: Partial<WorkspaceDraft> = {}) =>
  draft(id, {
    kind: 'skill',
    name: 'ornek-skill',
    title: 'Örnek skill',
    content: skillMarkdown(),
    ...over,
  });

/** `content` is the `AGENT.md` text. */
export const agentDraft = (id = 'draft-agent', over: Partial<WorkspaceDraft> = {}) =>
  draft(id, {
    kind: 'agent',
    name: 'ornek-ajan',
    title: 'Örnek ajan',
    content: agentDetail().markdown,
    ...over,
  });

/** `content` is the JSON text of a `TestPlan`. */
export const planDraft = (id = 'draft-plan', over: Partial<WorkspaceDraft> = {}) =>
  draft(id, {
    kind: 'plan',
    title: 'Örnek test planı',
    content: JSON.stringify(testPlan()),
    ...over,
  });

/** `content` is the JSON text of a `TaskSelection` whose id is the draft id. */
export const selectionDraft = (id = 'draft-selection', over: Partial<WorkspaceDraft> = {}) =>
  draft(id, {
    kind: 'selection',
    title: 'Örnek seçim',
    content: JSON.stringify(taskSelection(id, { conversationId: over.conversationId ?? 'c1' })),
    ...over,
  });

export function agentQuestion(id = 'q1', over: Partial<AgentQuestion> = {}): AgentQuestion {
  return AgentQuestion.parse({
    id,
    conversationId: 'c1',
    messageId: 'm1',
    agentId: 'ornek-ajan',
    questions: [
      {
        id: 'kapsam',
        text: 'Hangi ortam test edilecek?',
        options: ['Test', 'Ön üretim'],
        multiple: false,
      },
      { id: 'not', text: 'Eklemek istediğin bir şey var mı?', options: [], multiple: false },
    ],
    status: 'open',
    answerMessageId: null,
    createdAt: at(0),
    ...over,
  });
}

export function conversationWorkspace(
  over: Partial<ConversationWorkspace> = {},
): ConversationWorkspace {
  return ConversationWorkspace.parse({ drafts: [], questions: [], runs: [], ...over });
}
