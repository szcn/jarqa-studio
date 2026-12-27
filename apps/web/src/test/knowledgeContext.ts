import {
  ConversationKnowledge,
  KnowledgeActivity,
  KnowledgeDocumentInfo,
  KnowledgeDocumentTrace,
  KnowledgeScenarioTrace,
  KnowledgeUsedSource,
  type KnowledgePlanSource,
} from '@studio/contracts';
import { SOURCE_ID } from './knowledge';

/** Test helpers only: contract-shaped FAZ 7.4 knowledge context (parsed, so always valid). */

export const CONV = 'conv-1';
export const DRAFT = 'draft-1';
export const AGENT_RUN = 'agent-run-1';
export const BANK = 'jqs-kb-favoriler';
export const DOC_ID = 'markdown/favoriler/kurallar.md';
export const DOC_URL = 'https://kb.example.test/favoriler/kurallar';
const AT = '2026-12-20T08:00:00.000Z';

export function documentInfo(over: Partial<KnowledgeDocumentInfo> = {}): KnowledgeDocumentInfo {
  return KnowledgeDocumentInfo.parse({
    documentId: DOC_ID,
    bank: BANK,
    sourceId: SOURCE_ID,
    sourceType: 'markdown',
    docKind: 'document',
    title: 'Favori kuralları',
    sourceUrl: DOC_URL,
    version: 'v3',
    updatedAt: '2026-12-18T09:30:00.000Z',
    area: 'business_rules',
    project: null,
    domain: 'favorites',
    contentPolicy: 'external_model_allowed',
    verification: 'source',
    codeDerived: false,
    known: true,
    ...over,
  });
}

export function usedSource(over: Partial<KnowledgeUsedSource> = {}): KnowledgeUsedSource {
  return KnowledgeUsedSource.parse({
    label: 'K1',
    document: documentInfo(),
    uses: 2,
    via: ['context'],
    agents: ['requirement-analyst'],
    agentRunIds: [AGENT_RUN],
    firstUsedAt: AT,
    lastUsedAt: AT,
    ...over,
  });
}

export function activity(over: Partial<KnowledgeActivity> = {}): KnowledgeActivity {
  return KnowledgeActivity.parse({
    id: 'act-1',
    conversationId: CONV,
    agentRunId: AGENT_RUN,
    agentId: 'requirement-analyst',
    queryId: 'q-1',
    stage: 'jira_records',
    status: 'started',
    code: null,
    privacy: null,
    counts: null,
    at: AT,
    ...over,
  });
}

export function conversationKnowledge(
  over: Partial<ConversationKnowledge> = {},
): ConversationKnowledge {
  return ConversationKnowledge.parse({
    conversationId: CONV,
    settings: {
      enabled: true,
      privacyMode: 'company_and_code_derived',
      areas: [],
      domains: [],
      sourceIds: [],
      banks: [],
    },
    inherited: true,
    overrides: {},
    privacy: {
      mode: 'company_and_code_derived',
      source: 'default',
      skills: [],
      codeDerivedActive: true,
    },
    localDocumentIds: [],
    usedSources: [usedSource()],
    activity: [],
    ...over,
  });
}

export function planSource(over: Partial<KnowledgePlanSource> = {}): KnowledgePlanSource {
  return {
    label: 'K1',
    documentId: DOC_ID,
    bank: BANK,
    title: 'Favori kuralları',
    sourceType: 'markdown',
    docKind: 'document',
    verification: 'source',
    codeDerived: false,
    ...over,
  };
}

export function documentTrace(over: Partial<KnowledgeDocumentTrace> = {}): KnowledgeDocumentTrace {
  return KnowledgeDocumentTrace.parse({
    documentId: DOC_ID,
    document: documentInfo(),
    scenarios: [
      {
        conversationId: CONV,
        draftId: DRAFT,
        iteration: 2,
        scenarioId: 'S1',
        scenarioTitle: 'Favoriye ekleme',
        label: 'K1',
        basis: 'source',
        linkedAt: AT,
      },
    ],
    agentRuns: [
      {
        agentRunId: AGENT_RUN,
        agentId: 'requirement-analyst',
        conversationId: CONV,
        via: 'context',
        at: AT,
      },
    ],
    testRuns: [{ testRunId: 'run-9', agentRunId: AGENT_RUN, startedAt: AT }],
    ...over,
  });
}

export function scenarioTrace(over: Partial<KnowledgeScenarioTrace> = {}): KnowledgeScenarioTrace {
  return KnowledgeScenarioTrace.parse({
    draftId: DRAFT,
    iteration: 2,
    scenarioId: 'S1',
    basis: 'source',
    documents: [planSource()],
    ...over,
  });
}
