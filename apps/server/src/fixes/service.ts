/**
 * K-446 – K-448: a run's findings go to a development agent of the company, and what it fixed is
 * tested again (`docs/EXTERNAL-APPS.md` §5). The agent connects to Studio, never the other way
 * round: it reads the requests, says how far it is, and when the fix is on the test environment
 * Studio itself sends the retest into the run's own conversation, in the name of its owner.
 *
 * K-456: a request carries what failed in every run of the same request to test, belongs to the
 * key that took it (which alone reads the findings), and passes only when each of its failed tests
 * was run again and passed.
 *
 * Nothing here writes to Jira, and nothing the agent says reaches a model: its sentence and its
 * pull requests are shown to the person, never put into the retest's message.
 */
import { randomUUID } from 'node:crypto';
import {
  FIX_AGENT_SILENT_MS,
  FIX_BLOCKER_TEXT,
  FIX_FAILED_MAX,
  FIX_MESSAGE_MAX,
  FixRetestVerdict,
  isFixFinal,
  isRunTerminal,
} from '@studio/contracts';
import type {
  Evidence,
  Fix,
  FixAgentState,
  FixBlocker,
  FixBrief,
  FixState,
  ReportCase,
  ReportFixRequest,
  RunFix,
  RunFixStatus,
  RunReport,
  TestRun,
} from '@studio/contracts';
import type { ConversationEngine } from '../conversations/engine.ts';
import type { ConversationStore } from '../db/conversations-store.ts';
import { AppError, ConflictError, NotFoundError } from '../errors.ts';
import type { Execution } from '../execution/index.ts';
import { runAs } from '../identity/actor.ts';
import type { Actor } from '../identity/actor.ts';
import { ACCOUNT_MISSING_TEXT } from '../identity/claude-accounts.ts';
import type { ClaudeAccounts } from '../identity/claude-accounts.ts';
import type { Ownership } from '../identity/ownership.ts';
import type { Roles } from '../identity/roles.ts';
import type { IdentityStore } from '../identity/store.ts';
import type { Logger } from '../logger.ts';
import type { Reports } from '../reports/index.ts';
import { buildBrief, failedCases } from './brief.ts';
import { mostOfEach, nameOf, notRetested, platformOf } from './coverage.ts';
import { retestRequestId } from './store.ts';
import type { FixChange, FixRecord, FixStore } from './store.ts';

const DAY_MS = 86_400_000;
/** An agent that has not asked for this long is taken as gone: its button goes too. */
const AGENT_GONE_MS = 7 * DAY_MS;
/** How often "the agent asked" is written down. */
const SEEN_NOTE_MS = 60_000;
/** A retest that could not start, or did not end, for this long is given up. */
const RETEST_LIMIT_MS = DAY_MS;
/**
 * A request the agent took and has not touched for this long is closed: an open one keeps its Jira
 * issue from ever being sent again, and the person cannot take it back.
 */
const LEFT_BEHIND_MS = 30 * DAY_MS;
/** One request's step may take this long; then the others go on without it. */
const STEP_LIMIT_MS = 60_000;
/** Runs of the conversation looked at for the retest's own. */
const RUNS_LOOKED_AT = 50;
/** A test's name as it is shown; the record and the retest's message have it whole. */
const NAME_SHOWN = 300;
/** Room for those names in the retest's message (`MESSAGE_TEXT_MAX` with the sentences). */
const NAMES_ROOM = 18_000;

/** Which states the agent's word is taken in; anywhere else the request has moved on. */
const AGENT_FROM: Record<FixAgentState, readonly FixState[]> = {
  taken: ['waiting', 'taken', 'ready'],
  ready: ['waiting', 'taken', 'ready'],
  deployed: ['waiting', 'taken', 'ready', 'deployed'],
  declined: ['waiting', 'taken', 'ready'],
};

const TEXT = {
  busy: 'Sohbette süren bir iş var; bitince yeniden test başlar.',
  asked: 'Yeniden test bir soru sordu; yanıtı sohbette bekliyor.',
  notStarted: 'Yeniden test başlatılamadı; biraz sonra yeniden denenecek.',
  neverStarted: 'Yeniden test 24 saat içinde başlayamadı.',
  neverEnded: 'Yeniden test 24 saatte bitmedi.',
  neverRead: 'Yeniden testin sonucu 24 saat boyunca okunamadı; ayrıntı sohbette.',
  noRun: 'Yeniden test koşu açmadan bitti; ayrıntı sohbette.',
  noNames: 'Yeniden testte koşulanlar geçti, ama hangi testlerin kaldığı kayıtta yok.',
  leftBehind:
    'Geliştirme ajanı isteği 30 gündür ilerletmedi; istek kapandı. Yeniden gönderebilirsin.',
  moved: 'İstek bu arada ilerledi; güncel durumunu okuyup yeniden dene.',
  elsewhere: 'İstek başka bir geliştirme ajanında.',
  takeFirst: 'Önce isteği al ("taken"): bulgular ondan sonra okunur.',
  unknown: 'Düzeltme isteği bulunamadı',
  notWaiting: 'Geliştirme ajanı işi aldı; istek artık geri alınamaz.',
};

/**
 * What Studio writes into the conversation. The test names are the run's own, and a run's test may
 * be named by what the tested application shows: each stays on its one line, so that no name opens
 * a paragraph of its own in a message sent in the person's name (K-469).
 */
export function retestText(jiraKey: string, failed: readonly string[]): string {
  let room = NAMES_ROOM;
  const names = failed
    .map((title, index) => `${index + 1}. ${title.replace(/\s+/g, ' ').trim()}`)
    .filter((name) => (room -= name.length + 1) >= 0);
  const left = failed.length - names.length;
  return [
    `${jiraKey} için bir düzeltme test ortamına çıktı. Önce son koşuda kalan şu testleri yeniden koş; her biri ayrı bir test olsun, adı aynen kalsın:`,
    [...names, ...(left > 0 ? [`Ve ${left} test daha: adları son koşunun raporunda.`] : [])].join(
      '\n',
    ),
    'Sonra düzeltmenin etkileyebileceği, daha önce geçen testleri koş ve sonucu raporla.',
  ].join('\n\n');
}

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** The retest passed, but these tests were not in it. */
function notCoveredText(names: readonly string[]): string {
  const shown = names.slice(0, 3).map((name) => `"${clip(name, 200)}"`);
  const left = names.length - shown.length;
  return (
    'Yeniden testte koşulanlar geçti, ama kalan testlerin hepsi koşulmadı: ' +
    `${shown.join(', ')}${left > 0 ? ` ve ${left} test daha` : ''}.`
  );
}

/** The names of these tests of the run, each with where it ran. */
const namesOf = (report: RunReport, cases: readonly ReportCase[], withWeb = false): string[] =>
  cases.map((item) => nameOf(item.title, platformOf(item, report.run), withWeb));

/** From when on the retest is looked for and its time counted: a moment that does not move. */
const startOf = (fix: FixRecord): string => fix.retestAt ?? fix.deployedAt ?? fix.createdAt;

const shown = (names: readonly string[]): string[] =>
  names.slice(0, FIX_FAILED_MAX).map((name) => clip(name, NAME_SHOWN));

/** What a request takes from the runs it is sent for. */
interface Findings {
  blocker: null;
  jiraKey: string;
  conversationId: string;
  /** The given run first. */
  runIds: [string, ...string[]];
  failed: string[];
}

export interface FixServiceOptions {
  store: FixStore;
  reports: Pick<Reports, 'report' | 'exported' | 'requestOf' | 'judge' | 'working'>;
  execution: { runs: Pick<Execution['runs'], 'get' | 'list'>; evidence: Execution['evidence'] };
  engine: Pick<ConversationEngine, 'send'>;
  conversations: Pick<ConversationStore, 'getConversation' | 'getClientRequest'>;
  identity: Pick<IdentityStore, 'identityOf' | 'setConversationActor'>;
  ownership: Pick<Ownership, 'person' | 'ownerOf'>;
  roles: Pick<Roles, 'assign'>;
  /** The installation names administrators: everybody else only reads a vault (K-427). */
  namesAdmins: boolean;
  accounts: Pick<ClaudeAccounts, 'status'>;
  /** Does the external system's key of this id still open the door (K-456)? */
  keyWorks(keyId: string): boolean;
  /** The report's address for the person; null: the installation does not know its own. */
  reportUrl(runId: string): string | null;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => Date;
  /** How often the open retests are looked at, and how long a conversation must stay quiet. */
  tickMs?: number;
  /** `STEP_LIMIT_MS` for a test. */
  stepLimitMs?: number;
}

export class FixService {
  readonly #o: FixServiceOptions;
  readonly #now: () => Date;
  readonly #tickMs: number;
  #seenAt: string | null;
  /** When `#seenAt` was last written down. */
  #notedAt = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  #working: Promise<void> | null = null;
  /** Retests that could not start: when to try again. */
  readonly #retry = new Map<string, { at: number; waitMs: number }>();
  /** Requests whose last step has not come back in time: no second one beside it. */
  readonly #stuck = new Set<string>();
  /** Since when a retest's conversation is quiet; one look is not enough (`#follow`). */
  readonly #quiet = new Map<string, number>();

  constructor(options: FixServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
    this.#tickMs = options.tickMs ?? 15_000;
    this.#seenAt = options.store.agentSeenAt();
  }

  start(): void {
    this.#timer = setInterval(() => this.#wake(), this.#tickMs);
    this.#timer.unref();
    this.#wake();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    await this.#working;
  }

  /* ------------------------------------------------------------------ the person's side */

  /** `mine`: the viewer is the run's owner (else an administrator, who only looks). */
  async status(runId: string, mine = true): Promise<RunFixStatus> {
    const run = this.#o.execution.runs.get(runId);
    const agent = this.#agent();
    const latest = this.#o.store.latestOf(runId);
    const retestOf = this.#o.store.retestOf(run);
    const found =
      agent.state === 'absent'
        ? { blocker: 'no_agent' as const }
        : mine
          ? await this.#check(run)
          : { blocker: 'not_owner' as const };
    return {
      agent,
      blocker: found.blocker,
      failed: found.blocker === null ? shown(found.failed) : [],
      runIds: found.blocker === null ? found.runIds : [],
      fix: latest === null ? null : this.#toRunFix(latest),
      retestOf: retestOf === null ? null : this.#toRunFix(retestOf),
    };
  }

  async send(runId: string, note: string | undefined): Promise<RunFix> {
    if (this.#agent().state === 'absent') throw this.#refusal('no_agent');
    return this.#toRunFix(await this.#open(runId, note, null));
  }

  cancel(runId: string): RunFix {
    const fix = this.#o.store.latestOf(runId);
    if (fix === null) throw new NotFoundError('Bu koşunun düzeltme isteği yok');
    return this.#toRunFix(this.#change(fix, ['waiting'], { state: 'cancelled' }, TEXT.notWaiting));
  }

  /* ------------------------------------------------------------------- the agent's side */

  /**
   * The requests in these states (null: the open ones) that the key of this id may have: nobody
   * else's. Asking is how an agent shows itself.
   */
  list(states: readonly FixState[] | null, keyId: string): Fix[] {
    const now = this.#now();
    this.#seenAt = now.toISOString();
    if (now.getTime() - this.#notedAt >= SEEN_NOTE_MS) {
      this.#o.store.markAgentSeen(this.#seenAt);
      this.#notedAt = now.getTime();
    }
    // K-469: whose they are is asked of the table itself (`#isOpenTo`, as a query), so that other
    // keys' requests take no place in an answer that is cut.
    const gone = this.#o.store.agentKeys().filter((id) => id !== keyId && !this.#o.keyWorks(id));
    return this.#o.store.list(states, [keyId, ...gone]).map((fix) => this.#toFix(fix));
  }

  get(id: string, keyId: string): Fix {
    return this.#toFix(this.#ofKey(id, keyId));
  }

  /** For a person's own run (`person`: named by the agent, known to Studio). */
  async open(runId: string, note: string | undefined, person: Actor, keyId: string): Promise<Fix> {
    const owner = this.#o.ownership.ownerOf('run', runId);
    if (owner === undefined || owner === 'shared' || owner.owner !== person.id)
      throw new NotFoundError('Koşu bulunamadı');
    return this.#toFix(await this.#open(runId, note, keyId));
  }

  /** The agent's word. The first one takes the request for its key; it may be said again. */
  report(id: string, said: ReportFixRequest, keyId: string): Fix {
    const before = this.#fix(id);
    if (!this.#isOpenTo(before, keyId)) throw new ConflictError(TEXT.elsewhere);
    const fix = this.#change(
      before,
      AGENT_FROM[said.state],
      {
        state: said.state,
        agentKeyId: keyId,
        ...(said.message === undefined
          ? {}
          : { message: said.message === '' ? null : said.message }),
        ...(said.pullRequests === undefined ? {} : { pullRequests: said.pullRequests }),
        // Said again, the time given for the retest does not start again.
        ...(said.state === 'deployed' && before.state !== 'deployed'
          ? { deployedAt: this.#now().toISOString() }
          : {}),
      },
      TEXT.moved,
    );
    if (fix.state === 'deployed') this.#wake();
    return this.#toFix(fix);
  }

  /** The findings: for the key that took the request, and only after it has. */
  async brief(id: string, keyId: string): Promise<{ fix: Fix; brief: FixBrief }> {
    const fix = this.#ofKey(id, keyId);
    if (fix.agentKeyId === null) throw new ConflictError(TEXT.takeFirst);
    const reports = await this.#reportsOf(fix.runIds, 'exported');
    if (reports.length === 0) throw new NotFoundError('Koşu bulunamadı');
    const brief = buildBrief({
      reports,
      jiraKey: fix.jiraKey,
      note: fix.note,
      person: this.#o.ownership.person(fix.userId)?.name ?? '',
      url: this.#o.reportUrl,
    });
    return { fix: this.#toFix(fix), brief };
  }

  /** A screenshot the brief names, and no other evidence. */
  async evidence(id: string, evidenceId: string, keyId: string): Promise<Evidence> {
    const { brief } = await this.brief(id, keyId);
    if (!brief.evidence.some((shot) => shot.id === evidenceId))
      throw new NotFoundError('Kanıt bulunamadı');
    return this.#o.execution.evidence.get(evidenceId);
  }

  /* --------------------------------------------------------------------------- opening */

  #agent(): RunFixStatus['agent'] {
    const age = this.#seenAt === null ? Infinity : this.#now().getTime() - Date.parse(this.#seenAt);
    return age > AGENT_GONE_MS
      ? { state: 'absent', seenAt: null }
      : { state: age > FIX_AGENT_SILENT_MS ? 'silent' : 'connected', seenAt: this.#seenAt };
  }

  /** Why the run's findings cannot be sent; else what a request takes with it. */
  async #check(run: TestRun): Promise<{ blocker: FixBlocker } | Findings> {
    if (!isRunTerminal(run.state)) return { blocker: 'run_not_finished' };
    const jiraKey = run.jiraKey ?? null;
    if (jiraKey === null) return { blocker: 'no_jira_key' };
    const [own] = await this.#reportsOf([run.id]);
    if (own === undefined || failedCases(own).length === 0) return { blocker: 'no_failed_tests' };
    if (run.conversationId === null) return { blocker: 'no_conversation' };
    if (this.#o.store.openOf(jiraKey) !== null) return { blocker: 'already_open' };
    // The issue has one open request at a time: what failed in the other runs of the same test
    // could not be sent beside this one, so it goes with it.
    const { runs, working } = this.#o.reports.requestOf(run);
    if (working) return { blocker: 'request_not_finished' };
    const others = runs
      .filter((item) => item.run.id !== run.id && (item.run.jiraKey ?? jiraKey) === jiraKey)
      .map((item) => item.run.id)
      .reverse();
    const reports = [own, ...(await this.#reportsOf(others))];
    const platforms = new Set(
      reports.flatMap(({ cases, run: of }) => cases.map((item) => platformOf(item, of) ?? 'web')),
    );
    const carried = reports.filter((report) => failedCases(report).length > 0);
    return {
      blocker: null,
      jiraKey,
      conversationId: run.conversationId,
      runIds: [run.id, ...carried.map((report) => report.run.id).filter((id) => id !== run.id)],
      // The same test on two platforms is two tests to run again; in two runs on one it is one.
      failed: mostOfEach(
        carried.map((report) => namesOf(report, failedCases(report), platforms.size > 1)),
      ),
    };
  }

  /** `keyId`: the agent opens it itself, with this key; null: the person sends it. */
  async #open(runId: string, note: string | undefined, keyId: string | null): Promise<FixRecord> {
    const run = this.#o.execution.runs.get(runId);
    const found = await this.#check(run);
    if (found.blocker !== null) throw this.#refusal(found.blocker, run.jiraKey);
    const owner = this.#o.ownership.ownerOf('conversation', found.conversationId);
    if (owner === undefined || owner === 'shared' || owner.owner === null)
      throw this.#refusal('no_conversation');
    const fix = this.#o.store.insert({
      id: randomUUID(),
      state: keyId === null ? 'waiting' : 'taken',
      jiraKey: found.jiraKey,
      runIds: found.runIds,
      conversationId: found.conversationId,
      userId: owner.owner,
      openedBy: keyId === null ? 'person' : 'agent',
      agentKeyId: keyId,
      note: note === undefined || note === '' ? null : note,
      failed: found.failed,
      createdAt: this.#now().toISOString(),
    });
    // Somebody else was a moment earlier.
    if (fix === null) throw this.#refusal('already_open', found.jiraKey);
    this.#log(fix);
    return fix;
  }

  #refusal(blocker: FixBlocker, jiraKey?: string | null): AppError {
    const open = blocker === 'already_open' && jiraKey ? this.#o.store.openOf(jiraKey) : null;
    return new AppError(
      'conflict',
      409,
      FIX_BLOCKER_TEXT[blocker],
      open === null ? undefined : [{ path: 'fix', message: open.id }],
    );
  }

  /* --------------------------------------------------------------------------- retest */

  #wake(): void {
    if (this.#stopped || this.#working !== null) return;
    this.#working = this.advance()
      .catch((error: unknown) =>
        this.#o.logger.warn({ err: error }, 'fix requests could not be looked at'),
      )
      .finally(() => {
        this.#working = null;
      });
  }

  /** One look at every request whose fix is deployed or being tested again, or is left behind. */
  async advance(): Promise<void> {
    const leftBehind = this.#now().getTime() - LEFT_BEHIND_MS;
    for (const fix of this.#o.store.list(['taken', 'ready']))
      if (Date.parse(fix.updatedAt) < leftBehind)
        this.#close(fix, 'declined', { message: TEXT.leftBehind });
    for (const fix of this.#o.store.list(['deployed', 'retesting'])) {
      if (this.#stopped) return;
      // One request's trouble never keeps the others waiting; the next pass tries again, for as
      // long as a retest may take.
      try {
        if (!this.#stuck.has(fix.id)) {
          await this.#step(fix);
          continue;
        }
      } catch (error) {
        this.#o.logger.warn({ err: error, fixId: fix.id }, 'fix request could not be advanced');
      }
      if (this.#now().getTime() - Date.parse(startOf(fix)) > RETEST_LIMIT_MS)
        this.#close(fix, 'unverified', {
          message: fix.state === 'deployed' ? TEXT.neverStarted : TEXT.neverRead,
        });
    }
  }

  async #step(fix: FixRecord): Promise<void> {
    const step = fix.state === 'deployed' ? this.#startRetest(fix) : this.#follow(fix);
    const limitMs = this.#o.stepLimitMs ?? STEP_LIMIT_MS;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        this.#stuck.add(fix.id);
        // K-469: what it ends with after its time is on record too; else a request that closes
        // "unverified" a day later has nothing in the log but that its step was slow.
        void step
          .catch((error: unknown) =>
            this.#o.logger.warn(
              { err: error, fixId: fix.id },
              'fix request step failed after its time',
            ),
          )
          .finally(() => this.#stuck.delete(fix.id));
        reject(new Error(`the step has not come back in ${limitMs} ms`));
      }, limitMs);
    });
    await Promise.race([step, late]).finally(() => clearTimeout(timer));
  }

  async #startRetest(fix: FixRecord): Promise<void> {
    const now = this.#now();
    const requestId = retestRequestId(fix.id);
    // Accepted, and Studio stopped before it was noted here: it is not sent a second time.
    if (this.#o.conversations.getClientRequest(requestId) === undefined) {
      const retry = this.#retry.get(fix.id);
      if (retry !== undefined && now.getTime() < retry.at) return;
      let trouble = await this.#hindrance(fix);
      // Studio stopped meanwhile: the next start sends it.
      if (this.#stopped) return;
      if (trouble === null) {
        const marked = this.#set(fix, { retestAt: now.toISOString() });
        if (marked === null) return;
        trouble = await this.#sendRetest(fix, requestId);
        if (trouble !== null) this.#set(fix, { retestAt: null });
      }
      if (trouble !== null) {
        if (now.getTime() - Date.parse(fix.deployedAt ?? fix.createdAt) > RETEST_LIMIT_MS)
          return this.#close(fix, 'unverified', { message: `${TEXT.neverStarted} ${trouble}` });
        if (trouble !== fix.message) this.#set(fix, { message: trouble });
        return;
      }
    }
    this.#retry.delete(fix.id);
    const started = this.#set(fix, { state: 'retesting', message: null });
    if (started !== null) this.#log(started);
  }

  /** Why the retest cannot start now; null: it can. */
  async #hindrance(fix: FixRecord): Promise<string | null> {
    const { conversation } = this.#o.conversations.getConversation(fix.conversationId) ?? {};
    if (this.#o.reports.working(fix.conversationId)) return TEXT.busy;
    if (conversation?.providerKind !== 'claude-local') return null;
    const { state } = await this.#o.accounts.status(fix.userId);
    return state === 'connected' ? null : ACCOUNT_MISSING_TEXT[state];
  }

  /** The person's own message, as if they had asked for the retest; null: accepted. */
  async #sendRetest(fix: FixRecord, clientRequestId: string): Promise<string | null> {
    const person = this.#o.ownership.person(fix.userId);
    if (person === null) return TEXT.notStarted;
    // Never with an administrator's rights, as whatever another application starts (K-436).
    const actor = this.#o.roles.assign(
      this.#o.namesAdmins ? { ...person, vaultReadOnly: true } : person,
    );
    try {
      this.#o.identity.setConversationActor(fix.conversationId, fix.userId);
      await runAs(actor, () =>
        this.#o.engine.send(fix.conversationId, {
          text: retestText(fix.jiraKey, fix.failed),
          clientRequestId,
        }),
      );
      return null;
    } catch (error) {
      const waitMs = Math.min((this.#retry.get(fix.id)?.waitMs ?? 30_000) * 2, 600_000);
      this.#retry.set(fix.id, { at: this.#now().getTime() + waitMs, waitMs });
      if (error instanceof AppError) return clip(error.message, 500);
      this.#o.logger.warn({ err: error, fixId: fix.id }, 'retest could not be sent');
      return TEXT.notStarted;
    }
  }

  /** The retest is on: which run it opened, and its verdict once the conversation is quiet. */
  async #follow(fix: FixRecord): Promise<void> {
    const now = this.#now().getTime();
    const since = startOf(fix);
    const runs = this.#runsSince(fix, since);
    const shown = runs[0]?.id ?? null;
    if (shown !== fix.retestRunId) this.#set(fix, { retestRunId: shown });
    const waits =
      this.#o.store.asked(fix.conversationId, since) ||
      runs.some((run) => run.state === 'waiting_for_input');
    if (waits || this.#o.reports.working(fix.conversationId)) {
      this.#quiet.delete(fix.id);
      if (now - Date.parse(since) > RETEST_LIMIT_MS)
        return this.#close(fix, 'unverified', { message: TEXT.neverEnded });
      const message = waits ? TEXT.asked : null;
      if (message !== fix.message) this.#set(fix, { message });
      return;
    }
    // Between an answer and what it handed on there is a moment in which nothing runs.
    const quiet = this.#quiet.get(fix.id);
    if (quiet === undefined) this.#quiet.set(fix.id, now);
    if (quiet === undefined || now - quiet < this.#tickMs / 2) return;
    if (runs.length === 0) return this.#close(fix, 'unverified', { message: TEXT.noRun });
    return this.#judge(fix, runs);
  }

  /**
   * One retest may open more than one run (web and mobile each their own): the worst decides, as
   * everywhere (K-453). It passed only when, besides, every test the fix was asked for was run
   * again and passed: a retest that ran one of three says nothing about the other two.
   */
  async #judge(fix: FixRecord, runs: readonly TestRun[]): Promise<void> {
    const { runs: counted, verdict: found } = this.#o.reports.judge(fix.conversationId, runs);
    if (found === null) return this.#close(fix, 'unverified', { message: TEXT.noRun });
    const verdict = FixRetestVerdict.catch('inconclusive').parse(found.overall);
    const outcome = { retestRunId: found.run.id, retestVerdict: verdict };
    const retested = await this.#reportsOf(counted.map(({ run }) => run.id));
    if (verdict === 'failed') {
      const left = retested.flatMap(failedCases).length;
      return this.#close(fix, 'failed', {
        ...outcome,
        message:
          left > 0
            ? `Yeniden testte ${left} test kaldı.`
            : 'Yeniden test geçmedi; nedeni raporunda.',
      });
    }
    if (verdict !== 'passed')
      return this.#close(fix, 'unverified', {
        ...outcome,
        message: `Yeniden test karara bağlanamadı: ${found.label}.${found.reason === null ? '' : ` ${found.reason}`}`,
      });
    if (fix.failed.length === 0)
      return this.#close(fix, 'unverified', { ...outcome, message: TEXT.noNames });
    // All of them passed: the verdict says so.
    const passed = retested.map((report) => namesOf(report, report.cases));
    const open = notRetested(fix.failed, mostOfEach(passed));
    return open.length === 0
      ? this.#close(fix, 'passed', { ...outcome, message: null })
      : this.#close(fix, 'unverified', { ...outcome, message: notCoveredText(open) });
  }

  #runsSince(fix: FixRecord, since: string): TestRun[] {
    return this.#o.execution.runs
      .list({ conversationId: fix.conversationId, limit: RUNS_LOOKED_AT })
      .filter((run) => run.createdAt >= since);
  }

  #close(
    fix: FixRecord,
    state: 'passed' | 'failed' | 'unverified' | 'declined',
    change: FixChange,
  ): void {
    this.#quiet.delete(fix.id);
    this.#retry.delete(fix.id);
    const closed = this.#set(fix, {
      ...change,
      state,
      ...(change.message ? { message: clip(change.message, FIX_MESSAGE_MAX) } : {}),
    });
    if (closed !== null) this.#log(closed);
  }

  /* --------------------------------------------------------------------------- records */

  #fix(id: string): FixRecord {
    const fix = this.#o.store.get(id);
    if (fix === null) throw new NotFoundError(TEXT.unknown);
    return fix;
  }

  /** Nobody took it, this key did, or the key that did works no more. */
  #isOpenTo(fix: FixRecord, keyId: string): boolean {
    return fix.agentKeyId === null || fix.agentKeyId === keyId || !this.#o.keyWorks(fix.agentKeyId);
  }

  /** The request as an agent reads it: another agent's looks like it does not exist. */
  #ofKey(id: string, keyId: string): FixRecord {
    const fix = this.#fix(id);
    if (!this.#isOpenTo(fix, keyId)) throw new NotFoundError(TEXT.unknown);
    return fix;
  }

  /** Those of the runs that are still there. */
  async #reportsOf(
    runIds: readonly string[],
    as: 'report' | 'exported' = 'report',
  ): Promise<RunReport[]> {
    const reports: RunReport[] = [];
    for (const id of runIds) {
      const report = await this.#o.reports[as](id);
      if (report !== undefined) reports.push(report);
    }
    return reports;
  }

  /** Studio's own step: written only if the request is still where it was read. */
  #set(fix: FixRecord, change: FixChange): FixRecord | null {
    return this.#o.store.change(fix.id, [fix.state], change, this.#now().toISOString());
  }

  #change(
    fix: FixRecord,
    from: readonly FixState[],
    change: FixChange,
    refusal: string,
  ): FixRecord {
    const changed = this.#o.store.change(fix.id, from, change, this.#now().toISOString());
    if (changed === null) throw new ConflictError(refusal);
    if (changed.state !== fix.state) this.#log(changed);
    return changed;
  }

  /** Ids only: no person, no word of anybody. */
  #log(fix: FixRecord): void {
    this.#o.logger.info(
      { event: `fix.${fix.state}`, fixId: fix.id, runId: fix.runId, by: fix.openedBy },
      'fix request',
    );
  }

  #toRunFix(fix: FixRecord): RunFix {
    const retested = fix.retestAt !== null && (fix.state === 'retesting' || isFixFinal(fix.state));
    return {
      id: fix.id,
      state: fix.state,
      jiraKey: fix.jiraKey,
      runId: fix.runId,
      runIds: fix.runIds,
      openedBy: fix.openedBy,
      note: fix.note,
      failed: shown(fix.failed),
      message: fix.message,
      pullRequests: fix.pullRequests,
      retest: retested ? { runId: fix.retestRunId, verdict: fix.retestVerdict } : null,
      createdAt: fix.createdAt,
      updatedAt: fix.updatedAt,
    };
  }

  #toFix(fix: FixRecord): Fix {
    return {
      ...this.#toRunFix(fix),
      conversationId: fix.conversationId,
      person: {
        identity: this.#o.identity.identityOf(fix.userId) ?? '',
        name: this.#o.ownership.person(fix.userId)?.name ?? '',
      },
      studioUrl: this.#o.reportUrl(fix.runId),
    };
  }
}
