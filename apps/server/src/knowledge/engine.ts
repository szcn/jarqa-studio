/**
 * The sync engine (7.3 §8). One run at a time, Studio-wide (resource limit). A run's work list
 * is written when it starts (`knowledge_sync_items`); every document is a checkpoint: it is
 * marked done in the same moment its state row changes, so a crash loses at most the documents
 * in flight, and `resume` continues with what is pending.
 *
 * - Retain: fetch → mask → (secret-heavy: skip) → same output as in the bank: not sent again →
 *   leave the old bank if the document moved → profile guard for `local_only` → synchronous
 *   retain with the document id (Hindsight upserts natively).
 * - Delete: Hindsight's native document delete (memory units, links, observations built on them).
 * - Errors: transient ones (network, 5xx, 429) are retried with exponential backoff; three
 *   documents in a row failing that way, an auth error, an unreadable source or a profile that
 *   is no longer verified `local` stop the run as `failed` (resumable). A document-level
 *   rejection marks that document failed and the run goes on.
 * - Cancel: no new document starts; the ones in flight finish. Shutdown aborts them; the run is
 *   `interrupted`, resumable.
 * - Nothing here logs document content; events carry counts and ids only.
 */
import type {
  KnowledgeErrorCode,
  KnowledgeRunError,
  KnowledgeSyncStatus,
  SourceContentPolicy,
} from '@studio/contracts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import { SourceError } from './adapter.ts';
import type { AdapterRegistry, SourceEntry } from './adapter.ts';
import { KnowledgeServiceError } from './hindsight.ts';
import type { HindsightClient } from './hindsight.ts';
import { prepareForKnowledge, switchesOf } from './mask.ts';
import { bankOf, contextOf, hindsightMetadata, retainedHash, tagsOf } from './metadata.ts';
import type { ProfileWatch } from './profile.ts';
import { ERRORS_MAX } from './store.ts';
import type { DocRow, ItemRow, KnowledgeStore, RunRow, SourceRow } from './store.ts';

export interface RetryPolicy {
  /** Tries per call, first one included. Default 4. */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { attempts: 4, baseDelayMs: 1000, maxDelayMs: 30_000 };
/** Documents in a row that failed on a transient error (after retries) before the run stops. */
export const CONSECUTIVE_FAILURE_LIMIT = 3;

export interface SyncEngineOptions {
  store: KnowledgeStore;
  client: HindsightClient;
  adapters: AdapterRegistry;
  profile: ProfileWatch;
  bus: EventBus;
  logger: Logger;
  bankPrefix: string;
  /** Hindsight calls in flight (1–2). */
  concurrency: number;
  retry?: RetryPolicy;
  /** Tests: no real waiting. */
  sleep?: (ms: number) => Promise<void>;
}

/** Thrown inside a run to stop it as `failed` with this code (items stay pending). */
class RunStop extends Error {
  readonly code: KnowledgeErrorCode;
  constructor(code: KnowledgeErrorCode) {
    super(code);
    this.code = code;
  }
}

interface Active {
  runId: string;
  sourceId: string;
  cancel: boolean;
  controller: AbortController;
  done: Promise<void>;
}

/** How a run ended: its final row (published by `launch`) and whether the source went. */
interface Final {
  run: RunRow | null;
  purged: boolean;
}

const now = (): string => new Date().toISOString();

const errorCodeOf = (err: unknown): KnowledgeErrorCode => {
  if (err instanceof KnowledgeServiceError) return err.code;
  if (err instanceof SourceError) return err.code;
  if (err instanceof RunStop) return err.code;
  return 'internal';
};

export class SyncEngine {
  readonly #o: SyncEngineOptions;
  readonly #retry: RetryPolicy;
  readonly #sleep: (ms: number) => Promise<void>;
  #active: Active | null = null;
  #closing = false;

  constructor(options: SyncEngineOptions) {
    this.#o = options;
    this.#retry = options.retry ?? DEFAULT_RETRY;
    this.#sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
  }

  get activeRun(): { runId: string; sourceId: string } | null {
    return this.#active ? { runId: this.#active.runId, sourceId: this.#active.sourceId } : null;
  }

  /** Startup: runs a previous process left running are `interrupted` (resumable). */
  recover(): number {
    const stale = this.#o.store.activeRuns();
    for (const run of stale)
      this.#save({
        ...run,
        status: 'interrupted',
        failure: 'interrupted',
        updatedAt: now(),
        finishedAt: now(),
      });
    return stale.length;
  }

  /** Starts executing a run already written with its work list. */
  launch(runId: string): void {
    if (this.#active) throw new Error('a knowledge run is already active');
    if (this.#closing) throw new Error('shutting down');
    const run = this.#o.store.run(runId);
    if (!run) throw new Error('unknown run');
    const controller = new AbortController();
    const active: Active = {
      runId,
      sourceId: run.sourceId,
      cancel: false,
      controller,
      done: Promise.resolve(),
    };
    this.#active = active;
    active.done = this.#execute(active)
      .catch((err: unknown): Final => {
        this.#o.logger.error({ err, runId }, 'knowledge run failed unexpectedly');
        return { run: this.#closeUnexpected(runId), purged: false };
      })
      .then((final) => {
        if (this.#active === active) this.#active = null;
        // The final event goes out only now: whoever reads the run (or the source) on it sees
        // the final status, `resumable` and the engine free for the next run.
        if (final.run) this.#publish(final.run);
        if (final.purged)
          this.#o.bus.publish({
            type: 'knowledge.source.changed',
            payload: { sourceId: run.sourceId, deleted: true },
          });
      });
  }

  /** A run that threw outside the per-document handling: `failed` (`internal`), resumable. */
  #closeUnexpected(runId: string): RunRow | null {
    try {
      const row = this.#o.store.run(runId);
      if (!row || (row.status !== 'running' && row.status !== 'cancelling')) return row ?? null;
      const closed: RunRow = {
        ...row,
        status: 'failed',
        failure: 'internal',
        updatedAt: now(),
        finishedAt: now(),
      };
      this.#o.store.saveRun(closed);
      return closed;
    } catch {
      return null;
    }
  }

  /** Waits for the active run (tests). */
  async settled(): Promise<void> {
    await this.#active?.done;
  }

  /** Stops starting new documents; the run ends `cancelled` once those in flight finish. */
  cancel(runId: string): boolean {
    const active = this.#active;
    if (!active || active.runId !== runId) return false;
    active.cancel = true;
    const run = this.#o.store.run(runId);
    if (run && run.status === 'running')
      this.#save({ ...run, status: 'cancelling', updatedAt: now() });
    return true;
  }

  /** Shutdown: in-flight requests are aborted; the run is `interrupted`. */
  async shutdown(waitMs: number): Promise<void> {
    this.#closing = true;
    const active = this.#active;
    if (!active) return;
    active.controller.abort();
    await Promise.race([
      active.done,
      new Promise((resolve) => setTimeout(resolve, waitMs).unref()),
    ]);
  }

  /* ---------------------------------------------------------------- run */

  #save(run: RunRow): void {
    this.#o.store.saveRun(run);
    this.#publish(run);
  }

  #publish(run: RunRow): void {
    this.#o.bus.publish({
      type: 'knowledge.sync.changed',
      payload: {
        runId: run.id,
        sourceId: run.sourceId,
        status: run.status,
        done: run.progress.done,
        total: run.progress.total,
        failed: run.progress.failed,
      },
    });
  }

  async #execute(active: Active): Promise<Final> {
    const { store } = this.#o;
    let run = store.run(active.runId)!;
    const pending = store.pendingItems(run.id);
    const banksReady = new Set<string>();
    let next = 0;
    let consecutive = 0;
    let stop: KnowledgeErrorCode | null = null;

    const update = (change: (run: RunRow) => RunRow): void => {
      run = change(store.run(run.id) ?? run);
      run.updatedAt = now();
      this.#save(run);
    };
    const addError = (code: KnowledgeErrorCode, documentId: string | null): void =>
      update((r) => {
        const entry: KnowledgeRunError = { code, documentId, at: now() };
        return r.errors.length < ERRORS_MAX
          ? { ...r, errors: [...r.errors, entry] }
          : { ...r, errorsTruncated: true };
      });

    const worker = async (): Promise<void> => {
      for (;;) {
        if (stop !== null || active.cancel || active.controller.signal.aborted) return;
        const item = pending[next];
        next += 1;
        if (!item) return;
        const source = store.source(run.sourceId);
        if (!source) {
          stop = 'source_invalid';
          return;
        }
        try {
          const outcome = await this.#process(
            source,
            item,
            run,
            banksReady,
            active.controller.signal,
          );
          consecutive = 0;
          store.finishItem(run.id, item.seq, 'done', item.attempts + 1, null);
          update((r) => ({
            ...r,
            checkpoint: item.documentId,
            progress: {
              ...r.progress,
              done: r.progress.done + 1,
              retained: r.progress.retained + (outcome.kind === 'retained' ? 1 : 0),
              unchangedAfterFetch:
                r.progress.unchangedAfterFetch + (outcome.kind === 'unchanged' ? 1 : 0),
              deleted: r.progress.deleted + (outcome.kind === 'deleted' ? 1 : 0),
              skipped: r.progress.skipped + (outcome.kind === 'skipped' ? 1 : 0),
              retries: r.progress.retries + outcome.retries,
              found: {
                secrets: r.progress.found.secrets + outcome.secrets,
                personal: r.progress.found.personal + outcome.personal,
              },
            },
          }));
        } catch (err) {
          const code = errorCodeOf(err);
          if (active.controller.signal.aborted || code === 'cancelled') return;
          // Run-level: the item stays pending for `resume`.
          if (
            err instanceof RunStop ||
            code === 'knowledge_auth' ||
            (err instanceof SourceError && err.code !== 'item_unreadable')
          ) {
            stop = code;
            return;
          }
          const transient = err instanceof KnowledgeServiceError && err.transient;
          consecutive = transient ? consecutive + 1 : 0;
          store.finishItem(run.id, item.seq, 'failed', item.attempts + 1, code);
          this.#markFailed(run.sourceId, item, code);
          addError(code, item.documentId);
          update((r) => ({
            ...r,
            checkpoint: item.documentId,
            progress: { ...r.progress, done: r.progress.done + 1, failed: r.progress.failed + 1 },
          }));
          if (consecutive >= CONSECUTIVE_FAILURE_LIMIT) {
            stop = 'knowledge_unavailable';
            return;
          }
        }
      }
    };

    const workers = Math.max(1, Math.min(2, this.#o.concurrency));
    await Promise.all(Array.from({ length: workers }, () => worker()));

    let status: KnowledgeSyncStatus;
    let failure: KnowledgeErrorCode | null = null;
    if (active.controller.signal.aborted) {
      status = 'interrupted';
      failure = 'interrupted';
    } else if (stop !== null) {
      status = 'failed';
      failure = stop;
      addError(stop, null);
    } else if (active.cancel && store.countPending(run.id) > 0) {
      status = 'cancelled';
      failure = 'cancelled';
    } else status = 'completed';
    // Saved without an event: `launch` publishes it once the run is no longer active.
    run = { ...(store.run(run.id) ?? run), status, failure, finishedAt: now(), updatedAt: now() };
    store.saveRun(run);

    const purged = status === 'completed' && run.mode === 'purge';
    if (purged) store.deleteSource(run.sourceId);
    return { run, purged };
  }

  /** The document's state shows the failure; a copy already in a bank stays as it is. */
  #markFailed(sourceId: string, item: ItemRow, code: KnowledgeErrorCode): void {
    const row = this.#o.store.doc(sourceId, item.documentId);
    if (row) {
      this.#o.store.upsertDoc({
        ...row,
        status: row.bank ? row.status : 'failed',
        errorCode: code,
        updatedAt: now(),
      });
      return;
    }
    if (item.action !== 'retain' || !item.entry) return;
    this.#o.store.upsertDoc({
      sourceId,
      documentId: item.documentId,
      status: 'failed',
      bank: null,
      title: item.entry.title,
      sourceUrl: null,
      project: null,
      domain: null,
      version: null,
      commit: null,
      area: null,
      accessScope: null,
      sourceUpdatedAt: item.entry.updatedAt,
      sourceHash: null,
      contentHash: null,
      skipReason: null,
      userExcluded: false,
      errorCode: code,
      foundSecrets: 0,
      foundPersonal: 0,
      maskApplied: { secrets: false, personal: false },
      lastSyncedAt: null,
      updatedAt: now(),
    });
  }

  /** A Hindsight call with retries on transient errors. */
  async #call<T>(
    fn: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<{ value: T; retries: number }> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return { value: await fn(), retries: attempt - 1 };
      } catch (err) {
        const retryable =
          err instanceof KnowledgeServiceError && err.transient && attempt < this.#retry.attempts;
        if (!retryable || signal.aborted) throw err;
        const delay = Math.min(
          this.#retry.maxDelayMs,
          this.#retry.baseDelayMs * 2 ** (attempt - 1),
        );
        await this.#sleep(delay);
        if (signal.aborted) throw new KnowledgeServiceError('cancelled', null, false);
      }
    }
  }

  async #guard(policy: SourceContentPolicy): Promise<void> {
    if (!(await this.#o.profile.allows(policy))) throw new RunStop('profile_not_local');
  }

  async #process(
    source: SourceRow,
    item: ItemRow,
    run: RunRow,
    banksReady: Set<string>,
    signal: AbortSignal,
  ): Promise<{
    kind: 'retained' | 'unchanged' | 'deleted' | 'skipped';
    retries: number;
    secrets: number;
    personal: number;
  }> {
    const { store, client } = this.#o;
    const row = store.doc(source.id, item.documentId);
    let retries = 0;
    const removeFromBank = async (current: DocRow | undefined): Promise<void> => {
      if (!current?.bank) return;
      const bank = current.bank;
      retries += (
        await this.#call(() => client.deleteDocument(bank, item.documentId, signal), signal)
      ).retries;
      // Recorded at once: a crash after this point never leaves a stale "in bank" row.
      store.upsertDoc({ ...current, bank: null, updatedAt: now() });
    };
    const base = (current: DocRow | undefined): DocRow =>
      current ?? {
        sourceId: source.id,
        documentId: item.documentId,
        status: 'skipped',
        bank: null,
        title: item.entry?.title ?? null,
        sourceUrl: null,
        project: null,
        domain: null,
        version: null,
        commit: null,
        area: null,
        accessScope: null,
        sourceUpdatedAt: item.entry?.updatedAt ?? null,
        sourceHash: null,
        contentHash: null,
        skipReason: null,
        userExcluded: false,
        errorCode: null,
        foundSecrets: 0,
        foundPersonal: 0,
        maskApplied: { secrets: false, personal: false },
        lastSyncedAt: null,
        updatedAt: now(),
      };
    const skipped = (
      entry: SourceEntry,
      reason: NonNullable<SourceEntry['skip']>,
      current: DocRow | undefined,
    ): DocRow => ({
      ...base(current),
      status: 'skipped',
      bank: null,
      skipReason: reason,
      userExcluded: reason === 'user_excluded' || (current?.userExcluded ?? false),
      sourceHash: entry.sourceHash,
      sourceUpdatedAt: entry.updatedAt,
      errorCode: null,
      updatedAt: now(),
    });

    if (item.action === 'delete') {
      await removeFromBank(row);
      const after = store.doc(source.id, item.documentId);
      // A skip (restricted, too large …; with a revocation when a copy was in a bank): counted
      // as skipped, like a skip found at fetch time.
      if (run.mode !== 'purge' && item.entry?.skip) {
        store.upsertDoc(skipped(item.entry, item.entry.skip, after));
        return { kind: 'skipped', retries, secrets: 0, personal: 0 };
      }
      store.upsertDoc({
        ...base(after),
        status: 'deleted',
        bank: null,
        errorCode: null,
        updatedAt: now(),
      });
      return { kind: 'deleted', retries, secrets: 0, personal: 0 };
    }

    const entry = item.entry;
    if (!entry) throw new SourceError('item_unreadable');
    const adapter = this.#o.adapters.get(source.kind);
    if (!adapter) throw new RunStop('adapter_missing');
    const bank = bankOf(this.#o.bankPrefix, source);
    const fetched = await adapter.fetch(source, entry, signal);
    if (!fetched.ok) {
      await removeFromBank(row);
      store.upsertDoc(skipped(entry, fetched.skip, store.doc(source.id, item.documentId)));
      return { kind: 'skipped', retries, secrets: 0, personal: 0 };
    }
    // K-187: sent as it is unless the source turns masking on; found values are counted.
    const prepared = prepareForKnowledge(fetched.markdown, switchesOf(source.options));
    const found = prepared.found;
    if (prepared.secretHeavy) {
      await removeFromBank(row);
      store.upsertDoc({
        ...skipped(entry, 'secret', store.doc(source.id, item.documentId)),
        foundSecrets: found.secrets,
        foundPersonal: found.personal,
      });
      return { kind: 'skipped', retries, secrets: found.secrets, personal: found.personal };
    }
    const area = fetched.meta.area ?? source.area;
    const metadata = hindsightMetadata({
      documentId: item.documentId,
      sourceId: source.id,
      kind: source.kind,
      meta: fetched.meta,
      area,
      scope: source.scope,
      policy: source.contentPolicy,
    });
    const contentHash = retainedHash(prepared.text, metadata);
    const synced: DocRow = {
      ...base(row),
      status: 'synced',
      bank,
      title: fetched.meta.title,
      sourceUrl: fetched.meta.sourceUrl,
      project: fetched.meta.project,
      domain: fetched.meta.domain,
      version: fetched.meta.version,
      commit: fetched.meta.commit,
      area,
      accessScope: source.scope,
      sourceUpdatedAt: fetched.meta.updatedAt ?? entry.updatedAt,
      sourceHash: entry.sourceHash,
      contentHash,
      skipReason: null,
      errorCode: null,
      foundSecrets: found.secrets,
      foundPersonal: found.personal,
      maskApplied: prepared.applied,
      lastSyncedAt: now(),
      updatedAt: now(),
    };
    // Same output already in this bank: not sent again (only the source hash moves).
    if (row?.status === 'synced' && row.bank === bank && row.contentHash === contentHash) {
      store.upsertDoc({ ...synced, lastSyncedAt: row.lastSyncedAt });
      return { kind: 'unchanged', retries, secrets: found.secrets, personal: found.personal };
    }
    // Moved (scope or policy changed): out of the old bank first, then into the new one.
    if (row?.bank && row.bank !== bank) await removeFromBank(row);
    if (!banksReady.has(bank)) {
      retries += (
        await this.#call(
          () =>
            client.ensureBank(
              bank,
              {
                enableObservations: source.contentPolicy !== 'local_only',
                // K-218: a local_only bank is always forced to "no observations"; any other
                // bank gets its settings only when created (an operator's change is kept).
                enforce: source.contentPolicy === 'local_only',
              },
              signal,
            ),
          signal,
        )
      ).retries;
      banksReady.add(bank);
    }
    retries += (
      await this.#call(async () => {
        // K-183: checked again right before the content goes to Hindsight, on every attempt
        // (a retry may come after a backoff in which the profile changed).
        await this.#guard(source.contentPolicy);
        return client.retain(
          bank,
          [
            {
              documentId: item.documentId,
              content: prepared.text,
              context: contextOf(source.kind, fetched.meta.title),
              metadata: { ...metadata, content_hash: contentHash },
              tags: tagsOf(source.kind, source.id, area),
              timestamp: synced.sourceUpdatedAt,
            },
          ],
          signal,
        );
      }, signal)
    ).retries;
    store.upsertDoc(synced);
    return { kind: 'retained', retries, secrets: found.secrets, personal: found.personal };
  }
}
