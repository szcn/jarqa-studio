/**
 * K-453: what one request to test has come to. A request may open several runs (screens and API,
 * web and mobile), one after another or side by side: about one in five really does. Whoever asks
 * "how did it end?" from outside the report gets the answer here, so that nobody reads the newest
 * run alone and calls the request passed.
 *
 * K-465: `judgeRequest` is the whole of it and everyone reads that one: the outcome, the chat
 * list, the line beside a run, Slack, the retest of a fix. What holds it together: a test that
 * failed, or was left open, in work that broke off or was stopped is never passed over. Either it
 * counts (the next request goes on with that work), or it is said beside the new result, until a
 * run opened since has made it again.
 *
 * K-469: a run that a task graph opened is of the request the graph was made for, whenever it was
 * opened, and a graph still at work when the next message is written keeps its request going like
 * an open run does. A test that did not pass is answered only by a run that ran that test again,
 * and only by one opened when its run had ended. A message written beside work that is at rest
 * changes nothing of this: which run answers which is told by when each was asked for.
 */
import type BetterSqlite3 from 'better-sqlite3';
import { isFixFinal, isRunTerminal, RunCounts } from '@studio/contracts';
import type {
  MessageError,
  MessageStatus,
  ReportReasonCode,
  ReportVerdict,
  TaskType,
  TestCase,
  TestRun,
} from '@studio/contracts';
import { EXECUTION_TOOLS } from '../agents/tool-catalog.ts';
import { retestsOf } from '../fixes/store.ts';
import type { RetestState } from '../fixes/store.ts';
import { issueKeysIn } from '../jira/site.ts';
import type { VerdictDecision } from './outcome.ts';
import {
  answerCut,
  failedEarlier,
  failedNotAgain,
  fixNotShown,
  openEarlier,
  openNotAgain,
  partNotDone,
  partUntested,
  ranWithoutTests,
  VERDICT_LABEL,
} from './strings.ts';

/**
 * What the rules below read of a run, and no more (K-458): the conversation list judges
 * thousands of rows with these very functions and reads only these columns for them. A full
 * `TestRun` is all three.
 */
/** `lastRequest`: when a run was opened and ended, and whether it is a replay. */
export type RequestRun = Pick<TestRun, 'createdAt' | 'finishedAt' | 'state' | 'mode'> & {
  /** K-469: by it a run whose request the clock does not tell is known (`PersonRequest.moments`). */
  id?: string;
};
/** `combineVerdicts`: whether a run tested anything, and its name for the reason. */
export type CombinedRun = Pick<TestRun, 'title' | 'counts'>;
/** `judgeRequest`. */
export type CountedRun = CombinedRun & RequestRun & Pick<TestRun, 'agents' | 'jiraKey'>;
/** What is read of a test to see whether a later run made it again. */
export type RunTest = Pick<TestCase, 'title' | 'expected' | 'result' | 'platform'>;
/** The tests of a run; asked for only after work that was left unfinished. */
export type TestsOf<R> = (run: R) => readonly RunTest[];

export interface JudgedRun<R = TestRun> {
  run: R;
  verdict: VerdictDecision;
}

export interface RequestVerdict<R = TestRun> {
  overall: ReportVerdict;
  label: string;
  reason: string | null;
  /** The newest of the runs that made it so. */
  run: R;
}

/** Worst first. A run without a test has no say of its own: see `combineVerdicts`. */
const WORST_FIRST: readonly ReportVerdict[] = [
  'in_progress',
  'failed',
  'technical_error',
  'cancelled',
  'blocked',
  'inconclusive',
  'no_tests',
  'passed',
];

/** "Yorum uçları (test.ornek.com)" is "yorum uçları" again; "Yorum uçları (API)" is another run. */
const titleKey = (title: string): string =>
  title
    .toLocaleLowerCase('tr')
    .replace(/\([^)\s]*\.[^)\s]*\)/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** The run ended before any of its tests came to a result: stopped, broken, or without one. */
const saidNothing = ({ state, counts }: CountedRun): boolean =>
  isRunTerminal(state) &&
  counts.passed + counts.failed + counts.inconclusive === 0 &&
  (state !== 'completed' || counts.total === 0);

/** Both are known to be about a Jira issue, and not about the same one. */
const ofOtherIssue = (run: CountedRun, later: CountedRun): boolean => {
  const [one, other] = [run.jiraKey ?? null, later.jiraKey ?? null];
  return one !== null && other !== null && one !== other;
};

/** Opened after it by the same specialist, for the same Jira issue as far as is known. */
const sameSpecialist = (run: CountedRun, later: CountedRun): boolean =>
  later.createdAt > run.createdAt &&
  later.agents.some(({ id }) => run.agents.some((agent) => agent.id === id)) &&
  !ofOtherIssue(run, later);

/**
 * `later` is the attempt `run` made again: the same name, a specialist in common ("Giriş testi"
 * on the web and on a phone are two runs) and at least as many tests, unless it is still on. The
 * environment may be another one: when a target does not answer, that is how it is tried again.
 */
const madeAgain = (run: CountedRun, later: CountedRun): boolean =>
  sameSpecialist(run, later) &&
  (!isRunTerminal(later.state) || later.counts.total >= Math.max(1, run.counts.total)) &&
  titleKey(later.title) === titleKey(run.title);

/** Two tests, or the tests of two runs, known to have run on different platforms. */
const apart = (one: readonly RunTest[], other: readonly RunTest[]): boolean => {
  const places = other.flatMap(({ platform }) => platform ?? []);
  const own = one.flatMap(({ platform }) => platform ?? []);
  return places.length > 0 && own.length > 0 && !own.some((platform) => places.includes(platform));
};

/**
 * K-469: `madeAgain`, and not on another platform. The mobile specialist runs both, so "Giriş
 * testi" that ended on iOS without a result was not tried again by the one that passed on Android.
 * Runs whose tests name no platform (the web) are told apart by nothing here.
 */
const triedAgain = <R extends CountedRun>(run: R, later: R, testsOf: TestsOf<R>): boolean =>
  madeAgain(run, later) && !apart(testsOf(run), testsOf(later));

/**
 * K-469: the tests of `run` that did not pass and that `later` did not run again, by name. The
 * name of a run is written by the model and plain ones come back ("Giriş", "API"): a run of the
 * same name says what became of such a test only if that test is in it, whatever it came to
 * there. Not only a failed one: one that was begun and never run ("Kod sorulur" of a run the
 * person stopped) is passed over just the same by a run of that name that tested other things
 * (K-465: "failed, or was left open").
 */
const notRunAgain = (tests: readonly RunTest[], later: readonly RunTest[]): RunTest[] =>
  tests.filter(
    (test) =>
      test.result !== 'passed' &&
      !later.some(
        (again) => titleKey(again.title) === titleKey(test.title) && !apart([test], [again]),
      ),
  );

/**
 * K-469: `later` was opened when `run` had ended. Only then can it have made `run` again: one
 * opened while `run` was still on ran beside it, and says nothing of what `run` came to after.
 */
const sinceItEnded = (run: CountedRun, later: CountedRun): boolean =>
  typeof run.finishedAt === 'string' && later.createdAt >= run.finishedAt;

/**
 * The same test: its name and what it expects are the same. The name alone may be anyone's
 * ("Sayfa açılır" of the login and of the basket).
 */
const sameTest = (test: RunTest, again: RunTest): boolean =>
  titleKey(again.title) === titleKey(test.title) &&
  titleKey(again.expected) === titleKey(test.expected) &&
  !apart([test], [again]);

const CAME_TO: readonly (TestCase['result'] | undefined)[] = ['passed', 'failed', 'inconclusive'];

/**
 * Has a run opened since said what `run` found, or left open? Either the run was made again and
 * came to something (or is still on), or each of its tests that did not pass was: "kalan testi
 * yeniden koş" opens a run with a name of its own, the test keeps its. K-469: the run made again
 * speaks for a test that had not passed only if it ran that test (`notRunAgain`), and no run
 * speaks for one that was still on when it was opened (`sinceItEnded`).
 */
function answered<R extends CountedRun>(run: R, since: readonly R[], testsOf: TestsOf<R>): boolean {
  const later = since.filter((item) => sameSpecialist(run, item) && sinceItEnded(run, item));
  if (later.length === 0) return false;
  const tests = testsOf(run);
  if (
    later.some(
      (item) =>
        triedAgain(run, item, testsOf) &&
        !saidNothing(item) &&
        notRunAgain(tests, testsOf(item)).length === 0,
    )
  )
    return true;
  const open = tests.filter(({ result }) => result !== 'passed');
  const again = later.flatMap(testsOf).filter(({ result }) => CAME_TO.includes(result));
  return open.length > 0 && open.every((test) => again.some((item) => sameTest(test, item)));
}

/**
 * K-469: the test of `run` that a later run of the same name left out, when that is all that
 * keeps the run from being `answered`: one that had failed, if there is one, else one that had
 * not come to a result. Undefined: the run was not made again by name at all.
 */
function leftOutAgain<R extends CountedRun>(
  run: R,
  since: readonly R[],
  testsOf: TestsOf<R>,
): RunTest | undefined {
  const tests = testsOf(run);
  const left = since
    .filter(
      (item) => sameSpecialist(run, item) && triedAgain(run, item, testsOf) && !saidNothing(item),
    )
    .flatMap((item) => notRunAgain(tests, testsOf(item)));
  return left.find(({ result }) => result === 'failed') ?? left[0];
}

/**
 * The runs the result of `asked` is made of. An attempt that said nothing and was made again is
 * left out (a target that did not answer the first time); under another name it stays, because
 * what it was to test was never tested. A replay belongs to whoever pressed for it.
 *
 * A run of the request it goes on with (`PersonRequest.goesOn`) counts for what it found, until
 * it is `answered` by a run opened SINCE; the ones beside it say no more about it than in a
 * request that was never cut. One that had found nothing is also done with when its specialist
 * then opens another under a name none of them had: the rest of that work may well be called
 * something else. K-469: "since" is the request a run was ASKED FOR in (`halfOf`): the next run
 * of a task graph, or a run that went on, after a message written beside them is of the request
 * before that message, and answers none of its runs.
 */
export function countedRuns<R extends CountedRun>(
  runs: readonly JudgedRun<R>[],
  asked: PersonRequest | null,
  testsOf: TestsOf<R> = () => [],
): JudgedRun<R>[] {
  const all = runs
    .filter(({ run }) => run.mode !== 'replay')
    .map((item) => ({ ...item, half: halfOf(item.run, asked), name: titleKey(item.run.title) }));
  const anew = ({ name, half }: (typeof all)[number]): boolean =>
    !all.some((item) => item.half > half && item.name === name);
  return all
    .filter(({ run, half }) => {
      const since = all.filter((next) => next.half < half);
      return saidNothing(run)
        ? !all.some((next) => triedAgain(run, next.run, testsOf)) &&
            !since.some((next) => sameSpecialist(run, next.run) && anew(next))
        : !answered(
            run,
            since.map((next) => next.run),
            testsOf,
          );
    })
    .map(({ run, verdict }) => ({ run, verdict }));
}

/**
 * What an earlier request that was left unfinished had found, or not come to the end of, and no
 * run has `answered` since; null: nothing. One that had said nothing is not spoken of: the person
 * let go of it, and there is nothing to pass over.
 */
function openBefore<R extends CountedRun>(
  { runs, earlier, others }: RequestRuns<JudgedRun<R>>,
  testsOf: TestsOf<R>,
): string | null {
  const all = [...runs, ...earlier, ...others].map(({ run }) => run);
  const open = earlier.filter(
    ({ run, verdict }) =>
      verdict.overall !== 'passed' && !saidNothing(run) && !answered(run, all, testsOf),
  );
  const fell = open.find(({ verdict }) => verdict.overall === 'failed');
  const first = fell ?? open[0];
  if (first === undefined) return null;
  const { title } = first.run;
  // K-469: "aynı adla bir daha koşulmadı" would not be true of it; the test is named instead.
  const test = leftOutAgain(first.run, all, testsOf);
  if (test !== undefined)
    return test.result === 'failed'
      ? failedNotAgain(title, test.title)
      : openNotAgain(title, test.title);
  return fell === undefined ? openEarlier(title) : failedEarlier(title);
}

/**
 * What a request came to: the runs that count, newest first, and one verdict for them (null:
 * there is none). The only place that decides it. It takes the request as `lastRequest` or
 * `requestWith` gave it, never runs that were counted before: what is left out is left out once.
 */
export function judgeRequest<R extends CountedRun>(
  request: RequestRuns<JudgedRun<R>>,
  testsOf: TestsOf<R>,
): { runs: JudgedRun<R>[]; verdict: RequestVerdict<R> | null } {
  const runs = countedRuns(request.runs, request.asked, testsOf);
  const before = openBefore(request, testsOf);
  return { runs, verdict: combineVerdicts(runs, doubtOf(request.asked, before), before) };
}

/**
 * One verdict for all of them, the worst; null: there is no run. `runs` newest first. `doubt`: why
 * the request cannot be called passed although its runs did (`judgeRequest`). When they tested
 * nothing it says why that is so; only what was left failed or open `before` changes that result
 * too, which "Test yok" would pass over. Of several that passed, the one that has something to add
 * ("sonucu ajan verdi") gives the reason.
 */
export function combineVerdicts<R extends CombinedRun>(
  runs: readonly JudgedRun<R>[],
  doubt: string | null = null,
  before: string | null = null,
): RequestVerdict<R> | null {
  const rank = ({ verdict }: JudgedRun<R>): number =>
    2 * WORST_FIRST.indexOf(verdict.overall) +
    (verdict.reasons[0]?.code === ('all_passed' satisfies ReportReasonCode) ? 1 : 0);
  const [first, ...rest] = runs;
  if (first === undefined) return null;
  const worst = rest.reduce((held, item) => (rank(item) < rank(held) ? item : held), first);
  const unsure = (reason: string): RequestVerdict<R> => ({
    overall: 'inconclusive',
    label: VERDICT_LABEL.inconclusive,
    reason,
    run: worst.run,
  });
  const { overall } = worst.verdict;
  if (overall === 'passed' && doubt !== null) return unsure(doubt);
  if (overall === 'no_tests' && before !== null) return unsure(before);
  // Some of it was tested and some of it was not: neither "no test" nor "passed" would be true.
  if (overall === 'no_tests' && runs.some(({ run }) => run.counts.total > 0))
    return unsure(ranWithoutTests(worst.run.title));
  return {
    overall,
    label: worst.verdict.label,
    reason: (overall === 'no_tests' ? doubt : null) ?? worst.verdict.reasons[0]?.message ?? null,
    run: worst.run,
  };
}

/** Their tests together. */
export function sumCounts(runs: readonly TestRun[]): RunCounts {
  const sum = Object.fromEntries(
    Object.keys(RunCounts.shape).map((key) => [key, 0]),
  ) as unknown as RunCounts;
  for (const run of runs)
    for (const key of Object.keys(sum) as (keyof RunCounts)[]) sum[key] += run.counts[key];
  return sum;
}

/**
 * Which of the requests that go on with one another `run` was asked for in; 0: `asked` itself.
 * K-469: by the moment it was asked for (`askedAt`), not by `partOf`. A run that went on, or that
 * a task graph opened, after a message written beside the work is part of that message's request
 * and is judged with it; but it is no later piece of work than the runs its own request had made
 * until then. Taken for one, it "answered" them: "Ne kadar sürer?" between two runs of a graph
 * that bore one name took the failed one off the count and left "Geçti".
 */
function halfOf(run: RequestRun, asked: PersonRequest | null): number {
  let half = 0;
  for (let at = asked; at?.goesOn && askedAt(run, at) < at.at; at = at.goesOn) half += 1;
  return half;
}

/** Something the person asked for. An answer to a question carries its request on. */
export interface PersonRequest {
  at: string;
  /** Why its last answer ended before it was finished; null: it was finished, or is written now. */
  cut: string | null;
  /** A part of its tests came to nothing and was not handed out again; null: none did. */
  left: string | null;
  /** The request before it that it goes on with ("devam et"): one piece of work, one result. */
  goesOn: PersonRequest | null;
  /**
   * Earlier ones that broke off or were stopped, that it does not go on with and no request since
   * was finished in their place: what had failed or was open in them is said beside its result.
   */
  unfinished: readonly PersonRequest[];
  /** Studio's own: a fix is tested again (K-448); null: the person asked. */
  retest: RetestState | null;
  /** It opened a run; without one, an answered message was talk ("ne oldu?"). */
  opened: boolean;
  /**
   * K-469: the runs of the conversation whose request is not told by when they were opened, each
   * with a moment that does tell it. One that a task graph opened is of the request the graph was
   * made for (the moment the graph was made), and one opened in the turn that the answer to a
   * question started is of the request that asked (that request's own moment): not of whatever
   * message was the last one by then. Absent: there is no such run.
   */
  moments?: ReadonlyMap<string, string>;
}

/** A request and what it is judged by; runs newest first. */
export interface RequestRuns<T> {
  /** Null: the runs belong to no request of the conversation. */
  asked: PersonRequest | null;
  /** Its own, with those of the requests it goes on with. */
  runs: T[];
  /** Those of the requests left `unfinished` before it. */
  earlier: T[];
  /** With `earlier`: the rest of the conversation's, one of which may have made them again. */
  others: T[];
}

/** The same request, its runs read as `read` gives them: judged, or with more columns. */
export const mapRequest = <T, U>(
  { asked, runs, earlier, others }: RequestRuns<T>,
  read: (runs: readonly T[]) => U[],
): RequestRuns<U> => ({
  asked,
  runs: read(runs),
  earlier: earlier.length === 0 ? [] : read(earlier),
  others: others.length === 0 ? [] : read(others),
});

/**
 * Must its runs' tests be read by name (`TestsOf`)? After unfinished work, and (K-469) when two of
 * its runs bear one name: whether one is the other made again depends on their platforms.
 */
export const needsTests = ({
  asked,
  runs,
  earlier,
}: RequestRuns<{ title?: string } | null | undefined>): boolean => {
  if (earlier.length > 0 || (asked?.goesOn ?? null) !== null) return true;
  const names = runs.flatMap((run) => (typeof run?.title === 'string' ? titleKey(run.title) : []));
  return new Set(names).size < names.length;
};

/**
 * When `run` was opened, as far as its request goes: when it was opened, unless the conversation
 * knows better (K-469, `PersonRequest.moments`).
 */
const askedAt = (run: Pick<RequestRun, 'createdAt' | 'id'>, asked?: PersonRequest): string =>
  (run.id === undefined ? undefined : asked?.moments?.get(run.id)) ?? run.createdAt;

/** The request `run` was opened for. */
const requestAt = (
  run: Pick<RequestRun, 'createdAt' | 'id'>,
  requests: readonly PersonRequest[],
): PersonRequest | undefined => {
  const moment = askedAt(run, requests[0]);
  return requests.findLast(({ at }) => at <= moment);
};

/**
 * Asked for after `asked`, or a run of an earlier request that went on after it: part of it now.
 * K-469: one that ended in the very millisecond the message was written did not go on after it
 * (K-453, 1: "ondan sonra biten"). Taken for part of it, the finished run of a request that was
 * cut and then edited stood under the edited message's "Geçti".
 */
const partOf = (run: RequestRun, asked: PersonRequest): boolean =>
  askedAt(run, asked) >= asked.at ||
  !isRunTerminal(run.state) ||
  (run.state !== 'cancelled' && (run.finishedAt ?? '') > asked.at);

/** Where the work began that `asked` goes on with. Requests with one beginning are one request. */
function beginningOf(asked: PersonRequest | undefined): PersonRequest | undefined {
  let first = asked;
  while (first?.goesOn) first = first.goesOn;
  return first;
}

/** `asked` and what it goes on with, one after the other. */
function wayOf(asked: PersonRequest | null): PersonRequest[] {
  const way: PersonRequest[] = [];
  for (let at = asked; at !== null; at = at.goesOn) way.push(at);
  return way;
}

const ownRuns = <R extends RequestRun>(runs: readonly R[]): R[] =>
  runs.filter((run) => run.mode !== 'replay');

/** `runs` of `own` for `asked`, with what was left unfinished before it. */
function requestOf<R extends RequestRun>(
  asked: PersonRequest | null,
  runs: R[],
  own: readonly R[],
  requests: readonly PersonRequest[],
): RequestRuns<R> {
  const before = asked?.unfinished ?? [];
  const rest = before.length === 0 ? [] : own.filter((run) => !runs.includes(run));
  const earlier = rest.filter((run) => before.some((item) => item === requestAt(run, requests)));
  return {
    asked,
    runs,
    earlier,
    others: earlier.length === 0 ? [] : rest.filter((run) => !earlier.includes(run)),
  };
}

/**
 * The request `run` was opened for, with all of its runs: also those of the requests that go on
 * with it, the last of which then speaks for them all.
 */
export function requestWith<R extends RequestRun>(
  run: RequestRun,
  runs: readonly R[],
  requests: readonly PersonRequest[],
): RequestRuns<R> {
  const own = ownRuns(runs);
  const first = beginningOf(requestAt(run, requests));
  const same = own.filter((item) => beginningOf(requestAt(item, requests)) === first);
  // K-469: the last request of that work which a run of it is part of, as `lastRequest` takes it:
  // also one written beside a run that then went on, or beside a task graph still at work. Then
  // the card of a run, the list and the outcome read the same request (K-465, 1).
  const asked =
    first === undefined
      ? undefined
      : requests.findLast(
          (item) => beginningOf(item) === first && same.some((one) => partOf(one, item)),
        );
  return requestOf(asked ?? requestAt(same[0] ?? run, requests) ?? null, same, own, requests);
}

/** Is it a run of the last request, or of one that this goes on with? */
export const ofLastRequest = (run: RequestRun, requests: readonly PersonRequest[]): boolean =>
  beginningOf(requestAt(run, requests)) === beginningOf(requests.at(-1));

/**
 * What was last asked for, talk aside, broke off before it opened a run: it has come to nothing,
 * and the result of the request before it is not its. After a fix's retest without a run that one
 * stands: what had failed still has.
 */
export function cameToNothing(
  runs: readonly RequestRun[],
  requests: readonly PersonRequest[],
): boolean {
  const own = ownRuns(runs);
  const last = requests.findLast(
    (asked) => (asked.cut ?? asked.left) !== null || own.some((run) => partOf(run, asked)),
  );
  return last?.retest === null && !own.some((run) => partOf(run, last));
}

/**
 * The request whose result is in force, and its runs out of the conversation's (newest first).
 * Any message of the person but an answer starts a new one. A request that opened no run (a
 * question about the result) leaves the earlier result in force, unless it is `pending`: still
 * worked on, waiting for the person's answer, or `cameToNothing`. One that goes on with a request
 * cut short has that one's runs as well, once it has a run of its own.
 */
export function lastRequest<R extends RequestRun>(
  runs: readonly R[],
  requests: readonly PersonRequest[],
  pending: boolean,
): RequestRuns<R> {
  const own = ownRuns(runs);
  const last = requests.at(-1);
  if (last === undefined) return requestOf(null, own, own, requests);
  if (own.some((run) => partOf(run, last)))
    return requestOf(
      last,
      own.filter((run) => partOf(run, last) || ofLastRequest(run, requests)),
      own,
      requests,
    );
  const [newest] = own;
  if (pending || newest === undefined) return requestOf(last, [], [], requests);
  return requestWith(newest, own, requests);
}

/** Talk does not finish what was cut before it; going on with it, a run opened and answered, does. */
const cutOf = (asked: PersonRequest | null): string | null =>
  asked === null ? null : (asked.cut ?? (asked.opened ? null : cutOf(asked.goesOn)));

/** Going on with a request does not do what it left undone; sending that specialist again does. */
const leftOf = (asked: PersonRequest | null): string | null =>
  asked === null ? null : (asked.left ?? leftOf(asked.goesOn));

/**
 * Why the request is not shown to have passed even if all of its runs did; null: nothing speaks
 * against it. Its answer was cut short, or a specialist's part was left undone, and there may have
 * been more to test; something was left open in earlier work (`before`, `openBefore`); or it was
 * the retest of a fix, and not all that had failed was tested again (K-456). A later message that
 * opened no run does not make up for it.
 */
export function doubtOf(asked: PersonRequest | null, before: string | null = null): string | null {
  const retest = wayOf(asked).find((item) => item.retest !== null)?.retest;
  return (
    cutOf(asked) ??
    leftOf(asked) ??
    before ??
    (retest?.state === 'unverified' ? (retest.message ?? fixNotShown) : null)
  );
}

/** Between an answer and what it handed on there is a moment in which nothing runs. */
const HANDOVER_MS = 5_000;

export interface ConversationActivity {
  /** What the person asked for, oldest first. */
  requests: PersonRequest[];
  /** An answer, an agent or a task graph is at work, or was until a moment ago. */
  busy: boolean;
  /** A question waits for the person. */
  asked: boolean;
}

/**
 * The work whose end without a result leaves tests undone; what only reads or writes does not. The
 * one who hands it out need not say what kind it is: then the tools it was given do.
 */
const TESTING: readonly TaskType[] = [
  'ui_test',
  'mobile_test',
  'api_test',
  'ui_api_consistency',
  'security_review',
  'accessibility_review',
];
/** What only an agent that runs tests itself is given; `run.start` the one who hands them out has. */
const EXECUTOR = EXECUTION_TOOLS.filter((tool) => tool !== 'run.start' && tool !== 'run.finish');

/**
 * The name of something on a page right after the words: "Devam et butonunu test et", "Tekrar
 * dene" düğmesi. Then they name what is to be tested and do not say that the test goes on.
 */
const A_NAME = String.raw`(?!["'’”»)\s]*(?:(?:adlı|yazan|yazılı)\s+)?(?:buton|düğme|tuş|link|bağlantı|yazı|metin|metn|seçene[kğ]|ekran|sayfa|ikon|menü|kutu|uyarı|ileti|mesaj|pencere|sekme|alan|akış))`;
/** "… et", "… edelim", "… eder misin": how it is asked for. */
const ASKED = String.raw`(?:y?[ıiuü]n(?:[ıiuü]z)?|y?[ae]l[ıi]m|(?:[ıiuüae]?r|y?[ae]bilir)\s+m[ıiuü]s[ıiuü]n(?:[ıiuü]z)?)?`;
/** "testleri", "adımları", "işi": what is left, as the object; not "kalan iş günü", "test sayısı". */
const LEFT_TO_DO = String.raw`(?:test|koşu|senaryo|adım|madde|kriter|iş)(?:y?[ıiuü]|l[ae]r(?:[ıi](?:n[ıiae])?|[ae])?)|kısım(?:lar[ıa]?|lar[ıi]n[ıi])?|kısm[ıi](?:n[ıi])?`;

/**
 * How a person goes on with what they stopped. Only what can hardly mean anything else: words not
 * known here make a new request, beside whose result what was left open is then said.
 */
const GO_ON: readonly RegExp[] = [
  // "devam et", "Evet, kaldığın yerden sürdür"; not "devam eden ilanları test et", "Devam düğmesi".
  new RegExp(
    String.raw`^\s*(?:(?:evet|tamam|ok|lütfen|hadi|şimdi)[\s,.]+)*(?:(?:test|koşu)\p{L}*\s+)?(?:devam(?:ını(?!\p{L})|\s+(?:et(?!me)\p{L}*${A_NAME}|ed(?:in|elim|er|ebil)|lütfen)|\s*(?:[,.!…]|\n|$))|sürdür(?!\p{L}))`,
    'iu',
  ),
  // "Parolayı düzelttim, devam et.", "durdurduğum testi sürdürür müsün"
  /(?<!\p{L})(?:devam\s+(?:et|edin|edelim|edebilirsin|ede(?:r|bilir)\s+misin(?:iz)?)|sürdür(?:elim|ün|(?:ür|ebilir)\s+m[iü]s[iü]n(?:[iü]z)?)?)[\s.!?…]*$/iu,
  // "kalan testleri de koş", "yarım kalanı tamamla", "sıradaki adımlar", "kaldığımız yerden"
  new RegExp(
    String.raw`(?<!\p{L})(?:kalan(?:ı(?:n[ıa])?|lar(?:ı(?:n[ıa])?|a)?)|(?:(?:geri\s+)?kalan|sıradaki|sonraki|diğer|öteki)\s+(?:${LEFT_TO_DO})|kaldığı[nm](?:ız)?\s+yerden)(?!\p{L})`,
    'iu',
  ),
  // "tekrar dene", "yeniden çalıştır", "baştan başla"; not "Tekrar dene butonunu test et"
  new RegExp(
    String.raw`(?<!\p{L})(?:tekrar|yeniden|bir\s+daha|baştan)\s+(?:dene|koş|koştur|çalıştır|başla|test\s+(?:et|ed))${ASKED}(?!\p{L})${A_NAME}`,
    'iu',
  ),
  // "bitir", "testi tamamla", "continue": all that was written
  /^\s*(?:(?:(?:test|koşu|iş)\p{L}*\s+)?(?:bitir|tamamla)|(?:please\s+)?(?:continue|resume|go\s+on|carry\s+on|keep\s+going))[\s.!…]*(?:\n|$)/iu,
];

/** The words a message begins and ends with say whether it goes on with what was stopped. */
export const saysGoOn = (text: string): boolean => {
  const said = `${text.slice(0, 60)}\n${text.slice(-60)}`;
  return GO_ON.some((way) => way.test(said));
};

/** The Jira issues a piece of work is about. */
interface Issues {
  /** Named by the person. */
  named: ReadonlySet<string>;
  /** Of its runs. */
  tested: ReadonlySet<string>;
}

const together = (one: Issues, other: Issues): Issues => ({
  named: new Set([...one.named, ...other.named]),
  tested: new Set([...one.tested, ...other.tested]),
});

/**
 * Is `later` about another Jira issue than the work before it? Only when the person named one in
 * it, its runs are about issues, and none of these was known in the work before: "ABC-2 işini test
 * et" after ABC-1 is a matter of its own, but not "devam et" that goes on to the second of two.
 */
const isAnother = (before: Issues, later: Issues): boolean => {
  const known = [...before.named, ...before.tested];
  return (
    known.length > 0 &&
    later.named.size > 0 &&
    later.tested.size > 0 &&
    !known.some((key) => later.named.has(key) || later.tested.has(key))
  );
};

/** How the work on a request ended: by itself, by the person, or by an error. */
type End = 'finished' | 'stopped' | 'broken';

/** A request as it is read, with what decides how it and the ones around it belong together. */
interface Told {
  /** Its message. */
  id: string;
  asked: PersonRequest;
  end: End;
  /** It was answered to the end, but the person stopped one of its runs. */
  halted: boolean;
  /**
   * K-469: a run the person stopped had come to a result and left a test failed or open: that is
   * work left unfinished, however the answer ended (K-453, 9). One that had found nothing is not.
   */
  dropped: boolean;
  /** It was edited into another one. */
  replaced: boolean;
  /**
   * When the last of its runs ended, none of which was cancelled; a later moment than any: one is
   * on. K-469: or when its task graph came to its end; a later moment than any: it is at work.
   */
  until: string;
  tested: Set<string>;
  work: Work | null;
}

/** Requests that go on with one another. */
interface Work extends Issues {
  /** The place of its first and its last request in the conversation. */
  first: number;
  last: number;
  /** Of the last of them that was more than talk. */
  end: End;
  dropped: boolean;
  opened: boolean;
  /** Studio's own (a fix is tested again): what it found is said by the fix. */
  retest: boolean;
  requests: PersonRequest[];
}

const LATER_THAN_ANY = '9999';

/**
 * Finds what each request of one conversation goes on with and what it leaves behind.
 *
 * It goes on with an earlier one when a run of that one was still on, or its task graph still at
 * work (K-469), whatever was written (the agent takes it up again); when that one broke off, whatever is to be tested next; and when the
 * person had stopped it, if the message says so (`saysGoOn`). One that was cut before it opened a
 * run ("Neden kaldı?" that met an error) does not hide the one before it. Another Jira issue is
 * passed by. What is left open and not gone on with is `unfinished`, until a request about the
 * same was finished in its place. The retest of a fix is a matter of its own: it goes on with
 * nothing and carries nothing. An edited message stands for nothing any more.
 */
function connect(list: readonly Told[], textOf: (id: string) => string): void {
  const works: Work[] = [];
  list.forEach((next, index) => {
    if (next.replaced) return;
    const { asked } = next;
    const text = textOf(next.id);
    let issues: Issues = { named: new Set(issueKeysIn(text)), tested: next.tested };
    const earlier = list
      .slice(0, index)
      .filter((item) => !item.replaced && (item.asked.opened || item.end !== 'finished'))
      .reverse();
    const way: Told[] = [];
    if (asked.retest === null) {
      const live = earlier.find(({ until }) => until >= asked.at);
      if (live !== undefined) way.push(live);
      else
        for (const item of earlier) {
          if (item.work !== null && isAnother(item.work, issues)) continue;
          const goesOn =
            item.asked.retest === null &&
            (item.end === 'broken' || ((item.end === 'stopped' || item.halted) && saysGoOn(text)));
          if (!goesOn) break;
          way.push(item);
          if (item.work === null || item.work.opened) break;
          issues = together(issues, item.work);
        }
    }
    const begun = way.at(-1);
    if (begun !== undefined)
      // One that had opened no run stands between the two in this request's way only.
      asked.goesOn = way
        .slice(0, -1)
        .reduceRight<PersonRequest>((goesOn, item) => ({ ...item.asked, goesOn }), begun.asked);
    const talk = !asked.opened && next.end === 'finished';
    let work = begun?.work ?? null;
    if (work === null) {
      work = {
        ...issues,
        first: index,
        last: index,
        end: next.end,
        dropped: next.dropped,
        opened: false,
        retest: asked.retest !== null,
        requests: [],
      };
      if (!talk) works.push(work);
    }
    Object.assign(work, together(work, issues));
    const mine = work;
    if (asked.retest === null)
      asked.unfinished = works
        .filter(
          (item) =>
            item !== mine &&
            item.opened &&
            (item.end !== 'finished' || item.dropped) &&
            !item.retest &&
            !isAnother(item, mine) &&
            !works.some(
              (since) =>
                since !== mine &&
                since.first > item.last &&
                since.opened &&
                since.end === 'finished' &&
                !since.dropped &&
                !isAnother(item, since),
            ),
        )
        .flatMap((item) => item.requests);
    next.work = work;
    if (talk) return;
    work.last = index;
    work.end = next.end;
    work.dropped = next.dropped;
    work.opened ||= asked.opened;
    work.requests.push(asked);
  });
}

/**
 * What the person asked for in each of these conversations, oldest first; a conversation without
 * a request has no entry. The same few queries whatever the number of conversations (K-458: the
 * list asks for all of its rows at once), and the one place that says which message is a request,
 * whether it was answered to the end (by its last answer, when it was tried again), what its
 * specialists left undone, which request it goes on with, and which ones were left unfinished
 * before it (`connect`). A message that was edited stays the request its own runs belong to.
 *
 * K-469: the answer to a question carries on the request that ASKED it. The person may have
 * written something else while the question waited ("Ne kadar sürer?"); the turn the answer then
 * starts, its end, the runs and graphs it makes and the parts it leaves undone are still of the
 * work that asked, not of that message. Read by the clock, they made the message in between a
 * request of its own, whose runs then stood for the ones before it.
 */
export function requestsOf(
  sqlite: BetterSqlite3.Database,
  conversationIds: readonly string[],
): Map<string, PersonRequest[]> {
  const told = new Map<string, Told[]>();
  if (conversationIds.length === 0) return new Map();
  const ids = JSON.stringify(conversationIds);
  // The answers are gathered once (one query over the conversations' questions), not looked for
  // message by message: each with the message that asked.
  const askedIn = new Map(
    (
      sqlite
        .prepare(
          `SELECT answer_message_id AS id, message_id AS asker FROM agent_questions
           WHERE conversation_id IN (SELECT value FROM json_each(?))
             AND answer_message_id IS NOT NULL`,
        )
        .all(ids) as { id: string; asker: string }[]
    ).map(({ id, asker }) => [id, asker]),
  );
  const rows = sqlite
    .prepare(
      `SELECT m.conversation_id AS cid, m.id, m.role, m.status, m.error_json AS error,
         m.created_at AS at, m.superseded_at IS NOT NULL AS replaced
       FROM messages m
       WHERE m.conversation_id IN (SELECT value FROM json_each(?))
       ORDER BY m.conversation_id, m.ordinal`,
    )
    .all(ids) as {
    cid: string;
    id: string;
    role: string;
    status: MessageStatus;
    error: string | null;
    at: string;
    replaced: number;
  }[];
  const retests = retestsOf(sqlite, conversationIds);
  /** The request each answer was written for, by the answer's message. */
  const turnOf = new Map<string, Told>();
  /** In the order they were written: when a request was taken up, asked or carried on. */
  const taken = new Map<string, { at: string; request: Told }[]>();
  /** The request the turn under way works for. */
  let turn: { cid: string; request: Told | undefined } | undefined;
  for (const row of rows) {
    const list = told.get(row.cid) ?? [];
    if (turn?.cid !== row.cid) turn = { cid: row.cid, request: undefined };
    if (row.role === 'user') {
      const asker = askedIn.get(row.id);
      if (asker === undefined) {
        told.set(row.cid, list);
        turn.request = {
          id: row.id,
          asked: {
            at: row.at,
            cut: null,
            left: null,
            goesOn: null,
            unfinished: [],
            retest: retests.get(row.id) ?? null,
            opened: false,
          },
          end: 'finished',
          halted: false,
          dropped: false,
          replaced: row.replaced === 1,
          until: '',
          tested: new Set(),
          work: null,
        };
        list.push(turn.request);
      }
      // An answer: the request that asked goes on. Its asker unknown, the last one does.
      else turn.request = turnOf.get(asker) ?? list.at(-1);
      if (turn.request !== undefined) {
        const marks = taken.get(row.cid) ?? [];
        if (marks.length === 0) taken.set(row.cid, marks);
        marks.push({ at: row.at, request: turn.request });
      }
      continue;
    }
    const last = turn.request;
    if (last === undefined) continue;
    turnOf.set(row.id, last);
    const whole = row.status === 'completed' || row.status === 'streaming';
    last.end = whole ? 'finished' : row.status === 'cancelled' ? 'stopped' : 'broken';
    last.asked.cut =
      row.status === 'completed' || row.status === 'streaming'
        ? null
        : answerCut(
            row.status,
            row.error === null ? null : (JSON.parse(row.error) as MessageError).message,
          );
  }
  /** The request that was being worked on at `moment`. */
  const of = (cid: string, moment: string): Told | undefined =>
    taken.get(cid)?.findLast(({ at }) => at <= moment)?.request;
  /** The one the clock alone would name: the last that was asked by then. */
  const lastAsked = (cid: string, moment: string): Told | undefined =>
    told.get(cid)?.findLast(({ asked }) => asked.at <= moment);
  const graphs = graphsOf(sqlite, ids);
  const made = new Map(graphs.map(({ id, at }) => [id, at]));
  const moments = new Map<string, Map<string, string>>();
  for (const run of openedRuns(sqlite, ids)) {
    // K-469: the graph works on behind its answer, and the person may write in between. Its run
    // is of the request it was made for; by the clock it would be the later message's, and what
    // had failed before that message would be left behind a "Geçti".
    const asked = run.graph === null ? undefined : made.get(run.graph);
    const request = of(run.cid, asked ?? run.at);
    if (request === undefined) continue;
    // A moment by which the rules that read the clock (`askedAt`) come to that request too.
    const moment =
      lastAsked(run.cid, asked ?? run.at) === request ? (asked ?? run.at) : request.asked.at;
    if (moment !== run.at)
      moments.set(run.cid, (moments.get(run.cid) ?? new Map<string, string>()).set(run.id, moment));
    request.asked.opened = true;
    if (run.issue !== null) request.tested.add(run.issue);
    if (run.state === 'cancelled') {
      request.halted = true;
      if (run.dropped === 1) request.dropped = true;
    } else {
      const until = isRunTerminal(run.state) ? (run.ended ?? '') : LATER_THAN_ANY;
      if (until > request.until) request.until = until;
    }
    // Its graph was at work when it opened this run, whatever the graph's record says of its end.
    if (asked !== undefined && run.at > request.until) request.until = run.at;
  }
  for (const [cid, runs] of moments)
    for (const { asked } of told.get(cid) ?? []) asked.moments = runs;
  for (const part of undone(sqlite, ids)) {
    const request = of(part.cid, part.at);
    if (request !== undefined)
      request.asked.left = part.title === null ? partNotDone(part.agent) : partUntested(part.title);
  }
  /** The newest graph of each request: what came of the ones before it, that one took up. */
  const lastGraph = new Map<Told, (typeof graphs)[number]>();
  for (const graph of graphs) {
    const request = of(graph.cid, graph.at);
    if (request === undefined) continue;
    lastGraph.set(request, graph);
    // K-469: a graph at work when the next message is written keeps its request going, as an
    // open run does: its runs to come are judged with the ones it has opened so far.
    const until = AT_WORK.includes(graph.status) ? LATER_THAN_ANY : (graph.ended ?? '');
    if (until > request.until) request.until = until;
  }
  // Its answer may be finished and the work it handed on still be stopped, or fail, as a whole.
  // K-469: unless that was tried again and came to its end: another graph was made for the
  // request since, or the answer that made the graph was replaced by the one that finished.
  for (const [request, graph] of lastGraph) {
    if (request.end !== 'finished' || graph.retried === 1) continue;
    if (graph.status === 'cancelled') request.end = 'stopped';
    else if (graph.status === 'failed') request.end = 'broken';
  }
  /** Something after which another request came was left open, or was still on. */
  const unsettled = [...told.values()].filter((list) =>
    list.some(
      ({ end, halted, until }, index) =>
        index < list.length - 1 &&
        (end !== 'finished' || halted || until >= list[index + 1]!.asked.at),
    ),
  );
  if (unsettled.length > 0) {
    const texts = textsOf(
      sqlite,
      unsettled.flatMap((list) => list.map(({ id }) => id)),
    );
    for (const list of unsettled) connect(list, (id) => texts.get(id) ?? '');
  }
  return new Map([...told].map(([cid, list]) => [cid, list.map(({ asked }) => asked)]));
}

const textsOf = (sqlite: BetterSqlite3.Database, ids: readonly string[]): Map<string, string> =>
  new Map(
    (
      sqlite
        .prepare(
          `SELECT id, coalesce(parts_json ->> '$[0].text', '') AS text FROM messages
           WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(ids)) as { id: string; text: string }[]
    ).map(({ id, text }) => [id, text]),
  );

/** A graph in one of these has tasks to come (`atWork`). */
const AT_WORK: readonly string[] = ['running', 'waiting_for_input'];

/**
 * The task graphs of these conversations, oldest first. `retried`: the answer that made it was
 * replaced by another answer to the same message ("Yeniden dene").
 */
const graphsOf = (sqlite: BetterSqlite3.Database, ids: string) =>
  sqlite
    .prepare(
      `SELECT g.id, g.conversation_id AS cid, g.created_at AS at, g.finished_at AS ended, g.status,
         EXISTS (SELECT 1 FROM messages m
                 WHERE m.id = g.message_id AND m.role = 'assistant'
                   AND m.superseded_at IS NOT NULL) AS retried
       FROM task_graphs g
       WHERE g.conversation_id IN (SELECT value FROM json_each(?))
       ORDER BY g.created_at, g.rowid`,
    )
    .all(ids) as {
    id: string;
    cid: string;
    at: string;
    ended: string | null;
    status: string;
    retried: number;
  }[];

const openedRuns = (sqlite: BetterSqlite3.Database, ids: string) =>
  sqlite
    .prepare(
      `SELECT r.id, r.conversation_id AS cid, r.created_at AS at, r.finished_at AS ended, r.state,
         r.jira_key AS issue, r.graph_id AS graph,
         r.state = 'cancelled'
           AND EXISTS (SELECT 1 FROM test_cases c WHERE c.run_id = r.id
                       AND c.result IN ('passed', 'failed', 'inconclusive'))
           AND EXISTS (SELECT 1 FROM test_cases c WHERE c.run_id = r.id
                       AND (c.result IS NULL OR c.result IN ('failed', 'cancelled'))) AS dropped
       FROM test_runs r
       WHERE r.conversation_id IN (SELECT value FROM json_each(?)) AND r.mode <> 'replay'`,
    )
    .all(ids) as {
    id: string;
    cid: string;
    at: string;
    ended: string | null;
    state: TestRun['state'];
    issue: string | null;
    /** The graph that opened it. */
    graph: string | null;
    /**
     * Stopped by the person after it had come to a result, with a test failed or open. K-469: an
     * open test of a stopped run is written 'cancelled' when the run closes (`#close`); without a
     * result it is only while the run is on.
     */
    dropped: number;
  }[];

/**
 * The test work handed to specialists that came to nothing, and was not handed to the same one
 * again after that: one sent by itself broke off; a task of a graph did, never started (the one it
 * waited for failed, the graph was stopped), or ended without opening a run. Only work that tests
 * makes up for it, and not another task of the same graph: that one was to be done as well.
 */
const undone = (sqlite: BetterSqlite3.Database, ids: string) =>
  sqlite
    .prepare(
      `WITH part AS (
         SELECT conversation_id AS cid, agent_id, agent_name AS agent, task_type,
           tools_json AS tools, NULL AS title, NULL AS graph_id, started_at AS at,
           coalesce(finished_at, started_at) AS ended
         FROM agent_runs
         WHERE conversation_id IN (SELECT value FROM json_each(@ids))
           AND parent_run_id IS NOT NULL AND graph_id IS NULL
           AND status IN ('failed', 'cancelled', 'interrupted')
         UNION ALL
         SELECT g.conversation_id, t.agent_id, t.agent_id, json_extract(t.state_json, '$.taskType'),
           json_extract(t.state_json, '$.grantedTools'), json_extract(t.state_json, '$.title'),
           g.id, g.created_at,
           coalesce(json_extract(t.state_json, '$.finishedAt'), g.created_at)
         FROM task_graphs g JOIN graph_tasks t ON t.graph_id = g.id
         WHERE g.conversation_id IN (SELECT value FROM json_each(@ids))
           AND (t.status IN ('failed', 'cancelled', 'skipped', 'blocked')
             OR json_extract(t.state_json, '$.reasonCode') = 'no_test_run')
       )
       SELECT cid, agent, title, at FROM part
       WHERE (task_type IN (SELECT value FROM json_each(@testing))
           OR EXISTS (SELECT 1 FROM json_each(coalesce(part.tools, '[]')) given
                      WHERE given.value IN (SELECT value FROM json_each(@executor))))
         AND NOT EXISTS (SELECT 1 FROM agent_runs later
                         WHERE later.conversation_id = part.cid
                           AND later.agent_id = part.agent_id
                           AND (later.task_type = part.task_type
                             OR 'general' IN (later.task_type, part.task_type))
                           AND (later.task_type IN (SELECT value FROM json_each(@testing))
                             OR EXISTS (SELECT 1 FROM json_each(later.tools_json) given
                                        WHERE given.value IN (SELECT value FROM json_each(@executor))))
                           AND (part.graph_id IS NULL OR later.graph_id IS NOT part.graph_id)
                           AND later.started_at > part.ended)
       ORDER BY at`,
    )
    .all({ ids, testing: JSON.stringify(TESTING), executor: JSON.stringify(EXECUTOR) }) as {
    cid: string;
    agent: string;
    title: string | null;
    at: string;
  }[];

/**
 * When what is at work in each of these conversations began: an answer, an agent, a task graph
 * (also one that waits for the person: its other tasks are still to come). A conversation in
 * which nothing is has no entry.
 */
export function atWork(
  sqlite: BetterSqlite3.Database,
  conversationIds: readonly string[],
): Map<string, string[]> {
  const rows = sqlite
    .prepare(
      `WITH ids AS (SELECT value FROM json_each(?))
       SELECT c.id AS cid, coalesce(m.created_at, c.updated_at) AS at
         FROM conversations c LEFT JOIN messages m ON m.id = c.active_message_id
         WHERE c.active_message_id IS NOT NULL AND c.id IN ids
       UNION ALL SELECT conversation_id, started_at FROM agent_runs
         WHERE status = 'running' AND conversation_id IN ids
       UNION ALL SELECT conversation_id, created_at FROM task_graphs
         WHERE status IN ('running', 'waiting_for_input') AND conversation_id IN ids`,
    )
    .all(JSON.stringify(conversationIds)) as { cid: string; at: string }[];
  const out = new Map<string, string[]>();
  for (const { cid, at } of rows) out.set(cid, [...(out.get(cid) ?? []), at]);
  return out;
}

/** What the retest of a fix came to is said when the fix is closed, not before. */
const isOpenRetest = (asked: PersonRequest | null): boolean =>
  wayOf(asked).some(({ retest }) => retest !== null && !isFixFinal(retest.state));

/**
 * Is a fix being tested again, and nothing that was asked for since has runs of its own? A later
 * request has its own result, however long the fix stays open.
 */
export const retestIsOn = (requests: readonly PersonRequest[]): boolean =>
  requests
    .slice(
      Math.max(
        0,
        requests.findLastIndex(({ opened }) => opened),
      ),
    )
    .some(isOpenRetest);

/**
 * Is the request in force still worked on, so that its runs so far are not its result? `since`:
 * when what is at work began (`atWork`). It holds the last request back, and an earlier one (the
 * last being talk: "neden kaldı?") if it began for that one. So does its own fix that is not
 * closed.
 */
export const isUnfinished = (
  asked: PersonRequest | null,
  requests: readonly PersonRequest[],
  since: readonly string[],
): boolean =>
  since.some(
    (createdAt) =>
      asked === (requests.at(-1) ?? null) ||
      beginningOf(requestAt({ createdAt }, requests)) === beginningOf(asked ?? undefined),
  ) || isOpenRetest(asked);

export function conversationActivity(
  sqlite: BetterSqlite3.Database,
  conversationId: string,
  now: Date = new Date(),
  /** 0: only what is at work at this moment. */
  handoverMs = HANDOVER_MS,
): ConversationActivity {
  const requests = requestsOf(sqlite, [conversationId]).get(conversationId) ?? [];
  const row = sqlite
    .prepare(
      `SELECT
         EXISTS (SELECT 1 FROM agent_runs WHERE conversation_id = @id AND finished_at > @since)
           OR EXISTS (SELECT 1 FROM messages WHERE conversation_id = @id
                      AND completed_at > @since)
           OR EXISTS (SELECT 1 FROM test_runs WHERE conversation_id = @id
                      AND finished_at > @since) AS ended,
         EXISTS (SELECT 1 FROM agent_questions
                 WHERE conversation_id = @id AND status = 'open') AS asked`,
    )
    .get({
      id: conversationId,
      since: new Date(now.getTime() - handoverMs).toISOString(),
    }) as { ended: number; asked: number };
  const busy = row.ended === 1 || atWork(sqlite, [conversationId]).size > 0;
  return { requests, busy, asked: row.asked === 1 };
}
