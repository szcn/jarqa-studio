/**
 * Knowledge service: sources, preview, sync runs, documents and health behind
 * `/api/knowledge/*` (FAZ 7.3, `docs/KNOWLEDGE.md`).
 */
import { randomUUID } from 'node:crypto';
import {
  KNOWLEDGE_LOCATIONS,
  KnowledgeSourceKind,
  KnowledgeSourceOptions,
} from '@studio/contracts';
import type {
  CreateKnowledgeSourceRequest,
  KnowledgeBlockedReason,
  KnowledgeDocumentContent,
  KnowledgeDocumentListResponse,
  KnowledgeDocumentRef,
  KnowledgeErrorCode,
  KnowledgeHealth,
  KnowledgePreviewRequest,
  KnowledgeProfileStatus,
  KnowledgeCodePolicy,
  KnowledgeSource,
  KnowledgeSourceListResponse,
  KnowledgeSourceStatus,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
  KnowledgeDocumentStatus,
  StartKnowledgeSyncRequest,
  UpdateKnowledgeSourceRequest,
} from '@studio/contracts';
import { AppError, ConflictError, NotFoundError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import { SourceError } from './adapter.ts';
import type { AdapterRegistry, SourceAdapter } from './adapter.ts';
import type { SyncEngine } from './engine.ts';
import { DEFAULT_CHUNK_CHARS, estimateCost, shortCost } from './estimate.ts';
import { switchesOf } from './mask.ts';
import { existingRoots } from './files.ts';
import { KnowledgeServiceError } from './hindsight.ts';
import type { HindsightClient } from './hindsight.ts';
import { bankOf } from './metadata.ts';
import { emptyCounts, planSync, skippedTotal } from './planner.ts';
import type { PlanResult } from './planner.ts';
import type { ProfileWatch } from './profile.ts';
import { docView, emptyProgress } from './store.ts';
import type { KnowledgeStore, RunRow, SourceRow } from './store.ts';

export const DECLARED_PROFILE_KEY = 'declared_llm_profile';
const DOCUMENT_TEXT_MAX = 100_000;

export interface KnowledgeServiceOptions {
  store: KnowledgeStore;
  client: HindsightClient;
  adapters: AdapterRegistry;
  engine: SyncEngine;
  profile: ProfileWatch;
  bus: EventBus;
  logger: Logger;
  bankPrefix: string;
  roots: readonly string[];
  /** Authorised roots of dump sources (`STUDIO_KNOWLEDGE_DUMP_ROOTS`). */
  dumpRoots?: readonly string[];
  /** `STUDIO_KNOWLEDGE_GIT_ROOTS`: where a `git` source may lie (K-200). */
  gitRoots: readonly string[];
  maxDocsPerRun: number;
  /** Hindsight `retain_chunk_size` for the estimate (K-206); default 12 000. */
  chunkChars?: number;
  /** Health check time limit (`config.knowledge.timeoutMs`). */
  healthTimeoutMs: number;
  /** K-317: shown with the health (who writes code documents, may code go to Claude). */
  codePolicy?: KnowledgeCodePolicy;
  /** Can this installation read the profile at all (false: pod, or the probe is off)? */
  profileReadable?: boolean;
}

const now = (): string => new Date().toISOString();

/** The owner's declared Hindsight profile (K-183); null until set. */
export function declaredProfile(store: KnowledgeStore): 'local' | 'subscription' | null {
  const value = store.setting(DECLARED_PROFILE_KEY);
  return value === 'local' || value === 'subscription' ? value : null;
}

function sourceUnavailable(code: KnowledgeErrorCode): AppError {
  return code === 'source_forbidden'
    ? new AppError('knowledge_location_forbidden', 403, 'Kaynak konumu izinli köklerin dışında.')
    : new AppError(
        'knowledge_source_unavailable',
        502,
        'Kaynak okunamadı; hiçbir belge silinmiş sayılmadı.',
      );
}

function serviceUnavailable(): AppError {
  return new AppError('knowledge_unavailable', 502, 'Bilgi servisine ulaşılamadı.');
}

export class KnowledgeService {
  readonly #o: KnowledgeServiceOptions;

  constructor(options: KnowledgeServiceOptions) {
    this.#o = options;
  }

  get store(): KnowledgeStore {
    return this.#o.store;
  }

  /* ------------------------------------------------------------ views */

  #bank(row: Pick<SourceRow, 'scope' | 'contentPolicy'>): string {
    return bankOf(this.#o.bankPrefix, row);
  }

  #status(
    row: SourceRow,
    latest: RunRow | undefined,
    lastSyncAt: string | null,
  ): KnowledgeSourceStatus {
    if (row.state === 'deleting' || !row.enabled) return 'access_revoked';
    if (latest && (latest.status === 'running' || latest.status === 'cancelling')) return 'syncing';
    if (latest && (latest.status === 'failed' || latest.status === 'interrupted')) return 'error';
    if (lastSyncAt === null) return 'never_synced';
    return 'ready';
  }

  sourceView(row: SourceRow): KnowledgeSource {
    const latest = this.#o.store.latestRun(row.id);
    const lastSyncAt = this.#o.store.lastCompleted(row.id);
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      location: row.location,
      collection: row.collection,
      scope: row.scope,
      area: row.area,
      contentPolicy: row.contentPolicy,
      bank: this.#bank(row),
      enabled: row.enabled,
      options: row.options,
      state: row.state,
      status: this.#status(row, latest, lastSyncAt),
      documentCount: this.#o.store.countInBank(row.id),
      lastSyncAt,
      lastRun: latest
        ? { runId: latest.id, status: latest.status, finishedAt: latest.finishedAt }
        : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  runView(row: RunRow): KnowledgeSyncRun {
    const latest = this.#o.store.latestRun(row.sourceId);
    const unfinished =
      row.status === 'cancelled' || row.status === 'interrupted' || row.status === 'failed';
    const source = this.#o.store.source(row.sourceId);
    return {
      ...row,
      resumable:
        unfinished &&
        latest?.id === row.id &&
        source !== undefined &&
        // A switched-off source is not ingested, not even by resuming (a purge still resumes).
        (row.mode === 'purge' || source.enabled) &&
        this.#o.engine.activeRun === null &&
        this.#o.store.countPending(row.id) + row.progress.failed > 0,
    };
  }

  #source(id: string): SourceRow {
    const row = this.#o.store.source(id);
    if (!row) throw new NotFoundError('Bilgi kaynağı yok.');
    return row;
  }

  #adapter(kind: SourceRow['kind']): SourceAdapter {
    const adapter = this.#o.adapters.get(kind);
    if (!adapter)
      throw new AppError(
        'knowledge_adapter_missing',
        409,
        'Bu kaynak türünün bağdaştırıcısı henüz yok.',
      );
    return adapter;
  }

  async listSources(): Promise<KnowledgeSourceListResponse> {
    return {
      items: this.#o.store.sources().map((row) => this.sourceView(row)),
      adapters: KnowledgeSourceKind.options.map((kind) => {
        const adapter = this.#o.adapters.get(kind);
        // Only what the adapter really reads (Jira: `dump`; `jira_connection` has no adapter).
        return {
          kind,
          available: adapter !== undefined,
          locations: adapter ? [...adapter.locations] : KNOWLEDGE_LOCATIONS[kind],
        };
      }),
      roots: await existingRoots(this.#o.roots),
      dumpRoots: await existingRoots(this.#o.dumpRoots ?? []),
      gitRoots: await existingRoots(this.#o.gitRoots),
      bankPrefix: this.#o.bankPrefix,
    };
  }

  getSource(id: string): KnowledgeSource {
    return this.sourceView(this.#source(id));
  }

  /* ---------------------------------------------------------- sources */

  /** Kind ↔ location, git ↔ local_only, collection rules. */
  #checkShape(row: SourceRow): void {
    if (!KNOWLEDGE_LOCATIONS[row.kind].includes(row.location.type))
      throw new AppError(
        'knowledge_location_forbidden',
        400,
        'Bu kaynak türü bu konum türüyle çalışmaz.',
      );
    // K-183: a git source is always `local_only` (its own `-local` bank, no observations). Under
    // K-317 `local_only` no longer means "local model only" (see `ProfileWatch.permits`).
    if (row.kind === 'git' && row.contentPolicy !== 'local_only')
      throw new AppError(
        'knowledge_profile_refused',
        400,
        'Kod deposundan türetilen bilgi yalnız local_only olabilir.',
      );
    // K-205: the filter selects records of a dump.
    if (row.options.filter !== undefined && row.location.type !== 'dump')
      throw new AppError('validation_failed', 400, 'Süzgeç yalnız döküm kaynağında kullanılır.');
    const needsCollection = row.kind === 'markdown' || row.kind === 'git';
    if (needsCollection && row.collection === null)
      throw new AppError('validation_failed', 400, 'Markdown ve Git kaynağı koleksiyon adı ister.');
  }

  async #validateLocation(adapter: SourceAdapter, row: SourceRow): Promise<void> {
    // A location type the contract allows but this adapter does not read: a clear 400, not a 502.
    if (!adapter.locations.includes(row.location.type))
      throw new AppError(
        'knowledge_location_unsupported',
        400,
        'Bu konum türü bu kaynak türü için henüz desteklenmiyor.',
      );
    try {
      await adapter.validate(row);
    } catch (err) {
      if (err instanceof SourceError) throw sourceUnavailable(err.code);
      throw err;
    }
  }

  async createSource(body: CreateKnowledgeSourceRequest): Promise<KnowledgeSource> {
    const at = now();
    const needsCollection = body.kind === 'markdown' || body.kind === 'git';
    const row: SourceRow = {
      id: randomUUID(),
      kind: body.kind,
      name: body.name,
      location: body.location,
      collection: needsCollection ? (body.collection ?? null) : null,
      scope: body.scope,
      area: body.area,
      contentPolicy: body.contentPolicy,
      enabled: body.enabled,
      options: KnowledgeSourceOptions.parse(body.options ?? {}),
      state: 'active',
      createdAt: at,
      updatedAt: at,
    };
    this.#checkShape(row);
    const adapter = this.#adapter(row.kind);
    if (row.collection !== null && this.#o.store.collectionTaken(row.kind, row.collection))
      throw new ConflictError('Bu koleksiyon adı başka bir kaynakta.');
    await this.#validateLocation(adapter, row);
    this.#o.store.insertSource(row);
    this.#o.bus.publish({
      type: 'knowledge.source.changed',
      payload: { sourceId: row.id, deleted: false },
    });
    return this.sourceView(row);
  }

  #assertIdle(sourceId: string): void {
    if (this.#o.engine.activeRun?.sourceId === sourceId)
      throw new AppError('knowledge_run_active', 409, 'Bu kaynağın eşitlemesi sürüyor.');
  }

  async updateSource(id: string, body: UpdateKnowledgeSourceRequest): Promise<KnowledgeSource> {
    const current = this.#source(id);
    if (current.state === 'deleting') throw new ConflictError('Kaynak siliniyor.');
    this.#assertIdle(id);
    const next: SourceRow = {
      ...current,
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.location !== undefined ? { location: body.location } : {}),
      ...(body.scope !== undefined ? { scope: body.scope } : {}),
      ...(body.area !== undefined ? { area: body.area } : {}),
      ...(body.contentPolicy !== undefined ? { contentPolicy: body.contentPolicy } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.options !== undefined ? { options: body.options } : {}),
      updatedAt: now(),
    };
    this.#checkShape(next);
    if (body.location !== undefined) await this.#validateLocation(this.#adapter(next.kind), next);
    this.#o.store.updateSource(next);
    this.#o.bus.publish({
      type: 'knowledge.source.changed',
      payload: { sourceId: id, deleted: false },
    });
    return this.sourceView(next);
  }

  /**
   * K-186: removing a source is a revocation. Its documents leave every bank through a `purge`
   * run; the source row goes when that run completes (a failed purge is resumed, the source
   * stays `deleting` and cannot be synced meanwhile).
   */
  deleteSource(id: string): KnowledgeSyncRun {
    const source = this.#source(id);
    this.#assertBusy();
    const updated: SourceRow = { ...source, state: 'deleting', updatedAt: now() };
    this.#o.store.updateSource(updated);
    const docs = this.#o.store.docs(id).filter((row) => row.bank !== null);
    const counts = { ...emptyCounts(), deleted: docs.length };
    const run = this.#newRun(
      updated,
      'purge',
      counts,
      docs.length,
      Math.max(1, this.#o.maxDocsPerRun),
    );
    this.#o.store.insertRun(
      run,
      docs.map((row, index) => ({
        seq: index + 1,
        documentId: row.documentId,
        action: 'delete' as const,
        entry: null,
        status: 'pending' as const,
        attempts: 0,
        errorCode: null,
      })),
    );
    this.#o.bus.publish({
      type: 'knowledge.source.changed',
      payload: { sourceId: id, deleted: false },
    });
    this.#o.engine.launch(run.id);
    return this.runView(this.#o.store.run(run.id)!);
  }

  /* ------------------------------------------------------ plan and run */

  #assertBusy(): void {
    if (this.#o.engine.activeRun !== null)
      throw new AppError('knowledge_run_active', 409, 'Bir eşitleme koşusu sürüyor.');
  }

  async #plan(
    source: SourceRow,
    options: { maxDocs: number; allowMassDelete: boolean; inspect: boolean },
  ): Promise<PlanResult> {
    const adapter = this.#adapter(source.kind);
    try {
      return await planSync({
        source,
        bank: this.#bank(source),
        adapter,
        store: this.#o.store,
        maxDocs: options.maxDocs,
        allowMassDelete: options.allowMassDelete,
        inspect: options.inspect,
        chunkChars: this.#o.chunkChars ?? DEFAULT_CHUNK_CHARS,
        signal: AbortSignal.timeout(5 * 60_000),
      });
    } catch (err) {
      if (err instanceof SourceError) throw sourceUnavailable(err.code);
      throw err;
    }
  }

  async #blockedBy(
    source: SourceRow,
    profile: KnowledgeProfileStatus,
  ): Promise<KnowledgeBlockedReason | null> {
    if (source.state === 'deleting') return 'source_deleting';
    if (!source.enabled) return 'source_disabled';
    if (this.#o.engine.activeRun !== null) return 'run_active';
    if (!this.#o.profile.permits(source.contentPolicy, profile)) return 'profile_not_local';
    return null;
  }

  async preview(id: string, body: KnowledgePreviewRequest): Promise<KnowledgeSyncPlan> {
    const source = this.#source(id);
    const maxDocs = body.maxDocs ?? this.#o.maxDocsPerRun;
    const plan = await this.#plan(source, { maxDocs, allowMassDelete: false, inspect: true });
    const profile = await this.#o.profile.status();
    const estimate = estimateCost(
      profile.active,
      plan.retains,
      plan.chunks,
      this.#o.chunkChars ?? DEFAULT_CHUNK_CHARS,
    );
    return {
      sourceId: source.id,
      kind: source.kind,
      bank: this.#bank(source),
      accessScope: source.scope,
      contentPolicy: source.contentPolicy,
      counts: plan.counts,
      totals: {
        changes: plan.counts.new + plan.counts.changed + plan.counts.deleted,
        documents: plan.documents,
        skipped: skippedTotal(plan.counts.skipped),
      },
      maxDocs,
      estimate,
      cost: shortCost(estimate),
      blockedBy: await this.#blockedBy(source, profile),
      contentInspected: plan.contentInspected,
      found: plan.found,
      codeBlocksStripped: plan.codeBlocksStripped,
      maskApplied: switchesOf(source.options),
      items: plan.items,
      itemsTruncated: plan.itemsTruncated,
      files: plan.files,
      excluded: plan.excluded,
      roots: await existingRoots(source.kind === 'git' ? this.#o.gitRoots : this.#o.roots),
      createdAt: now(),
    };
  }

  #newRun(
    source: SourceRow,
    mode: 'sync' | 'purge',
    counts: RunRow['counts'],
    total: number,
    maxDocs: number,
    profile: RunRow['profile'] = 'unknown',
  ): RunRow {
    const at = now();
    return {
      id: randomUUID(),
      sourceId: source.id,
      mode,
      status: 'running',
      counts,
      progress: emptyProgress(total),
      checkpoint: null,
      errors: [],
      errorsTruncated: false,
      failure: null,
      maxDocs,
      attempt: 1,
      profile,
      startedAt: at,
      updatedAt: at,
      finishedAt: null,
    };
  }

  async startSync(id: string, body: StartKnowledgeSyncRequest): Promise<KnowledgeSyncRun> {
    const source = this.#source(id);
    if (source.state === 'deleting') throw new ConflictError('Kaynak siliniyor.');
    if (!source.enabled) throw new ConflictError('Kaynak kapalı.');
    this.#assertBusy();
    const profile = await this.#o.profile.fresh();
    if (!this.#o.profile.permits(source.contentPolicy, profile))
      throw new AppError(
        'knowledge_profile_refused',
        409,
        'Bu kaynak yalnız yerel modelle işlenebilir; Hindsight profili doğrulanmış local değil.',
      );
    const maxDocs = body.maxDocs ?? this.#o.maxDocsPerRun;
    let plan: PlanResult;
    try {
      plan = await this.#plan(source, {
        maxDocs,
        allowMassDelete: body.allowMassDelete,
        inspect: false,
      });
    } catch (err) {
      // The history shows the failed attempt (no item, nothing deleted).
      if (err instanceof AppError && err.code !== 'knowledge_adapter_missing') {
        const failed = this.#newRun(source, 'sync', emptyCounts(), 0, maxDocs, profile.active);
        this.#o.store.insertRun(
          {
            ...failed,
            status: 'failed',
            failure:
              err.code === 'knowledge_location_forbidden'
                ? 'source_forbidden'
                : 'source_unreachable',
            errors: [
              {
                code:
                  err.code === 'knowledge_location_forbidden'
                    ? 'source_forbidden'
                    : 'source_unreachable',
                documentId: null,
                at: now(),
              },
            ],
            finishedAt: now(),
          },
          [],
        );
      }
      throw err;
    }
    this.#assertBusy();
    const run = this.#newRun(
      source,
      'sync',
      plan.counts,
      plan.work.length,
      maxDocs,
      profile.active,
    );
    this.#o.store.insertRun(run, plan.work);
    this.#o.engine.launch(run.id);
    return this.runView(this.#o.store.run(run.id)!);
  }

  getRun(id: string): KnowledgeSyncRun {
    const row = this.#o.store.run(id);
    if (!row) throw new NotFoundError('Eşitleme koşusu yok.');
    return this.runView(row);
  }

  listRuns(query: { sourceId?: string | undefined; limit: number }): KnowledgeSyncRun[] {
    return this.#o.store.runs(query).map((row) => this.runView(row));
  }

  cancelRun(id: string): KnowledgeSyncRun {
    const row = this.getRun(id);
    if (row.status !== 'running' && row.status !== 'cancelling')
      throw new ConflictError('Koşu sürmüyor.');
    this.#o.engine.cancel(id);
    return this.getRun(id);
  }

  async resumeRun(id: string): Promise<KnowledgeSyncRun> {
    const view = this.getRun(id);
    if (!view.resumable) throw new ConflictError('Bu koşu sürdürülemez.');
    const source = this.#source(view.sourceId);
    const profile = await this.#o.profile.fresh();
    if (view.mode === 'sync' && !this.#o.profile.permits(source.contentPolicy, profile))
      throw new AppError(
        'knowledge_profile_refused',
        409,
        'Bu kaynak yalnız yerel modelle işlenebilir; Hindsight profili doğrulanmış local değil.',
      );
    const row = this.#o.store.run(id)!;
    const reopened = this.#o.store.reopenFailed(id);
    this.#o.store.saveRun({
      ...row,
      status: 'running',
      failure: null,
      attempt: row.attempt + 1,
      profile: profile.active,
      progress: {
        ...row.progress,
        done: row.progress.done - reopened,
        failed: Math.max(0, row.progress.failed - reopened),
      },
      updatedAt: now(),
      finishedAt: null,
    });
    this.#o.engine.launch(id);
    return this.getRun(id);
  }

  /* -------------------------------------------------------- documents */

  listDocuments(query: {
    sourceId: string;
    status?: KnowledgeDocumentStatus | undefined;
    limit: number;
    after?: string | undefined;
  }): KnowledgeDocumentListResponse {
    const source = this.#source(query.sourceId);
    const rows = this.#o.store.listDocs(source.id, {
      status: query.status,
      after: query.after,
      limit: query.limit + 1,
    });
    const page = rows.slice(0, query.limit);
    return {
      items: page.map((row) => docView(row, source.kind)),
      next: rows.length > query.limit ? (page[page.length - 1]?.documentId ?? null) : null,
    };
  }

  #doc(ref: KnowledgeDocumentRef) {
    const source = this.#source(ref.sourceId);
    const row = this.#o.store.doc(source.id, ref.documentId);
    if (!row) throw new NotFoundError('Belge yok.');
    return { source, row };
  }

  /** Removes the document from its bank now and keeps it out of later syncs. */
  async deleteDocument(
    ref: KnowledgeDocumentRef,
  ): Promise<KnowledgeDocumentListResponse['items'][number]> {
    const { source, row } = this.#doc(ref);
    this.#assertIdle(source.id);
    if (row.bank) {
      try {
        await this.#o.client.deleteDocument(row.bank, row.documentId);
      } catch (err) {
        if (err instanceof KnowledgeServiceError) throw serviceUnavailable();
        throw err;
      }
    }
    const next = {
      ...row,
      status: 'skipped' as const,
      bank: null,
      userExcluded: true,
      skipReason: 'user_excluded' as const,
      updatedAt: now(),
    };
    this.#o.store.upsertDoc(next);
    this.#sourceChanged(source.id);
    return docView(next, source.kind);
  }

  /** Clears the user's exclusion: the next sync brings the document back. */
  includeDocument(ref: KnowledgeDocumentRef): KnowledgeDocumentListResponse['items'][number] {
    const { source, row } = this.#doc(ref);
    const next = {
      ...row,
      userExcluded: false,
      skipReason: row.skipReason === 'user_excluded' ? null : row.skipReason,
      // Forces a re-read: the stored hash no longer matches.
      sourceHash: null,
      updatedAt: now(),
    };
    this.#o.store.upsertDoc(next);
    this.#sourceChanged(source.id);
    return docView(next, source.kind);
  }

  /** Another tab re-reads the source and its documents (ids only on the event). */
  #sourceChanged(sourceId: string): void {
    this.#o.bus.publish({
      type: 'knowledge.source.changed',
      payload: { sourceId, deleted: false },
    });
  }

  async documentContent(ref: KnowledgeDocumentRef): Promise<KnowledgeDocumentContent> {
    const { row } = this.#doc(ref);
    if (!row.bank) throw new NotFoundError('Belge bankada değil.');
    let stored;
    try {
      stored = await this.#o.client.documentText(row.bank, row.documentId);
    } catch (err) {
      if (err instanceof KnowledgeServiceError) throw serviceUnavailable();
      throw err;
    }
    if (!stored) throw new NotFoundError('Belge bankada bulunamadı.');
    const truncated = stored.text.length > DOCUMENT_TEXT_MAX;
    return {
      documentId: row.documentId,
      bank: row.bank,
      text: truncated ? stored.text.slice(0, DOCUMENT_TEXT_MAX) : stored.text,
      truncated,
    };
  }

  /* ----------------------------------------------------------- health */

  async setDeclaredProfile(declared: 'local' | 'subscription'): Promise<KnowledgeProfileStatus> {
    this.#o.store.setSetting(DECLARED_PROFILE_KEY, declared, now());
    const status = await this.#o.profile.fresh();
    this.#o.bus.publish({ type: 'knowledge.profile.changed', payload: {} });
    return status;
  }

  async health(): Promise<KnowledgeHealth> {
    const signal = AbortSignal.timeout(this.#o.healthTimeoutMs);
    let reachable = false;
    let version: string | null = null;
    let error: KnowledgeErrorCode | null = null;
    try {
      reachable = await this.#o.client.health(signal);
      version = reachable ? await this.#o.client.version(signal) : null;
      if (!reachable) error = 'knowledge_unavailable';
    } catch (err) {
      error = err instanceof KnowledgeServiceError ? err.code : 'knowledge_unavailable';
      if (error === 'cancelled') error = 'knowledge_unavailable';
    }
    const profile = await this.#o.profile.status();
    return {
      enabled: true,
      status: !reachable ? 'down' : profile.verified ? 'ok' : 'degraded',
      reachable,
      version,
      profile,
      profileReadable: this.#o.profileReadable ?? true,
      codePolicy: this.#o.codePolicy ?? null,
      error,
      checkedAt: now(),
    };
  }
}
