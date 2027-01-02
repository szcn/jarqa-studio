/**
 * K-469: the findings of the last review about the outcome of a request, each with the test that
 * fell before it was fixed. A wrong "Geçti" is the worst thing this area can say, so every test
 * asks the outcome, the chat list and the line beside a run as anyone asks them. The conversations
 * are written straight into the database, as in `k465-unfinished-work.test.ts`; here a run can
 * also be one that a task graph opened, as a real one is (`test_runs.graph_id`).
 */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ConversationListResponse, isFixFinal } from '@studio/contracts';
import type { FixState, TestPlatform, TestResult } from '@studio/contracts';
import { requestsOf } from '../src/reports/request-outcome.ts';
import { createDone, idle, post, sendDone } from './chat-helpers.ts';
import { failedCase, get, start, uiCase, world } from './faz6-helpers.ts';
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
  /** The task graph that opened it. */
  graph?: string;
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
        graph_id: shape.graph ?? null,
        graph_task_id: shape.graph === undefined ? null : 'gorev-0',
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
    /** The graph comes to its end now, and its tasks with it. */
    graphEnds: (graphId: string, status: 'completed' | 'cancelled' | 'failed'): void => {
      sqlite
        .prepare('UPDATE task_graphs SET status = ?, finished_at = ? WHERE id = ?')
        .run(status, moment(), graphId);
      sqlite
        .prepare(
          `UPDATE graph_tasks SET status = 'completed' WHERE graph_id = ? AND status = 'waiting_for_input'`,
        )
        .run(graphId);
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

/** What anyone who reads the outcome over HTTP gets: `apps/mcp` reads this very address. */
const readOutcome = async (w: World, { id }: Story) => {
  const res = await get(w, `/api/conversations/${id}/outcome`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ReturnType<typeof outcomeOf>;
};

describe('K-469 (1): a task graph that works on behind its answer', () => {
  it('a question written between two runs of the graph does not split the request', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('running', { Arayüz: 'completed', API: 'completed' });
    const screens = told.run('Arayüz', { tests: ['failed'], graph });
    told.ends('finished');
    // The graph is at work and no run is open at this moment; the person only asks.
    told.asks('Ne kadar sürer?');
    told.ends('finished');
    // The second task of the same graph opens its run AFTER that message.
    told.run('API', { tests: passed(), agent: API, graph });
    told.graphEnds(graph, 'completed');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.title).sort()).toEqual(['API', 'Arayüz']);
    expect(outcome).toMatchObject({ verdict: 'failed', decidingRunId: screens, otherRunIds: [] });
  });

  it('the run belongs to the request its graph was made for, not to the message before it', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('running', { Arayüz: 'completed', API: 'completed' });
    told.ends('finished');
    told.asks('Ne kadar sürer?');
    told.ends('finished');
    told.run('API', { tests: passed(), agent: API, graph });
    told.graphEnds(graph, 'completed');
    const requests = requestsOf(w.app.studio.database.sqlite, [told.id]).get(told.id)!;
    expect(requests.map(({ opened }) => opened)).toEqual([true, false]);
    // A run no graph opened keeps the rule of the clock.
    told.run('Elle', { tests: passed() });
    expect(
      requestsOf(w.app.studio.database.sqlite, [told.id])
        .get(told.id)!
        .map(({ opened }) => opened),
    ).toEqual([true, true]);
  });

  it('a free message beside a graph that waits for an answer (no run waiting) does not split it', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('waiting_for_input', {
      Arayüz: 'completed',
      API: 'waiting_for_input',
    });
    const screens = told.run('Arayüz', { tests: ['failed'], graph });
    told.ends('finished');
    told.asks('Kullanıcı adı ahmet olsun');
    told.ends('finished');
    // Still waiting: nothing is said yet, and the first run is not left behind.
    expect(outcomeOf(w, told)).toMatchObject({ settled: false, verdict: null });
    told.run('API', { tests: passed(), agent: API, graph });
    told.graphEnds(graph, 'completed');
    expect(await agreed(w, told)).toMatchObject({ verdict: 'failed', decidingRunId: screens });
  });

  it('the message in between opens a run of its own: the graph’s next run is still the old request’s, and the failed one is not lost', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('running', { Arayüz: 'completed', API: 'completed' });
    const screens = told.run('Arayüz', { tests: ['failed'], graph });
    told.ends('finished');
    told.asks('Şimdi profil sayfasını test et');
    told.run('Profil', { tests: passed() });
    told.ends('finished');
    told.run('API', { tests: passed(), agent: API, graph });
    told.graphEnds(graph, 'completed');
    const requests = requestsOf(w.app.studio.database.sqlite, [told.id]).get(told.id)!;
    expect(requests[1]!.goesOn?.at).toBe(requests[0]!.at);
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.title).sort()).toEqual(['API', 'Arayüz', 'Profil']);
    expect(outcome).toMatchObject({ verdict: 'failed', decidingRunId: screens, otherRunIds: [] });
  });

  it('the graph was at work when the next request was written and opened no run after it: the two are still one', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('running', { Arayüz: 'completed', API: 'completed' });
    const screens = told.run('Arayüz', { tests: ['failed'], graph });
    told.ends('finished');
    told.asks('Şimdi profil sayfasını test et');
    told.run('Profil', { tests: passed() });
    told.ends('finished');
    told.graphEnds(graph, 'completed');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.title).sort()).toEqual(['Arayüz', 'Profil']);
    expect(outcome).toMatchObject({ verdict: 'failed', decidingRunId: screens, otherRunIds: [] });
  });

  it('a request written AFTER the graph came to its end is one of its own: no "geçmedi" it did not earn', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('running', { Arayüz: 'completed', API: 'completed' });
    const screens = told.run('Arayüz', { tests: ['failed'], graph });
    told.ends('finished');
    const api = told.run('API', { tests: passed(), agent: API, graph });
    told.graphEnds(graph, 'completed');
    told.asks('Şimdi profil sayfasını test et');
    const profile = told.run('Profil', { tests: passed() });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id)).toEqual([profile]);
    expect(outcome).toMatchObject({ verdict: 'passed', otherRunIds: [api, screens] });
    // The card of the old run still tells what the old request came to.
    expect(besideOf(w, api)).toMatchObject({ verdict: 'failed' });
  });

  it('while the graph is still at work the request written beside it is not settled', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Siteyi test et');
    const graph = told.graph('running', { Arayüz: 'completed', API: 'completed' });
    told.run('Arayüz', { tests: ['failed'], graph });
    told.ends('finished');
    told.asks('Şimdi profil sayfasını test et');
    told.run('Profil', { tests: passed() });
    told.ends('finished');
    expect(outcomeOf(w, told)).toMatchObject({ settled: false, verdict: null });
    expect((await rowsOf(w)).get(told.id)).toMatchObject({ verdict: 'in_progress' });
  });
});

describe('K-469 (2): an attempt that said nothing, and the same name on another platform', () => {
  it.each(['failed', 'cancelled'] as const)(
    'the iOS run ended %s without a result and the Android run of the same name passed: not "Geçti"',
    async (state) => {
      const w = await world();
      const told = story(w);
      told.asks('Girişi iOS ve Android’de test et');
      const ios = told.run('Giriş testi', { tests: ['open', 'open'], state, platform: 'ios' });
      told.run('Giriş testi', { tests: passed(), platform: 'android' });
      told.ends('finished');
      const outcome = await agreed(w, told);
      expect(outcome.runs.map((run) => run.id)).toContain(ios);
      expect(outcome.verdict).not.toBe('passed');
    },
  );

  it.each(['failed', 'cancelled'] as const)(
    'runs without a written platform (web) are as they were: the one that ended %s was tried again',
    async (state) => {
      const w = await world();
      const told = story(w);
      told.asks('Girişi test et');
      told.run('Giriş testi', { tests: ['open', 'open'], state });
      const again = told.run('Giriş testi', { tests: passed() });
      told.ends('finished');
      const outcome = await agreed(w, told);
      expect(outcome.runs.map((run) => run.id)).toEqual([again]);
      expect(outcome.verdict).toBe('passed');
    },
  );

  it('the same platform again is the attempt made again', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi iOS’ta test et');
    told.run('Giriş testi', { tests: ['open', 'open'], state: 'failed', platform: 'ios' });
    const again = told.run('Giriş testi', { tests: passed(), platform: 'ios' });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id)).toEqual([again]);
    expect(outcome.verdict).toBe('passed');
  });
});

describe('K-469 (3): a failed test is answered only by a run that ran it again', () => {
  const NOT_AGAIN =
    '"Giriş" koşusunda kalan "Hatalı parola reddedilir" testi yarım kalan önceki istekte başarısızdı, aynı adlı sonraki koşuda yeniden koşulmadı.';

  it.each(['devam et', 'Profil sayfasını test et'])(
    'a later run of the same name with other tests does not cover it ("%s")',
    async (text) => {
      const w = await world();
      const told = story(w);
      told.asks('Girişi test et');
      const first = told.run('Giriş', {
        tests: { 'Hatalı parola reddedilir': 'failed', 'Doğru parola girer': 'passed' },
      });
      told.ends('stopped');
      told.asks(text);
      told.run('Giriş', { tests: { 'Profil açılır': 'passed', 'Çıkış yapılır': 'passed' } });
      told.ends('finished');
      const outcome = await agreed(w, told);
      expect(outcome.verdict, text).not.toBe('passed');
      if (text === 'devam et')
        // One piece of work: the run that failed goes on counting, and decides.
        expect(outcome).toMatchObject({ verdict: 'failed', decidingRunId: first });
      else expect(outcome).toMatchObject({ verdict: 'inconclusive', verdictReason: NOT_AGAIN });
    },
  );

  it.each(['devam et', 'Profil sayfasını test et'])(
    'a later run of the same name that ran the failed test again speaks for it, whatever it found ("%s")',
    async (text) => {
      for (const again of ['passed', 'failed'] as const) {
        const w = await world();
        const told = story(w);
        told.asks('Girişi test et');
        told.run('Giriş', {
          tests: { 'Hatalı parola reddedilir': 'failed', 'Doğru parola girer': 'passed' },
        });
        told.ends('stopped');
        told.asks(text);
        const second = told.run('Giriş', {
          tests: { 'Hatalı parola reddedilir': again, 'Profil açılır': 'passed' },
        });
        told.ends('finished');
        const outcome = await agreed(w, told);
        expect(
          outcome.runs.map((run) => run.id),
          text,
        ).toEqual([second]);
        expect(outcome.verdict, text).toBe(again);
      }
    },
  );

  // The second reading: what holds for a test that failed holds for one that never ran (K-465:
  // "failed, or was left open"). The run was stopped with "Kod sorulur" begun; the run of the
  // same name that came after tested other things.
  const LEFT_OPEN =
    '"Giriş" koşusundaki "Kod sorulur" testi yarım kalan önceki istekte sonuçlanmamıştı, aynı adlı sonraki koşuda yeniden koşulmadı.';

  it.each(['devam et', 'Profil sayfasını test et'])(
    'nor does it cover a test that was left open ("%s")',
    async (text) => {
      const w = await world();
      const told = story(w);
      told.asks('Girişi test et');
      const first = told.run('Giriş', {
        tests: { 'Doğru parola girer': 'passed', 'Kod sorulur': 'open' },
        state: 'cancelled',
      });
      told.ends('stopped');
      told.asks(text);
      told.run('Giriş', { tests: { 'Profil açılır': 'passed', 'Çıkış yapılır': 'passed' } });
      told.ends('finished');
      const outcome = await agreed(w, told);
      expect(outcome.verdict, text).not.toBe('passed');
      if (text === 'devam et')
        // One piece of work: the stopped run goes on counting.
        expect(
          outcome.runs.map((run) => run.id),
          text,
        ).toContain(first);
      else expect(outcome).toMatchObject({ verdict: 'inconclusive', verdictReason: LEFT_OPEN });
    },
  );

  it.each(['devam et', 'Profil sayfasını test et'])(
    'a later run of the same name that ran the open test speaks for it ("%s")',
    async (text) => {
      const w = await world();
      const told = story(w);
      told.asks('Girişi test et');
      told.run('Giriş', {
        tests: { 'Doğru parola girer': 'passed', 'Kod sorulur': 'open' },
        state: 'cancelled',
      });
      told.ends('stopped');
      told.asks(text);
      const second = told.run('Giriş', {
        tests: { 'Kod sorulur': 'passed', 'Profil açılır': 'passed' },
      });
      told.ends('finished');
      const outcome = await agreed(w, told);
      expect(
        outcome.runs.map((run) => run.id),
        text,
      ).toEqual([second]);
      expect(outcome.verdict, text).toBe('passed');
    },
  );

  it('a run whose tests all passed is made again by name, as before', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.run('Giriş', { tests: { 'Doğru parola girer': 'passed', 'Kod sorulur': 'passed' } });
    told.ends('stopped');
    told.asks('devam et');
    const second = told.run('Giriş', {
      tests: { 'Profil açılır': 'passed', 'Çıkış yapılır': 'passed' },
    });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id)).toEqual([second]);
    expect(outcome.verdict).toBe('passed');
  });
});

describe('K-469 (4): the person stopped a RUN that had found something', () => {
  it.each([
    [['failed', 'open'], FAILED('Ödeme')],
    [['passed', 'open'], OPEN('Ödeme')],
    [['failed', 'passed'], FAILED('Ödeme')],
  ] as const)(
    'its tests %j are said beside the next request, though the answer was finished',
    async (tests, reason) => {
      const w = await world();
      const told = story(w);
      told.asks('Ödemeyi test et');
      told.run('Ödeme', { tests, state: 'cancelled' });
      told.ends('finished');
      told.asks('Şimdi API’yi test et');
      told.run('API', { tests: passed(), agent: API });
      told.ends('finished');
      expect(await agreed(w, told)).toMatchObject({
        verdict: 'inconclusive',
        verdictReason: reason,
      });
    },
  );

  // The three above write the rows by hand. This one lets the engine write them: a rule that
  // reads a shape no real run has passes its own tests and does nothing (the first fix read a
  // test without a result; the engine closes it as 'cancelled').
  it('as the engine leaves it: the run is stopped with one test passed and one begun', async () => {
    const w = await world();
    const { sqlite } = w.app.studio.database;
    const { conversation } = await createDone(w.app, 'Ödemeyi test et');
    const c = w.caller({ conversationId: conversation.id });
    const payment = await start(w, c, { title: 'Ödeme' });
    await uiCase(w, payment.id, c, { title: 'Kart kabul edilir' });
    await w.tools.beginCase(
      payment.id,
      {
        title: 'Kod sorulur',
        kind: 'ui',
        technique: 'positive',
        requirement: null,
        expected: 'Kod alanı görünür',
      },
      c,
    );
    const stopped = await post(w.app, `/api/test-runs/${payment.id}/stop`);
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(
      sqlite
        .prepare('SELECT state, result FROM test_cases WHERE run_id = ? ORDER BY idx')
        .all(payment.id),
    ).toEqual([
      { state: 'finished', result: 'passed' },
      { state: 'finished', result: 'cancelled' },
    ]);
    await sleep(5);
    await sendDone(w.app, conversation.id, 'Şimdi API’yi test et');
    await sleep(5);
    const api = await start(w, c, { title: 'API' });
    await uiCase(w, api.id, c);
    await w.tools.finish(api.id, { summary: '' }, c);
    const outcome = w.app.studio.reports.outcome(conversation.id, new Date(Date.now() + 60_000));
    expect(outcome).toMatchObject({
      settled: true,
      verdict: 'inconclusive',
      verdictReason: OPEN('Ödeme'),
    });
  });

  it('a run stopped before it came to any result is let go of, as before', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Ödemeyi test et');
    told.run('Ödeme', { tests: ['open', 'open'], state: 'cancelled' });
    told.ends('finished');
    told.asks('Şimdi API’yi test et');
    const api = told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id)).toEqual([api]);
    expect(outcome.verdict).toBe('passed');
  });

  it('a request about the same that was finished since ends the warning', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Ödemeyi test et');
    told.run('Ödeme', { tests: ['failed', 'open'], state: 'cancelled' });
    told.ends('finished');
    told.asks('Şimdi API’yi test et');
    told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    told.asks('Favorileri test et');
    told.run('Favoriler', { tests: passed() });
    told.ends('finished');
    expect((await agreed(w, told)).verdict).toBe('passed');
  });
});

describe('K-469 (5): a graph that broke, tried again to the end', () => {
  it('another graph was made for the request since: the next request is one of its own', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.graph('failed', { Giriş: 'cancelled' });
    told.run('Giriş', { tests: ['failed', 'passed'] });
    told.ends('broken');
    // "Yeniden dene": a second answer to the same message, a new graph, to the end.
    told.graph('completed', { Giriş: 'completed' });
    told.work('completed');
    told.ends('finished');
    told.asks('Şimdi API’yi test et');
    const api = told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id)).toEqual([api]);
    expect(outcome.verdict).toBe('passed');
  });

  it('the answer that made it was replaced by a finished one, without a new graph', async () => {
    const w = await world();
    const { sqlite } = w.app.studio.database;
    const told = story(w);
    told.asks('Girişi test et');
    const graph = told.graph('failed', { Giriş: 'cancelled' });
    told.run('Giriş', { tests: ['failed', 'passed'] });
    const first = told.ends('broken');
    sqlite.prepare('UPDATE task_graphs SET message_id = ? WHERE id = ?').run(first, graph);
    sqlite.prepare('UPDATE messages SET superseded_at = created_at WHERE id = ?').run(first);
    told.work('completed');
    told.ends('finished');
    told.asks('Şimdi API’yi test et');
    const api = told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id)).toEqual([api]);
    expect(outcome.verdict).toBe('passed');
  });

  it('a graph that broke and is the last of its request still leaves it broken', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.graph('completed', { Giriş: 'completed' });
    told.graph('failed', { Giriş: 'completed' });
    const screens = told.run('Giriş', { tests: ['failed', 'passed'] });
    told.ends('finished');
    told.asks('Şimdi API’yi test et');
    told.run('API', { tests: passed(), agent: API });
    told.ends('finished');
    expect(await agreed(w, told)).toMatchObject({ verdict: 'failed', decidingRunId: screens });
  });
});

describe('K-469 (6): the card of a run reads the request as the list and the outcome do', () => {
  it('the answer to a message written beside a waiting run broke off: the card says so too', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const run = told.run('Giriş', { tests: ['open', 'open'], state: 'waiting_for_input' });
    told.ends('finished');
    told.asks('Ne oldu?');
    told.ends('broken');
    told.goesOn(run, passed());
    const outcome = outcomeOf(w, told);
    expect((await rowsOf(w)).get(told.id)).toMatchObject({
      verdict: outcome.verdict,
      verdictReason: outcome.verdictReason,
    });
    expect(outcome.verdict).toBe('inconclusive');
    expect(besideOf(w, run)).toEqual({ verdict: 'inconclusive', reason: outcome.verdictReason });
  });
});

describe('K-469 (8): a message written beside work at rest makes no run the answer to another', () => {
  // Found by the second reading of the fix for (1): a message beside a graph at work goes on with
  // its request, and the two were then read as the two halves of a request that was cut. A run
  // of the later half answers a run of the earlier one; so the graph's own next run, or a run
  // that merely went on after the message, took a failed one off the count. Without the message
  // the same runs said "Kaldı".
  const between = ['Ne kadar sürer?', null] as const;

  it.each(between)(
    'two runs of one name by the same graph (two targets), "%s" between them: both count',
    async (text) => {
      const w = await world();
      const told = story(w);
      told.asks('Siteyi test et');
      const graph = told.graph('running', {
        'Giriş (test)': 'completed',
        'Giriş (uat)': 'completed',
      });
      const first = told.run('Giriş (test.ornek.com)', {
        tests: { 'Doğru parola girer': 'failed', 'Çıkış yapılır': 'passed' },
        graph,
      });
      told.ends('finished');
      if (text !== null) {
        told.asks(text);
        told.ends('finished');
      }
      const second = told.run('Giriş (uat.ornek.com)', {
        tests: { 'Doğru parola girer': 'passed', 'Çıkış yapılır': 'passed' },
        graph,
      });
      told.graphEnds(graph, 'completed');
      const outcome = await agreed(w, told);
      expect(outcome.runs.map((run) => run.id).sort(), String(text)).toEqual(
        [first, second].sort(),
      );
      expect(outcome, String(text)).toMatchObject({ verdict: 'failed', decidingRunId: first });
    },
  );

  it.each(between)(
    'a run that wrote no test, and the graph’s next run under another name, "%s" between them',
    async (text) => {
      const w = await world();
      const told = story(w);
      told.asks('Siteyi test et');
      const graph = told.graph('running', { Giriş: 'completed', Sepet: 'completed' });
      told.run('Giriş', { tests: [], graph });
      told.ends('finished');
      if (text !== null) {
        told.asks(text);
        told.ends('finished');
      }
      told.run('Sepet', { tests: passed(), graph });
      told.graphEnds(graph, 'completed');
      // What "Giriş" was to test was never tested: "Geçti" would not be true.
      expect((await agreed(w, told)).verdict, String(text)).toBe('inconclusive');
    },
  );

  it.each(between)(
    'without a graph: the specialist’s second run of the name was waiting, "%s" written beside it',
    async (text) => {
      const w = await world();
      const told = story(w);
      told.asks('Girişi test et');
      const first = told.run('Giriş', { tests: ['failed', 'passed'] });
      const second = told.run('Giriş', { tests: ['open', 'open'], state: 'waiting_for_input' });
      told.ends('finished');
      if (text !== null) {
        told.asks(text);
        told.ends('finished');
      }
      told.goesOn(second, passed());
      const outcome = await agreed(w, told);
      expect(outcome.runs.map((run) => run.id).sort(), String(text)).toEqual(
        [first, second].sort(),
      );
      expect(outcome, String(text)).toMatchObject({ verdict: 'failed', decidingRunId: first });
    },
  );

  it('a run opened while the one it would answer was still on does not answer it', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    const first = told.run('Giriş', { tests: ['open', 'open'], state: 'waiting_for_input' });
    told.ends('stopped');
    told.asks('devam et');
    const second = told.run('Giriş', { tests: passed() });
    told.ends('finished');
    // The first one goes on after the second was opened, and only then finds what it finds.
    told.goesOn(first, ['failed', 'passed']);
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id).sort()).toEqual([first, second].sort());
    expect(outcome).toMatchObject({ verdict: 'failed', decidingRunId: first });
  });

  it('the halves of a request that WAS cut are as before: the run made again answers', async () => {
    const w = await world();
    const told = story(w);
    told.asks('Girişi test et');
    told.run('Giriş', { tests: ['failed', 'passed'] });
    told.ends('broken');
    told.asks('devam et');
    const second = told.run('Giriş', { tests: passed() });
    told.ends('finished');
    const outcome = await agreed(w, told);
    expect(outcome.runs.map((run) => run.id)).toEqual([second]);
    expect(outcome.verdict).toBe('passed');
  });
});

describe('K-469 (9): work that waits for the person’s answer, and a message written beside it', () => {
  // The flow is the engine's own: the messages, the run that waits, the answer to the question and
  // the turn it starts. Only the question's row is written here, as `user.ask` writes it: it names
  // the answer that asked.
  const flow = async (between: string | null, breaks = false) => {
    const w = await world();
    const opened = await createDone(w.app, 'Girişi test et');
    const conversationId = opened.conversation.id;
    const c = w.caller({ conversationId });
    const first = await start(w, c, { title: 'Giriş' });
    await failedCase(w, first.id, c, { title: 'Doğru parola girer' });
    const questionId = randomUUID();
    w.app.studio.database.sqlite
      .prepare(
        `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json,
           status, test_run_id, created_at)
         VALUES (?, ?, ?, 'ui-test-expert', ?, 'open', ?, ?)`,
      )
      .run(
        questionId,
        conversationId,
        opened.assistantMessage.id,
        JSON.stringify([{ id: 'q1', kind: 'text', text: 'Hangi hesap?' }]),
        first.id,
        new Date().toISOString(),
      );
    w.tools.waitForInput(first.id, questionId);
    await sleep(5);
    if (between !== null) {
      await sendDone(w.app, conversationId, between);
      await sleep(5);
    }
    // The turn the answer starts may break off as any other.
    if (breaks)
      w.provider.script = async function* () {
        yield { type: 'text', text: 'Sürdürüyorum' };
        yield {
          type: 'error',
          error: { code: 'network', message: 'Bağlantı koptu.', retryable: true },
        };
      };
    const answer = await post(w.app, `/api/questions/${questionId}/answer`, {
      answers: [{ id: 'q1', value: 'ayse' }],
    });
    expect(answer.statusCode, answer.body).toBe(200);
    await idle(w.app, conversationId);
    await sleep(5);
    // The work goes on where it was: the run that waited ends, its specialist opens the next.
    await w.tools.finish(first.id, { summary: '' }, c);
    await sleep(5);
    const second = await start(w, c, { title: 'Giriş' });
    await uiCase(w, second.id, c, { title: 'Doğru parola girer' });
    await w.tools.finish(second.id, { summary: '' }, c);
    const outcome = w.app.studio.reports.outcome(conversationId, new Date(Date.now() + 60_000));
    return { w, conversationId, outcome, first: first.id, second: second.id };
  };

  it.each(['Ne kadar sürer?', null])(
    'the run opened after the answer is of the request that asked ("%s" in between): both count',
    async (between) => {
      const { outcome, first, second } = await flow(between);
      expect(outcome.runs.map((run) => run.id).sort(), String(between)).toEqual(
        [first, second].sort(),
      );
      expect(outcome, String(between)).toMatchObject({
        settled: true,
        verdict: 'failed',
        decidingRunId: first,
      });
    },
  );

  it('the message in between stays talk: it opened no run and its answer was finished', async () => {
    const { w, conversationId } = await flow('Ne kadar sürer?');
    const requests = requestsOf(w.app.studio.database.sqlite, [conversationId]).get(conversationId);
    expect(requests?.map(({ opened, cut }) => ({ opened, cut }))).toEqual([
      { opened: true, cut: null },
      { opened: false, cut: null },
    ]);
  });

  it('the turn the answer started broke off: it is the request that asked that was cut', async () => {
    const { w, conversationId, outcome } = await flow('Ne kadar sürer?', true);
    const requests = requestsOf(w.app.studio.database.sqlite, [conversationId]).get(conversationId);
    expect(requests?.map(({ opened, cut }) => ({ opened, cut }))).toEqual([
      { opened: true, cut: expect.stringContaining('Bağlantı koptu') as string },
      { opened: false, cut: null },
    ]);
    // What failed still decides; it is not made less by the message beside it.
    expect(outcome.verdict).toBe('failed');
  });
});

describe('K-469 (7): a run that ended in the very millisecond the next message was written', () => {
  // Found as a test that fell once in a while (`k453-request-outcome`, "a cut request stays cut
  // when its message is edited into one that opens no run"): there the run ends and the message
  // is edited one call after the other, now and then in the same millisecond.
  it('did not go on after it: the finished run of a cut request is not the edited message’s', async () => {
    const w = await world();
    const { sqlite } = w.app.studio.database;
    const told = story(w);
    const first = told.asks('Girişi test et');
    const run = told.run('Giriş', { tests: passed() });
    told.ends('broken');
    // The person edits the message into one that opens no run.
    told.takesBack(first);
    const edited = told.asks('Bu işte ne vardı?');
    told.ends('finished');
    sqlite
      .prepare(
        `UPDATE test_runs SET finished_at = (SELECT created_at FROM messages WHERE id = ?)
         WHERE id = ?`,
      )
      .run(edited, run);
    const outcome = await agreed(w, told);
    expect(outcome.runs.map(({ id }) => id)).toEqual([run]);
    // Its answer was cut and nothing was tested since: there may have been more to test.
    expect(outcome).toMatchObject({ settled: true, verdict: 'inconclusive' });
    expect(outcome.verdictReason).toContain('Ajanın yanıtı yarıda kesildi');
  });

  it('a millisecond earlier it says the same (the order of the two is all that is told)', async () => {
    const w = await world();
    const { sqlite } = w.app.studio.database;
    const told = story(w);
    const first = told.asks('Girişi test et');
    const run = told.run('Giriş', { tests: passed() });
    told.ends('broken');
    told.takesBack(first);
    const edited = told.asks('Bu işte ne vardı?');
    told.ends('finished');
    const written = sqlite
      .prepare('SELECT created_at FROM messages WHERE id = ?')
      .pluck()
      .get(edited) as string;
    sqlite
      .prepare('UPDATE test_runs SET finished_at = ? WHERE id = ?')
      .run(new Date(Date.parse(written) - 1).toISOString(), run);
    expect(await agreed(w, told)).toMatchObject({ settled: true, verdict: 'inconclusive' });
  });
});

describe('K-469: apps/mcp and the chat list say the same', () => {
  /** The ways above in which a request ends, each told after "Siteyi test et". */
  const WAYS: Record<string, (told: Story) => void> = {
    'graph works on behind its answer': (told) => {
      const graph = told.graph('running', { Arayüz: 'completed', API: 'completed' });
      told.run('Arayüz', { tests: ['failed'], graph });
      told.ends('finished');
      told.asks('Ne kadar sürer?');
      told.ends('finished');
      told.run('API', { tests: passed(), agent: API, graph });
      told.graphEnds(graph, 'completed');
    },
    'another platform': (told) => {
      told.run('Giriş testi', { tests: ['open'], state: 'failed', platform: 'ios' });
      told.run('Giriş testi', { tests: passed(), platform: 'android' });
      told.ends('finished');
    },
    'failed test not run again': (told) => {
      told.run('Giriş', { tests: { 'Hatalı parola reddedilir': 'failed' } });
      told.ends('stopped');
      told.asks('Profil sayfasını test et');
      told.run('Giriş', { tests: { 'Profil açılır': 'passed' } });
      told.ends('finished');
    },
    'stopped run': (told) => {
      told.run('Ödeme', { tests: ['failed', 'open'], state: 'cancelled' });
      told.ends('finished');
      told.asks('Şimdi API’yi test et');
      told.run('API', { tests: passed(), agent: API });
      told.ends('finished');
    },
    'graph tried again': (told) => {
      told.graph('failed', { Giriş: 'cancelled' });
      told.run('Giriş', { tests: ['failed', 'passed'] });
      told.ends('broken');
      told.graph('completed', { Giriş: 'completed' });
      told.work('completed');
      told.ends('finished');
      told.asks('Şimdi API’yi test et');
      told.run('API', { tests: passed(), agent: API });
      told.ends('finished');
    },
    'message beside a waiting run broke off': (told) => {
      const run = told.run('Giriş', { tests: ['open', 'open'], state: 'waiting_for_input' });
      told.ends('finished');
      told.asks('Ne oldu?');
      told.ends('broken');
      told.goesOn(run, passed());
    },
    'all passed': (told) => {
      told.run('Giriş', { tests: passed() });
      told.ends('finished');
    },
  };
  const VERDICTS = {
    'graph works on behind its answer': 'failed',
    'another platform': 'technical_error',
    'failed test not run again': 'inconclusive',
    'stopped run': 'inconclusive',
    'graph tried again': 'passed',
    'message beside a waiting run broke off': 'inconclusive',
    'all passed': 'passed',
  };
  const tellAll = (w: World) =>
    Object.entries(WAYS).map(([name, way]) => {
      const told = story(w);
      told.asks('Siteyi test et');
      way(told);
      return { name, told };
    });

  it('the address apps/mcp reads (GET /api/conversations/:id/outcome) gives the list’s result', async () => {
    const w = await world();
    const stories = tellAll(w);
    const rows = await rowsOf(w);
    const verdicts: Record<string, string | null> = {};
    for (const { name, told } of stories) {
      const read = await readOutcome(w, told);
      const row = rows.get(told.id) ?? null;
      expect(read.settled, name).toBe(true);
      expect(
        row && [row.verdict, row.verdictLabel, row.verdictReason, row.runs, row.id],
        name,
      ).toEqual([
        read.verdict,
        read.verdictLabel,
        read.verdictReason,
        read.runs.length,
        read.decidingRunId,
      ]);
      verdicts[name] = read.verdict;
    }
    expect(verdicts).toEqual(VERDICTS);
  });

  it('get_run_status of the real MCP server, reading this Studio, gives the list’s result', async () => {
    const w = await world();
    const stories = tellAll(w);
    const rows = await rowsOf(w);
    const studioBase = await w.app.listen({ port: 0, host: '127.0.0.1' });
    // The MCP server is another package: taken as it is, and not type-checked from here.
    const source = new URL('../../mcp/src/app.ts', import.meta.url).href;
    const { createApp } = (await import(/* @vite-ignore */ source)) as {
      createApp: (config: Record<string, unknown>) => RequestListener;
    };
    const token = 'k469-deneme-belirteci-0123456789abcdef';
    const mcp = createServer(
      createApp({
        studioBase,
        token,
        timeoutMs: 5000,
        publicBase: 'https://rapor.ornek.invalid',
        linkTtlSec: 3600,
        mediaTtlSec: 3600,
        statusWaitStepMs: 20,
      }),
    );
    await new Promise<void>((resolve) => mcp.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = mcp.address() as AddressInfo;
      const verdicts: Record<string, unknown> = {};
      for (const { name, told } of stories) {
        const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'get_run_status', arguments: { conversationId: told.id } },
          }),
        });
        const line = /^data: (.*)$/m.exec(await res.text());
        expect(line, name).not.toBeNull();
        const sent = JSON.parse(line![1]!) as { result: { content: { text: string }[] } };
        const status = JSON.parse(sent.result.content[0]!.text) as {
          final: boolean;
          verdict: string | null;
          verdictLabel: string | null;
          verdictReason: string | null;
          runId: string;
          runs: unknown[];
        };
        const row = rows.get(told.id)!;
        expect(
          [status.final, status.verdict, status.verdictLabel, status.verdictReason],
          name,
        ).toEqual([true, row.verdict, row.verdictLabel, row.verdictReason]);
        expect([status.runs.length, status.runId], name).toEqual([row.runs, row.id]);
        verdicts[name] = status.verdict;
      }
      expect(verdicts).toEqual(VERDICTS);
    } finally {
      await new Promise((resolve) => mcp.close(resolve));
    }
  });
});
