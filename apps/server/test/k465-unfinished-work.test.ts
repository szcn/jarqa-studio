/**
 * K-465: what failed, or was left open, in work that broke off or was stopped is never hidden by a
 * later "Geçti". The conversations are written straight into the database, as a real one leaves
 * them; the outcome, the chat list and the line beside a run are then asked as anyone asks them.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConversationListResponse, isFixFinal } from '@studio/contracts';
import type { FixState, TestPlatform, TestResult } from '@studio/contracts';
import { saysGoOn } from '../src/reports/request-outcome.ts';
import { get, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

const UI = 'ui-test-expert';
const API = 'api-test-expert';

type End = 'finished' | 'stopped' | 'broken';
/** How a test ended; `open`: it never did. */
type Ended = Extract<TestResult, 'passed' | 'failed' | 'blocked' | 'inconclusive'> | 'open';

interface RunShape {
  agent?: string;
  jiraKey?: string;
  /** Its tests by name, or how many of each there are; named after the run then. */
  tests: readonly Ended[] | Readonly<Record<string, Ended>>;
  state?: 'completed' | 'cancelled' | 'failed' | 'waiting_for_input';
  platform?: TestPlatform;
  mode?: 'agent' | 'replay';
}

const passed = (count = 2): Ended[] => Array.from({ length: count }, () => 'passed');

/**
 * The result of a test as the engine leaves it when its run ends (`ExecutionEngine.#close`): one
 * that was not finished is written 'cancelled' when the run was stopped, 'error' when the run
 * failed, and 'inconclusive' ("Test kapatılmadı") when the run was closed as completed. Only a
 * run that is still on has a test without a result. Written as null here, a rule that reads
 * what was left open passed its tests and did nothing for a real run (K-469).
 */
const closed = (state: string, result: Ended): TestResult | null =>
  result !== 'open'
    ? result
    : state === 'cancelled'
      ? 'cancelled'
      : state === 'failed'
        ? 'error'
        : state === 'completed'
          ? 'inconclusive'
          : null;

/** A conversation, told one event after the other, a minute apart. */
function story(w: World) {
  const { sqlite } = w.app.studio.database;
  const id = randomUUID();
  let minute = 0;
  const moment = (): string =>
    new Date(Date.parse('2026-12-01T09:00:00.000Z') + (minute += 1) * 60_000).toISOString();
  const insert = (table: string, row: Record<string, string | number | null>): void => {
    const names = Object.keys(row);
    sqlite
      .prepare(
        `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((name) => `@${name}`).join(', ')})`,
      )
      .run(row);
  };
  const at = moment();
  insert('conversations', {
    id,
    title: 'Sohbet',
    title_source: 'user',
    provider_kind: 'claude-local',
    created_at: at,
    updated_at: at,
  });
  let ordinal = 0;
  const message = (role: 'user' | 'assistant', status: string, text: string): string => {
    const messageId = randomUUID();
    insert('messages', {
      id: messageId,
      conversation_id: id,
      ordinal: (ordinal += 1),
      role,
      status,
      parts_json: JSON.stringify([{ type: 'text', text }]),
      created_at: moment(),
    });
    return messageId;
  };
  const tell = {
    id,
    /** The person asks; the answer comes with `ends`. */
    asks: (text: string): string => message('user', 'completed', text),
    ends: (end: End): string =>
      message(
        'assistant',
        { finished: 'completed', stopped: 'cancelled', broken: 'failed' }[end],
        'Yanıt',
      ),
    /** The message of `messageId` and all after it were taken back: it was edited. */
    takesBack: (messageId: string): void => {
      sqlite
        .prepare(
          `UPDATE messages SET superseded_at = @at WHERE conversation_id = @id AND ordinal >=
             (SELECT ordinal FROM messages WHERE id = @messageId)`,
        )
        .run({ id, messageId, at: moment() });
    },
    run: (title: string, shape: RunShape): string => {
      const runId = randomUUID();
      const tests = Array.isArray(shape.tests)
        ? shape.tests.map((result, index) => [`${title}: test ${index + 1}`, result] as const)
        : Object.entries(shape.tests as Record<string, Ended>);
      const state = shape.state ?? 'completed';
      const over = state !== 'waiting_for_input';
      const allPassed = state === 'completed' && tests.every(([, result]) => result === 'passed');
      const created = moment();
      insert('test_runs', {
        id: runId,
        conversation_id: id,
        title,
        task: 'görev',
        mode: shape.mode ?? 'agent',
        state,
        result: allPassed ? 'passed' : null,
        verdict_source: allPassed ? 'agent' : null,
        environment_json: '{}',
        browser_json: '{}',
        limits_json: '{}',
        agents_json: JSON.stringify([{ id: shape.agent ?? UI, name: 'Uzman', version: '1.0.0' }]),
        jira_key: shape.jiraKey ?? null,
        created_at: created,
        started_at: created,
        finished_at: over ? moment() : null,
      });
      tests.forEach(([name, result], index) =>
        insert('test_cases', {
          id: randomUUID(),
          run_id: runId,
          idx: index,
          title: name,
          kind: 'ui',
          technique: 'positive',
          expected: `${name} olur`,
          state: closed(state, result) === null ? 'running' : 'finished',
          result: closed(state, result),
          platform: shape.platform ?? null,
        }),
      );
      return runId;
    },
    /** The run that waited goes on, and ends with these results. */
    goesOn: (runId: string, tests: readonly Ended[]): void => {
      sqlite
        .prepare(
          `UPDATE test_runs SET state = 'completed', finished_at = ?, result = ?, verdict_source = ?
           WHERE id = ?`,
        )
        .run(
          moment(),
          ...(tests.every((result) => result === 'passed') ? ['passed', 'agent'] : [null, null]),
          runId,
        );
      const cases = sqlite
        .prepare('SELECT id FROM test_cases WHERE run_id = ? ORDER BY idx')
        .pluck()
        .all(runId) as string[];
      tests.forEach((result, index) =>
        sqlite
          .prepare(`UPDATE test_cases SET state = 'finished', result = ? WHERE id = ?`)
          .run(result, cases[index]),
      );
    },
    /** A task graph of test tasks, each with how it ended. */
    graph: (
      status: 'running' | 'waiting_for_input' | 'completed' | 'cancelled' | 'failed',
      tasks: Readonly<Record<string, 'completed' | 'failed' | 'cancelled' | 'waiting_for_input'>>,
      agent = UI,
    ): string => {
      const graphId = randomUUID();
      const created = moment();
      insert('task_graphs', {
        id: graphId,
        conversation_id: id,
        title: 'Plan',
        goal: '',
        status,
        policy_json: '{}',
        provider_kind: 'claude-local',
        revision: 1,
        created_at: created,
      });
      Object.entries(tasks).forEach(([title, end], position) =>
        insert('graph_tasks', {
          graph_id: graphId,
          task_id: `gorev-${position}`,
          position,
          status: end,
          agent_id: agent,
          state_json: JSON.stringify({
            title,
            taskType: 'ui_test',
            reasonCode: null,
            finishedAt: end === 'waiting_for_input' ? null : created,
          }),
        }),
      );
      return graphId;
    },
    /** One specialist's work, over in the moment it is written. */
    work: (
      status: 'completed' | 'failed' | 'cancelled',
      change: Record<string, string | null> = {},
    ): void => {
      const when = moment();
      insert('agent_runs', {
        id: randomUUID(),
        agent_id: UI,
        agent_name: 'UI Test Expert',
        agent_revision: 1,
        conversation_id: id,
        parent_run_id: 'yoneten',
        task_type: 'ui_test',
        input: '',
        provider_kind: 'claude-local',
        status,
        started_at: when,
        finished_at: when,
        ...change,
      });
    },
    /** Studio's own message: the fix for `runId` is tested again. */
    retest: (runId: string, state: FixState): string => {
      const messageId = tell.asks('Yeniden test');
      const fix = randomUUID();
      const owner = randomUUID();
      const when = moment();
      insert('users', {
        id: owner,
        identity: `${owner}@example.test`,
        display_name: 'Ayşe',
        created_at: when,
        last_seen_at: when,
      });
      insert('client_requests', {
        client_request_id: `fix-${fix}`,
        conversation_id: id,
        user_message_id: messageId,
        assistant_message_id: 'a',
        created_at: when,
      });
      insert('fix_requests', {
        id: fix,
        state,
        jira_key: `DEMO-${randomUUID().slice(0, 4)}`,
        run_id: runId,
        conversation_id: id,
        user_id: owner,
        opened_by: 'person',
        created_at: when,
        updated_at: when,
        finished_at: isFixFinal(state) ? when : null,
      });
      return messageId;
    },
  };
  return tell;
}
type Story = ReturnType<typeof story>;

const outcomeOf = (w: World, { id }: Story) => w.app.studio.reports.outcome(id);
const besideOf = (w: World, runId: string) => {
  const run = w.app.studio.execution.store.getRun(runId)!;
  const beside = w.app.studio.reports.requestBeside(run);
  return beside === null ? null : { verdict: beside.overall, reason: beside.reason };
};
const rowsOf = async (w: World) => {
  const res = await get(w, '/api/conversations?include=summary&limit=100');
  expect(res.statusCode, res.body).toBe(200);
  return new Map(
    ConversationListResponse.parse(res.json()).items.map((item) => [item.id, item.summary!.result]),
  );
};
/** The outcome, after the list and the card of each counted run were seen to say the same. */
async function agreed(w: World, told: Story) {
  const outcome = outcomeOf(w, told);
  const row = (await rowsOf(w)).get(told.id) ?? null;
  expect(row && [row.verdict, row.verdictReason, row.runs]).toEqual([
    outcome.verdict,
    outcome.verdictReason,
    outcome.runs.length,
  ]);
  for (const run of outcome.runs)
    expect(besideOf(w, run.id), run.title).toEqual(
      run.verdict === outcome.verdict
        ? null
        : { verdict: outcome.verdict, reason: outcome.verdictReason },
    );
  return outcome;
}

const FAILED = (title: string): string =>
  `"${title}" koşusu yarım kalan önceki istekte başarısızdı, aynı adla bir daha koşulmadı.`;
const OPEN = (title: string): string =>
  `"${title}" koşusu yarım kalan önceki istekte sonuçlanmamıştı, aynı adla bir daha koşulmadı.`;

describe('K-465: what the next message goes on with', () => {
  it.each([
    ['stopped', 'devam et'],
    ['stopped', 'ABC-2 ile devam et'],
    ['broken', 'ABC-2’yi de test et'],
  ] as const)(
    'the %s request was about two issues and "%s" goes on to the second: the first still counts',
    async (end, text) => {
      const w = await world();
      const told = story(w);
      told.asks('ABC-1 ve ABC-2 işlerini test et');
      const first = told.run('ABC-1 giriş', { tests: ['passed', 'failed'], jiraKey: 'ABC-1' });
      told.ends(end);
      told.asks(text);
      const second = told.run('ABC-2 profil', { tests: passed(), jiraKey: 'ABC-2' });
      told.ends('finished');
      expect(await agreed(w, told)).toMatchObject({
        verdict: 'failed',
        decidingRunId: first,
        counts: { total: 4, passed: 3, failed: 1 },
      });
      expect(besideOf(w, second)).toMatchObject({ verdict: 'failed' });
    },
  );

  it('the second of two issues does not stand for the first, which had not begun', async () => {
    const w = await world();
    const told = story(w);
    told.asks('ABC-1 ve ABC-2 işlerini test et');
    told.run('ABC-1 giriş', { tests: ['open'], state: 'cancelled', jiraKey: 'ABC-1' });
    told.ends('stopped');
    told.asks('devam et');
    told.run('ABC-2 profil', { tests: passed(), jiraKey: 'ABC-2' });
    told.ends('finished');
    expect((await agreed(w, told)).verdict).toBe('cancelled');
  });

  it('another issue, named by the person, is a matter of its own; the first is not lost by it', async () => {
    const w = await world();
    const told = story(w);
    told.asks('ABC-1 işini test et');
    told.run('Arayüz', { tests: ['failed'], jiraKey: 'ABC-1' });
    told.ends('stopped');
    told.asks('ABC-2 ile devam et');
    told.run('Profil', { tests: passed(), jiraKey: 'ABC-2' });
    told.ends('finished');
    expect((await agreed(w, told)).verdict).toBe('passed');
    // Back at the first one: what ABC-2 came to says nothing about it.
    told.asks('Şimdi ABC-1 işinin API’sini test et');
    told.run('API', { tests: passed(), jiraKey: 'ABC-1', agent: API });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({
      verdict: 'inconclusive',
      verdictReason: FAILED('Arayüz'),
    });
  });

  it('a run named the same for another issue is not the first one made again', async () => {
    const w = await world();
    const told = story(w);
    told.asks('ABC-1 ve ABC-2 işlerini test et');
    told.run('Giriş', { tests: ['failed'], jiraKey: 'ABC-1' });
    told.ends('stopped');
    told.asks('devam et');
    told.run('Giriş', { tests: passed(), jiraKey: 'ABC-2' });
    told.ends('finished');
    expect((await agreed(w, told)).verdict).toBe('failed');
  });

  it.each(['stopped', 'broken', 'finished'] as const)(
    'talk whose own answer was %s does not hide what had failed before it',
    async (end) => {
      const w = await world();
      const told = story(w);
      told.asks('Girişi test et');
      const screens = told.run('Arayüz', { tests: ['failed'] });
      told.ends('stopped');
      told.asks('Neden kaldı?');
      told.ends(end);
      told.asks('Şimdi API’yi test et');
      told.run('API', { tests: passed(), agent: API });
      told.ends('finished');
      expect(await agreed(w, told)).toMatchObject({
        verdict: 'inconclusive',
        verdictReason: FAILED('Arayüz'),
        otherRunIds: [screens],
      });
    },
  );

  it('"devam et" after such talk goes on with the work, not with the talk', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const screens = told.run('Arayüz', { tests: ['failed'] });
    told.ends('stopped');
    told.asks('Neden kaldı?');
    told.ends('broken');
    told.asks('devam et');
    told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({ verdict: 'failed', decidingRunId: screens });
  });

  it('nor does it stop at the second of two messages that met an error', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const login = told.run('Giriş', { tests: ['failed'] });
    told.run('Sepet', { tests: ['passed', 'open'], state: 'cancelled' });
    told.ends('finished');
    for (const text of ['Siteyi test et', 'Siteyi test et']) {
      told.asks(text);
      told.ends('broken');
    }
    told.asks('Kalanı koş');
    told.run('Sepet', { tests: passed() });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({ verdict: 'failed', decidingRunId: login });
  });

  it('a free message beside an open question goes on with the run that waits, and with what failed beside it', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const screens = told.run('Arayüz', { tests: ['failed'] });
    const api = told.run('API', {
      tests: ['open', 'open'],
      state: 'waiting_for_input',
      agent: API,
    });
    told.ends('finished');
    told.asks('Kullanıcı adı ahmet olsun');
    told.goesOn(api, passed());
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({ verdict: 'failed', decidingRunId: screens });
  });

  it('the message a cut one was edited into goes on with what came before that one', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const screens = told.run('Arayüz', { tests: ['failed'] });
    told.ends('broken');
    const edited = told.asks('API’yi test et');
    const gone = told.run('API', { tests: ['failed'], agent: API });
    told.ends('stopped');
    told.takesBack(edited);
    told.asks('Yalnız API girişini test et');
    told.run('API girişi', { tests: passed(), agent: API });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({
      verdict: 'failed',
      decidingRunId: screens,
      otherRunIds: [gone],
    });
  });

  it('the person stopped one run and the answer was finished: "devam et" goes on with it, another request does not', async () => {
    for (const [text, verdict] of [
      ['Kaldığımız yerden devam edelim', 'cancelled'],
      // K-469: the run had come to a result and left a test open; that is said beside the next
      // request (K-453, 9), however the answer ended. Until then this row said 'passed'.
      ['Şimdi API’yi test et', 'inconclusive'],
    ] as const) {
      const w = await world();
      const told = story(w);
      told.asks('Ödemeyi test et');
      told.run('Ödeme', { tests: ['passed', 'open'], state: 'cancelled' });
      told.ends('finished');
      told.asks(text);
      told.run('API', { tests: passed(), agent: API });
      told.ends('finished');
      expect((await agreed(w, told)).verdict, text).toBe(verdict);
    }
  });

  it('a graph that was stopped is work that was stopped, however its answer ended', async () => {
    for (const [text, verdict] of [
      ['devam et', 'failed'],
      ['Şimdi API’yi test et', 'inconclusive'],
    ] as const) {
      const w = await world();
      const told = story(w);
      told.asks('Girişi test et');
      told.graph('cancelled', { Arayüz: 'completed', Ödeme: 'cancelled' });
      told.run('Arayüz', { tests: ['failed'] });
      told.ends('finished');
      told.asks(text);
      told.run('API', { tests: passed(), agent: API });
      told.ends('finished');
      // What was left of the graph is done by no one yet.
      expect((await agreed(w, told)).verdict, text).toBe(verdict);
    }
  });
});

describe('K-465: what was left open before a request', () => {
  /** "Ödeme" was stopped with these tests; then `text` is asked, and the run it opens passes. */
  const after = async (
    tests: RunShape['tests'],
    text: string,
    next: readonly [string, RunShape] = ['API', { tests: passed(), agent: API }],
    state: RunShape['state'] = 'cancelled',
  ) => {
    const w = await world();
    const told = story(w);
    told.asks('Ödemeyi test et');
    told.run('Ödeme', { tests, state });
    told.ends('stopped');
    told.asks(text);
    told.run(...next);
    told.ends('finished');
    return agreed(w, told);
  };

  it('a run that was stopped half way is said, one that had not come to anything is not', async () => {
    const something = 'Ana sayfayı test et';
    expect(await after(['passed', 'open', 'open'], something)).toMatchObject({
      verdict: 'inconclusive',
      verdictReason: OPEN('Ödeme'),
    });
    expect(await after(['blocked', 'passed'], something, undefined, 'completed')).toMatchObject({
      verdict: 'inconclusive',
      verdictReason: OPEN('Ödeme'),
    });
    expect((await after(['open', 'open'], something)).verdict).toBe('passed');
    expect((await after(passed(), something, undefined, 'completed')).verdict).toBe('passed');
  });

  it('a new request whose run tested nothing does not say "Test yok" over what had failed', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    told.run('Ödeme', { tests: ['passed', 'failed'] });
    told.ends('stopped');
    told.asks('Ana sayfayı test et');
    const empty = told.run('Ana sayfa', { tests: [] });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({
      verdict: 'inconclusive',
      verdictReason: FAILED('Ödeme'),
    });
    expect(besideOf(w, empty)).toEqual({ verdict: 'inconclusive', reason: FAILED('Ödeme') });
  });

  it('what had failed is named before what was open', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    told.run('Arayüz', { tests: ['failed'] });
    told.run('Ödeme', { tests: ['passed', 'open'], state: 'cancelled' });
    told.ends('stopped');
    told.asks('Ana sayfayı test et');
    told.run('Ana sayfa', { tests: passed() });
    told.ends('finished');
    expect((await agreed(w, told)).verdictReason).toBe(FAILED('Arayüz'));
  });

  it('the failed test run again under its own name is over, whatever the run is called', async () => {
    const failed = { 'Kartla ödeme': 'failed', 'Boş sepet': 'passed' } as const;
    const again = (tests: RunShape['tests'], shape: Partial<RunShape> = {}) =>
      ['Kalan test, yeniden', { tests, ...shape }] as const;
    const text = 'Düzelttim, kalan testi yeniden koş';
    for (const words of [text, 'Ana sayfayı test et']) {
      const same = again({ 'Kartla ödeme': 'passed' });
      expect((await after(failed, words, same)).verdict, words).toBe('passed');
      const fails = again({ 'Kartla ödeme': 'failed' });
      expect((await after(failed, words, fails)).verdict, words).toBe('failed');
      // Not run to an end, by another specialist, or only one of two: it was not made again.
      for (const [tests, next] of [
        [failed, again({ 'Kartla ödeme': 'blocked', 'Boş sepet': 'passed' })],
        [failed, again({ 'Kartla ödeme': 'passed' }, { agent: API })],
        [{ ...failed, 'Yabancı kart': 'failed' }, again({ 'Kartla ödeme': 'passed' })],
      ] as const)
        expect((await after(tests, words, next)).verdict, words).not.toBe('passed');
    }
  });

  it('the same name on another platform, or for something else, is another test', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi iOS ve Android’de test et');
    told.run('Giriş', { tests: { 'Giriş yapılır': 'failed' }, platform: 'ios' });
    told.ends('stopped');
    told.asks('devam et');
    told.run('Giriş', { tests: { 'Giriş yapılır': 'passed' }, platform: 'android' });
    told.ends('finished');
    expect((await agreed(w, told)).verdict).toBe('failed');

    const other = story(w);
    other.asks('Girişi test et');
    const login = other.run('Giriş', { tests: { 'Sayfa açılır': 'failed' } });
    w.app.studio.database.sqlite
      .prepare(`UPDATE test_cases SET expected = 'Giriş formu görünür' WHERE run_id = ?`)
      .run(login);
    other.ends('stopped');
    other.asks('Sepeti test et');
    other.run('Sepet', { tests: { 'Sayfa açılır': 'passed' } });
    other.ends('finished');
    expect((await agreed(w, other)).verdictReason).toBe(FAILED('Giriş'));
  });

  it('made again and passed before the work was stopped once more, it is over', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.run('Giriş', { tests: ['failed', 'passed'] });
    told.ends('stopped');
    told.asks('devam et');
    told.run('Giriş', { tests: passed() });
    told.ends('stopped');
    told.asks('Şimdi API’yi test et');
    told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    expect((await agreed(w, told)).verdict).toBe('passed');
  });

  it('made again and stopped before it came to anything, it is not', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.run('Giriş', { tests: ['failed', 'passed'] });
    told.ends('stopped');
    told.asks('devam et');
    told.run('Giriş', { tests: ['open', 'open'], state: 'cancelled' });
    told.ends('stopped');
    expect((await agreed(w, told)).verdict).toBe('failed');
    told.asks('Şimdi API’yi test et');
    told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    expect((await agreed(w, told)).verdictReason).toBe(FAILED('Giriş'));
  });

  it('a request finished in its place ends it', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.run('Arayüz', { tests: ['failed'] });
    told.ends('stopped');
    for (const [text, verdict] of [
      ['API’yi test et', 'inconclusive'],
      ['Yorumları test et', 'passed'],
    ] as const) {
      told.asks(text);
      told.run(text, { tests: passed(), agent: API });
      told.ends('finished');
      expect((await agreed(w, told)).verdict, text).toBe(verdict);
    }
  });

  it('a later run that made it again is heard, also on the card of the request before', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.run('Arayüz', { tests: ['failed'] });
    told.ends('stopped');
    told.asks('API’yi test et');
    const api = told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    expect(besideOf(w, api)).toEqual({ verdict: 'inconclusive', reason: FAILED('Arayüz') });
    told.asks('Arayüzü de test et');
    told.run('Arayüz', { tests: passed() });
    told.ends('finished');
    // "bir daha koşulmadı" would not be true any more.
    expect(besideOf(w, api)).toBeNull();
  });
});

describe('K-465: one rule for everyone who asks', () => {
  it('a run that was left out once is not left out twice: the card says what the list says', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const login = told.run('Giriş', { tests: ['open', 'open'], state: 'cancelled' });
    told.run('Sepet', { tests: ['open', 'open'], state: 'cancelled' });
    told.ends('stopped');
    told.asks('devam et');
    const basket = told.run('Sepet', { tests: passed() });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome).toMatchObject({ verdict: 'cancelled', decidingRunId: login });
    expect(besideOf(w, login)).toBeNull();
    expect(besideOf(w, basket)).toMatchObject({ verdict: 'cancelled' });
  });

  it('a fix that is tested again holds its own result back, not that of what is asked for next', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const screens = told.run('Arayüz', { tests: ['failed'] });
    told.ends('finished');
    told.retest(screens, 'retesting');
    told.run('Arayüz', { tests: passed() });
    told.ends('finished');
    expect(outcomeOf(w, told).settled).toBe(false);
    expect((await rowsOf(w)).get(told.id)).toMatchObject({ verdict: 'in_progress' });
    told.asks('Neden kalmıştı?');
    told.ends('finished');
    expect(outcomeOf(w, told).settled).toBe(false);
    told.asks('Favorileri test et');
    told.run('Favoriler', { tests: ['failed'] });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({ settled: true, verdict: 'failed' });
  });

  it('a retest that was stopped half way is the fix’s to tell, not the next request’s', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const screens = told.run('Arayüz', { tests: ['failed', 'passed'] });
    told.ends('finished');
    told.retest(screens, 'unverified');
    told.run('Arayüz', { tests: ['failed', 'open'], state: 'cancelled' });
    told.ends('stopped');
    told.asks('Favorileri test et');
    told.run('Favoriler', { tests: passed() });
    told.ends('finished');
    expect((await agreed(w, told)).verdict).toBe('passed');
  });

  it('the run a retest had waiting stays the fix’s when the person writes beside it', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const screens = told.run('Arayüz', { tests: ['failed'] });
    told.ends('finished');
    told.retest(screens, 'retesting');
    const again = told.run('Arayüz', { tests: ['open'], state: 'waiting_for_input' });
    told.ends('finished');
    told.asks('Kullanıcı adı ahmet');
    told.goesOn(again, ['passed']);
    told.ends('finished');
    expect(outcomeOf(w, told).settled).toBe(false);
    expect((await rowsOf(w)).get(told.id)).toMatchObject({ verdict: 'in_progress' });
  });

  it('a graph that waits for the person has more to come: what passed so far is not the result', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.graph('waiting_for_input', { Arayüz: 'completed', API: 'waiting_for_input' });
    const screens = told.run('Arayüz', { tests: passed() });
    told.ends('finished');
    expect(outcomeOf(w, told)).toMatchObject({ settled: false, verdict: null });
    expect((await rowsOf(w)).get(told.id)).toMatchObject({ verdict: 'in_progress' });
    expect(besideOf(w, screens)).toBeNull();
    expect(w.app.studio.reports.working(told.id)).toBe(true);
  });
});

describe('K-465: a part that was left undone', () => {
  const undone = '"Giriş" görevinden test sonucu çıkmadı; yürütülmemiş test kalmış olabilir.';

  it('another task of the same graph does not make up for it; the same specialist sent again does', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('completed', { Giriş: 'failed', Sepet: 'completed' });
    told.work('completed', { graph_id: graph, graph_task_id: 'gorev-1' });
    told.run('Sepet', { tests: passed() });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({
      verdict: 'inconclusive',
      verdictReason: undone,
    });
    // What he then only reads or writes is no test.
    told.work('completed', { task_type: 'general', tools_json: '["knowledge.recall"]' });
    expect((await agreed(w, told)).verdictReason).toBe(undone);
    told.work('completed', { task_type: 'general', tools_json: '["run.start","run.case"]' });
    expect((await agreed(w, told)).verdict).toBe('passed');
  });

  it('nor does work without a test make up for the specialist who broke off', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    told.run('Sepet', { tests: passed() });
    told.work('failed');
    told.work('completed', { task_type: 'general' });
    told.ends('finished');
    expect((await agreed(w, told)).verdictReason).toBe(
      'UI Test Expert işini bitiremedi; yürütülmemiş test kalmış olabilir.',
    );
    told.work('completed');
    expect((await agreed(w, told)).verdict).toBe('passed');
  });
});

describe('K-465: the words that go on with stopped work', () => {
  it.each([
    'tekrar koş',
    'Yeniden çalıştır, ödeme adımından',
    'baştan başla',
    'Testi baştan çalıştırır mısın?',
    'Kaldığımız yerden sürdürelim',
    'kaldığımız yerden',
    'Kalanına bak',
    'Sıradaki adımları da koş',
    'geri kalan senaryoları koş',
    'diğer testleri de yap',
    'Düzelttim, kalan işleri bitir',
    'Kalan kısmı da test et',
    'Yeniden test eder misin',
    'devam ettir',
  ])('"%s"', (text) => {
    expect(saysGoOn(text)).toBe(true);
  });

  it.each([
    'Devam et butonunu test et',
    'Devam et yazan butona bas ve formu test et',
    'Tekrar dene butonunu test et',
    'Hata sayfasındaki “Tekrar dene” düğmesini test et',
    'Kalan iş günü hesabını test et',
    'Kalan test sayısı göstergesini test et',
    'Kalan işlem limitini test et',
    'Sonraki adım butonunu test et',
    'Ana sayfayı test et',
    'Yeni koşu aç',
  ])('not "%s"', (text) => {
    expect(saysGoOn(text)).toBe(false);
  });
});

const SEEDS = 400;

/** A small generator with a seed, so that a conversation that fails can be told again. */
const dice = (seed: number) => {
  let state = seed;
  const next = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (share: number): boolean => next() < share,
    one: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!,
    upTo: (most: number): number => Math.floor(next() * (most + 1)),
  };
};

describe('K-465: whatever is asked, stopped and run again', () => {
  interface MadeRun {
    title: string;
    agent: string;
    state: 'completed' | 'cancelled';
    tests: Record<string, Ended>;
    order: number;
    /** K-469: opened by the task graph of the request before this one (`Made.behind`). */
    late?: true;
  }
  interface Made {
    text: string;
    end: End;
    runs: MadeRun[];
    /**
     * K-469: its task graph worked on behind its finished answer, and opened one more run after
     * the next message was written. That run is `late` among the next one's `runs`: a run that
     * goes on after a message is part of it (K-453, 1), but it is this request that opened it.
     */
    behind: boolean;
  }
  const ON = ['devam et', 'Kalanı koş'];

  /** A random conversation, and what was done in it, in the test's own words. */
  const chat = (w: World, seed: number): { told: Story; made: Made[] } => {
    const roll = dice(seed);
    // K-469: a stream of its own, so that the conversations of `roll` stay the ones they were.
    const more = dice(seed * 7919 + 13);
    const { sqlite } = w.app.studio.database;
    const told = story(w);
    const made: Made[] = [];
    let order = 0;
    /** The graph of the request before, still at work. */
    let graph: string | null = null;
    for (let left = 1 + roll.upTo(4); left > 0; left -= 1) {
      const text = roll.one([...ON, 'Siteyi test et', 'Neden kaldı?', 'Şimdi API’yi test et']);
      told.asks(text);
      const runs: MadeRun[] = [];
      for (let count = roll.one([0, 1, 1, 2]); count > 0; count -= 1) {
        const title = roll.one(['Giriş', 'Sepet', 'Ödeme']);
        const state = roll.chance(0.25) ? 'cancelled' : 'completed';
        const names = ['a', 'b', 'c'].slice(0, 1 + roll.upTo(2));
        // Some of a run's tests are its own, some have a name that every run of it uses.
        const tests = Object.fromEntries(
          names.map((name) => [
            `${title} ${roll.chance(0.7) ? name : `${name}${order}`}`,
            roll.one<Ended>([
              'passed',
              'passed',
              'passed',
              'failed',
              state === 'cancelled' ? 'open' : 'blocked',
            ]),
          ]),
        );
        const shape = { title, agent: roll.one([UI, UI, API]), state, tests } as const;
        told.run(title, shape);
        runs.push({ ...shape, order: (order += 1) });
      }
      if (graph !== null) {
        // The graph comes round to its next task only now, after the message written beside it.
        const title = more.one(['Giriş', 'Sepet', 'Ödeme']);
        const tests = {
          [`${title} ${more.one(['a', 'b', 'z'])}`]: more.one<Ended>(['passed', 'failed']),
        };
        const shape = { title, agent: more.one([UI, API]), state: 'completed', tests } as const;
        const run = told.run(title, shape);
        sqlite.prepare('UPDATE test_runs SET graph_id = ? WHERE id = ?').run(graph, run);
        sqlite
          .prepare(
            `UPDATE task_graphs SET status = 'completed',
               finished_at = (SELECT finished_at FROM test_runs WHERE id = ?) WHERE id = ?`,
          )
          .run(run, graph);
        runs.push({ ...shape, order: (order += 1), late: true });
        graph = null;
      }
      const end = roll.one<End>(['finished', 'finished', 'stopped', 'broken']);
      const behind = end === 'finished' && left > 1 && more.chance(0.3);
      if (behind) graph = told.graph('running', { Plan: 'completed' });
      told.ends(end);
      made.push({ text, end, runs, behind });
    }
    return { told, made };
  };

  const came = (run: MadeRun): boolean =>
    Object.values(run.tests).some((result) => result === 'passed' || result === 'failed') ||
    (run.state === 'completed' && Object.keys(run.tests).length > 0);

  /** K-469: the person stopped it after it had come to a result, with a test failed or open. */
  const dropped = (run: MadeRun): boolean =>
    run.state === 'cancelled' &&
    Object.values(run.tests).some((result) => result === 'passed' || result === 'failed') &&
    Object.values(run.tests).some((result) => result === 'failed' || result === 'open');

  const clean = (run: MadeRun): boolean =>
    run.state === 'completed' && Object.values(run.tests).every((result) => result === 'passed');

  /** K-469: the runs a request opened: its own, and the one its graph opened after the next message. */
  const openedBy = (made: readonly Made[], at: number): MadeRun[] => [
    ...made[at]!.runs.filter(({ late }) => !late),
    ...(made[at]!.behind ? made[at + 1]!.runs.filter(({ late }) => late) : []),
  ];

  /**
   * What is still open of the work before the last runs, test by test. `by`: what closes it, any
   * later run or only one of a later request (in one request, what a test came to first stands).
   */
  const stillOpen = (made: readonly Made[], by: 'any run' | 'a later request'): string[] => {
    const last = made.findLastIndex(({ runs }) => runs.length > 0);
    const open: string[] = [];
    let goesOn = ON.includes(made[last]!.text);
    for (let at = last - 1; at >= 0; at -= 1) {
      const { text, end, behind } = made[at]!;
      const beside = made[at + 1]!;
      const runs = openedBy(made, at);
      if (runs.length === 0) {
        // Talk, or cut before it began; "devam et" that was stopped again leaves the work stopped.
        goesOn ||= end !== 'finished' && ON.includes(text);
        continue;
      }
      const stopped = runs.some(({ state }) => state === 'cancelled');
      // K-469: whatever was written beside a graph still at work goes on with its request, and is
      // one piece of work with it; unless that was talk answered to the end, which finishes nothing
      // and leaves nothing: then the request is over as its answer says.
      const heldOn =
        behind &&
        (at + 1 === last || beside.end !== 'finished' || openedBy(made, at + 1).length > 0);
      // Nor is it over when a run of it was stopped with something found and something left.
      if (end === 'finished' && !heldOn && !runs.some(dropped) && !(stopped && goesOn)) break;
      goesOn = ON.includes(text);
      for (const run of runs.filter(came)) {
        // K-469: "a later request" is one that was asked for later. The run this request's graph
        // opened after the next message (`late`, written among that one's) is of this request
        // still: it says no more about the runs beside it than one opened before that message.
        const since = (
          by === 'any run'
            ? made.slice(at).flatMap((next) => next.runs)
            : made
                .slice(at + 1)
                .flatMap((next, index) => next.runs.filter(({ late }) => index > 0 || !late))
        ).filter((next) => next.order > run.order && next.agent === run.agent);
        const size = Object.keys(run.tests).length;
        // K-469: a run of the same name speaks for a test that did not pass (failed, or begun and
        // never run) only if it ran that test again.
        const fell = Object.keys(run.tests).filter((name) => run.tests[name] !== 'passed');
        if (
          since.some(
            (next) =>
              next.title === run.title &&
              came(next) &&
              Object.keys(next.tests).length >= size &&
              fell.every((name) => name in next.tests),
          )
        )
          continue;
        const left = Object.entries(run.tests).filter(([, result]) => result !== 'passed');
        // Stopped after what it had tested so far had passed: there may have been more to test.
        if (left.length === 0 && run.state === 'cancelled') open.push(`${run.title}: yarıda`);
        for (const [name, result] of left)
          if (!since.some(({ tests }) => ['passed', 'failed'].includes(tests[name] ?? '')))
            open.push(`${run.title} / ${name}: ${result}`);
      }
    }
    return open;
  };

  it('"Geçti" hides nothing, the list, the outcome and the cards agree, and talk changes nothing', async () => {
    const w = await world();
    const seeds = Array.from({ length: SEEDS }, (_, index) => index + 1);
    const seen: Record<string, number> = {};
    for (let from = 0; from < seeds.length; from += 100) {
      const some = seeds.slice(from, from + 100).map((seed) => ({ seed, ...chat(w, seed) }));
      const rows = await rowsOf(w);
      for (const { seed, told, made } of some) {
        const what = `tohum ${seed}: ${JSON.stringify(made)}`;
        const row = rows.get(told.id) ?? null;
        const ran = made.filter(({ runs }) => runs.length > 0);
        expect(row === null, what).toBe(ran.length === 0);
        if (row === null) continue;
        const { verdict } = row;
        seen[verdict] = (seen[verdict] ?? 0) + 1;
        // K-469: a graph at work behind its answer, and what had failed by then.
        const behind = made.findIndex((asked) => asked.behind);
        if (behind !== -1) seen.behind = (seen.behind ?? 0) + 1;
        if (behind !== -1 && made[behind]!.runs.some((run) => !clean(run)))
          seen['behind, not clean'] = (seen['behind, not clean'] ?? 0) + 1;
        const own = ran.at(-1)!;
        if (verdict === 'passed') {
          expect(stillOpen(made, 'any run'), what).toEqual([]);
          expect(own.end, what).toBe('finished');
          expect(
            own.runs.flatMap((run) => Object.values(run.tests)),
            what,
          ).not.toContain('failed');
        }
        // And nothing is made worse than it was: all that ran passed, and nothing was cut short.
        if (ran.every(({ end, runs }) => end === 'finished' && runs.every(clean)))
          expect(verdict, what).toBe('passed');
        if (
          own.end === 'finished' &&
          own.runs.every(clean) &&
          stillOpen(made, 'a later request').length === 0
        )
          // "İptal edildi": stopped before it came to anything, and what it was to test is open.
          expect(['passed', 'cancelled'], what).toContain(verdict);

        const outcome = outcomeOf(w, told);
        expect(outcome.settled, what).toBe(true);
        // A request cut before it opened a run has come to nothing; the list keeps the last test.
        if (outcome.verdict !== null) {
          expect([row.verdict, row.verdictReason, row.runs], what).toEqual([
            outcome.verdict,
            outcome.verdictReason,
            outcome.runs.length,
          ]);
          for (const run of outcome.runs)
            expect(besideOf(w, run.id), what).toEqual(
              run.verdict === outcome.verdict
                ? null
                : { verdict: outcome.verdict, reason: outcome.verdictReason },
            );
        } else expect(outcome.runs, what).toEqual([]);
        told.asks('Teşekkürler');
        told.ends('finished');
      }
      const talked = await rowsOf(w);
      for (const { seed, told } of some)
        expect(talked.get(told.id), `tohum ${seed}`).toEqual(rows.get(told.id));
      w.app.studio.database.sqlite.prepare('DELETE FROM test_runs').run();
      w.app.studio.database.sqlite.prepare('DELETE FROM conversations').run();
    }
    // The conversations are what they were made for: none of these never comes up.
    for (const verdict of ['passed', 'failed', 'inconclusive', 'cancelled', 'blocked'])
      expect(seen[verdict] ?? 0, JSON.stringify(seen)).toBeGreaterThan(8);
    for (const way of ['behind', 'behind, not clean'])
      expect(seen[way] ?? 0, JSON.stringify(seen)).toBeGreaterThan(8);
  });
});
