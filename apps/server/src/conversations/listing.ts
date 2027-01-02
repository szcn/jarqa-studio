/**
 * K-450: the conversation list's search, derived filters, totals and row summaries.
 *
 * Who sees what is NOT decided here: every path starts from `ConversationStore`'s list, which
 * narrows with `visibleConversations` (K-373), and the viewer is handed in by the route.
 *
 * A conversation's result (K-458) is its last request's, by the outcome's own functions
 * (`reports/request-outcome.ts`), over verdicts derived in TypeScript (`listVerdicts` →
 * `decideVerdict`, the one the run list and the report use), and Turkish case folding is not
 * something SQLite's `LIKE` does. So
 * a search, a status filter, a total or the counts read every listed conversation's head (id,
 * title, time, owner), derive what they need for all of them in a fixed number of queries, filter
 * in memory and only then page. The cursor is the same (updated_at, id) pair as without filters,
 * applied AFTER the filters: a page never skips or repeats a row. Without any of the four the
 * page is read by SQL exactly as before. Only a run status and the counts need every result.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { ConversationListStatus, TestPlatform } from '@studio/contracts';
import type {
  ConversationResult,
  ConversationListItem,
  ConversationListSummary,
  TestCase,
  TestRun,
} from '@studio/contracts';
import type { ConversationHead, ConversationStore } from '../db/conversations-store.ts';
import { countCases } from '../execution/verdict.ts';
import type { Viewer } from '../identity/ownership.ts';
import { listVerdicts, OUTCOME_RUNS_MAX } from '../reports/index.ts';
import type { VerdictRun } from '../reports/index.ts';
import {
  atWork,
  isUnfinished,
  judgeRequest,
  lastRequest,
  mapRequest,
  needsTests,
  requestsOf,
} from '../reports/request-outcome.ts';
import type { JudgedRun, RunTest } from '../reports/request-outcome.ts';
import type { ReportStore } from '../reports/store.ts';
import { VERDICT_LABEL } from '../reports/strings.ts';

/** A run as the list first reads it: what picks the last request's runs, and no more. */
interface ListedRun {
  id: string;
  conversationId: string;
  title: string;
  mode: TestRun['mode'];
  state: TestRun['state'];
  jiraKey: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** When it ended; if it has not, when it started; if it has not, when it was opened. */
  at: string;
}

/** A run of a last request, with what its verdict is decided from. */
type ResultRun = ListedRun & VerdictRun & Pick<TestRun, 'agents'>;

type RunStatus = Exclude<ConversationListStatus, 'waiting'>;
export type StatusCounts = Record<ConversationListStatus, number>;

export interface ListingOptions {
  archived: boolean;
  limit: number;
  cursor?: { updatedAt: string; id: string } | undefined;
  /** K-373: whose view; null: nothing is narrowed (a local installation). */
  viewer: Viewer | null;
  q?: string | undefined;
  /** The search also reads the owner's shown name: an administrator's search only. */
  ownerSearch: boolean;
  status?: ConversationListStatus | undefined;
  total: boolean;
  /** How many are in each status: every listed conversation's result is found for it. */
  counts: boolean;
  summary: boolean;
}

export interface ListingPage {
  items: ConversationListItem[];
  hasMore: boolean;
  total?: number;
  counts?: StatusCounts;
}

const fold = (value: string): string => value.normalize('NFC').toLocaleLowerCase('tr');
const plain = (value: string): string => value.normalize('NFC').toLowerCase();

/**
 * Does a text carry the searched words? Both sides are folded the Turkish way (`İ` → `i`,
 * `I` → `ı`), and once more the plain way, so that an `I` typed in an ASCII word (a Jira key,
 * an English title) is still found by `i`. Either match counts.
 */
export function searcher(q: string): (text: string | null | undefined) => boolean {
  const turkish = fold(q);
  const ascii = plain(q);
  return (text) =>
    typeof text === 'string' && (fold(text).includes(turkish) || plain(text).includes(ascii));
}

const PLATFORMS: readonly string[] = TestPlatform.options;
const VERDICT_BATCH = 500;

/** Which of the nine run statuses a conversation with this result is in. */
const runStatusOf = (result: ConversationResult | undefined): RunStatus =>
  result === undefined ? 'no_run' : result.verdict === 'in_progress' ? 'running' : result.verdict;

/**
 * The issue a row names: the newest run's, next to that run's result; without a run the one the
 * conversation is about (K-459).
 */
const issueOf = (
  id: string,
  runs: ReadonlyMap<string, readonly ListedRun[]>,
  focus: ReadonlyMap<string, string>,
): string | null => runs.get(id)?.[0]?.jiraKey ?? focus.get(id) ?? null;

function grouped<T extends { conversationId: string }>(rows: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(row.conversationId);
    if (list) list.push(row);
    else out.set(row.conversationId, [row]);
  }
  return out;
}

export class ConversationListing {
  readonly #sqlite: BetterSqlite3.Database;
  readonly #store: ConversationStore;
  readonly #reports: Pick<ReportStore, 'caseCheckInputs'>;

  constructor(
    sqlite: BetterSqlite3.Database,
    store: ConversationStore,
    reports: Pick<ReportStore, 'caseCheckInputs'>,
  ) {
    this.#sqlite = sqlite;
    this.#store = store;
    this.#reports = reports;
  }

  /** One query for any number of ids (`json_each`), so nothing here is asked row by row. */
  #all<T>(sql: string, ids: readonly string[]): T[] {
    return ids.length === 0 ? [] : (this.#sqlite.prepare(sql).all(JSON.stringify(ids)) as T[]);
  }

  /**
   * Every run of these conversations, newest first (`created_at`, then insertion order: the
   * order the outcome reads them in), by conversation, and no more of each conversation than
   * the outcome looks at. Light rows: no verdict is decided from them yet.
   */
  #runs(conversationIds: readonly string[]): Map<string, ListedRun[]> {
    const rows = this.#all<{
      id: string;
      cid: string;
      title: string;
      mode: TestRun['mode'];
      state: TestRun['state'];
      jira_key: string | null;
      created_at: string;
      started_at: string | null;
      finished_at: string | null;
    }>(
      `SELECT id, conversation_id AS cid, title, mode, state, jira_key, created_at, started_at,
              finished_at
       FROM test_runs WHERE conversation_id IN (SELECT value FROM json_each(?))
       ORDER BY created_at DESC, rowid DESC`,
      conversationIds,
    );
    const out = grouped(
      rows.map((row) => ({
        id: row.id,
        conversationId: row.cid,
        title: row.title,
        mode: row.mode,
        state: row.state,
        jiraKey: row.jira_key,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
        at: row.finished_at ?? row.started_at ?? row.created_at,
      })),
    );
    for (const list of out.values()) list.splice(OUTCOME_RUNS_MAX);
    return out;
  }

  /** What a verdict is decided from, for the runs the last requests are judged by only. */
  #judged(runs: readonly ListedRun[]): JudgedRun<ResultRun>[] {
    const ids = runs.map((run) => run.id);
    const stored = new Map(
      this.#all<{
        id: string;
        state_reason: string | null;
        result: TestRun['result'];
        verdict_source: string | null;
        agent_verdict_json: string | null;
        agents_json: string;
      }>(
        `SELECT id, state_reason, result, verdict_source, agent_verdict_json, agents_json
         FROM test_runs
         WHERE id IN (SELECT value FROM json_each(?))`,
        ids,
      ).map((row) => [row.id, row]),
    );
    const cases = new Map<string, Pick<TestCase, 'state' | 'result'>[]>();
    for (const row of this.#all<{ run_id: string } & Pick<TestCase, 'state' | 'result'>>(
      'SELECT run_id, state, result FROM test_cases WHERE run_id IN (SELECT value FROM json_each(?))',
      ids,
    )) {
      const list = cases.get(row.run_id);
      if (list) list.push(row);
      else cases.set(row.run_id, [row]);
    }
    const full = runs.flatMap((run): ResultRun[] => {
      const row = stored.get(run.id);
      // Deleted between the two reads: it is no longer a run of the request.
      if (row === undefined) return [];
      return [
        {
          ...run,
          stateReason: row.state_reason,
          result: row.result,
          verdictSource: row.verdict_source as TestRun['verdictSource'],
          agentVerdict:
            row.agent_verdict_json === null
              ? null
              : (JSON.parse(row.agent_verdict_json) as TestRun['agentVerdict']),
          counts: countCases(cases.get(run.id) ?? []),
          agents: JSON.parse(row.agents_json) as TestRun['agents'],
        },
      ];
    });
    const out: JudgedRun<ResultRun>[] = [];
    // In pieces: `listVerdicts` binds one parameter per run whose checks it reads.
    for (let from = 0; from < full.length; from += VERDICT_BATCH)
      out.push(...listVerdicts(this.#reports, full.slice(from, from + VERDICT_BATCH)));
    return out;
  }

  /** The tests of these runs by name: read only where a request follows unfinished work. */
  #tests(runs: readonly ListedRun[]): Map<string, RunTest[]> {
    const out = new Map<string, RunTest[]>();
    for (const { runId, platform, ...test } of this.#all<
      Pick<TestCase, 'title' | 'expected' | 'result'> & {
        runId: string;
        platform: RunTest['platform'] | null;
      }
    >(
      `SELECT run_id AS runId, title, expected, result, platform FROM test_cases
       WHERE run_id IN (SELECT value FROM json_each(?))`,
      runs.map((run) => run.id),
    ))
      out.set(runId, [
        ...(out.get(runId) ?? []),
        { ...test, ...(platform === null ? {} : { platform }) },
      ]);
    return out;
  }

  /**
   * K-458: what each conversation's last request came to, by the outcome's own rule
   * (`judgeRequest`, K-465). The filter, the totals and the rows all read this. Which runs a
   * request is judged by needs no verdict, so only those are judged. A conversation without a
   * counted run has no entry.
   *
   * `pending` is false on purpose, unlike the outcome: until the new request opens a run of its
   * own ("neden kaldı?" never does) the row keeps the result it had instead of going empty. Once
   * it has one, its result is `in_progress` for as long as something is at work for it. A question
   * that waits is an axis of its own (`openQuestion`, the `waiting` filter).
   */
  #results(runs: ReadonlyMap<string, readonly ListedRun[]>): Map<string, ConversationResult> {
    // A conversation without a run has no result whatever was asked in it: not read.
    const ran = [...runs].flatMap(([id, list]) => (list.length > 0 ? [id] : []));
    const requests = requestsOf(this.#sqlite, ran);
    const working = atWork(this.#sqlite, ran);
    const last = [...runs].map(
      ([id, list]) => [id, lastRequest(list, requests.get(id) ?? [], false)] as const,
    );
    const readBy = ([, { runs: own, earlier, others }]: (typeof last)[number]) => [
      ...own,
      ...earlier,
      ...others,
    ];
    const judged = new Map(this.#judged(last.flatMap(readBy)).map((item) => [item.run.id, item]));
    const tests = this.#tests(last.filter(([, request]) => needsTests(request)).flatMap(readBy));
    const out = new Map<string, ConversationResult>();
    for (const [id, request] of last) {
      const { asked } = request;
      const { runs: counted, verdict } = judgeRequest(
        mapRequest(request, (list) => list.flatMap((run) => judged.get(run.id) ?? [])),
        (run) => tests.get(run.id) ?? [],
      );
      if (verdict === null) continue;
      const more = isUnfinished(asked, requests.get(id) ?? [], working.get(id) ?? []);
      out.set(id, {
        id: verdict.run.id,
        state: verdict.run.state,
        verdict: more ? 'in_progress' : verdict.overall,
        verdictLabel: more ? VERDICT_LABEL.in_progress : verdict.label,
        verdictReason: more ? null : verdict.reason,
        at: counted.reduce((latest, { run }) => (run.at > latest ? run.at : latest), ''),
        runs: counted.length,
      });
    }
    return out;
  }

  #focusKeys(conversationIds: readonly string[]): Map<string, string> {
    return new Map(
      this.#all<{ cid: string; key: string }>(
        `SELECT conversation_id AS cid, issue_key AS key FROM jira_conversation_focus
         WHERE conversation_id IN (SELECT value FROM json_each(?))`,
        conversationIds,
      ).map((row) => [row.cid, row.key]),
    );
  }

  #openQuestions(conversationIds: readonly string[]): Set<string> {
    return new Set(
      this.#all<{ cid: string }>(
        `SELECT DISTINCT conversation_id AS cid FROM agent_questions
         WHERE status = 'open' AND conversation_id IN (SELECT value FROM json_each(?))`,
        conversationIds,
      ).map((row) => row.cid),
    );
  }

  /** The shown names of these people (`users.display_name`); the sign-in identity is not read. */
  #ownerNames(userIds: readonly string[]): Map<string, string> {
    return new Map(
      this.#all<{ id: string; name: string }>(
        'SELECT id, display_name AS name FROM users WHERE id IN (SELECT value FROM json_each(?))',
        userIds,
      ).map((row) => [row.id, row.name]),
    );
  }

  /**
   * The surfaces recorded on ALL runs of each conversation: their devices' platforms and their
   * tests' report platform. A run with neither adds nothing (no "no device means web").
   */
  #platforms(conversationIds: readonly string[]): Map<string, TestPlatform[]> {
    const found = new Map<string, Set<string>>();
    const add = (cid: string, platform: unknown): void => {
      if (typeof platform !== 'string' || !PLATFORMS.includes(platform)) return;
      const set = found.get(cid);
      if (set) set.add(platform);
      else found.set(cid, new Set([platform]));
    };
    for (const row of this.#all<{ cid: string; devices: string }>(
      `SELECT conversation_id AS cid, devices_json AS devices FROM test_runs
       WHERE conversation_id IN (SELECT value FROM json_each(?)) AND devices_json IS NOT NULL`,
      conversationIds,
    )) {
      let devices: unknown;
      try {
        devices = JSON.parse(row.devices);
      } catch {
        continue;
      }
      if (Array.isArray(devices))
        for (const device of devices as { platform?: unknown }[]) add(row.cid, device?.platform);
    }
    for (const row of this.#all<{ cid: string; platform: string }>(
      `SELECT DISTINCT r.conversation_id AS cid, c.platform FROM test_runs r
       JOIN test_cases c ON c.run_id = r.id
       WHERE r.conversation_id IN (SELECT value FROM json_each(?)) AND c.platform IS NOT NULL`,
      conversationIds,
    ))
      add(row.cid, row.platform);
    return new Map(
      [...found].map(([cid, set]) => [cid, TestPlatform.options.filter((p) => set.has(p))]),
    );
  }

  /** The summaries of one page's conversations (nine queries, plus the verdicts' own). */
  #summaries(conversationIds: readonly string[]): Map<string, ConversationListSummary> {
    const runs = this.#runs(conversationIds);
    const results = this.#results(runs);
    const focus = this.#focusKeys(conversationIds);
    const open = this.#openQuestions(conversationIds);
    const platforms = this.#platforms(conversationIds);
    return new Map(
      conversationIds.map((id) => [
        id,
        {
          jiraKey: issueOf(id, runs, focus),
          platforms: platforms.get(id) ?? [],
          result: results.get(id) ?? null,
          openQuestion: open.has(id),
        },
      ]),
    );
  }

  page(options: ListingOptions): ListingPage {
    const listed = {
      archived: options.archived,
      ...(options.viewer !== null ? { viewer: options.viewer } : {}),
    };
    const summarised = (items: ConversationListItem[]): ConversationListItem[] => {
      if (!options.summary) return items;
      const summaries = this.#summaries(items.map((item) => item.id));
      return items.map((item) => ({ ...item, summary: summaries.get(item.id)! }));
    };

    const { status, total, counts } = options;
    if (options.q === undefined && status === undefined && !total && !counts) {
      const items = this.#store.listConversations({
        ...listed,
        limit: options.limit + 1,
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      });
      const hasMore = items.length > options.limit;
      if (hasMore) items.pop();
      return { items: summarised(items), hasMore };
    }

    let heads: ConversationHead[] = this.#store.listConversationHeads(listed);
    // Read once, before any filter: a narrowed list is a part of it.
    let read: Map<string, ListedRun[]> | null = null;
    const allRuns = (ids: readonly string[]): Map<string, ListedRun[]> => {
      const runs = (read ??= this.#runs(ids));
      return new Map(ids.map((id) => [id, runs.get(id) ?? []]));
    };

    if (options.q !== undefined) {
      const matches = searcher(options.q);
      const ids = heads.map((head) => head.id);
      const runs = allRuns(ids);
      const focus = this.#focusKeys(ids);
      // Only an administrator's search reads names: nobody else can probe who is here.
      const owners = options.ownerSearch
        ? this.#ownerNames([...new Set(heads.flatMap((head) => head.createdBy ?? []))])
        : null;
      heads = heads.filter(
        (head) =>
          matches(head.title) ||
          matches(issueOf(head.id, runs, focus)) ||
          (owners !== null && head.createdBy !== null && matches(owners.get(head.createdBy))),
      );
    }

    const page: Pick<ListingPage, 'total' | 'counts'> = {};
    if (counts || status !== undefined) {
      const ids = heads.map((head) => head.id);
      const open = this.#openQuestions(ids);
      // 'waiting' alone needs no verdict.
      const decided: ReadonlyMap<string, ConversationResult> =
        counts || status !== 'waiting' ? this.#results(allRuns(ids)) : new Map();
      const statusOf = (id: string): RunStatus => runStatusOf(decided.get(id));
      if (counts) {
        const sums = Object.fromEntries(
          ConversationListStatus.options.map((each) => [each, 0]),
        ) as StatusCounts;
        for (const id of ids) {
          sums[statusOf(id)] += 1;
          if (open.has(id)) sums.waiting += 1;
        }
        page.counts = sums;
      }
      if (status !== undefined)
        heads = heads.filter(({ id }) =>
          status === 'waiting' ? open.has(id) : statusOf(id) === status,
        );
    }
    if (total) page.total = heads.length;

    // The same order and the same pair as the SQL page: (updated_at, id), both descending.
    const cursor = options.cursor;
    if (cursor !== undefined)
      heads = heads.filter(
        (head) =>
          head.updatedAt < cursor.updatedAt ||
          (head.updatedAt === cursor.updatedAt && head.id < cursor.id),
      );
    const hasMore = heads.length > options.limit;
    const items = this.#store.getConversations(
      heads.slice(0, options.limit).map((head) => head.id),
    );
    return { items: summarised(items), hasMore, ...page };
  }
}
