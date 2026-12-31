import {
  DEFAULT_KNOWLEDGE_SETTINGS,
  type KnowledgeBankListResponse,
  type KnowledgeBankStatesResponse,
  type KnowledgeCitedDocument,
  type KnowledgeExploreResponse,
  type KnowledgeGatewayDocument,
  type KnowledgeGatewayStatus,
  type KnowledgePermittedBank,
  type KnowledgeRecallResponse,
  type KnowledgeReflectResponse,
  type KnowledgeSettings,
  type KnowledgeSkillSetting,
} from '@studio/contracts';
import { GIT_SOURCE_ID, SOURCE_ID } from './knowledge';

/** Contract-shaped fixtures of the FAZ 7.4 gateway (`packages/contracts` knowledge-gateway). */

const AT = '2026-12-20T08:00:00.000Z';
export const QUERY_ID = '55555555-5555-4555-8555-555555555555';
export const DOC_ID = 'markdown/favoriler/kurallar.md';
export const GIT_DOC_ID = 'git/favorites-service/company-knowledge/services/fav/business-rules.md';

export function knowledgeSettings(over: Partial<KnowledgeSettings> = {}): KnowledgeSettings {
  return { ...DEFAULT_KNOWLEDGE_SETTINGS, ...over };
}

export function permittedBank(over: Partial<KnowledgePermittedBank> = {}): KnowledgePermittedBank {
  return {
    bank: 'jqs-kb-favoriler',
    origin: 'source',
    contentPolicy: 'external_model_allowed',
    sourceIds: [SOURCE_ID],
    kinds: ['markdown'],
    active: true,
    agentAccess: 'allowed',
    documentCount: 12,
    ...over,
  };
}

export const gitBank = (over: Partial<KnowledgePermittedBank> = {}) =>
  permittedBank({
    bank: 'jqs-code-fav-local',
    contentPolicy: 'local_only',
    sourceIds: [GIT_SOURCE_ID],
    kinds: ['git'],
    agentAccess: 'code_derived_only',
    documentCount: 11,
    ...over,
  });

export function bankList(
  items: KnowledgePermittedBank[] = [permittedBank(), gitBank()],
  over: Partial<KnowledgeBankListResponse> = {},
): KnowledgeBankListResponse {
  return { privacyMode: 'company_and_code_derived', items, attachedPatterns: [], ...over };
}

/** The keyed check and the attached banks' real counts (none attached unless given). */
export function bankStates(
  over: Partial<KnowledgeBankStatesResponse> = {},
): KnowledgeBankStatesResponse {
  const items = over.items ?? [];
  return {
    key: 'accepted',
    items,
    documents: items.reduce((sum, item) => sum + (item.documents ?? 0), 0),
    checkedAt: AT,
    ...over,
  };
}

/** A bank attached by configuration (`STUDIO_KNOWLEDGE_ATTACHED_BANKS`): no source of this Studio. */
export const attachedBank = (bank: string, over: Partial<KnowledgePermittedBank> = {}) =>
  permittedBank({
    bank,
    origin: 'attached',
    sourceIds: [],
    kinds: [],
    documentCount: null,
    ...over,
  });

export function gatewayStatus(over: Partial<KnowledgeGatewayStatus> = {}): KnowledgeGatewayStatus {
  return {
    enabled: true,
    available: true,
    health: 'ok',
    version: '1.3.3',
    profile: 'local',
    profileVerifiedLocal: true,
    codePolicy: null,
    banks: [permittedBank(), gitBank()],
    sync: {
      sources: 2,
      enabledSources: 2,
      documents: 23,
      activeRuns: 0,
      failedSources: 1,
      lastSyncAt: AT,
    },
    defaults: knowledgeSettings(),
    limits: {
      recallTimeoutMs: 10_000,
      reflectTimeoutMs: 60_000,
      queryBudget: 8,
      cacheTtlMs: 300_000,
    },
    error: null,
    checkedAt: AT,
    ...over,
  };
}

export function citedDocument(over: Partial<KnowledgeCitedDocument> = {}): KnowledgeCitedDocument {
  return {
    label: 'K1',
    documentId: DOC_ID,
    bank: 'jqs-kb-favoriler',
    sourceId: SOURCE_ID,
    sourceType: 'markdown',
    docKind: 'document',
    title: 'Favori kuralları',
    sourceUrl: 'https://kb.example.test/favoriler/kurallar',
    version: '3',
    updatedAt: AT,
    area: 'business_rules',
    project: null,
    domain: 'favorites',
    contentPolicy: 'external_model_allowed',
    verification: 'source',
    codeDerived: false,
    known: true,
    section: 'Sınırlar',
    ...over,
  };
}

export function recallResponse(
  over: Partial<KnowledgeRecallResponse> = {},
): KnowledgeRecallResponse {
  return {
    queryId: QUERY_ID,
    status: 'ok',
    facts: [
      {
        id: 'f-1',
        text: 'Bir kullanıcı en çok 500 ilanı favoriye ekleyebilir.',
        type: 'world',
        verification: 'source',
        refs: ['K1'],
        score: 0.9,
      },
      {
        id: 'f-2',
        text: 'Favori listesi koddan okunduğu kadarıyla sayfalanır.',
        type: 'observation',
        verification: 'unverified',
        refs: ['K2'],
        score: 0.5,
      },
      {
        id: 'f-3',
        text: 'Kaynaksız bir gözlem.',
        type: 'observation',
        verification: 'derived',
        refs: [],
        score: null,
      },
    ],
    documents: [
      citedDocument(),
      citedDocument({
        label: 'K2',
        documentId: GIT_DOC_ID,
        bank: 'jqs-code-fav-local',
        sourceId: GIT_SOURCE_ID,
        sourceType: 'git',
        docKind: 'code_generated',
        title: null,
        sourceUrl: null,
        version: null,
        updatedAt: null,
        contentPolicy: 'local_only',
        verification: 'unverified',
        codeDerived: true,
        known: false,
        section: null,
      }),
    ],
    banks: [
      { bank: 'jqs-kb-favoriler', status: 'ok', code: null, durationMs: 900, hits: 4 },
      { bank: 'jqs-code-fav-local', status: 'ok', code: null, durationMs: 1100, hits: 7 },
    ],
    filtered: { code_density: 2, source_disabled: 0 },
    cached: false,
    durationMs: 1200,
    applied: {
      user: 'local',
      audience: 'user',
      agentId: null,
      projects: [],
      areas: [],
      sourceIds: [],
      banks: ['jqs-kb-favoriler', 'jqs-code-fav-local'],
      privacyMode: 'company_and_code_derived',
    },
    budgetLeft: null,
    ...over,
  };
}

export function exploreResponse(
  recall: KnowledgeRecallResponse = recallResponse(),
  synthesis: KnowledgeReflectResponse | null = null,
): KnowledgeExploreResponse {
  return { recall, synthesis };
}

export function reflectResponse(
  over: Partial<KnowledgeReflectResponse> = {},
): KnowledgeReflectResponse {
  return {
    status: 'ok',
    text: 'Favori sınırı 500 ilandır; aşılınca uyarı gösterilir.',
    verification: 'derived',
    documents: [citedDocument()],
    profile: 'local',
    code: null,
    durationMs: 8000,
    ...over,
  };
}

export function gatewayDocument(
  over: Partial<KnowledgeGatewayDocument> = {},
): KnowledgeGatewayDocument {
  const { label: _label, section: _section, ...info } = citedDocument();
  return { document: info, text: 'parola: hunter2\n# Favori kuralları', truncated: false, ...over };
}

export function skillSetting(over: Partial<KnowledgeSkillSetting> = {}): KnowledgeSkillSetting {
  return { skill: 'favori-testi', privacyMode: null, updatedAt: AT, ...over };
}
