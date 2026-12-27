/**
 * Knowledge tables (`migrations/0014_knowledge.sql`). No document content is ever stored here:
 * ids, hashes, metadata, status and error codes only.
 */
import type BetterSqlite3 from 'better-sqlite3';
import {
  KnowledgePlanCounts,
  KnowledgeRunProgress,
  KnowledgeRunError,
  KnowledgeSourceLocation,
  KnowledgeSourceOptions,
} from '@studio/contracts';
import type {
  KnowledgeAccessScope,
  KnowledgeDocument,
  KnowledgeDocumentStatus,
  KnowledgeErrorCode,
  KnowledgeLlmProfile,
  KnowledgeLogicalArea,
  KnowledgeSkipReason,
  KnowledgeSourceKind,
  KnowledgeSyncStatus,
  SourceContentPolicy,
} from '@studio/contracts';
import type { SourceEntry } from './adapter.ts';

export interface SourceRow {
  id: string;
  kind: KnowledgeSourceKind;
  name: string;
  location: KnowledgeSourceLocation;
  collection: string | null;
  scope: KnowledgeAccessScope;
  area: KnowledgeLogicalArea;
  contentPolicy: SourceContentPolicy;
  enabled: boolean;
  options: KnowledgeSourceOptions;
  state: 'active' | 'deleting';
  createdAt: string;
  updatedAt: string;
}

export interface DocRow {
  sourceId: string;
  documentId: string;
  status: KnowledgeDocumentStatus;
  bank: string | null;
  title: string | null;
  sourceUrl: string | null;
  project: string | null;
  domain: string | null;
  version: string | null;
  commit: string | null;
  area: KnowledgeLogicalArea | null;
  accessScope: string | null;
  sourceUpdatedAt: string | null;
  sourceHash: string | null;
  contentHash: string | null;
  skipReason: KnowledgeSkipReason | null;
  userExcluded: boolean;
  errorCode: string | null;
  foundSecrets: number;
  foundPersonal: number;
  /** What the copy in the bank has masked (K-187). */
  maskApplied: { secrets: boolean; personal: boolean };
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface RunRow {
  id: string;
  sourceId: string;
  mode: 'sync' | 'purge';
  status: KnowledgeSyncStatus;
  counts: KnowledgePlanCounts;
  progress: KnowledgeRunProgress;
  checkpoint: string | null;
  errors: KnowledgeRunError[];
  errorsTruncated: boolean;
  failure: KnowledgeErrorCode | null;
  maxDocs: number;
  attempt: number;
  profile: KnowledgeLlmProfile;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface ItemRow {
  runId: string;
  seq: number;
  documentId: string;
  action: 'retain' | 'delete';
  entry: SourceEntry | null;
  status: 'pending' | 'done' | 'failed';
  attempts: number;
  errorCode: string | null;
}

export const ERRORS_MAX = 50;

type Raw = Record<string, unknown>;
const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function toSource(row: Raw): SourceRow {
  return {
    id: row.id as string,
    kind: row.kind as KnowledgeSourceKind,
    name: row.name as string,
    location: KnowledgeSourceLocation.parse(JSON.parse(row.location_json as string)),
    collection: s(row.collection),
    scope: row.scope as string,
    area: row.area as KnowledgeLogicalArea,
    contentPolicy: row.content_policy as SourceContentPolicy,
    enabled: row.enabled === 1,
    options: KnowledgeSourceOptions.parse(JSON.parse(row.options_json as string)),
    state: row.state as 'active' | 'deleting',
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function toDoc(row: Raw): DocRow {
  return {
    sourceId: row.source_id as string,
    documentId: row.document_id as string,
    status: row.status as KnowledgeDocumentStatus,
    bank: s(row.bank),
    title: s(row.title),
    sourceUrl: s(row.source_url),
    project: s(row.project),
    domain: s(row.domain),
    version: s(row.version),
    commit: s(row.commit_sha),
    area: s(row.area) as KnowledgeLogicalArea | null,
    accessScope: s(row.access_scope),
    sourceUpdatedAt: s(row.source_updated_at),
    sourceHash: s(row.source_hash),
    contentHash: s(row.content_hash),
    skipReason: s(row.skip_reason) as KnowledgeSkipReason | null,
    userExcluded: row.user_excluded === 1,
    errorCode: s(row.error_code),
    foundSecrets: Number(row.found_secrets ?? 0),
    foundPersonal: Number(row.found_personal ?? 0),
    maskApplied: {
      secrets: (Number(row.mask_applied ?? 0) & 1) !== 0,
      personal: (Number(row.mask_applied ?? 0) & 2) !== 0,
    },
    lastSyncedAt: s(row.last_synced_at),
    updatedAt: row.updated_at as string,
  };
}

function toRun(row: Raw): RunRow {
  return {
    id: row.id as string,
    sourceId: row.source_id as string,
    mode: row.mode as 'sync' | 'purge',
    status: row.status as KnowledgeSyncStatus,
    counts: KnowledgePlanCounts.parse(JSON.parse(row.counts_json as string)),
    progress: KnowledgeRunProgress.parse(JSON.parse(row.progress_json as string)),
    checkpoint: s(row.checkpoint),
    errors: KnowledgeRunError.array().parse(JSON.parse(row.errors_json as string)),
    errorsTruncated: row.errors_truncated === 1,
    failure: s(row.failure) as KnowledgeErrorCode | null,
    maxDocs: Number(row.max_docs),
    attempt: Number(row.attempt),
    profile: row.profile as KnowledgeLlmProfile,
    startedAt: row.started_at as string,
    updatedAt: row.updated_at as string,
    finishedAt: s(row.finished_at),
  };
}

function toItem(row: Raw): ItemRow {
  return {
    runId: row.run_id as string,
    seq: Number(row.seq),
    documentId: row.document_id as string,
    action: row.action as 'retain' | 'delete',
    entry: row.entry_json ? (JSON.parse(row.entry_json as string) as SourceEntry) : null,
    status: row.status as ItemRow['status'],
    attempts: Number(row.attempts),
    errorCode: s(row.error_code),
  };
}

export function emptyProgress(total = 0): KnowledgeRunProgress {
  return {
    total,
    done: 0,
    retained: 0,
    unchangedAfterFetch: 0,
    deleted: 0,
    skipped: 0,
    failed: 0,
    retries: 0,
    found: { secrets: 0, personal: 0 },
  };
}

export function docView(row: DocRow, kind: KnowledgeSourceKind): KnowledgeDocument {
  return {
    documentId: row.documentId,
    sourceId: row.sourceId,
    sourceType: kind,
    status: row.status,
    title: row.title,
    sourceUrl: row.sourceUrl,
    project: row.project,
    domain: row.domain,
    version: row.version,
    commit: row.commit,
    updatedAt: row.sourceUpdatedAt,
    contentHash: row.contentHash,
    bank: row.bank,
    area: row.area,
    accessScope: row.accessScope,
    skipReason: row.userExcluded ? 'user_excluded' : row.skipReason,
    errorCode: row.errorCode,
    found: { secrets: row.foundSecrets, personal: row.foundPersonal },
    maskApplied: { ...row.maskApplied },
    lastSyncedAt: row.lastSyncedAt,
  };
}

export class KnowledgeStore {
  readonly #db: BetterSqlite3.Database;

  constructor(sqlite: BetterSqlite3.Database) {
    this.#db = sqlite;
  }

  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn)();
  }

  /* ---------------------------------------------------------- settings */

  setting(key: string): string | null {
    const row = this.#db.prepare('SELECT value FROM knowledge_settings WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string, at: string): void {
    this.#db
      .prepare(
        `INSERT INTO knowledge_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, at);
  }

  /* ----------------------------------------------------------- sources */

  insertSource(row: SourceRow): void {
    this.#db
      .prepare(
        `INSERT INTO knowledge_sources (id, kind, name, location_json, collection, scope, area,
           content_policy, enabled, options_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.kind,
        row.name,
        JSON.stringify(row.location),
        row.collection,
        row.scope,
        row.area,
        row.contentPolicy,
        row.enabled ? 1 : 0,
        JSON.stringify(row.options),
        row.state,
        row.createdAt,
        row.updatedAt,
      );
  }

  updateSource(row: SourceRow): void {
    this.#db
      .prepare(
        `UPDATE knowledge_sources SET name = ?, location_json = ?, scope = ?, area = ?,
           content_policy = ?, enabled = ?, options_json = ?, state = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        row.name,
        JSON.stringify(row.location),
        row.scope,
        row.area,
        row.contentPolicy,
        row.enabled ? 1 : 0,
        JSON.stringify(row.options),
        row.state,
        row.updatedAt,
        row.id,
      );
  }

  source(id: string): SourceRow | undefined {
    const row = this.#db.prepare('SELECT * FROM knowledge_sources WHERE id = ?').get(id) as
      Raw | undefined;
    return row ? toSource(row) : undefined;
  }

  sources(): SourceRow[] {
    return (
      this.#db.prepare('SELECT * FROM knowledge_sources ORDER BY created_at, id').all() as Raw[]
    ).map(toSource);
  }

  collectionTaken(kind: KnowledgeSourceKind, collection: string): boolean {
    return (
      this.#db
        .prepare('SELECT 1 FROM knowledge_sources WHERE kind = ? AND collection = ?')
        .get(kind, collection) !== undefined
    );
  }

  deleteSource(id: string): void {
    this.#db.prepare('DELETE FROM knowledge_sources WHERE id = ?').run(id);
  }

  /* --------------------------------------------------------- documents */

  docs(sourceId: string): DocRow[] {
    return (
      this.#db
        .prepare('SELECT * FROM knowledge_documents WHERE source_id = ? ORDER BY document_id')
        .all(sourceId) as Raw[]
    ).map(toDoc);
  }

  doc(sourceId: string, documentId: string): DocRow | undefined {
    const row = this.#db
      .prepare('SELECT * FROM knowledge_documents WHERE source_id = ? AND document_id = ?')
      .get(sourceId, documentId) as Raw | undefined;
    return row ? toDoc(row) : undefined;
  }

  /** Another source whose copy of this document id is in this bank (duplicate prevention). */
  holder(bank: string, documentId: string, exceptSource: string): string | null {
    const row = this.#db
      .prepare(
        `SELECT source_id FROM knowledge_documents
          WHERE bank = ? AND document_id = ? AND source_id <> ? LIMIT 1`,
      )
      .get(bank, documentId, exceptSource) as { source_id: string } | undefined;
    return row?.source_id ?? null;
  }

  upsertDoc(row: DocRow): void {
    this.#db
      .prepare(
        `INSERT INTO knowledge_documents (source_id, document_id, status, bank, title, source_url,
           project, domain, version, commit_sha, area, access_scope, source_updated_at, source_hash,
           content_hash, skip_reason, user_excluded, error_code, found_secrets, found_personal,
           mask_applied, last_synced_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (source_id, document_id) DO UPDATE SET
           status = excluded.status, bank = excluded.bank, title = excluded.title,
           source_url = excluded.source_url, project = excluded.project, domain = excluded.domain,
           version = excluded.version, commit_sha = excluded.commit_sha, area = excluded.area,
           access_scope = excluded.access_scope, source_updated_at = excluded.source_updated_at,
           source_hash = excluded.source_hash, content_hash = excluded.content_hash,
           skip_reason = excluded.skip_reason, user_excluded = excluded.user_excluded,
           error_code = excluded.error_code, found_secrets = excluded.found_secrets,
           found_personal = excluded.found_personal, mask_applied = excluded.mask_applied,
           last_synced_at = excluded.last_synced_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.sourceId,
        row.documentId,
        row.status,
        row.bank,
        row.title,
        row.sourceUrl,
        row.project,
        row.domain,
        row.version,
        row.commit,
        row.area,
        row.accessScope,
        row.sourceUpdatedAt,
        row.sourceHash,
        row.contentHash,
        row.skipReason,
        row.userExcluded ? 1 : 0,
        row.errorCode,
        row.foundSecrets,
        row.foundPersonal,
        (row.maskApplied.secrets ? 1 : 0) | (row.maskApplied.personal ? 2 : 0),
        row.lastSyncedAt,
        row.updatedAt,
      );
  }

  listDocs(
    sourceId: string,
    options: {
      status?: KnowledgeDocumentStatus | undefined;
      after?: string | undefined;
      limit: number;
    },
  ): DocRow[] {
    const where = ['source_id = ?'];
    const args: unknown[] = [sourceId];
    if (options.status) {
      where.push('status = ?');
      args.push(options.status);
    }
    if (options.after) {
      where.push('document_id > ?');
      args.push(options.after);
    }
    return (
      this.#db
        .prepare(
          `SELECT * FROM knowledge_documents WHERE ${where.join(' AND ')}
            ORDER BY document_id LIMIT ?`,
        )
        .all(...args, options.limit) as Raw[]
    ).map(toDoc);
  }

  /**
   * FAZ 7.4: the Studio row of a document as one of these sources holds it (the gateway resolves
   * recall hits: source URL, exclusion, the source's switch). Prefers the row that is in `bank`.
   */
  docForBank(bank: string, documentId: string, sourceIds: readonly string[]): DocRow | undefined {
    const inBank = this.#db
      .prepare('SELECT * FROM knowledge_documents WHERE bank = ? AND document_id = ? LIMIT 1')
      .get(bank, documentId) as Raw | undefined;
    if (inBank) return toDoc(inBank);
    if (sourceIds.length === 0) return undefined;
    const marks = sourceIds.map(() => '?').join(', ');
    const other = this.#db
      .prepare(
        `SELECT * FROM knowledge_documents WHERE document_id = ? AND source_id IN (${marks}) LIMIT 1`,
      )
      .get(documentId, ...sourceIds) as Raw | undefined;
    return other ? toDoc(other) : undefined;
  }

  /** FAZ 7.4: documents in a bank right now (any source). */
  countBank(bank: string): number {
    const row = this.#db
      .prepare(`SELECT COUNT(*) AS n FROM knowledge_documents WHERE bank = ? AND status = 'synced'`)
      .get(bank) as { n: number };
    return row.n;
  }

  /** Documents of the source that are in a bank right now. */
  countInBank(sourceId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_documents WHERE source_id = ? AND bank IS NOT NULL`,
      )
      .get(sourceId) as { n: number };
    return row.n;
  }

  /* -------------------------------------------------------------- runs */

  insertRun(run: RunRow, items: readonly Omit<ItemRow, 'runId'>[]): void {
    this.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO knowledge_sync_runs (id, source_id, mode, status, counts_json, progress_json,
             checkpoint, errors_json, errors_truncated, failure, max_docs, attempt, profile,
             started_at, updated_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.sourceId,
          run.mode,
          run.status,
          JSON.stringify(run.counts),
          JSON.stringify(run.progress),
          run.checkpoint,
          JSON.stringify(run.errors),
          run.errorsTruncated ? 1 : 0,
          run.failure,
          run.maxDocs,
          run.attempt,
          run.profile,
          run.startedAt,
          run.updatedAt,
          run.finishedAt,
        );
      const insert = this.#db.prepare(
        `INSERT INTO knowledge_sync_items (run_id, seq, document_id, action, entry_json, status,
           attempts, error_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const item of items)
        insert.run(
          run.id,
          item.seq,
          item.documentId,
          item.action,
          item.entry ? JSON.stringify(item.entry) : null,
          item.status,
          item.attempts,
          item.errorCode,
        );
    });
  }

  saveRun(run: RunRow): void {
    this.#db
      .prepare(
        `UPDATE knowledge_sync_runs SET status = ?, counts_json = ?, progress_json = ?,
           checkpoint = ?, errors_json = ?, errors_truncated = ?, failure = ?, attempt = ?,
           profile = ?, updated_at = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        run.status,
        JSON.stringify(run.counts),
        JSON.stringify(run.progress),
        run.checkpoint,
        JSON.stringify(run.errors),
        run.errorsTruncated ? 1 : 0,
        run.failure,
        run.attempt,
        run.profile,
        run.updatedAt,
        run.finishedAt,
        run.id,
      );
  }

  run(id: string): RunRow | undefined {
    const row = this.#db.prepare('SELECT * FROM knowledge_sync_runs WHERE id = ?').get(id) as
      Raw | undefined;
    return row ? toRun(row) : undefined;
  }

  runs(options: { sourceId?: string | undefined; limit: number }): RunRow[] {
    const rows = options.sourceId
      ? this.#db
          .prepare(
            `SELECT * FROM knowledge_sync_runs WHERE source_id = ?
              ORDER BY started_at DESC, rowid DESC LIMIT ?`,
          )
          .all(options.sourceId, options.limit)
      : this.#db
          .prepare('SELECT * FROM knowledge_sync_runs ORDER BY started_at DESC, rowid DESC LIMIT ?')
          .all(options.limit);
    return (rows as Raw[]).map(toRun);
  }

  latestRun(sourceId: string): RunRow | undefined {
    return this.runs({ sourceId, limit: 1 })[0];
  }

  /** The newest COMPLETED run's end (`lastSyncAt`). */
  lastCompleted(sourceId: string): string | null {
    const row = this.#db
      .prepare(
        `SELECT finished_at FROM knowledge_sync_runs
          WHERE source_id = ? AND status = 'completed' AND mode = 'sync'
          ORDER BY finished_at DESC LIMIT 1`,
      )
      .get(sourceId) as { finished_at: string } | undefined;
    return row?.finished_at ?? null;
  }

  /** Runs a previous process left `running`/`cancelling` (startup recovery). */
  activeRuns(): RunRow[] {
    return (
      this.#db
        .prepare(`SELECT * FROM knowledge_sync_runs WHERE status IN ('running', 'cancelling')`)
        .all() as Raw[]
    ).map(toRun);
  }

  pendingItems(runId: string): ItemRow[] {
    return (
      this.#db
        .prepare(
          `SELECT * FROM knowledge_sync_items WHERE run_id = ? AND status = 'pending' ORDER BY seq`,
        )
        .all(runId) as Raw[]
    ).map(toItem);
  }

  countPending(runId: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_sync_items WHERE run_id = ? AND status = 'pending'`,
      )
      .get(runId) as { n: number };
    return row.n;
  }

  finishItem(
    runId: string,
    seq: number,
    status: 'done' | 'failed',
    attempts: number,
    errorCode: string | null,
  ): void {
    this.#db
      .prepare(
        `UPDATE knowledge_sync_items SET status = ?, attempts = ?, error_code = ?
          WHERE run_id = ? AND seq = ?`,
      )
      .run(status, attempts, errorCode, runId, seq);
  }

  /** Resume retries failed items too. */
  reopenFailed(runId: string): number {
    return this.#db
      .prepare(
        `UPDATE knowledge_sync_items SET status = 'pending' WHERE run_id = ? AND status = 'failed'`,
      )
      .run(runId).changes;
  }
}
