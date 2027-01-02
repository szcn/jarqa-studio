/**
 * K-453: a request's result is made of every run it opened and is the report's own decision.
 * `GET /api/conversations/:id/outcome` and the run summary say it to whoever asks from outside.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ConversationListResponse, ConversationOutcome, RunSummary } from '@studio/contracts';
import type { RunCounts, TestRun } from '@studio/contracts';
import {
  combineVerdicts,
  countedRuns,
  doubtOf,
  lastRequest,
  ofLastRequest,
  requestWith,
  type JudgedRun,
  type PersonRequest,
} from '../src/reports/request-outcome.ts';
import { decideVerdict } from '../src/reports/outcome.ts';
import { create, createDone, detail, idle, rid, send, sendDone } from './chat-helpers.ts';
import { untilAborted } from './fake-provider.ts';
import { blockedCase, failedCase, get, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

const COUNTS: RunCounts = {
  total: 0,
  passed: 0,
  failed: 0,
  blocked: 0,
  skipped: 0,
  inconclusive: 0,
  error: 0,
  cancelled: 0,
  open: 0,
};

const UI_EXPERT = { id: 'ui-test-expert', name: 'UI Test Expert', version: '2.1.0' };
const API_EXPERT = { id: 'api-test-expert', name: 'API Test Expert', version: '2.8.1' };

let minute = 0;
/** A run as the list reads it, one minute after the one made before it. */
function run(change: Partial<Omit<TestRun, 'counts'>> & { counts?: Partial<RunCounts> }): TestRun {
  minute += 1;
  const at = new Date(Date.UTC(2027, 0, 1, 9, minute)).toISOString();
  return {
    id: `run-${minute}`,
    title: 'Giriş testi',
    mode: 'agent',
    state: 'completed',
    stateReason: null,
    agents: [UI_EXPERT],
    createdAt: at,
    finishedAt: at,
    ...change,
    counts: { ...COUNTS, ...change.counts },
  } as TestRun;
}
const judged = (...runs: TestRun[]): JudgedRun[] =>
  runs
    .map((item) => ({
      run: item,
      verdict: decideVerdict({
        state: item.state,
        counts: item.counts,
        unsound: { missingRequiredCheck: 0, insufficientEvidence: 0 },
        stateReason: item.stateReason,
      }),
    }))
    .reverse();

/** A request `seconds` after the run was opened; a plain one unless `change` says more. */
const ask = (
  item: TestRun,
  seconds: number,
  change: Partial<PersonRequest> = {},
): PersonRequest => ({
  at: new Date(Date.parse(item.createdAt) + seconds * 1000).toISOString(),
  cut: null,
  left: null,
  goesOn: null,
  unfinished: [],
  retest: null,
  opened: true,
  ...change,
});

const passed = (title: string) => run({ title, counts: { total: 3, passed: 3 } });
const failed = (title: string) => run({ title, counts: { total: 4, passed: 2, failed: 2 } });
/** The target did not answer: the run closed before its first test. */
const broken = (title: string) =>
  run({ title, state: 'failed', stateReason: 'Ortam yanıt vermiyor: https://test.example.com' });

describe('one verdict for the runs of a request', () => {
  it('a failed run decides, whichever of them is the newest', () => {
    const screens = failed('Arayüz');
    const api = passed('API');
    expect(combineVerdicts(judged(screens, api))).toMatchObject({
      overall: 'failed',
      label: 'Başarısız',
      run: { id: screens.id },
    });
    expect(combineVerdicts(judged(passed('Arayüz'), failed('API')))?.overall).toBe('failed');
  });

  it('it passed only when all of them passed', () => {
    expect(combineVerdicts(judged(passed('Arayüz'), passed('API')))).toMatchObject({
      overall: 'passed',
      label: 'Geçti',
    });
    const half = run({ title: 'API', counts: { total: 2, passed: 1, inconclusive: 1 } });
    expect(combineVerdicts(judged(passed('Arayüz'), half))?.overall).toBe('inconclusive');
    const stopped = run({ title: 'API', state: 'cancelled', counts: { total: 2, passed: 2 } });
    expect(combineVerdicts(judged(stopped, passed('Arayüz')))?.overall).toBe('cancelled');
  });

  it('a half that never tested anything keeps the request from passing, and is named', () => {
    const empty = run({ title: 'Mobil' });
    expect(combineVerdicts(judged(empty, passed('Web')))).toMatchObject({
      overall: 'inconclusive',
      label: 'Belirsiz',
      reason: '"Mobil" koşusu hiç test yürütmeden bitti.',
    });
    expect(combineVerdicts(judged(empty))?.overall).toBe('no_tests');
    expect(combineVerdicts([])).toBeNull();
  });

  it('what passed before the answer was cut is not the request passed; what failed has failed', () => {
    const cut = 'Ajanın yanıtı yarıda kesildi.';
    const screens = passed('Arayüz');
    expect(combineVerdicts(judged(screens), cut)).toEqual({
      overall: 'inconclusive',
      label: 'Belirsiz',
      reason: cut,
      run: screens,
    });
    expect(combineVerdicts(judged(failed('Arayüz'), passed('API')), cut)).toMatchObject({
      overall: 'failed',
      reason: '4 testten 2 tanesi başarısız oldu.',
    });
    expect(combineVerdicts([], cut)).toBeNull();
  });

  it('what speaks against it is not lost when its runs tested nothing', () => {
    const cut = 'Ajanın yanıtı yarıda kesildi.';
    const empty = run({ title: 'Mobil' });
    // No test was made: that stays the result, with why.
    expect(combineVerdicts(judged(empty), cut)).toMatchObject({ overall: 'no_tests', reason: cut });
    // What had failed in earlier work is more than "no test", and comes before any other reason.
    const before =
      '"Sepet" koşusu yarım kalan önceki istekte başarısızdı, aynı adla bir daha koşulmadı.';
    const unsure = { overall: 'inconclusive', label: 'Belirsiz', reason: before };
    expect(combineVerdicts(judged(empty), before, before)).toMatchObject(unsure);
    expect(combineVerdicts(judged(empty), cut, before)).toMatchObject(unsure);
    expect(combineVerdicts(judged(empty, passed('Web')), before, before)).toMatchObject(unsure);
    expect(combineVerdicts(judged(failed('Web')), before, before)?.overall).toBe('failed');
  });

  it('of two that passed, the one the agent had to vouch for gives the reason', () => {
    const vouched = (item: TestRun): JudgedRun => ({
      run: item,
      verdict: decideVerdict({
        state: 'completed',
        counts: item.counts,
        unsound: { missingRequiredCheck: 1, insufficientEvidence: 0 },
        agentPassed: true,
      }),
    });
    const [screens, api] = [passed('Arayüz'), passed('API')];
    for (const runs of [
      [...judged(api), vouched(screens)],
      [vouched(screens), ...judged(api)],
    ])
      expect(combineVerdicts(runs)).toMatchObject({
        overall: 'passed',
        reason: '1 testte ölçülmüş doğrulama yok; sonucu ajan verdi.',
        run: { id: screens.id },
      });
    expect(combineVerdicts(judged(screens, api))?.run.id).toBe(api.id);
  });
});

describe('the runs the result is made of', () => {
  const titles = (...runs: TestRun[]): string[] =>
    countedRuns(judged(...runs), null).map(({ run: item }) => item.id);

  it('an attempt without a test that was made again under the same name is left out', () => {
    const first = broken('Yorum uçları');
    const second = broken('Yorum Uçları');
    const third = passed('Yorum uçları (test.example.com)');
    expect(titles(first, second, third)).toEqual([third.id]);
  });

  it('under another name it stays: what it was to test was never tested', () => {
    const api = broken('Yorum uçları (API)');
    const screens = passed('Yorum uçları (arayüz)');
    expect(titles(api, screens)).toEqual([screens.id, api.id]);
    expect(combineVerdicts(countedRuns(judged(api, screens), null))).toMatchObject({
      overall: 'technical_error',
      reason: 'Koşu teknik nedenle bitti: Ortam yanıt vermiyor: https://test.example.com.',
    });
  });

  it('a failed test is never left out, and neither is the last attempt', () => {
    const first = run({ state: 'cancelled', counts: { total: 2, failed: 1, cancelled: 1 } });
    const second = passed('Giriş testi');
    expect(titles(first, second)).toEqual([second.id, first.id]);
    const before = passed('Giriş testi');
    const last = broken('Giriş testi');
    expect(titles(before, last)).toEqual([last.id, before.id]);
  });

  it('a half-finished attempt that tested something is never left out', () => {
    // 2 of 5 passed, 1 was inconclusive, 2 never ran; then one test under the same name.
    const half = run({
      state: 'failed',
      counts: { total: 5, passed: 2, inconclusive: 1, open: 2 },
    });
    const one = run({ counts: { total: 1, passed: 1 } });
    expect(titles(half, one)).toEqual([one.id, half.id]);
    expect(combineVerdicts(countedRuns(judged(half, one), null))?.overall).toBe('technical_error');
    const only = run({ state: 'cancelled', counts: { total: 2, passed: 1, cancelled: 1 } });
    const again = passed('Giriş testi');
    expect(titles(only, again)).toEqual([again.id, only.id]);
  });

  it('made again means at least as many tests, or an attempt that is still on', () => {
    const planned = run({ state: 'failed', counts: { total: 3, cancelled: 3 } });
    const fewer = run({ counts: { total: 2, passed: 2 } });
    expect(titles(planned, fewer)).toEqual([fewer.id, planned.id]);
    const all = passed('Giriş testi');
    expect(titles(planned, fewer, all)).toEqual([all.id, fewer.id]);
    const live = run({ state: 'running', finishedAt: null });
    expect(titles(planned, live)).toEqual([live.id]);
    // Closed without a test either: nothing was made again.
    const dead = broken('Giriş testi');
    const empty = run({});
    expect(titles(dead, empty)).toEqual([empty.id, dead.id]);
  });

  it('the same name run by another specialist (mobile after web) is not the attempt made again', () => {
    const web = broken('Giriş testi');
    const phone = (agents: TestRun['agents']): TestRun =>
      run({ agents, counts: { total: 3, passed: 3 } });
    const mobile = { id: 'mobile-test-expert', name: 'Mobile Test Expert', version: '1.3.1' };
    const other = phone([mobile]);
    expect(titles(web, other)).toEqual([other.id, web.id]);
    const shared = phone([mobile, UI_EXPERT]);
    expect(titles(web, shared)).toEqual([shared.id]);
  });

  it('a replay belongs to whoever pressed for it, not to the request', () => {
    const own = passed('Giriş testi');
    const replay = run({ mode: 'replay', rerunOf: own.id, counts: { total: 3, failed: 3 } });
    expect(titles(own, replay)).toEqual([own.id]);
  });

  describe('of the request it goes on with', () => {
    /** The last of them was opened for the request that goes on, the others before it. */
    const counted = (...runs: TestRun[]): string[] =>
      countedRuns(judged(...runs), ask(runs.at(-1)!, -5, { goesOn: ask(runs[0]!, -5) })).map(
        ({ run: item }) => item.id,
      );

    it('what one found counts: a failed half does not pass with "devam et"', () => {
      const screens = failed('Arayüz');
      const api = passed('API');
      expect(counted(screens, api)).toEqual([api.id, screens.id]);
      const earlier = passed('Arayüz');
      const rest = passed('API');
      expect(counted(earlier, rest)).toEqual([rest.id, earlier.id]);
    });

    it('made again, the new one counts, whatever the first found; done in part it does not', () => {
      const first = failed('Giriş testi');
      const again = run({ counts: { total: 4, passed: 4 } });
      expect(counted(first, again)).toEqual([again.id]);
      const before = failed('Giriş testi');
      const fewer = run({ counts: { total: 2, passed: 2 } });
      expect(counted(before, fewer)).toEqual([fewer.id, before.id]);
    });

    it('one that had found nothing is done with when its specialist opens another', () => {
      const stopped = run({ title: 'Arayüz', state: 'cancelled', counts: { total: 3, open: 3 } });
      const dead = broken('Arayüz, ikinci deneme');
      const next = passed('Kalan testler');
      expect(counted(stopped, dead, next)).toEqual([next.id]);
      const api = run({
        title: 'API',
        agents: [API_EXPERT],
        counts: { total: 3, passed: 3 },
      });
      expect(counted(stopped, api)).toEqual([api.id, stopped.id]);
    });

    it('the run beside it in the same half is not the new attempt: the three count as in one request', () => {
      const api = (): TestRun =>
        run({ title: 'API', agents: [API_EXPERT], counts: { total: 3, passed: 3 } });
      const dead = [broken('Giriş'), passed('Sepet'), api()] as const;
      const all = [...dead].reverse().map((item) => item.id);
      expect(titles(...dead)).toEqual(all);
      expect(counted(...dead)).toEqual(all);
      // What failed and then passed in one half has failed, as it has without the cut.
      const fell = [
        failed('Ödeme'),
        run({ title: 'Ödeme', counts: { total: 4, passed: 4 } }),
        api(),
      ] as const;
      expect(counted(...fell)).toEqual(titles(...fell));
      // The same name in the same half is the attempt made again, here as there.
      const tried = [broken('Giriş'), passed('Giriş'), api()] as const;
      expect(counted(...tried)).toEqual([tried[2].id, tried[1].id]);
    });

    it('a run that makes one of them again does not stand for the others', () => {
      const [login, cart, again] = [broken('Giriş'), broken('Sepet'), passed('Giriş')];
      expect(counted(login, cart, again)).toEqual([again.id, cart.id]);
      // With fewer tests than it was to have, it is not made again either.
      const planned = run({ title: 'Giriş', state: 'cancelled', counts: { total: 3, open: 3 } });
      const fewer = run({ title: 'Giriş', counts: { total: 1, passed: 1 } });
      expect(counted(planned, fewer)).toEqual([fewer.id, planned.id]);
    });

    it('made again in the half between, it is done with in the last one as well', () => {
      const [first, again, api] = [
        failed('Giriş'),
        run({ title: 'Giriş', counts: { total: 4, passed: 4 } }),
        run({ title: 'API', agents: [API_EXPERT], counts: { total: 3, passed: 3 } }),
      ] as const;
      const asked = ask(api, -5, { goesOn: ask(again, -5, { goesOn: ask(first, -5) }) });
      expect(countedRuns(judged(first, again, api), asked).map((item) => item.run.id)).toEqual([
        api.id,
        again.id,
      ]);
    });
  });
});

describe('the last request', () => {
  const ids = (runs: readonly TestRun[]): string[] => runs.map((item) => item.id);
  const last = (runs: TestRun[], requests: PersonRequest[], pending = false): string[] =>
    ids(lastRequest(runs, requests, pending).runs);

  it('takes the runs opened after it; while nothing is open yet it has none', () => {
    const old = passed('Eski');
    const next = failed('Yeni');
    const messages = [ask(old, -5), ask(next, -5)];
    expect(last([next, old], messages)).toEqual([next.id]);
    expect(last([old], messages, true)).toEqual([]);
  });

  it('a question about the result opens no run: the earlier result stays in force', () => {
    const screens = failed('Arayüz');
    const api = passed('API');
    const messages = [ask(screens, -5), ask(api, 30)];
    expect(last([api, screens], messages)).toEqual([api.id, screens.id]);
    expect(lastRequest([api, screens], messages, false).asked).toBe(messages[0]);
  });

  it('an earlier run that goes on is part of it; one the new message ended is not', () => {
    const live = run({ state: 'running', finishedAt: null });
    const ended = run({ state: 'cancelled' });
    const superseded = { ...ended, createdAt: ask(ended, -60).at };
    const messages = [ask(live, -5), ask(ended, -5)];
    expect(last([superseded, live], messages)).toEqual([live.id]);
  });

  it('one that goes on with a cut one has its runs too, once it has a run of its own', () => {
    const [old, screens, api, rest] = [
      passed('Eski'),
      failed('Arayüz'),
      passed('API'),
      passed('Kalan'),
    ] as const;
    const cut = 'Ajanın yanıtı durduruldu.';
    const begun = ask(screens, -5, { cut, left: 'API yarım kaldı.' });
    const again = ask(api, -5, { cut, goesOn: begun });
    const messages = [ask(old, -5), begun, again, ask(rest, -5, { goesOn: again })];
    const all = [rest, api, screens, old];
    expect(last(all, messages)).toEqual([rest.id, api.id, screens.id]);
    // Nothing of its own yet, or cut before it: the earlier half is not its result.
    expect(last([api, screens, old], messages, true)).toEqual([]);
    // Answered without a run: what was found before stays in force, cut as it was.
    const before = lastRequest([api, screens, old], messages, false);
    expect(before.runs).toEqual([api, screens]);
    expect(before.asked).toBe(again);
    // The same request, whichever of its runs is asked about; the last of them speaks for it.
    for (const item of [screens, api, rest]) {
      const { asked, runs } = requestWith(item, all, messages);
      expect(ids(runs)).toEqual([rest.id, api.id, screens.id]);
      expect(asked).toBe(messages[3]);
      expect(ofLastRequest(item, messages)).toBe(true);
    }
    expect(ids(requestWith(old, all, messages).runs)).toEqual([old.id]);
    expect(ofLastRequest(old, messages)).toBe(false);
    // Finished, it is not cut any more; what was left undone still is.
    expect(doubtOf(messages[3]!)).toBe('API yarım kaldı.');
  });

  it('a message without a run of its own does not finish what was cut before it', () => {
    const cut = 'Ajanın yanıtı yarıda kesildi.';
    const slow = passed('Arayüz');
    const begun = ask(slow, -5, { cut });
    // "ne oldu?": the run went on after it and passed, so the last message is asked about it.
    const talk = ask(slow, 30, { goesOn: begun, opened: false });
    const ended = { ...slow, finishedAt: ask(slow, 60).at } as TestRun;
    const request = lastRequest([ended], [begun, talk], false);
    expect(request.asked).toBe(talk);
    expect(doubtOf(request.asked)).toBe(cut);
    expect(doubtOf(ask(slow, 60, { goesOn: talk, opened: false }))).toBe(cut);
    // One that opened a run and was answered to the end does.
    expect(doubtOf(ask(slow, 60, { goesOn: talk }))).toBeNull();
  });

  it('a replay pressed after the last message is not what it asked for', () => {
    const own = passed('Giriş testi');
    const replay = run({ mode: 'replay', counts: { total: 3, failed: 3 } });
    expect(last([replay, own], [ask(own, -5), ask(own, 5)])).toEqual([own.id]);
  });

  it('a cut answer is that of the request the runs belong to', () => {
    const cut = 'Ajanın yanıtı durduruldu.';
    const first = passed('Arayüz');
    const second = passed('API');
    const messages = [ask(first, -5, { cut }), ask(second, -5)];
    const doubt = (runs: TestRun[], requests: PersonRequest[]) =>
      doubtOf(lastRequest(runs, requests, false).asked);
    expect(doubt([second, first], messages)).toBeNull();
    expect(doubt([first], messages)).toBe(cut);
    // A later message without a run does not make up for it.
    expect(doubt([first], [messages[0]!, ask(first, 30)])).toBe(cut);
    // A run that went on in the next request is that one's.
    const live = { ...first, state: 'running', finishedAt: null } as TestRun;
    expect(doubt([live], messages)).toBeNull();
    expect(doubt([], messages)).toBeNull();
    expect(doubt([first], [])).toBeNull();
  });

  it('a fix’s retest that showed nothing says so; one that passed, or is open, does not', () => {
    const only = passed('Yeniden test');
    const retest = (
      state: 'retesting' | 'passed' | 'failed' | 'unverified',
      message: string | null = null,
      change: Partial<PersonRequest> = {},
    ) => doubtOf(ask(only, -5, { retest: { state, message }, ...change }));
    expect(retest('unverified', '2 test koşulmadı.')).toBe('2 test koşulmadı.');
    expect(retest('unverified')).toMatch(/^Yeniden test, .*göstermedi\.$/);
    for (const state of ['retesting', 'passed', 'failed'] as const)
      expect(retest(state, 'x'), state).toBeNull();
    // What cut it short is said first, then what was left undone.
    expect(retest('unverified', 'x', { left: 'Yarım.' })).toBe('Yarım.');
    expect(retest('unverified', 'x', { left: 'Yarım.', cut: 'Kesik.' })).toBe('Kesik.');
  });
});

const later = (): Date => new Date(Date.now() + 60_000);
const outcomeOf = async (w: World, id: string): Promise<ConversationOutcome> => {
  const res = await get(w, `/api/conversations/${id}/outcome`);
  expect(res.statusCode, res.body).toBe(200);
  return ConversationOutcome.parse(res.json());
};

describe('GET /api/conversations/:id/outcome', () => {
  it('two runs of one request: the newest passed, the request did not', async () => {
    const w = await world();
    const { conversation } = await createDone(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const screens = await start(w, c, { title: 'Arayüz' });
    await failedCase(w, screens.id, c);
    await w.tools.finish(screens.id, { summary: '' }, c);
    await sleep(5);
    const api = await start(w, c, { title: 'API' });
    await uiCase(w, api.id, c);
    expect(await outcomeOf(w, conversation.id)).toMatchObject({
      settled: false,
      verdict: null,
      runs: [
        { id: api.id, verdict: 'in_progress' },
        { id: screens.id, verdict: 'failed' },
      ],
    });
    await w.tools.finish(api.id, { summary: '' }, c);

    // Another run may still be handed on in the next moment: not said yet.
    expect((await outcomeOf(w, conversation.id)).settled).toBe(false);
    expect(w.app.studio.reports.outcome(conversation.id, later())).toMatchObject({
      settled: true,
      verdict: 'failed',
      verdictLabel: 'Başarısız',
      decidingRunId: screens.id,
      counts: { total: 2, passed: 1, failed: 1 },
      otherRunIds: [],
    });
  });

  it('a new request starts afresh; its answer to a question does not', async () => {
    const w = await world();
    const { conversation } = await createDone(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const first = await start(w, c, { title: 'İlk' });
    await failedCase(w, first.id, c);
    await w.tools.finish(first.id, { summary: '' }, c);
    await sleep(5);
    await sendDone(w.app, conversation.id, 'Neden kaldı?');
    const { reports } = w.app.studio;
    expect(reports.outcome(conversation.id, later())).toMatchObject({
      settled: true,
      verdict: 'failed',
    });
    await sleep(5);
    await sendDone(w.app, conversation.id, 'Düzeltildi, yeniden test et');
    await sleep(5);
    const second = await start(w, c, { title: 'İkinci' });
    await uiCase(w, second.id, c);
    await w.tools.finish(second.id, { summary: '' }, c);
    expect(reports.outcome(conversation.id, later())).toMatchObject({
      verdict: 'passed',
      runs: [{ id: second.id }],
      otherRunIds: [first.id],
    });
  });

  it('an open question keeps the result open', async () => {
    const w = await world();
    const { conversation, userMessage } = await createDone(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const only = await start(w, c);
    await uiCase(w, only.id, c);
    await w.tools.finish(only.id, { summary: '' }, c);
    const { reports, database } = w.app.studio;
    const ask = database.sqlite.prepare(
      `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
       VALUES ('q-1', ?, ?, 'qa-orchestrator', '[]', 'open', ?)`,
    );
    ask.run(conversation.id, userMessage.id, new Date().toISOString());
    expect(reports.outcome(conversation.id, later())).toMatchObject({
      settled: false,
      verdict: null,
    });
    database.sqlite.prepare(`UPDATE agent_questions SET status = 'dismissed'`).run();
    expect(reports.outcome(conversation.id, later())).toMatchObject({
      settled: true,
      verdict: 'passed',
    });
  });

  it('the answer died after one run passed: the request did not pass, whatever is asked later', async () => {
    const w = await world();
    w.provider.script = async function* (input) {
      if (input.prompt.includes('ne oldu')) return yield* w.provider.echo(input);
      yield { type: 'text', text: 'Arayüz bitti, şimdi API testine' };
      await sleep(40);
      yield {
        type: 'error',
        error: { code: 'network', message: 'Sağlayıcıyla bağlantı koptu.', retryable: true },
      };
    };
    const { conversation } = await createDone(w.app, 'ABC-1 işini test et', {});
    const c = w.caller({ conversationId: conversation.id });
    const only = await start(w, c, { title: 'Arayüz' });
    await uiCase(w, only.id, c);
    await w.tools.finish(only.id, { summary: '' }, c);
    const { reports } = w.app.studio;
    const cutShort = {
      settled: true,
      verdict: 'inconclusive',
      verdictLabel: 'Belirsiz',
      verdictReason:
        'Ajanın yanıtı yarıda kesildi, yürütülmemiş test kalmış olabilir: Sağlayıcıyla bağlantı koptu.',
      decidingRunId: only.id,
      counts: { total: 1, passed: 1 },
    };
    expect(reports.outcome(conversation.id, later())).toMatchObject(cutShort);
    await sleep(5);
    await sendDone(w.app, conversation.id, 'ne oldu?');
    expect(reports.outcome(conversation.id, later())).toMatchObject(cutShort);
  });

  /** A conversation whose first answer ends after one run, which failed, as `end` says. */
  const halfDone = async (
    end: 'stopped' | 'broken',
    jiraKey: string | null = null,
    first: typeof uiCase = failedCase,
  ) => {
    const w = await world();
    const broken = {
      type: 'error' as const,
      error: { code: 'network' as const, message: 'Bağlantı koptu.', retryable: true },
    };
    let calls = 0;
    w.provider.script = async function* (input) {
      calls += 1;
      if (calls > 1) return yield* w.provider.echo(input);
      yield { type: 'text', text: 'Arayüz bitti, şimdi API' };
      if (end === 'broken') yield broken;
      else await untilAborted(input.signal);
    };
    const { conversation } = await create(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const screens = await start(w, c, { title: 'Arayüz' });
    await first(w, screens.id, c);
    await w.tools.finish(screens.id, { summary: '' }, c);
    const about = (id: string, key: string | null): void => {
      w.app.studio.database.sqlite
        .prepare('UPDATE test_runs SET jira_key = ? WHERE id = ?')
        .run(key, id);
    };
    about(screens.id, jiraKey);
    if (end === 'stopped')
      await w.app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/cancel`,
        payload: {},
      });
    await idle(w.app, conversation.id);
    const outcome = () => w.app.studio.reports.outcome(conversation.id, later());
    /** Another message, and the run it opens, which passes. */
    const sendAndRun = async (text: string, key: string | null = null, title = 'API') => {
      await sleep(5);
      await sendDone(w.app, conversation.id, text);
      await sleep(5);
      const api = await start(w, c, { title });
      about(api.id, key);
      await uiCase(w, api.id, c);
      await w.tools.finish(api.id, { summary: '' }, c);
      return outcome();
    };
    return { sendAndRun, screens, outcome, conversation, w };
  };

  it.each([
    ['broken', 'API’yi de test et'],
    ['stopped', 'devam et'],
    ['stopped', 'Devam et, API’yi de bitir.'],
    ['stopped', 'Evet, kaldığın yerden sürdür; API kaldı.'],
    ['stopped', 'Parolayı düzelttim, yeni parolayla test ortamında devam et.'],
    ['stopped', 'Testlere devam eder misin?'],
    ['stopped', 'durdurduğum testi sürdürür müsün'],
    ['stopped', 'kalan testleri de koş'],
    ['stopped', 'Yarım kalanı tamamla.'],
    ['stopped', 'Sayfa açıldı, tekrar dene'],
    ['stopped', 'yeniden dener misin?'],
    ['stopped', 'testi bitir'],
    ['stopped', 'continue'],
  ] as const)(
    'an answer that was %s after a failed run, then "%s": both halves are the result',
    async (end, text) => {
      const { sendAndRun, screens } = await halfDone(end);
      const result = await sendAndRun(text);
      expect(result).toMatchObject({
        settled: true,
        verdict: 'failed',
        decidingRunId: screens.id,
        counts: { total: 2, passed: 1, failed: 1 },
        otherRunIds: [],
      });
      expect(result.runs).toHaveLength(2);
    },
  );

  it.each([
    'Şimdi API’yi test et',
    'devam eden ilanları test et',
    'Devam etmeden önce fiyat süzgecini test et',
    'Ödemeyi tamamla düğmesini test et',
  ])('after the person stopped it, "%s" is a new request', async (text) => {
    const { sendAndRun, screens } = await halfDone('stopped', null, uiCase);
    expect(await sendAndRun(text)).toMatchObject({
      verdict: 'passed',
      counts: { total: 1, passed: 1 },
      otherRunIds: [screens.id],
    });
  });

  it('what had failed when the person stopped it is not hidden by the next request passing', async () => {
    const { sendAndRun, screens, conversation, w } = await halfDone('stopped');
    const hidden = {
      settled: true,
      verdict: 'inconclusive',
      verdictReason:
        '"Arayüz" koşusu yarım kalan önceki istekte başarısızdı, aynı adla bir daha koşulmadı.',
      counts: { total: 1, passed: 1 },
      otherRunIds: [screens.id],
    };
    expect(await sendAndRun('Şimdi API’yi test et')).toMatchObject(hidden);
    await sleep(5);
    await sendDone(w.app, conversation.id, 'Ne oldu?');
    expect(w.app.studio.reports.outcome(conversation.id, later())).toMatchObject(hidden);
    // A replay is whoever's who pressed for it, as everywhere.
    w.app.studio.database.sqlite
      .prepare(
        `INSERT INTO test_runs (id, title, task, mode, state, environment_json, browser_json,
           limits_json, agents_json, conversation_id, created_at, finished_at)
         SELECT 'yineleme', title, task, 'replay', 'completed', environment_json, browser_json,
           limits_json, agents_json, conversation_id, @at, @at FROM test_runs WHERE id = @id`,
      )
      .run({ id: screens.id, at: new Date().toISOString() });
    w.app.studio.database.sqlite
      .prepare(
        `INSERT INTO test_cases (id, run_id, idx, title, kind, technique, expected, state, result)
         SELECT 'yineleme-1', 'yineleme', idx, title, kind, technique, expected, state, 'passed'
         FROM test_cases WHERE run_id = ?`,
      )
      .run(screens.id);
    expect(w.app.studio.reports.outcome(conversation.id, later())).toMatchObject({
      ...hidden,
      otherRunIds: ['yineleme', screens.id],
    });
    // Tested again under its name, or asked for once that answer was finished: it is over.
    expect((await sendAndRun('Şimdi yorumları test et')).verdict).toBe('passed');
    const again = await halfDone('stopped');
    // K-469: a run of the same name that did not run the failed test ("Başlık") again says
    // nothing about it: the first run goes on counting. Until then this expected 'passed'.
    expect(await again.sendAndRun('Yeniden test et', null, 'Arayüz')).toMatchObject({
      verdict: 'failed',
    });
    // The other way round: the run of the same name runs "Başlık" as well, and it passes.
    const redone = await halfDone('stopped');
    await sleep(5);
    await sendDone(redone.w.app, redone.conversation.id, 'Yeniden test et');
    await sleep(5);
    const by = redone.w.caller({ conversationId: redone.conversation.id });
    const second = await start(redone.w, by, { title: 'Arayüz' });
    await uiCase(redone.w, second.id, by, { title: 'Başlık' });
    await redone.w.tools.finish(second.id, { summary: '' }, by);
    expect(redone.outcome()).toMatchObject({ verdict: 'passed', otherRunIds: [redone.screens.id] });
    // Another Jira issue is not about it.
    const other = await halfDone('stopped', 'ABC-1');
    expect((await other.sendAndRun('ABC-2 işini test et', 'ABC-2')).verdict).toBe('passed');
  });

  it('a question in between does not part the two halves', async () => {
    for (const [end, text] of [
      ['broken', 'API’yi de test et'],
      ['stopped', 'devam et'],
    ] as const) {
      const { sendAndRun, screens, w, conversation } = await halfDone(end);
      await sleep(5);
      await sendDone(w.app, conversation.id, 'Ne oldu?');
      expect(await sendAndRun(text), end).toMatchObject({
        verdict: 'failed',
        decidingRunId: screens.id,
      });
      // Answered to the end now: what comes next is a request of its own.
      expect(await sendAndRun('devam et'), end).toMatchObject({
        verdict: 'passed',
        counts: { total: 1 },
      });
    }
  });

  it('another Jira issue is another request, also after an answer that broke off', async () => {
    const { sendAndRun, screens } = await halfDone('broken', 'ABC-1');
    expect(await sendAndRun('ABC-2 işini test et', 'ABC-2')).toMatchObject({
      verdict: 'passed',
      otherRunIds: [screens.id],
    });
    const same = await halfDone('broken', 'ABC-1');
    expect((await same.sendAndRun('ABC-1 işinin API’si', 'ABC-1')).verdict).toBe('failed');
  });

  it('the message a cut one was edited into stands on its own', async () => {
    const { w, conversation, screens, outcome } = await halfDone('broken');
    const { messages } = await detail(w.app, conversation.id);
    const asked = messages.find((item) => item.role === 'user')!;
    await w.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/messages/${asked.id}/edit`,
      payload: { text: 'Yalnız API’yi test et', clientRequestId: rid() },
    });
    await idle(w.app, conversation.id);
    const c = w.caller({ conversationId: conversation.id });
    const api = await start(w, c, { title: 'API' });
    await uiCase(w, api.id, c);
    await w.tools.finish(api.id, { summary: '' }, c);
    expect(outcome()).toMatchObject({ verdict: 'passed', otherRunIds: [screens.id] });
  });

  /** A request whose one run passed, and rows of work handed to specialists beside it. */
  const withParts = async () => {
    const w = await world();
    const { conversation, assistantMessage } = await createDone(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const screens = await start(w, c, { title: 'Arayüz' });
    await uiCase(w, screens.id, c);
    await w.tools.finish(screens.id, { summary: '' }, c);
    const { reports, database } = w.app.studio;
    const insert = (table: string, row: Record<string, string | number | null>): void => {
      const names = Object.keys(row);
      database.sqlite
        .prepare(
          `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((name) => `@${name}`).join(', ')})`,
        )
        .run(row);
    };
    /** One specialist's work, over in the moment it is written. */
    const work = async (id: string, change: Record<string, string | null> = {}): Promise<void> => {
      await sleep(3);
      const at = new Date().toISOString();
      insert('agent_runs', {
        id,
        agent_id: 'api-test-expert',
        agent_name: 'API Test Expert',
        agent_revision: 1,
        conversation_id: conversation.id,
        message_id: assistantMessage.id,
        parent_run_id: 'yoneten',
        task_type: 'api_test',
        input: '',
        provider_kind: 'fake',
        status: 'failed',
        started_at: at,
        finished_at: at,
        ...change,
      });
    };
    /** A graph of one task that ended as said. */
    const graph = async (
      id: string,
      status: string,
      change: Record<string, string | string[] | null> = {},
    ): Promise<void> => {
      await sleep(3);
      const at = new Date().toISOString();
      insert('task_graphs', {
        id,
        conversation_id: conversation.id,
        title: 'Plan',
        goal: '',
        status: 'completed',
        policy_json: '{}',
        provider_kind: 'fake',
        revision: 1,
        created_at: at,
      });
      insert('graph_tasks', {
        graph_id: id,
        task_id: 'api',
        position: 0,
        status,
        agent_id: 'api-test-expert',
        state_json: JSON.stringify({
          title: 'API uçları',
          taskType: 'api_test',
          reasonCode: null,
          finishedAt: at,
          ...change,
        }),
      });
    };
    const outcome = () => reports.outcome(conversation.id, later());
    return { work, graph, outcome, screens, w, conversation };
  };

  it('a specialist whose tests broke off keeps the request from passing until it is sent again', async () => {
    const { work, outcome, screens } = await withParts();
    // What only reads tests nothing, and the one who hands out the work is not a specialist.
    await work('bilgi', { task_type: 'general' });
    await work('ust', { parent_run_id: null });
    // Nor does one that may open and close runs, but not test in them.
    const leads = JSON.stringify(['run.start', 'run.finish', 'agent.run']);
    await work('dagitan', { task_type: 'general', tools_json: leads });
    expect(outcome().verdict).toBe('passed');
    // Handed out without saying what kind of work it is, it is known by what it was given.
    const executor = { tools_json: JSON.stringify(['knowledge.recall', 'run.start', 'run.case']) };
    await work('turu-yazilmamis', { ...executor, task_type: 'general' });
    expect(outcome().verdict).toBe('inconclusive');
    await work('turu-yazilmis', { ...executor, status: 'completed' });
    expect(outcome().verdict).toBe('passed');
    await work('ilk');
    expect(outcome()).toMatchObject({
      settled: true,
      verdict: 'inconclusive',
      verdictReason: 'API Test Expert işini bitiremedi; yürütülmemiş test kalmış olabilir.',
      decidingRunId: screens.id,
    });
    // Another specialist's work, or one that was on beside it, is not the same work again.
    await work('baska', { agent_id: 'ui-test-expert', task_type: 'ui_test', status: 'completed' });
    await work('benzer', { agent_id: 'web-api-expert', status: 'completed' });
    const before = new Date(Date.now() - 1000).toISOString();
    await work('yanda', { status: 'completed', started_at: before });
    // Nor is something else that the same one is asked to do.
    await work('rapor', { status: 'completed', task_type: 'requirement_analysis' });
    expect(outcome().verdict).toBe('inconclusive');
    await work('yeniden', { status: 'completed' });
    expect(outcome().verdict).toBe('passed');
  });

  it('a request whose specialist broke off before a run does not show the earlier one’s result', async () => {
    const { work, outcome, screens, w, conversation } = await withParts();
    expect(outcome().verdict).toBe('passed');
    await sleep(5);
    await sendDone(w.app, conversation.id, 'API’yi de test et');
    await work('api');
    const nothing = { settled: true, verdict: null, runs: [], otherRunIds: [screens.id] };
    expect(outcome()).toMatchObject(nothing);
    await sleep(5);
    await sendDone(w.app, conversation.id, 'Ne oldu?');
    expect(outcome()).toMatchObject(nothing);
  });

  it.each([
    ['failed', {}],
    ['cancelled', {}],
    ['skipped', { reasonCode: 'dependency_failed' }],
    ['completed', { reasonCode: 'no_test_run' }],
  ])('a task of the graph that ended %s without a test does so as well', async (status, change) => {
    const { work, graph, outcome } = await withParts();
    await graph('once', 'completed');
    await graph('analiz', status, {
      ...change,
      taskType: 'requirement_analysis',
      grantedTools: ['knowledge.recall'],
    });
    // The attempt of a graph's task is judged by how the task ended.
    await work('deneme', { graph_id: 'once', graph_task_id: 'api' });
    expect(outcome().verdict).toBe('passed');
    await graph('yarim', status, change);
    expect(outcome()).toMatchObject({
      verdict: 'inconclusive',
      verdictReason:
        '"API uçları" görevinden test sonucu çıkmadı; yürütülmemiş test kalmış olabilir.',
    });
    await work('sonra', { status: 'completed' });
    expect(outcome().verdict).toBe('passed');
    await graph('turu-genel', status, {
      ...change,
      taskType: 'general',
      grantedTools: ['run.start', 'run.case', 'run.finish'],
    });
    expect(outcome().verdict).toBe('inconclusive');
  });

  it('K-458: the conversation list says what the outcome says, and keeps the last test where the outcome is empty', async () => {
    const row = async (w: World, id: string) => {
      const res = await w.app.inject({
        method: 'GET',
        url: '/api/conversations?include=summary&limit=100',
      });
      expect(res.statusCode).toBe(200);
      return ConversationListResponse.parse(res.json()).items.find((item) => item.id === id)!
        .summary!.result;
    };
    // The answer broke off after a test failed; "API'yi de test et" passed: one request, failed.
    const half = await halfDone('broken');
    const both = await half.sendAndRun('API’yi de test et');
    expect(both.verdict).toBe('failed');
    expect(await row(half.w, half.conversation.id)).toMatchObject({
      id: half.screens.id,
      verdict: both.verdict,
      verdictLabel: both.verdictLabel,
      runs: 2,
    });

    // A specialist broke off before it opened a run, the other one's run passed: not "passed".
    const parts = await withParts();
    await parts.work('ilk');
    const unsure = parts.outcome();
    expect(unsure.verdict).toBe('inconclusive');
    expect(await row(parts.w, parts.conversation.id)).toMatchObject({
      id: parts.screens.id,
      verdict: unsure.verdict,
      verdictLabel: unsure.verdictLabel,
    });

    // On purpose not the same: a request cut before it opened a run has no outcome, while the
    // list's "Son test" goes on showing the test before it.
    const earlier = await withParts();
    const passed = await row(earlier.w, earlier.conversation.id);
    expect(passed).toMatchObject({ id: earlier.screens.id, verdict: 'passed' });
    await sleep(5);
    await sendDone(earlier.w.app, earlier.conversation.id, 'API’yi de test et');
    await earlier.work('api');
    expect(earlier.outcome()).toMatchObject({ settled: true, verdict: null, runs: [] });
    expect(await row(earlier.w, earlier.conversation.id)).toEqual(passed);
  });

  it('a request that died before it opened a run does not show the earlier one’s result', async () => {
    const w = await world();
    const { conversation } = await createDone(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const only = await start(w, c, { title: 'Arayüz' });
    await uiCase(w, only.id, c);
    await w.tools.finish(only.id, { summary: '' }, c);
    await sleep(5);
    w.provider.script = async function* (input) {
      yield { type: 'text', text: 'Bakıyorum' };
      await untilAborted(input.signal);
    };
    const { assistantMessage } = await send(w.app, conversation.id, 'API’yi de test et');
    await w.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/cancel`,
      payload: {},
    });
    await idle(w.app, conversation.id);
    expect(assistantMessage.role).toBe('assistant');
    const nothing = { settled: true, verdict: null, runs: [], otherRunIds: [only.id] };
    expect(w.app.studio.reports.outcome(conversation.id, later())).toMatchObject(nothing);
    w.provider.script = (input) => w.provider.echo(input);
    await sleep(5);
    await sendDone(w.app, conversation.id, 'Ne oldu?');
    expect(w.app.studio.reports.outcome(conversation.id, later())).toMatchObject(nothing);
  });

  it('a cut request stays cut when its message is edited into one that opens no run', async () => {
    const w = await world();
    let calls = 0;
    w.provider.script = async function* (input) {
      calls += 1;
      if (calls > 1) return yield* w.provider.echo(input);
      yield {
        type: 'error',
        error: { code: 'network', message: 'Sağlayıcıyla bağlantı koptu.', retryable: true },
      };
    };
    const { conversation, userMessage } = await createDone(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const only = await start(w, c);
    await uiCase(w, only.id, c);
    await w.tools.finish(only.id, { summary: '' }, c);
    const edited = await w.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/messages/${userMessage.id}/edit`,
      payload: { text: 'Bu işte ne vardı?', clientRequestId: rid() },
    });
    expect(edited.statusCode, edited.body).toBeLessThan(300);
    await idle(w.app, conversation.id);
    const outcome = w.app.studio.reports.outcome(conversation.id, later());
    expect(outcome).toMatchObject({ settled: true, verdict: 'inconclusive' });
    expect(outcome.verdictReason).toContain('Sağlayıcıyla bağlantı koptu.');
  });

  it('an answer that was tried again and finished is not cut', async () => {
    const w = await world();
    let calls = 0;
    w.provider.script = async function* (input) {
      calls += 1;
      if (calls > 1) return yield* w.provider.echo(input);
      yield {
        type: 'error',
        error: { code: 'network', message: 'Sağlayıcıyla bağlantı koptu.', retryable: true },
      };
    };
    const { conversation, userMessage } = await createDone(w.app, 'ABC-1 işini test et');
    const c = w.caller({ conversationId: conversation.id });
    const only = await start(w, c);
    await uiCase(w, only.id, c);
    await w.tools.finish(only.id, { summary: '' }, c);
    const { reports } = w.app.studio;
    expect(reports.outcome(conversation.id, later()).verdict).toBe('inconclusive');
    const { messages } = await detail(w.app, conversation.id);
    const dead = messages.find((item) => item.replyTo === userMessage.id)!;
    const again = await w.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/messages/${dead.id}/retry`,
      payload: { clientRequestId: rid() },
    });
    expect(again.statusCode, again.body).toBeLessThan(300);
    await idle(w.app, conversation.id);
    expect(reports.outcome(conversation.id, later()).verdict).toBe('passed');
  });

  it('without a run there is no verdict; an unknown conversation is a 404', async () => {
    const w = await world();
    const { conversation } = await createDone(w.app, 'Merhaba');
    expect(w.app.studio.reports.outcome(conversation.id, later())).toMatchObject({
      runs: [],
      settled: true,
      verdict: null,
      verdictLabel: null,
      decidingRunId: null,
      counts: COUNTS,
    });
    expect((await get(w, '/api/conversations/yok/outcome')).statusCode).toBe(404);
  });
});

it('the run summary carries the report’s decision, not the agent’s word', async () => {
  const w = await world();
  const c = w.caller();
  const only = await start(w, c);
  await blockedCase(w, only.id, c);
  await w.tools.finish(only.id, { summary: '' }, c);
  w.app.studio.database.sqlite
    .prepare(`UPDATE test_runs SET result = 'passed', verdict_source = 'agent' WHERE id = ?`)
    .run(only.id);
  const summary = RunSummary.parse((await get(w, `/api/test-runs/${only.id}/summary`)).json());
  expect(summary).toMatchObject({
    run: { result: 'passed' },
    verdict: 'blocked',
    verdictLabel: 'Engelli',
  });
  expect(summary.verdictReason).toMatch(/engel/i);
});
