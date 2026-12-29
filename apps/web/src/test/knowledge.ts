import type {
  KnowledgeDocument,
  KnowledgeHealth,
  KnowledgeSource,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';

/** Contract-shaped fixtures of the FAZ 7.3 knowledge screen (`packages/contracts` knowledge). */

export const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
export const RUN_ID = '22222222-2222-4222-8222-222222222222';
const AT = '2026-12-20T08:00:00.000Z';
export const HASH = '9f2c'.padEnd(64, '0');

export function knowledgeSource(over: Partial<KnowledgeSource> = {}): KnowledgeSource {
  return {
    id: SOURCE_ID,
    kind: 'markdown',
    name: 'Favoriler bilgi bankası',
    location: { type: 'directory', path: '/srv/kb/favoriler' },
    collection: 'favoriler',
    scope: 'kb-favoriler',
    area: 'business_rules',
    contentPolicy: 'external_model_allowed',
    bank: 'jqs-kb-favoriler',
    enabled: true,
    options: {
      include: [],
      exclude: [],
      maxFileBytes: 96_000,
      maskSecrets: false,
      maskPersonalData: false,
      codeDocs: 'auto',
      codeInclude: [],
      codeDetail: false,
      stripCodeBlocks: false,
      cards: false,
    },
    state: 'active',
    status: 'ready',
    documentCount: 12,
    lastSyncAt: AT,
    lastRun: null,
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

export function knowledgeList(
  items: KnowledgeSource[] = [knowledgeSource()],
  over: Partial<KnowledgeSourceListResponse> = {},
): KnowledgeSourceListResponse {
  return {
    items,
    // As the server has them since the dump and Git adapters: every kind has one.
    adapters: [
      { kind: 'jira', available: true, locations: ['dump'] },
      { kind: 'confluence', available: true, locations: ['dump'] },
      { kind: 'markdown', available: true, locations: ['directory'] },
      { kind: 'git', available: true, locations: ['directory'] },
    ],
    roots: ['/srv/kb'],
    dumpRoots: ['/srv/inbox'],
    // The server's default: no git root, so every git source would be refused (K-200).
    gitRoots: [],
    bankPrefix: 'jqs',
    ...over,
  };
}

/** A Jira dump source (`jira.jsonl` under an allowed dump root). */
export const JIRA_SOURCE_ID = '33333333-3333-4333-8333-333333333333';
export function jiraDumpSource(over: Partial<KnowledgeSource> = {}): KnowledgeSource {
  return knowledgeSource({
    id: JIRA_SOURCE_ID,
    kind: 'jira',
    name: 'FAV dökümü',
    location: { type: 'dump', path: '/srv/inbox/7.3' },
    collection: null,
    scope: 'jira-fav',
    area: 'company_general',
    bank: 'jqs-jira-fav',
    ...over,
  });
}

/** A Git source: always `local_only`, in its `-local` bank (K-200). */
export const GIT_SOURCE_ID = '44444444-4444-4444-8444-444444444444';
export function gitSource(over: Partial<KnowledgeSource> = {}): KnowledgeSource {
  const base = knowledgeSource();
  return knowledgeSource({
    id: GIT_SOURCE_ID,
    kind: 'git',
    name: 'favorites-service',
    location: { type: 'directory', path: '/srv/repos/favorites-service' },
    collection: 'favorites-service',
    scope: 'code-fav',
    area: 'architecture',
    contentPolicy: 'local_only',
    bank: 'jqs-code-fav-local',
    options: { ...base.options, codeDocs: 'auto' },
    ...over,
  });
}

export function knowledgeHealth(over: Partial<KnowledgeHealth> = {}): KnowledgeHealth {
  return {
    enabled: true,
    status: 'ok',
    reachable: true,
    version: '1.3.3',
    profile: {
      active: 'local',
      declared: 'local',
      observed: 'local',
      verified: true,
      mismatch: false,
      checkedAt: AT,
    },
    codePolicy: null,
    error: null,
    checkedAt: AT,
    ...over,
  };
}

export const noSkips = {
  restricted: 0,
  secret: 0,
  excluded: 0,
  user_excluded: 0,
  binary: 0,
  too_large: 0,
  invalid: 0,
  duplicate: 0,
};

export function knowledgePlan(over: Partial<KnowledgeSyncPlan> = {}): KnowledgeSyncPlan {
  return {
    sourceId: SOURCE_ID,
    kind: 'markdown',
    bank: 'jqs-kb-favoriler',
    accessScope: 'kb-favoriler',
    contentPolicy: 'external_model_allowed',
    counts: {
      new: 12,
      changed: 3,
      unchanged: 240,
      deleted: 1,
      skipped: { ...noSkips, secret: 1, binary: 2 },
      deferred: 4,
      deleteHeld: 0,
      filteredOut: 0,
    },
    totals: { changes: 16, documents: 263, skipped: 3 },
    maxDocs: 50,
    estimate: {
      profile: 'subscription',
      documents: 15,
      chunks: 15,
      subscriptionCalls: 26,
      subscriptionDailyCap: 300,
      localMinutes: null,
      wallMinutes: 1,
      basis: 'PERFORMANCE.md §3, 2026-12-19, Sonnet',
    },
    cost: { kind: 'subscription', calls: 26 },
    blockedBy: null,
    contentInspected: true,
    found: { secrets: 2, personal: 5 },
    codeBlocksStripped: 0,
    maskApplied: { secrets: false, personal: false },
    items: [],
    itemsTruncated: false,
    files: [],
    excluded: [],
    roots: ['/srv/kb'],
    createdAt: AT,
    ...over,
  };
}

export function knowledgeRun(over: Partial<KnowledgeSyncRun> = {}): KnowledgeSyncRun {
  return {
    id: RUN_ID,
    sourceId: SOURCE_ID,
    mode: 'sync',
    status: 'running',
    counts: {
      new: 12,
      changed: 3,
      unchanged: 240,
      deleted: 1,
      skipped: noSkips,
      deferred: 0,
      deleteHeld: 0,
      filteredOut: 0,
    },
    progress: {
      total: 16,
      done: 5,
      retained: 4,
      unchangedAfterFetch: 0,
      deleted: 1,
      skipped: 0,
      failed: 0,
      retries: 0,
      found: { secrets: 0, personal: 0 },
    },
    checkpoint: 'markdown/favoriler/kurallar.md',
    errors: [],
    errorsTruncated: false,
    failure: null,
    maxDocs: 50,
    resumable: false,
    attempt: 1,
    profile: 'local',
    startedAt: AT,
    updatedAt: AT,
    finishedAt: null,
    ...over,
  };
}

export function knowledgeDocument(over: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  return {
    documentId: 'markdown/favoriler/kurallar.md',
    sourceId: SOURCE_ID,
    sourceType: 'markdown',
    status: 'synced',
    title: 'Favori kuralları',
    sourceUrl: null,
    project: null,
    domain: null,
    version: '7',
    commit: null,
    updatedAt: AT,
    contentHash: HASH,
    bank: 'jqs-kb-favoriler',
    area: 'business_rules',
    accessScope: 'kb-favoriler',
    skipReason: null,
    errorCode: null,
    found: { secrets: 1, personal: 2 },
    maskApplied: { secrets: false, personal: false },
    lastSyncedAt: AT,
    ...over,
  };
}
