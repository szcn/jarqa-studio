/**
 * FAZ 7.4 knowledge gateway (`docs/KNOWLEDGE.md` "Bilgi geçidi", K-220 – K-229). The only way
 * knowledge leaves Hindsight inside Studio: the Knowledge screen, the agents' context
 * contribution and the `knowledge.*` tools all come through here.
 *
 * Every query checks: the user (the single local user), the project filter, the agent, the
 * audience (the local user or an external model), the allowed sources and banks, the privacy
 * mode. What is not allowed is dropped BEFORE it is returned (counted by reason, never logged).
 *
 * Recall needs no LLM (Hindsight's embedder and reranker are local); reflect does and may be slow
 * or busy while an ingest runs. Almost all of a recall's time is Hindsight's cross-encoder, which
 * scores one recall at a time (ONNX `max_concurrent=1`): banks asked in parallel only queue there,
 * and their own time limits all run out together (measured on a local Hindsight). So
 * banks go through one gate (`recallParallel`, default 1: one after another, documents and Jira
 * interleaved) under ONE time limit for the whole question (`recallTimeoutMs`, default 30 s); a
 * bank not reached in time is `skipped` and the banks already answered still count (`partial`).
 * K-422: at the gate a person's question goes before the agents', and questions take turns bank by
 * bank. K-423: a caller may watch the answer grow (`onPartial`). K-424: the last searches are kept
 * with their times (`searches`), without the question or anything found.
 * A cache (normalised query + bank + filters; a deeper answer also serves a shallower question)
 * and the sharing of identical questions in flight keep repeats off Hindsight; a per-task budget
 * caps the rest. If Hindsight cannot be reached the answer says so (`unavailable`) and nothing
 * else stops; a change in reachability seen by a recall is announced (`onAvailability`, K-244).
 * A caller that goes away (`signal`) stops waiting at once; the Hindsight request itself is
 * stopped only when no other caller shares it, and a cancelled answer is neither cached nor
 * counted as a failure (K-240).
 *
 * Nothing here logs knowledge text: logs carry ids, codes and counts.
 */
import { randomUUID } from 'node:crypto';
import {
  KnowledgeDocumentId,
  KnowledgeLogicalArea,
  KnowledgeSourceKind,
  Timestamp,
} from '@studio/contracts';
import type {
  KnowledgeActivity,
  KnowledgeAgentAccess,
  KnowledgeAppliedScope,
  KnowledgeAudience,
  KnowledgeBankQuery,
  KnowledgeCitedDocument,
  KnowledgeDocKind,
  KnowledgeDocumentInfo,
  KnowledgeErrorCode,
  KnowledgeFact,
  KnowledgeFilterReason,
  KnowledgeGatewayDocument,
  KnowledgeGatewayLimits,
  KnowledgeGatewayStatus,
  KnowledgeHealth,
  KnowledgePermittedBank,
  KnowledgePrivacyMode,
  KnowledgePrivacyState,
  KnowledgeQueryStatus,
  KnowledgeReflectResponse,
  KnowledgeSearchTiming,
  KnowledgeSearchTimings,
  KnowledgeSettings,
  KnowledgeSourceRole,
  KnowledgeStage,
  KnowledgeStageStatus,
  KnowledgeVerification,
  SourceContentPolicy,
} from '@studio/contracts';
import type { Logger } from '../logger.ts';
import type { GatewayStore } from './gateway-store.ts';
import { KnowledgeServiceError } from './hindsight.ts';
import type { DetailedRecall, HindsightClient, RecallHit } from './hindsight.ts';
import { onlyPlaceholders, stripCodeBlocks } from './local-guard.ts';
import {
  byRolePriority,
  factRoleOf,
  knowledgeRecordStatusOf,
  knowledgeRoleOf,
  roleOfInfo,
} from './roles.ts';
import {
  codeSourceOfBank,
  codeSourceOfDocument,
  codeSourceOn,
  DEFAULT_CODE_SOURCE,
} from './code-source.ts';
import type { CodeSourceConfig } from './code-source.ts';
import { bankOf } from './metadata.ts';
import type { ProfileWatch } from './profile.ts';
import type { DocRow, KnowledgeStore, SourceRow } from './store.ts';

/**
 * Default number of bank recalls in flight at once. Hindsight's reranker scores one recall at a
 * time, so more only queues there (measured: 3 banks in parallel take as long as one after
 * another, and every bank waits for the slowest).
 */
export const DEFAULT_RECALL_PARALLEL = 1;
/**
 * K-367: the time limit of one question, by the number of banks it still has to ask (answers in
 * the cache cost nothing). Banks are asked one after another, so one fixed limit starves the
 * banks at the end of the queue as soon as more are attached: `limit` covers two banks, every
 * further bank adds half of it, and the whole never exceeds four times `limit`.
 * K-394: nor two minutes, unless `limit` itself is longer. With the 30 s the limit used to be
 * nothing changes (ten banks: 120 s); with today's 2 min a question takes 2 min, not 8.
 */
export const QUESTION_TIME_MAX_MS = 120_000;
export function questionTimeLimit(limit: number, banksToAsk: number): number {
  const extra = Math.max(0, banksToAsk - 2);
  return Math.min(limit * 4, limit + (extra * limit) / 2, Math.max(limit, QUESTION_TIME_MAX_MS));
}
/** A bank is not started with less time left than this (or half the limit if smaller). */
export const MIN_BANK_MS = 2_000;
/**
 * The two recall tiers of agents: `fast` first (the context step, a plain `knowledge.recall`),
 * `deep` on demand (`knowledge.recall` with `depth: "deep"`; the Knowledge screen's default).
 * Hindsight maps the budget to its reranker candidate cap (`HINDSIGHT_API_RERANKER_MAX_CANDIDATES_LOW`,
 * PERFORMANCE §8.1): the cross-encoder is nearly all of a recall's time.
 */
export const FAST_BUDGET = 'low';
export const DEEP_BUDGET = 'mid';
/** Budgets from shallow to deep: a cached deeper answer serves a shallower question. */
const BUDGETS = ['low', 'mid', 'high'] as const;
type RecallBudget = (typeof BUDGETS)[number];
/** Cache entries kept (oldest dropped). */
export const CACHE_MAX = 200;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** K-424: searches whose times are kept (oldest dropped); in memory only. */
export const RECENT_SEARCHES_MAX = 100;
/** Text of one fact given to an agent, and of a document through `knowledge.source`. */
export const AGENT_FACT_MAX = 1500;
export const AGENT_DOCUMENT_MAX = 12_000;
export const USER_DOCUMENT_MAX = 100_000;
/** How long the resolved list of attached banks (patterns) is reused. */
const ATTACHED_TTL_MS = 60_000;
/** Budgets of finished tasks are forgotten after this long. */
const BUDGET_TTL_MS = 6 * 60 * 60_000;

const now = (): string => new Date().toISOString();

export interface GatewayOptions {
  client: HindsightClient;
  store: KnowledgeStore;
  gstore: GatewayStore;
  profile: ProfileWatch;
  logger: Logger;
  bankPrefix: string;
  /** `STUDIO_KNOWLEDGE_ATTACHED_BANKS`: ids and `prefix*` patterns. */
  attached: readonly string[];
  limits: KnowledgeGatewayLimits;
  /** Bank recalls in flight at once (`STUDIO_KNOWLEDGE_RECALL_PARALLEL`, default 1). */
  recallParallel?: number;
  /** K-222 guard switch (`STUDIO_KNOWLEDGE_STRIP_LOCAL_CODE_BLOCKS`). */
  stripLocalCodeBlocks: boolean;
  /** K-350: which source of code knowledge is read (default: Studio's own, no named banks). */
  codeSource?: CodeSourceConfig | undefined;
  /** Hindsight health (the module's own check). */
  health: () => Promise<KnowledgeHealth>;
  /**
   * K-244: a recall saw Hindsight's reachability change (a connection failure, or an answer after
   * one). Called on a change only; the module announces it so the screens read the status again.
   */
  onAvailability?: (available: boolean) => void;
  clock?: () => number;
}

/** Stage progress of one recall (the task flow turns it into `knowledge.activity`). */
export type StageHook = (
  stage: KnowledgeStage,
  status: KnowledgeStageStatus,
  code: string | null,
  counts: KnowledgeActivity['counts'],
) => void;

export interface RecallInput {
  query: string;
  areas?: readonly KnowledgeLogicalArea[] | undefined;
  domains?: readonly string[] | undefined;
  projects?: readonly string[] | undefined;
  sourceIds?: readonly string[] | undefined;
  banks?: readonly string[] | undefined;
  budget?: 'low' | 'mid' | 'high' | undefined;
  /** The whole question's time limit (all banks, queue included); default `recallTimeoutMs`. */
  timeLimitMs?: number | undefined;
  maxResults?: number | undefined;
  privacyMode: KnowledgePrivacyMode;
  audience: KnowledgeAudience;
  agentId?: string | null | undefined;
  /** Counts against this task's budget (the root agent run); null: no budget. */
  budgetKey?: string | null | undefined;
  /** Stable labels within this scope (a conversation or `run:<root>`); null: per answer. */
  labelScope?: string | null | undefined;
  /** The answer's id (K-241: the Knowledge screen's own); default a new one. */
  queryId?: string | undefined;
  /**
   * The caller went away (K-240): it stops waiting at once; a Hindsight request shared with other
   * callers goes on for them. A cancelled recall caches nothing and is no failure.
   */
  signal?: AbortSignal | undefined;
  onStage?: StageHook | undefined;
  /**
   * K-423: the answer from the banks that answered so far (`partial`), whenever a bank adds to it
   * and others are still out. The whole answer is the returned one. Labels keep their numbers.
   */
  onPartial?: ((soFar: RecallResult) => void) | undefined;
}

/** A cited document with its numeric label (for the usage log). */
export interface CitedDoc extends KnowledgeCitedDocument {
  n: number;
}

export interface RecallResult {
  queryId: string;
  status: KnowledgeQueryStatus;
  facts: KnowledgeFact[];
  documents: CitedDoc[];
  banks: KnowledgeBankQuery[];
  filtered: Partial<Record<KnowledgeFilterReason, number>>;
  cached: boolean;
  durationMs: number;
  applied: KnowledgeAppliedScope;
  budgetLeft: number | null;
}

interface BankEntry extends KnowledgePermittedBank {
  /** Studio source rows writing to this bank. */
  rows: SourceRow[];
}

interface CacheEntry {
  at: number;
  value: DetailedRecall;
}

/** One Hindsight recall in flight, shared by every caller asking the same (K-239, K-240). */
interface Inflight {
  promise: Promise<DetailedRecall>;
  /** Stops the request: only when the last caller still waiting has gone away. */
  controller: AbortController;
  /** Callers waiting for it now. */
  waiters: number;
  /** Its place at the gate; a person joining an agent's request brings it forward. */
  turn: Turn;
  /** Until when somebody waits for it, and the longest limit among them: a later caller extends. */
  deadline: number;
  limit: number;
}

/** The context step's question: the task's opening, not the whole task (see `recallQuery`). */
export const CONTEXT_QUERY_MAX = 300;

/**
 * A short recall question from a long task text. Hindsight's cross-encoder scores the question
 * together with every candidate (100 per bank, 512 tokens per pair): a 1000-character task as
 * the question makes every pair longer and the recall slower, and pushes the candidate's own text
 * out of the pair. The task's first sentences up to `max` characters, cut at a word boundary.
 */
export function recallQuery(task: string, max = CONTEXT_QUERY_MAX): string {
  const text = task.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const sentence = head.search(/[.!?…](?=\s)[^.!?…]*$/);
  if (sentence >= max / 2) return head.slice(0, sentence + 1);
  const space = head.lastIndexOf(' ');
  return space >= max / 2 ? head.slice(0, space) : head;
}

/** The stricter of two content policies. */
const stricter = (a: SourceContentPolicy, b: SourceContentPolicy): SourceContentPolicy =>
  a === 'local_only' || b === 'local_only' ? 'local_only' : 'external_model_allowed';

const policyOfName = (bank: string): SourceContentPolicy =>
  bank.endsWith('-local') ? 'local_only' : 'external_model_allowed';

/** K-232 / K-235: privacy modes, higher is stricter. */
const STRICTNESS: Record<KnowledgePrivacyMode, number> = {
  company_and_code_derived: 0,
  company_allowed: 1,
  full_local: 2,
};

/** K-221 / K-222: what an external model may receive from a bank of this policy. */
export function agentAccess(
  mode: KnowledgePrivacyMode,
  policy: SourceContentPolicy,
): KnowledgeAgentAccess {
  if (mode === 'full_local') return 'denied';
  if (policy === 'external_model_allowed') return 'allowed';
  return mode === 'company_and_code_derived' ? 'code_derived_only' : 'denied';
}

/**
 * The cache key of a question: case, spaces and dotted/dotless i folded (with Turkish rules
 * "FAVORI" lowers to "favorı", with English rules "İ" keeps its dot).
 */
export function normalizeQuery(query: string): string {
  return query.toLocaleLowerCase('tr').replace(/ı/g, 'i').replace(/\s+/g, ' ').trim();
}

/** Document kind from the id and the metadata (K-202, K-203, K-215). */
export function docKindOf(
  sourceType: KnowledgeSourceKind | null,
  documentId: string,
  meta: Record<string, string>,
): KnowledgeDocKind {
  if (sourceType !== 'git' && !documentId.startsWith('git/')) return 'document';
  if (meta.jira_key || /^git\/[^/]+\/changes\/[^/]+\.md$/.test(documentId)) return 'code_change';
  if (meta.generator || /\/company-knowledge\/services\//.test(documentId)) return 'code_generated';
  return 'code_direct';
}

function verificationOf(
  kind: KnowledgeDocKind,
  meta: Record<string, string>,
): KnowledgeVerification {
  if (meta.verification_status === 'unverified' || kind === 'code_generated') return 'unverified';
  return 'source';
}

const parseOr = <T>(
  schema: { safeParse(v: unknown): { success: boolean; data?: T } },
  v: unknown,
) => {
  const parsed = schema.safeParse(v);
  return parsed.success ? (parsed.data as T) : null;
};

function sectionOf(hit: RecallHit, meta: Record<string, string>): { section: string | null } {
  const refs = meta.source_refs;
  if (refs) {
    const first = refs.split(/[,;\n]/)[0]?.trim();
    if (first) return { section: first.slice(0, 300) };
  }
  const n = /_(\d+)$/.exec(hit.chunkId ?? '');
  if (n && Number(n[1]) > 0) return { section: `parça ${Number(n[1]) + 1}` };
  return { section: null };
}

/** The question's time limit passed while a bank was queued or answering (#334). */
class DeadlineReached extends Error {
  constructor() {
    super('recall time limit reached');
    this.name = 'DeadlineReached';
  }
}

/** The caller of this recall went away (its signal aborted). */
class RecallCancelled extends Error {
  constructor() {
    super('recall cancelled by its caller');
    this.name = 'RecallCancelled';
  }
}

/** A bank whose turn came too late to finish within the question's time limit. */
class BankSkipped extends Error {
  constructor() {
    super('bank skipped: no time left');
    this.name = 'BankSkipped';
  }
}

/** Who waits at the gate: which question, and whether a person looks at a screen for it. */
interface Turn {
  question: string;
  person: boolean;
}

/**
 * The gate of the bank recalls: at most `size` at once. K-422: not first come, first served. One
 * question brings all its banks at once, so a run's searches used to keep a person waiting past
 * the time limit. A person's question goes before the agents'; among equals the question that has
 * waited longest, counted from its last turn (or from its arrival). So a question that brings ten
 * banks at once and one that asks them one after another get the same share.
 */
class Gate {
  readonly size: number;
  #free: number;
  /** A running count, for "since when". */
  #tick = 0;
  /** In order of arrival. */
  readonly #waiting: { turn: Turn; go: () => void }[] = [];
  /** Since when each question waits, while it has banks here. */
  readonly #questions = new Map<string, { since: number; banks: number }>();
  constructor(size: number) {
    this.size = size;
    this.#free = size;
  }
  get running(): number {
    return this.size - this.#free;
  }
  get waiting(): number {
    return this.#waiting.length;
  }
  async run<T>(turn: Turn, work: () => Promise<T>): Promise<T> {
    const question = this.#questions.get(turn.question) ?? { since: this.#now(), banks: 0 };
    this.#questions.set(turn.question, question);
    question.banks += 1;
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((go) => this.#waiting.push({ turn, go }));
    question.since = this.#now();
    try {
      return await work();
    } finally {
      // Whoever came while this bank was searched goes before this question's next one.
      question.since = this.#now();
      question.banks -= 1;
      if (question.banks === 0) this.#questions.delete(turn.question);
      const next = this.#next();
      if (next) next.go();
      else this.#free += 1;
    }
  }
  #next(): { go: () => void } | undefined {
    let best = 0;
    for (let i = 1; i < this.#waiting.length; i += 1)
      if (this.#before(this.#waiting[i]!.turn, this.#waiting[best]!.turn)) best = i;
    return this.#waiting.splice(best, 1)[0];
  }
  #before(a: Turn, b: Turn): boolean {
    if (a.person !== b.person) return a.person;
    return this.#since(a) < this.#since(b);
  }
  #since(turn: Turn): number {
    return this.#questions.get(turn.question)?.since ?? 0;
  }
  #now(): number {
    this.#tick += 1;
    return this.#tick;
  }
}

export class KnowledgeGateway {
  readonly #o: GatewayOptions;
  readonly #clock: () => number;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #budgets = new Map<string, { used: number; at: number }>();
  /** Identical bank recalls in flight share one Hindsight request. */
  readonly #inflight = new Map<string, Inflight>();
  readonly #gate: Gate;
  /** K-367: the question (a running count) in which each bank last answered. */
  readonly #answeredAt = new Map<string, number>();
  #turn = 0;
  #attached: { at: number; banks: string[] } | null = null;
  /** K-244: Hindsight's reachability as last seen (status or recall); null: not yet seen. */
  #available: boolean | null = null;
  /** K-424: the times of the last searches, newest last. */
  readonly #searches: KnowledgeSearchTiming[] = [];

  constructor(options: GatewayOptions) {
    this.#o = options;
    this.#clock = options.clock ?? Date.now;
    this.#gate = new Gate(Math.max(1, options.recallParallel ?? DEFAULT_RECALL_PARALLEL));
  }

  /**
   * K-422: one bank searched outside `recall` (the skill workspace's own helper, whose request
   * Studio only forwards). It takes its turn at the same gate as an agent's question, so it cannot
   * pass a person who waits at a screen; `limitMs`, `search`'s own limit, starts at its turn. Its
   * time is kept with the others' (K-424).
   */
  async direct<T>(
    input: { bank: string; budget: RecallBudget; limitMs: number; signal: AbortSignal },
    /** `kept: false`: no search (the service knows no such bank), so no time is kept. */
    search: () => Promise<{ value: T; ok: boolean; hits: number; kept?: boolean }>,
  ): Promise<T> {
    const queryId = randomUUID();
    const started = this.#clock();
    let turnAt: number | null = null;
    const note = (status: KnowledgeBankQuery['status'], hits: number): void => {
      const now = this.#clock();
      const durationMs = Math.max(0, now - started);
      this.#keep({
        queryId,
        at: new Date(started).toISOString(),
        by: 'skill',
        budget: input.budget,
        status: status !== 'ok' ? 'unavailable' : hits > 0 ? 'ok' : 'empty',
        durationMs,
        limitMs: input.limitMs,
        banks: [
          {
            bank: input.bank,
            status,
            code: null,
            durationMs,
            hits,
            waitedMs: Math.max(0, (turnAt ?? now) - started),
          },
        ],
      });
    };
    try {
      const found = await this.#gate.run({ question: queryId, person: false }, () => {
        // The helper was stopped while it waited: nobody reads this answer.
        input.signal.throwIfAborted();
        turnAt = this.#clock();
        return search();
      });
      if (found.kept !== false) note(found.ok ? 'ok' : 'failed', found.hits);
      return found.value;
    } catch (err) {
      note(input.signal.aborted ? 'skipped' : 'failed', 0);
      throw err;
    }
  }

  /** K-424: the last searches with their times, newest first: bank names, codes and numbers. */
  searches(): KnowledgeSearchTimings {
    return {
      items: this.#searches.toReversed(),
      gate: {
        running: this.#gate.running,
        waiting: this.#gate.waiting,
        parallel: this.#gate.size,
      },
    };
  }

  get limits(): KnowledgeGatewayLimits {
    return this.#o.limits;
  }

  get store(): GatewayStore {
    return this.#o.gstore;
  }

  /* ------------------------------------------------------------- settings */

  /**
   * The settings of a conversation (or the global default) and the privacy mode of a run given
   * these skills: the conversation's explicit mode wins; else the strictest skill's (`full_local`,
   * then `company_allowed`, then `company_and_code_derived`; K-232); else the default.
   * `inherited`: the skill sets of the runs above a delegated run; the run takes the strictest of
   * its own mode and theirs, so it is never more permissive than its parent (K-235).
   */
  effective(
    conversationId: string | null,
    skills: readonly string[] = [],
    inherited: ReadonlyArray<readonly string[]> = [],
  ): {
    settings: KnowledgeSettings;
    overrides: Partial<KnowledgeSettings>;
    inherited: boolean;
    privacy: KnowledgePrivacyState;
  } {
    const global = this.#o.gstore.globalSettings();
    const overrides =
      conversationId !== null ? this.#o.gstore.conversationOverrides(conversationId) : null;
    const settings: KnowledgeSettings = { ...global, ...(overrides ?? {}) };
    let privacy: KnowledgePrivacyState = {
      mode: settings.privacyMode,
      source: overrides?.privacyMode !== undefined ? 'conversation' : 'default',
      skills: [],
      codeDerivedActive: false,
    };
    if (overrides?.privacyMode === undefined && skills.length > 0) {
      const modes = this.#o.gstore.skillModes(skills);
      const pick = (mode: KnowledgePrivacyMode) =>
        [...modes].filter(([, m]) => m === mode).map(([s]) => s);
      const local = pick('full_local');
      const code = pick('company_and_code_derived');
      const allowed = pick('company_allowed');
      // K-221 / K-232: the strictest skill wins, whatever the default.
      const chosen: [KnowledgePrivacyMode, string[]] | null =
        local.length > 0
          ? ['full_local', local]
          : allowed.length > 0
            ? ['company_allowed', allowed]
            : code.length > 0
              ? ['company_and_code_derived', code]
              : null;
      if (chosen)
        privacy = { mode: chosen[0], source: 'skill', skills: chosen[1], codeDerivedActive: false };
    }
    for (const parent of inherited) {
      const up = this.effective(conversationId, parent).privacy;
      if (STRICTNESS[up.mode] > STRICTNESS[privacy.mode]) privacy = up;
    }
    privacy.codeDerivedActive = privacy.mode === 'company_and_code_derived';
    return {
      settings: { ...settings, privacyMode: privacy.mode },
      overrides: overrides ?? {},
      inherited: overrides === null,
      privacy,
    };
  }

  /* ---------------------------------------------------------------- banks */

  get #codeSource(): CodeSourceConfig {
    return this.#o.codeSource ?? DEFAULT_CODE_SOURCE;
  }

  /** `unresolved`: patterns could not be listed and nothing earlier is known (K-233). */
  async #attachedBanks(signal?: AbortSignal): Promise<{ banks: string[]; unresolved: boolean }> {
    const patterns = this.#o.attached;
    if (patterns.length === 0) return { banks: [], unresolved: false };
    const exact = patterns.filter((p) => !p.endsWith('*'));
    const prefixes = patterns.filter((p) => p.endsWith('*')).map((p) => p.slice(0, -1));
    if (prefixes.length === 0) return { banks: exact, unresolved: false };
    if (this.#attached && this.#clock() - this.#attached.at < ATTACHED_TTL_MS)
      return { banks: this.#attached.banks, unresolved: false };
    let listed: string[];
    try {
      listed = await this.#o.client.listBanks(signal);
    } catch {
      // K-233: unreachable. The last resolved list (if any) stands; else only the exact names, and
      // the caller learns the patterns are unresolved (Hindsight down is not "no bank permitted").
      if (this.#attached) return { banks: this.#attached.banks, unresolved: false };
      return { banks: exact, unresolved: true };
    }
    const banks = [
      ...new Set([...exact, ...listed.filter((b) => prefixes.some((p) => b.startsWith(p)))]),
    ];
    this.#attached = { at: this.#clock(), banks };
    return { banks, unresolved: false };
  }

  /** Every bank this Studio may read, with its access under `mode`. */
  async permittedBanks(mode: KnowledgePrivacyMode, signal?: AbortSignal): Promise<BankEntry[]> {
    return (await this.#permitted(mode, signal)).entries;
  }

  async #permitted(
    mode: KnowledgePrivacyMode,
    signal?: AbortSignal,
  ): Promise<{ entries: BankEntry[]; unresolved: boolean }> {
    const byBank = new Map<string, BankEntry>();
    for (const row of this.#o.store.sources()) {
      if (row.state !== 'active') continue;
      const bank = bankOf(this.#o.bankPrefix, row);
      const entry =
        byBank.get(bank) ??
        ({
          bank,
          origin: 'source',
          contentPolicy: row.contentPolicy,
          sourceIds: [],
          kinds: [],
          active: false,
          agentAccess: 'denied',
          documentCount: null,
          rows: [],
        } satisfies BankEntry);
      entry.rows.push(row);
      entry.sourceIds.push(row.id);
      if (!entry.kinds.includes(row.kind)) entry.kinds.push(row.kind);
      entry.active ||= row.enabled;
      entry.contentPolicy = stricter(entry.contentPolicy, row.contentPolicy);
      byBank.set(bank, entry);
    }
    const attached = await this.#attachedBanks(signal);
    for (const bank of attached.banks) {
      const known = byBank.get(bank);
      if (known) {
        // Explicitly attached: read even when its local sources are off.
        known.active = true;
        continue;
      }
      byBank.set(bank, {
        bank,
        origin: 'attached',
        contentPolicy: policyOfName(bank),
        sourceIds: [],
        kinds: [],
        active: true,
        agentAccess: 'denied',
        documentCount: null,
        rows: [],
      });
    }
    const codeSource = this.#codeSource;
    for (const entry of byBank.values()) {
      // K-350: a bank that is wholly one source of code knowledge is asked only while that
      // source is switched on. What it holds stays; only the reading stops.
      const whole = codeSourceOfBank(entry.bank, entry.rows, codeSource);
      if (whole !== null) {
        entry.codeSource = whole;
        entry.codeSourceActive = codeSourceOn(codeSource.mode, whole);
      }
      entry.agentAccess = agentAccess(mode, entry.contentPolicy);
      if (entry.origin === 'source') entry.documentCount = this.#o.store.countBank(entry.bank);
    }
    return {
      entries: [...byBank.values()].sort((a, b) => a.bank.localeCompare(b.bank)),
      unresolved: attached.unresolved,
    };
  }

  static view(entry: BankEntry): KnowledgePermittedBank {
    const { rows: _rows, ...view } = entry;
    return view;
  }

  /* --------------------------------------------------------------- status */

  /** K-244: a recall saw Hindsight reachable or not; a change is announced. */
  #seen(available: boolean): void {
    if (this.#available === available) return;
    this.#available = available;
    try {
      this.#o.onAvailability?.(available);
    } catch (err) {
      this.#o.logger.warn(
        { errorName: err instanceof Error ? err.name : typeof err },
        'knowledge availability could not be announced',
      );
    }
  }

  async status(): Promise<KnowledgeGatewayStatus> {
    const health = await this.#o.health();
    // The caller reads it now: nothing to announce.
    this.#available = health.reachable;
    const defaults = this.#o.gstore.globalSettings();
    const banks = await this.permittedBanks(defaults.privacyMode);
    const sources = this.#o.store.sources();
    let documents = 0;
    let failed = 0;
    let lastSyncAt: string | null = null;
    for (const row of sources) {
      documents += this.#o.store.countInBank(row.id);
      const latest = this.#o.store.latestRun(row.id);
      if (latest && (latest.status === 'failed' || latest.status === 'interrupted')) failed += 1;
      const last = this.#o.store.lastCompleted(row.id);
      if (last && (lastSyncAt === null || last > lastSyncAt)) lastSyncAt = last;
    }
    const profile = health.profile;
    return {
      enabled: true,
      available: health.reachable,
      health: health.status,
      version: health.version,
      profile: profile?.active ?? 'unknown',
      profileVerifiedLocal: profile?.verified === true && profile.active === 'local',
      ...(health.profileReadable === undefined ? {} : { profileReadable: health.profileReadable }),
      codePolicy: health.codePolicy,
      codeSource: this.#codeSource.mode,
      banks: banks.map(KnowledgeGateway.view),
      sync: {
        sources: sources.length,
        enabledSources: sources.filter((s) => s.enabled && s.state === 'active').length,
        documents,
        activeRuns: this.#o.store.activeRuns().length,
        failedSources: failed,
        lastSyncAt,
      },
      defaults,
      limits: this.#o.limits,
      error: health.error,
      checkedAt: now(),
    };
  }

  /* --------------------------------------------------------------- budget */

  budgetLeft(key: string | null | undefined): number | null {
    if (!key) return null;
    const used = this.#budgets.get(key)?.used ?? 0;
    return Math.max(0, this.#o.limits.queryBudget - used);
  }

  #spend(key: string): void {
    const at = this.#clock();
    for (const [k, v] of this.#budgets) if (at - v.at > BUDGET_TTL_MS) this.#budgets.delete(k);
    const entry = this.#budgets.get(key) ?? { used: 0, at };
    entry.used += 1;
    entry.at = at;
    this.#budgets.set(key, entry);
  }

  /** A cancelled recall gives its query back (K-240: a cancel is no spent query). */
  #refund(key: string): void {
    const entry = this.#budgets.get(key);
    if (entry && entry.used > 0) entry.used -= 1;
  }

  /* --------------------------------------------------------------- recall */

  #cacheKey(bank: string, query: string, tags: readonly string[], budget: string): string {
    return JSON.stringify([bank, normalizeQuery(query), [...tags].sort(), budget]);
  }

  #cachedAt(key: string): DetailedRecall | null {
    if (this.#o.limits.cacheTtlMs <= 0) return null;
    const entry = this.#cache.get(key);
    if (!entry) return null;
    if (this.#clock() - entry.at > this.#o.limits.cacheTtlMs) {
      this.#cache.delete(key);
      return null;
    }
    return entry.value;
  }

  /** A cached answer of this budget or a deeper one (a deeper recall saw at least as much). */
  #cached(
    bank: string,
    query: string,
    tags: readonly string[],
    budget: RecallBudget,
  ): DetailedRecall | null {
    for (const b of BUDGETS.slice(BUDGETS.indexOf(budget))) {
      const hit = this.#cachedAt(this.#cacheKey(bank, query, tags, b));
      if (hit) return hit;
    }
    return null;
  }

  #remember(key: string, value: DetailedRecall): void {
    if (this.#o.limits.cacheTtlMs <= 0) return;
    this.#cache.delete(key);
    this.#cache.set(key, { at: this.#clock(), value });
    while (this.#cache.size > CACHE_MAX) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  /** Drops every cached answer (a sync or a source change may have changed the banks). */
  clearCache(): void {
    this.#cache.clear();
  }

  async recall(input: RecallInput): Promise<RecallResult> {
    const started = this.#clock();
    const queryId = input.queryId ?? randomUUID();
    const areas = [...(input.areas ?? [])];
    const projects = [...(input.projects ?? [])];
    const selectedSources = [...(input.sourceIds ?? [])];
    const budget = input.budget ?? 'mid';
    const maxResults = input.maxResults ?? 10;
    const filtered: Partial<Record<KnowledgeFilterReason, number>> = {};
    const drop = (reason: KnowledgeFilterReason, n = 1) =>
      (filtered[reason] = (filtered[reason] ?? 0) + n);
    const applied = (banks: string[]): KnowledgeAppliedScope => ({
      user: 'local',
      audience: input.audience,
      agentId: input.agentId ?? null,
      projects,
      areas,
      sourceIds: selectedSources,
      banks,
      privacyMode: input.privacyMode,
    });
    const result = (
      status: KnowledgeQueryStatus,
      rest: Partial<RecallResult> = {},
    ): RecallResult => ({
      queryId,
      status,
      facts: [],
      documents: [],
      banks: [],
      filtered,
      cached: false,
      durationMs: Math.max(0, this.#clock() - started),
      applied: applied([]),
      budgetLeft: this.budgetLeft(input.budgetKey),
      ...rest,
    });
    const stage = input.onStage ?? (() => {});
    let spent = false;
    // K-240: the caller went away. Nobody reads the answer; nothing is cached, the task's query
    // is given back, nothing is logged as a failure and Hindsight is not marked unavailable.
    const cancelled = (banks: KnowledgeBankQuery[] = [], asked: string[] = []): RecallResult => {
      if (spent && input.budgetKey) this.#refund(input.budgetKey);
      this.#o.logger.info({ queryId, banks: banks.length }, 'knowledge recall cancelled');
      return result('unavailable', { banks, applied: applied(asked) });
    };
    if (input.signal?.aborted) return cancelled();

    /* permission filtering: which banks may answer this audience in this mode */
    stage('permission_filtering', 'started', input.privacyMode, null);
    if (input.audience === 'agent' && input.privacyMode === 'full_local') {
      stage('permission_filtering', 'completed', 'privacy_full_local', null);
      return result('denied');
    }
    const permitted = await this.#permitted(input.privacyMode, input.signal);
    if (input.signal?.aborted) {
      stage('permission_filtering', 'skipped', 'cancelled', null);
      return cancelled();
    }
    const all = permitted.entries;
    const chosen: BankEntry[] = [];
    for (const entry of all) {
      if (!entry.active) continue;
      if (input.audience === 'agent' && entry.agentAccess === 'denied') {
        drop('bank_not_permitted');
        continue;
      }
      // K-350: this source of code knowledge is switched off; the bank is not asked.
      if (entry.codeSourceActive === false) {
        drop('code_source_off');
        continue;
      }
      if (input.banks && input.banks.length > 0 && !input.banks.includes(entry.bank)) continue;
      if (
        selectedSources.length > 0 &&
        entry.origin === 'source' &&
        !entry.sourceIds.some((id) => selectedSources.includes(id))
      )
        continue;
      chosen.push(entry);
    }
    // K-233, K-276: attached banks that could not be listed are missing, not forbidden; the
    // stage says the service was unreachable (as a failed bank group does), never "no banks".
    const unlisted = chosen.length === 0 && permitted.unresolved;
    stage(
      'permission_filtering',
      unlisted ? 'failed' : 'completed',
      chosen.length > 0 ? 'banks' : unlisted ? 'knowledge_unavailable' : 'no_banks',
      {
        facts: 0,
        documents: chosen.length,
        filtered: all.length - chosen.length,
      },
    );
    if (chosen.length === 0) {
      if (permitted.unresolved) this.#seen(false);
      return result(permitted.unresolved ? 'unavailable' : 'denied');
    }

    /* budget: a task may make `queryBudget` recalls; answers from the cache are free */
    const tags = areas.map((a) => `area:${a}`);
    const queryText = [input.query, ...(input.domains ?? [])].join(' ').slice(0, 1000);
    const keys = new Map(
      chosen.map((e) => [e.bank, this.#cacheKey(e.bank, queryText, tags, budget)]),
    );
    const allCached = chosen.every((e) => this.#cached(e.bank, queryText, tags, budget) !== null);
    if (input.budgetKey && !allCached) {
      if ((this.budgetLeft(input.budgetKey) ?? 1) <= 0) return result('budget_exhausted');
      this.#spend(input.budgetKey);
      spent = true;
    }

    /*
     * Recall through the gate (one bank at a time by default), documents and Jira interleaved,
     * all under ONE time limit for the question: a bank gets what is left of it, a bank not
     * started in time is skipped, and the banks already answered are kept.
     */
    // K-367: the limit grows with the banks still to be asked (cached answers are free).
    const toAsk = chosen.filter(
      (e) => this.#cached(e.bank, queryText, tags, budget) === null,
    ).length;
    // A caller that names its own limit keeps it (the context step waits no longer than that).
    const limit = input.timeLimitMs ?? questionTimeLimit(this.#o.limits.recallTimeoutMs, toAsk);
    const deadline = started + limit;
    // K-422: this question's place at the gate; a person who looks at a screen goes first.
    const person = input.audience === 'user';
    // #334: the time limit counts from the question, not from a bank's turn at the gate (shared
    // with every other run): a bank still queued or still answering at the deadline is let go.
    let expire: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      expire = setTimeout(() => reject(new DeadlineReached()), Math.max(0, deadline - started));
    });
    expired.catch(() => {});
    const isJira = (e: BankEntry) =>
      e.kinds.includes('jira') || (e.kinds.length === 0 && e.bank.includes('jira'));
    const jiraBanks = chosen.filter(isJira);
    const otherBanks = chosen.filter((e) => !isJira(e));
    const queries: KnowledgeBankQuery[] = [];
    const answers = new Map<string, DetailedRecall>();
    // K-244: what this recall learnt about Hindsight's reachability.
    let reached = false;
    let unreachable = false;
    const scope = input.labelScope ?? null;
    const local = new Map<string, number>(); // labels of an answer without a scope
    /**
     * The answer from the banks that answered so far. `last`: every bank is done with; only then
     * are the stages told. K-423: a document keeps its number from one call to the next.
     */
    const compose = (last: boolean): RecallResult => {
      const tell: StageHook = last ? stage : () => {};
      const counted = { ...filtered };
      const dropped = (reason: KnowledgeFilterReason): void => {
        counted[reason] = (counted[reason] ?? 0) + 1;
      };
      const failed =
        queries.filter(
          (q) => q.status === 'failed' || q.status === 'timeout' || q.status === 'skipped',
        ).length + (permitted.unresolved ? 1 : 0);
      /* source verification and permission filtering of every fact */
      tell('source_verification', 'started', null, null);
      const docs = new Map<string, CitedDoc>();
      const facts: (KnowledgeFact & { area: string | null })[] = [];
      const resolve = (
        entry: BankEntry,
        hit: RecallHit,
      ): { doc: CitedDoc; text: string } | { reason: KnowledgeFilterReason } => {
        const documentId = parseOr<string>(KnowledgeDocumentId, hit.documentId);
        if (!documentId) return { reason: 'unknown_document' };
        const meta = hit.metadata;
        const sourceType = parseOr<KnowledgeSourceKind>(KnowledgeSourceKind, meta.source_type);
        const policy = stricter(
          entry.contentPolicy,
          meta.content_policy === 'local_only' ? 'local_only' : 'external_model_allowed',
        );
        // Studio's own record of the document (source URL, exclusion, the source's switch).
        const row: DocRow | undefined = this.#o.store.docForBank(
          entry.bank,
          documentId,
          entry.sourceIds,
        );
        const sourceId = row?.sourceId ?? meta.source_id ?? null;
        const source = sourceId ? this.#o.store.source(sourceId) : undefined;
        if (source && (!source.enabled || source.state !== 'active') && entry.origin === 'source')
          return { reason: 'source_disabled' };
        if (source && (!source.enabled || source.state !== 'active') && entry.origin === 'attached')
          return { reason: 'source_disabled' };
        if (row && (row.userExcluded || row.status !== 'synced'))
          return { reason: 'document_excluded' };
        if (!row && entry.origin === 'source') return { reason: 'unknown_document' };
        if (selectedSources.length > 0 && (!sourceId || !selectedSources.includes(sourceId)))
          return { reason: 'source_not_selected' };
        const area = parseOr<KnowledgeLogicalArea>(KnowledgeLogicalArea, meta.area ?? row?.area);
        if (areas.length > 0 && (!area || !areas.includes(area)))
          return { reason: 'area_not_selected' };
        const project = meta.project ?? row?.project ?? null;
        if (projects.length > 0 && (!project || !projects.includes(project)))
          return { reason: 'project_not_selected' };
        const kind = docKindOf(sourceType, documentId, meta);
        // K-350: a code document of the source that is switched off (in a mixed bank) is dropped.
        const codeSource = codeSourceOfDocument({
          sourceType,
          documentId,
          metadata: meta,
          bank: entry.codeSource,
        });
        if (codeSource !== null && !codeSourceOn(this.#codeSource.mode, codeSource))
          return { reason: 'code_source_off' };
        let text = hit.text;
        if (input.audience === 'agent' && policy === 'local_only') {
          if (input.privacyMode !== 'company_and_code_derived') return { reason: 'local_only' };
          if (this.#o.stripLocalCodeBlocks) {
            const guarded = stripCodeBlocks(text);
            if (onlyPlaceholders(guarded.text)) return { reason: 'code_density' };
            text = guarded.text;
          }
        }
        const info: KnowledgeDocumentInfo = {
          documentId,
          bank: entry.bank,
          sourceId: sourceId && sourceId.length <= 128 ? sourceId : null,
          sourceType,
          docKind: kind,
          title: (row?.title ?? meta.title ?? null)?.slice(0, 300) ?? null,
          sourceUrl: row?.sourceUrl ?? null,
          version: (meta.version ?? row?.version ?? null)?.slice(0, 80) ?? null,
          updatedAt: parseOr<string>(Timestamp, meta.updated_at ?? row?.sourceUpdatedAt),
          area,
          project: project?.slice(0, 120) ?? null,
          domain: (meta.domain ?? row?.domain ?? null)?.slice(0, 120) ?? null,
          contentPolicy: policy,
          verification: verificationOf(kind, meta),
          codeDerived: codeSource !== null,
          known: row !== undefined,
          ...(codeSource !== null ? { codeSource } : {}),
        };
        // K-255: the source's role and record status, by rule from its own metadata.
        info.role = knowledgeRoleOf({ ...info, metadata: meta });
        info.recordStatus = knowledgeRecordStatusOf({ sourceType, metadata: meta });
        const key = `${entry.bank}\u0000${documentId}`;
        let doc = docs.get(key);
        if (!doc) {
          const n = scope
            ? this.#o.gstore.label(scope, info, now())
            : (local.get(key) ?? local.size + 1);
          local.set(key, n);
          doc = { ...info, label: `K${n}`, n, ...sectionOf(hit, meta) };
          docs.set(key, doc);
        }
        return { doc, text };
      };

      for (const entry of chosen) {
        const answer = answers.get(entry.bank);
        if (!answer) continue;
        for (const hit of answer.hits) {
          if (hit.type === 'observation') {
            const sources = (hit.sourceFactIds ?? [])
              .map((id) => answer.sourceFacts.get(id))
              .filter((f): f is RecallHit => f !== undefined);
            if (sources.length === 0) {
              dropped('unknown_document');
              continue;
            }
            // An observation blends its facts: one forbidden source drops it entirely.
            const resolved = sources.map((f) => resolve(entry, f));
            const denied = resolved.find((r) => 'reason' in r);
            if (denied && 'reason' in denied) {
              dropped(denied.reason);
              continue;
            }
            let text = hit.text;
            const anyLocal = resolved.some(
              (r) => 'doc' in r && r.doc.contentPolicy === 'local_only',
            );
            if (input.audience === 'agent' && anyLocal && this.#o.stripLocalCodeBlocks) {
              const guarded = stripCodeBlocks(text);
              if (onlyPlaceholders(guarded.text)) {
                dropped('code_density');
                continue;
              }
              text = guarded.text;
            }
            const refs = [...new Set(resolved.map((r) => ('doc' in r ? r.doc.label : '')))].filter(
              Boolean,
            );
            facts.push({
              id: hit.id.slice(0, 200) || randomUUID(),
              text:
                input.audience === 'agent' ? text.slice(0, AGENT_FACT_MAX) : text.slice(0, 4000),
              type: 'observation',
              verification: 'derived',
              refs: refs.slice(0, 20),
              score: hit.score ?? null,
              area: null,
            });
            continue;
          }
          const r = resolve(entry, hit);
          if ('reason' in r) {
            dropped(r.reason);
            continue;
          }
          facts.push({
            id: hit.id.slice(0, 200) || randomUUID(),
            text:
              input.audience === 'agent' ? r.text.slice(0, AGENT_FACT_MAX) : r.text.slice(0, 4000),
            type: hit.type === 'world' || hit.type === 'experience' ? hit.type : 'other',
            verification: r.doc.verification,
            refs: [r.doc.label],
            score: hit.score ?? null,
            area: r.doc.area,
          });
        }
      }
      // Relevance chooses WHICH facts are kept; the source role (K-255, §9 priority) orders them:
      // acceptance criteria and business rules first, AI suggestions last; relevance within a role.
      facts.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
      const roleOfLabel = new Map([...docs.values()].map((d) => [d.label, roleOfInfo(d)]));
      const factRole = (fact: KnowledgeFact): KnowledgeSourceRole =>
        factRoleOf(fact, (label) => roleOfLabel.get(label));
      const kept = facts.slice(0, maxResults).sort(byRolePriority(factRole));
      const usedLabels = new Set(kept.flatMap((f) => f.refs));
      const documents = [...docs.values()]
        .filter((d) => usedLabels.has(d.label))
        .sort(byRolePriority<CitedDoc>(roleOfInfo, (a, b) => a.n - b.n));
      const filteredCount = Object.values(counted).reduce((n, v) => n + (v ?? 0), 0);
      tell('source_verification', 'completed', documents.length > 0 ? 'found' : 'none_found', {
        facts: kept.length,
        documents: documents.length,
        filtered: filteredCount,
      });
      const byArea = (area: string) => kept.filter((f) => f.area === area);
      for (const [name, area] of [
        ['business_rules', 'business_rules'],
        ['regression_history', 'historical_defects'],
      ] as const) {
        const n = byArea(area);
        tell(name, 'completed', n.length > 0 ? 'found' : 'none_found', {
          facts: n.length,
          documents: new Set(n.flatMap((f) => f.refs)).size,
          filtered: 0,
        });
      }
      return {
        queryId,
        // K-233: a bank that did not answer makes "nothing found" partial, not empty.
        status: !last || failed > 0 ? 'partial' : kept.length === 0 ? 'empty' : 'ok',
        facts: kept.map(({ area: _area, ...fact }) => fact),
        documents,
        banks: [...queries],
        filtered: counted,
        cached: queries.every((q) => q.status === 'cached'),
        durationMs: Math.max(0, this.#clock() - started),
        applied: applied(chosen.map((c) => c.bank)),
        budgetLeft: this.budgetLeft(input.budgetKey),
      };
    };
    // K-240: this caller's cancel, raced against every bank it waits for.
    let onGone: (() => void) | undefined;
    const gone = new Promise<never>((_, reject) => {
      onGone = () => reject(new RecallCancelled());
      input.signal?.addEventListener('abort', onGone, { once: true });
    });
    gone.catch(() => {});
    const ask = async (entry: BankEntry): Promise<void> => {
      const key = keys.get(entry.bank)!;
      const hit = this.#cached(entry.bank, queryText, tags, budget);
      const t0 = this.#clock();
      if (hit) {
        answers.set(entry.bank, hit);
        queries.push({
          bank: entry.bank,
          status: 'cached',
          code: null,
          durationMs: 0,
          hits: hit.hits.length,
        });
        return;
      }
      if (input.signal?.aborted) {
        queries.push({
          bank: entry.bank,
          status: 'skipped',
          code: 'cancelled',
          durationMs: 0,
          hits: 0,
        });
        return;
      }
      let limitMs = 0;
      let askedAt = 0;
      // The same question to the same bank already on its way (another caller): share it.
      let flight = this.#inflight.get(key);
      const shared = flight !== undefined;
      /** K-422: how long the bank waited for its turn; a shared request's owner knows it. */
      const waited = (): { waitedMs?: number } =>
        shared ? {} : { waitedMs: Math.max(0, (askedAt > 0 ? askedAt : this.#clock()) - t0) };
      if (flight) {
        if (person) flight.turn.person = true;
        // Still waiting for its turn when the first caller's time ran out (a question asked again
        // for the banks that were not reached): it is asked for this caller, not skipped.
        flight.deadline = Math.max(flight.deadline, deadline);
        flight.limit = Math.max(flight.limit, limit);
      }
      if (!flight) {
        // The request's own signal: the callers share it, so no single caller's cancel stops it.
        const controller = new AbortController();
        const turn = { question: queryId, person };
        const own = { controller, waiters: 0, turn, deadline, limit } as Inflight;
        own.promise = this.#gate
          .run(own.turn, () => {
            limitMs = Math.min(own.limit, own.deadline - this.#clock());
            const floor = Math.min(MIN_BANK_MS, own.limit / 2);
            if (limitMs < floor || controller.signal.aborted) throw new BankSkipped();
            askedAt = this.#clock();
            return this.#o.client.recallDetailed(
              entry.bank,
              queryText,
              { budget, maxTokens: 2048, tags, timeoutMs: limitMs },
              controller.signal,
            );
          })
          .then((value) => {
            // K-240: a cancelled request caches nothing.
            if (!controller.signal.aborted) this.#remember(key, value);
            return value;
          })
          .finally(() => {
            if (this.#inflight.get(key) === own) this.#inflight.delete(key);
          });
        this.#inflight.set(key, own);
        flight = own;
      }
      const joined = flight;
      // The owner's own outcome is always awaited (a late rejection is no unhandled one).
      joined.promise.catch(() => {});
      joined.waiters += 1;
      let left = false;
      const leave = (cancel: boolean): void => {
        if (left) return;
        left = true;
        joined.waiters -= 1;
        // The last caller still waiting went away: nobody needs the answer, stop the request.
        if (cancel && joined.waiters === 0) {
          joined.controller.abort();
          if (this.#inflight.get(key) === joined) this.#inflight.delete(key);
        }
      };
      try {
        const value = await Promise.race([joined.promise, expired, gone]);
        answers.set(entry.bank, value);
        if (!shared) reached = true;
        queries.push({
          bank: entry.bank,
          status: shared ? 'cached' : 'ok',
          code: null,
          durationMs: Math.max(0, this.#clock() - t0),
          hits: value.hits.length,
          ...waited(),
        });
      } catch (err) {
        const elapsed = Math.max(0, this.#clock() - t0);
        if (err instanceof RecallCancelled || input.signal?.aborted) {
          // K-240: not a failure (no warning, no `failed`, Hindsight not marked unavailable).
          leave(true);
          queries.push({
            bank: entry.bank,
            status: 'skipped',
            code: 'cancelled',
            durationMs: elapsed,
            hits: 0,
          });
          return;
        }
        if (err instanceof DeadlineReached) {
          // Asked and not answered in time: timeout; still waiting for its turn: skipped.
          queries.push({
            bank: entry.bank,
            status: askedAt > 0 ? 'timeout' : 'skipped',
            code: askedAt > 0 ? 'knowledge_unavailable' : null,
            durationMs: elapsed,
            hits: 0,
            ...waited(),
          });
          this.#o.logger.warn(
            { bank: entry.bank, queryId, durationMs: elapsed },
            'knowledge recall let go at the time limit',
          );
          return;
        }
        if (err instanceof BankSkipped) {
          queries.push({
            bank: entry.bank,
            status: 'skipped',
            code: null,
            durationMs: elapsed,
            hits: 0,
            ...waited(),
          });
          this.#o.logger.warn({ bank: entry.bank, queryId }, 'knowledge recall skipped: no time');
          return;
        }
        const code: KnowledgeErrorCode =
          err instanceof KnowledgeServiceError ? err.code : 'knowledge_unavailable';
        const timedOut =
          code === 'knowledge_unavailable' &&
          limitMs > 0 &&
          this.#clock() - askedAt >= limitMs - 50;
        // K-244: no connection at all (not a slow bank, not an HTTP error of one bank).
        if (
          !timedOut &&
          err instanceof KnowledgeServiceError &&
          err.code === 'knowledge_unavailable' &&
          err.status === null
        )
          unreachable = true;
        queries.push({
          bank: entry.bank,
          status: timedOut ? 'timeout' : 'failed',
          code,
          durationMs: elapsed,
          hits: 0,
          ...waited(),
        });
        this.#o.logger.warn(
          { bank: entry.bank, code, durationMs: elapsed, queryId },
          'knowledge recall failed',
        );
      } finally {
        leave(false);
      }
    };
    // Queue order is the gate's order: documents and Jira alternate, so a time limit that runs out
    // still leaves an answer from each kind when it can.
    const alternating: BankEntry[] = [];
    for (let i = 0; i < Math.max(otherBanks.length, jiraBanks.length); i += 1) {
      if (otherBanks[i]) alternating.push(otherBanks[i]!);
      if (jiraBanks[i]) alternating.push(jiraBanks[i]!);
    }
    // K-367: before that, the banks that answered longest ago (or never) go first, so a limit
    // that runs out does not leave the same banks out question after question. Banks that last
    // answered together keep the alternating order.
    const turnOf = (e: BankEntry): number => this.#answeredAt.get(e.bank) ?? 0;
    const order = alternating
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => turnOf(a.entry) - turnOf(b.entry) || a.index - b.index)
      .map((item) => item.entry);
    // K-423: tells the answer so far once the banks that answered in this tick are all in. Not
    // for the last bank: that answer is the returned one.
    let over = false;
    let told = 0;
    const grown = (): void => {
      if (!input.onPartial) return;
      setImmediate(() => {
        if (over || input.signal?.aborted || answers.size === told) return;
        told = answers.size;
        // Outside the question's own promise: an error here would end the process, not the question.
        try {
          input.onPartial?.(compose(false));
        } catch (err) {
          this.#o.logger.warn(
            { queryId, errorName: err instanceof Error ? err.name : typeof err },
            'knowledge answer so far left out',
          );
        }
      });
    };
    const asked = new Map(order.map((entry) => [entry.bank, ask(entry).then(grown)]));
    const group = async (banks: BankEntry[], name: KnowledgeStage): Promise<void> => {
      if (banks.length === 0) {
        stage(name, 'skipped', 'no_banks', null);
        return;
      }
      stage(name, 'started', null, null);
      // K-394: a long wait shows how far it is ("4/10 banka"): one line per bank that is done
      // with (answered, timed out or skipped), until the last one ends the stage.
      let over = 0;
      const progress = (): void => {
        over += 1;
        if (over >= banks.length || input.signal?.aborted) return;
        stage(name, 'started', null, {
          facts: banks.reduce((n, b) => n + (answers.get(b.bank)?.hits.length ?? 0), 0),
          documents: 0,
          filtered: 0,
          banksDone: over,
          banksTotal: banks.length,
        });
      };
      await Promise.all(banks.map((b) => asked.get(b.bank)?.then(progress)));
      if (input.signal?.aborted) {
        stage(name, 'skipped', 'cancelled', null);
        return;
      }
      const ok = banks.filter((b) => answers.has(b.bank));
      const hits = ok.reduce((n, b) => n + (answers.get(b.bank)?.hits.length ?? 0), 0);
      stage(
        name,
        ok.length === 0 ? 'failed' : 'completed',
        ok.length === 0 ? 'knowledge_unavailable' : hits > 0 ? 'found' : 'none_found',
        {
          facts: hits,
          documents: 0,
          filtered: 0,
        },
      );
    };
    try {
      await Promise.all([group(jiraBanks, 'jira_records'), group(otherBanks, 'technical_docs')]);
    } finally {
      over = true;
      clearTimeout(expire);
      if (onGone) input.signal?.removeEventListener('abort', onGone);
    }
    if (input.signal?.aborted)
      return cancelled(
        queries,
        chosen.map((c) => c.bank),
      );
    // K-367: who answered in this question (one turn for all of them).
    this.#turn += 1;
    for (const bank of answers.keys()) this.#answeredAt.set(bank, this.#turn);
    // K-244: one answer from Hindsight shows it reachable; else a connection failure, or attached
    // banks that could not be listed, show it unreachable.
    if (reached) this.#seen(true);
    else if (unreachable || permitted.unresolved) this.#seen(false);
    const whole =
      answers.size === 0
        ? result('unavailable', { banks: queries, applied: applied(chosen.map((c) => c.bank)) })
        : compose(true);
    this.#noteSearch(whole, person, budget, limit, started);
    return whole;
  }

  /** K-424: keeps the times of a search. An answer wholly from the cache asked nobody. */
  #noteSearch(
    answer: RecallResult,
    person: boolean,
    budget: RecallBudget,
    limitMs: number,
    started: number,
  ): void {
    if (answer.cached) return;
    this.#keep({
      // The caller may name its question; what is not an id is not repeated here.
      queryId: UUID.test(answer.queryId) ? answer.queryId : randomUUID(),
      at: new Date(started).toISOString(),
      by: person ? 'person' : 'agent',
      budget,
      status: answer.status,
      durationMs: answer.durationMs,
      limitMs: Math.max(1, Math.round(limitMs)),
      banks: answer.banks,
    });
  }

  #keep(search: KnowledgeSearchTiming): void {
    this.#searches.push(search);
    if (this.#searches.length > RECENT_SEARCHES_MAX) this.#searches.shift();
  }

  /* --------------------------------------------------------------- reflect */

  /**
   * K-225: authorized reflect. Hindsight's LLM writes the answer: on the subscription profile the
   * bank's content goes to Claude. A `local_only` bank, and any bank under `full_local`, only on
   * a VERIFIED local profile. Studio never switches the profile. K-317: with code allowed to go to
   * Claude (`STUDIO_KNOWLEDGE_CODE_EXTERNAL=allow`) a `local_only` bank reflects on either profile;
   * `full_local` is the user's own choice and still needs a verified local profile.
   */
  async reflect(input: {
    query: string;
    bank: string;
    budget?: 'low' | 'mid';
    privacyMode: KnowledgePrivacyMode;
    signal?: AbortSignal;
  }): Promise<KnowledgeReflectResponse> {
    const started = this.#clock();
    const banks = await this.permittedBanks(input.privacyMode, input.signal);
    const entry = banks.find((b) => b.bank === input.bank && b.active);
    const profileStatus = await this.#o.profile.status();
    const verifiedLocal = profileStatus.verified && profileStatus.active === 'local';
    const base = {
      text: null,
      verification: 'derived' as const,
      documents: [],
      profile: profileStatus.active,
      durationMs: 0,
    };
    if (!entry) return { ...base, status: 'refused', code: 'knowledge_rejected' };
    if (
      !verifiedLocal &&
      (input.privacyMode === 'full_local' ||
        !this.#o.profile.permits(entry.contentPolicy, profileStatus))
    )
      return { ...base, status: 'refused', code: 'profile_not_local' };
    try {
      const answer = await this.#o.client.reflect(
        input.bank,
        input.query,
        { budget: input.budget ?? 'low', timeoutMs: this.#o.limits.reflectTimeoutMs },
        input.signal,
      );
      const docs = new Map<string, KnowledgeCitedDocument>();
      for (const fact of answer.basedOn) {
        const documentId = parseOr<string>(KnowledgeDocumentId, fact.documentId);
        if (!documentId || docs.has(documentId)) continue;
        const row = this.#o.store.docForBank(entry.bank, documentId, entry.sourceIds);
        const sourceType = parseOr<KnowledgeSourceKind>(
          KnowledgeSourceKind,
          fact.metadata.source_type,
        );
        const kind = docKindOf(sourceType, documentId, fact.metadata);
        const codeSource = codeSourceOfDocument({
          sourceType,
          documentId,
          metadata: fact.metadata,
          bank: entry.codeSource,
        });
        docs.set(documentId, {
          label: `K${docs.size + 1}`,
          documentId,
          bank: entry.bank,
          sourceId: row?.sourceId ?? null,
          sourceType,
          docKind: kind,
          title: (row?.title ?? fact.metadata.title ?? null)?.slice(0, 300) ?? null,
          sourceUrl: row?.sourceUrl ?? null,
          version: fact.metadata.version?.slice(0, 80) ?? null,
          updatedAt: parseOr<string>(Timestamp, fact.metadata.updated_at),
          area: parseOr<KnowledgeLogicalArea>(KnowledgeLogicalArea, fact.metadata.area),
          project: fact.metadata.project?.slice(0, 120) ?? null,
          domain: fact.metadata.domain?.slice(0, 120) ?? null,
          contentPolicy: entry.contentPolicy,
          verification: verificationOf(kind, fact.metadata),
          codeDerived: codeSource !== null,
          ...(codeSource !== null ? { codeSource } : {}),
          known: row !== undefined,
          section: sectionOf(fact, fact.metadata).section,
          role: knowledgeRoleOf({
            sourceType,
            docKind: kind,
            verification: verificationOf(kind, fact.metadata),
            area: parseOr<KnowledgeLogicalArea>(KnowledgeLogicalArea, fact.metadata.area),
            codeDerived: codeSource !== null,
            documentId,
            metadata: fact.metadata,
          }),
          recordStatus: knowledgeRecordStatusOf({ sourceType, metadata: fact.metadata }),
        });
        if (docs.size >= 30) break;
      }
      return {
        ...base,
        status: answer.abstained ? 'abstained' : 'ok',
        text: answer.text.slice(0, 20_000),
        documents: [...docs.values()],
        code: null,
        durationMs: this.#clock() - started,
      };
    } catch (err) {
      const elapsed = this.#clock() - started;
      const code = err instanceof KnowledgeServiceError ? err.code : 'knowledge_unavailable';
      // Slow or busy: the LLM (local or the bridge) is shared with an ingest.
      const busy =
        code === 'knowledge_rate_limited' ||
        (err instanceof KnowledgeServiceError && (err.status === 503 || err.status === 504)) ||
        (code === 'knowledge_unavailable' && elapsed >= this.#o.limits.reflectTimeoutMs - 50);
      // K-240: a caller that went away is no failure.
      if (input.signal?.aborted)
        this.#o.logger.info(
          { bank: input.bank, durationMs: elapsed },
          'knowledge reflect cancelled',
        );
      else
        this.#o.logger.warn(
          { bank: input.bank, code, durationMs: elapsed },
          'knowledge reflect failed',
        );
      // K-376: the service is there and refused the request itself (400): an installation
      // without a language model cannot reflect. Recall is unaffected.
      const noModel = err instanceof KnowledgeServiceError && err.status === 400;
      return {
        ...base,
        status: busy ? 'llm_busy' : noModel ? 'no_llm' : 'unavailable',
        code,
        durationMs: elapsed,
      };
    }
  }

  /* -------------------------------------------------------------- document */

  /**
   * One document by id. `user`: the Knowledge screen (local), text as stored. `agent`: what
   * `knowledge.source` hands to the model, under the privacy mode, the K-222 guard and a cap.
   * Null: not found. Throws `KnowledgeServiceError` when Hindsight fails.
   */
  async document(input: {
    bank: string;
    documentId: string;
    audience: KnowledgeAudience;
    privacyMode: KnowledgePrivacyMode;
    signal?: AbortSignal;
  }): Promise<
    | { ok: true; value: KnowledgeGatewayDocument }
    | { ok: false; reason: KnowledgeFilterReason | 'not_found' | 'privacy_mode' }
  > {
    // K-221: `full_local` gives an agent nothing and asks Hindsight nothing (not even the banks).
    if (input.audience === 'agent' && input.privacyMode === 'full_local')
      return { ok: false, reason: 'privacy_mode' };
    const banks = await this.permittedBanks(input.privacyMode, input.signal);
    const entry = banks.find((b) => b.bank === input.bank && b.active);
    if (!entry) return { ok: false, reason: 'bank_not_permitted' };
    if (input.audience === 'agent' && entry.agentAccess === 'denied')
      return {
        ok: false,
        reason: input.privacyMode === 'full_local' ? 'privacy_mode' : 'local_only',
      };
    const row = this.#o.store.docForBank(entry.bank, input.documentId, entry.sourceIds);
    if (row) {
      const source = this.#o.store.source(row.sourceId);
      if (!source || !source.enabled || source.state !== 'active')
        return { ok: false, reason: 'source_disabled' };
      if (row.userExcluded || row.status !== 'synced')
        return { ok: false, reason: 'document_excluded' };
    } else if (entry.origin === 'source') return { ok: false, reason: 'unknown_document' };
    const found = await this.#o.client.document(entry.bank, input.documentId, input.signal);
    if (!found) return { ok: false, reason: 'not_found' };
    const meta = found.metadata;
    const sourceType = parseOr<KnowledgeSourceKind>(KnowledgeSourceKind, meta.source_type);
    const policy = stricter(
      entry.contentPolicy,
      meta.content_policy === 'local_only' ? 'local_only' : 'external_model_allowed',
    );
    // K-232: the document's own `content_policy` counts like in recall: a `local_only` document in
    // an external bank goes to an agent only under `company_and_code_derived`.
    if (
      input.audience === 'agent' &&
      policy === 'local_only' &&
      input.privacyMode !== 'company_and_code_derived'
    )
      return { ok: false, reason: 'local_only' };
    let text = found.text;
    if (input.audience === 'agent' && policy === 'local_only' && this.#o.stripLocalCodeBlocks) {
      const guarded = stripCodeBlocks(text);
      if (onlyPlaceholders(guarded.text)) return { ok: false, reason: 'code_density' };
      text = guarded.text;
    }
    const max = input.audience === 'agent' ? AGENT_DOCUMENT_MAX : USER_DOCUMENT_MAX;
    const kind = docKindOf(sourceType, input.documentId, meta);
    const codeSource = codeSourceOfDocument({
      sourceType,
      documentId: input.documentId,
      metadata: meta,
      bank: entry.codeSource,
    });
    // K-350: an agent does not read a code document of the source that is switched off (a person
    // still opens what an earlier answer cited).
    if (
      input.audience === 'agent' &&
      codeSource !== null &&
      !codeSourceOn(this.#codeSource.mode, codeSource)
    )
      return { ok: false, reason: 'code_source_off' };
    return {
      ok: true,
      value: {
        document: {
          documentId: input.documentId,
          bank: entry.bank,
          sourceId:
            row?.sourceId ??
            (meta.source_id && meta.source_id.length <= 128 ? meta.source_id : null),
          sourceType,
          docKind: kind,
          title: (row?.title ?? meta.title ?? null)?.slice(0, 300) ?? null,
          sourceUrl: row?.sourceUrl ?? null,
          version: (meta.version ?? row?.version ?? null)?.slice(0, 80) ?? null,
          updatedAt: parseOr<string>(Timestamp, meta.updated_at ?? row?.sourceUpdatedAt),
          area: parseOr<KnowledgeLogicalArea>(KnowledgeLogicalArea, meta.area ?? row?.area),
          project: (meta.project ?? row?.project ?? null)?.slice(0, 120) ?? null,
          domain: (meta.domain ?? row?.domain ?? null)?.slice(0, 120) ?? null,
          contentPolicy: policy,
          verification: verificationOf(kind, meta),
          codeDerived: codeSource !== null,
          ...(codeSource !== null ? { codeSource } : {}),
          known: row !== undefined,
          role: knowledgeRoleOf({
            sourceType,
            docKind: kind,
            verification: verificationOf(kind, meta),
            area: parseOr<KnowledgeLogicalArea>(KnowledgeLogicalArea, meta.area ?? row?.area),
            codeDerived: codeSource !== null,
            documentId: input.documentId,
            metadata: meta,
          }),
          recordStatus: knowledgeRecordStatusOf({ sourceType, metadata: meta }),
        },
        text: text.slice(0, max),
        truncated: text.length > max,
      },
    };
  }
}
