/**
 * What the attached banks really hold, and whether the key is accepted.
 *
 * `/health` and `/version` are answered without the key and the list of attached banks is only
 * the names in the configuration, so neither says that knowledge can be read. This asks
 * Hindsight with the key: the banks that exist (one request), then each attached bank's document
 * count (`…/documents?limit=1`).
 *
 * - At most `parallel` (4) requests in flight; each has its own time limit (5 s).
 * - The answer is kept for `ttlMs` (60 s), one that reports a failure for 5 s; callers that
 *   arrive while it is being read share it.
 * - Bank names and counts only. No key, no document text, nothing logged.
 */
import type {
  KnowledgeBankFill,
  KnowledgeBankState,
  KnowledgeBankStatesResponse,
  KnowledgeKeyCheck,
} from '@studio/contracts';
import { KnowledgeServiceError } from './hindsight.ts';

export const BANK_STATES_PARALLEL = 4;
export const BANK_STATES_TIMEOUT_MS = 5_000;
export const BANK_STATES_TTL_MS = 60_000;
/** How long an answer with a refused key or an unanswered bank is kept. */
export const BANK_STATES_FAILED_TTL_MS = 5_000;

export interface BankStatesOptions {
  /** The attached banks as the gateway resolves them now (names). */
  attached: () => Promise<readonly string[]>;
  /** Keyed: the banks that exist. */
  listBanks: (signal: AbortSignal) => Promise<readonly string[]>;
  /** Keyed: one bank's document count; `exists: false` for a bank that is not there (404). */
  documentCount: (bank: string, signal: AbortSignal) => Promise<{ exists: boolean; total: number }>;
  clock?: () => number;
  parallel?: number;
  timeoutMs?: number;
  ttlMs?: number;
}

type Failure = 'auth' | 'unreachable' | 'other';

/** A failed request, by what it says about the key and the connection. */
function failureOf(err: unknown): Failure {
  if (!(err instanceof KnowledgeServiceError)) return 'unreachable';
  if (err.code === 'knowledge_auth') return 'auth';
  // No answer at all (refused, reset, cut by the time limit) or the service saying it cannot.
  if (err.code === 'knowledge_unavailable' || err.code === 'cancelled') return 'unreachable';
  return 'other';
}

export class BankStates {
  readonly #o: BankStatesOptions;
  readonly #clock: () => number;
  readonly #parallel: number;
  readonly #timeoutMs: number;
  readonly #ttlMs: number;
  #last: { at: number; value: KnowledgeBankStatesResponse } | null = null;
  #pending: Promise<KnowledgeBankStatesResponse> | null = null;

  constructor(options: BankStatesOptions) {
    this.#o = options;
    this.#clock = options.clock ?? Date.now;
    this.#parallel = Math.max(1, options.parallel ?? BANK_STATES_PARALLEL);
    this.#timeoutMs = options.timeoutMs ?? BANK_STATES_TIMEOUT_MS;
    this.#ttlMs = options.ttlMs ?? BANK_STATES_TTL_MS;
  }

  /** The kept answer while it is young; else Hindsight is asked (once for all who wait). */
  read(): Promise<KnowledgeBankStatesResponse> {
    // An answer that says something is wrong (key refused, a bank that did not answer) is kept
    // only briefly: once the key or the connection is put right the screen must say so, not
    // repeat the old refusal for a minute.
    const kept = this.#last;
    if (kept !== null) {
      const sound =
        kept.value.key === 'accepted' &&
        kept.value.items.every((item) => item.state !== 'auth' && item.state !== 'unreachable');
      const ttl = sound ? this.#ttlMs : Math.min(this.#ttlMs, BANK_STATES_FAILED_TTL_MS);
      if (this.#clock() - kept.at < ttl) return Promise.resolve(kept.value);
    }
    this.#pending ??= this.#ask().finally(() => {
      this.#pending = null;
    });
    return this.#pending;
  }

  /** One request under the time limit: cut (and told to stop) when it runs out. */
  async #limited<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new KnowledgeServiceError('knowledge_unavailable', null, true));
      }, this.#timeoutMs);
    });
    const work = call(controller.signal);
    // Cut by the limit: whatever the request still does is not waited for (and not unhandled).
    work.catch(() => {});
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #ask(): Promise<KnowledgeBankStatesResponse> {
    const at = this.#clock();
    const banks = [...new Set(await this.#o.attached())].sort((a, b) => a.localeCompare(b));

    let existing: ReadonlySet<string> | null = null;
    let listFailure: Failure | null = null;
    try {
      existing = new Set(await this.#limited((signal) => this.#o.listBanks(signal)));
    } catch (err) {
      listFailure = failureOf(err);
    }

    let items: KnowledgeBankState[];
    if (listFailure === 'auth' || listFailure === 'unreachable') {
      // The key was refused, or nothing answered: the same would be said for every bank.
      const state: KnowledgeBankFill = listFailure;
      items = banks.map((bank) => ({ bank, state, documents: null }));
    } else {
      items = await this.#counts(banks, existing);
    }

    const key: KnowledgeKeyCheck =
      listFailure === null
        ? 'accepted'
        : listFailure === 'auth' || items.some((item) => item.state === 'auth')
          ? 'rejected'
          : items.some((item) => item.documents !== null)
            ? 'accepted'
            : 'unreachable';
    const value: KnowledgeBankStatesResponse = {
      key,
      items,
      documents: items.reduce((sum, item) => sum + (item.documents ?? 0), 0),
      checkedAt: new Date(at).toISOString(),
    };
    this.#last = { at: this.#clock(), value };
    return value;
  }

  /** Each bank's count, `parallel` at a time, in the order given. */
  async #counts(
    banks: readonly string[],
    existing: ReadonlySet<string> | null,
  ): Promise<KnowledgeBankState[]> {
    const items = new Array<KnowledgeBankState>(banks.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= banks.length) return;
        items[index] = await this.#one(banks[index]!, existing);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.#parallel, banks.length) }, worker));
    return items;
  }

  async #one(bank: string, existing: ReadonlySet<string> | null): Promise<KnowledgeBankState> {
    try {
      const count = await this.#limited((signal) => this.#o.documentCount(bank, signal));
      if (!count.exists) return { bank, state: 'missing', documents: 0 };
      if (count.total > 0) return { bank, state: 'filled', documents: count.total };
      // No documents: an empty bank, unless the list of banks that exist does not name it (the
      // service may answer a listing for a bank it does not hold with an empty page).
      const listed = existing === null || existing.has(bank);
      return { bank, state: listed ? 'empty' : 'missing', documents: 0 };
    } catch (err) {
      return { bank, state: failureOf(err) === 'auth' ? 'auth' : 'unreachable', documents: null };
    }
  }
}
