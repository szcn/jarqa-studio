/**
 * K-450: the conversation list's search, scope, status filter, totals and row summaries. All of
 * them are additive: a call with none of them answers as it always did. Who sees what stays
 * K-373 / K-374 / K-429. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  Conversation,
  ConversationListResponse,
  ConversationListStatus,
  isFixFinal,
} from '@studio/contracts';
import type {
  ConversationListItem,
  ConversationOutcome,
  FixState,
  RunDevice,
  TestPlatform,
} from '@studio/contracts';
import { searcher } from '../src/conversations/listing.ts';
import { startApp } from './helpers.ts';

const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const INGRESS = '10.42.0.17';
const ADMIN = 'sahip@example.test';
const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
/** A moment `minutes` after the start of the seeded world. */
const at = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();

type RunKind = Exclude<ConversationListStatus, 'waiting' | 'no_run'>;
/** The stored run that the verdict rules call by each name. */
const RUNS: Record<
  RunKind,
  { state: string; result: string | null; source: string | null; cases: string[] }
> = {
  // The agent closed the run and called it passed (skill mode): "Geçti" without measured checks.
  passed: { state: 'completed', result: 'passed', source: 'agent', cases: ['passed'] },
  failed: { state: 'completed', result: 'failed', source: null, cases: ['passed', 'failed'] },
  blocked: { state: 'completed', result: 'blocked', source: null, cases: ['blocked'] },
  inconclusive: {
    state: 'completed',
    result: 'inconclusive',
    source: null,
    cases: ['passed', 'inconclusive'],
  },
  technical_error: { state: 'error', result: null, source: null, cases: [] },
  cancelled: { state: 'cancelled', result: null, source: null, cases: [] },
  no_tests: { state: 'completed', result: 'inconclusive', source: null, cases: [] },
  running: { state: 'running', result: null, source: null, cases: [] },
};

/** Why, in the report's words, a seeded run reads "Başarısız" and "Geçti". */
const FAILED_ONE = '2 testten 1 tanesi başarısız oldu.';
const AGENT_SAID = '1 testte ölçülmüş doğrulama yok; sonucu ajan verdi.';

async function world(mode: 'pod' | 'local' = 'pod') {
  const { app } = await startApp({
    config:
      mode === 'pod'
        ? {
            deployment: 'pod' as const,
            identityHeader: 'x-forwarded-email',
            delegateSecret: SECRET,
            admins: [ADMIN],
            defaultRole: 'tester' as const,
          }
        : {},
  });
  const sqlite = app.studio.database.sqlite;
  const get = (url: string, email?: string) =>
    app.inject({
      method: 'GET',
      url,
      ...(email !== undefined
        ? { headers: { 'x-forwarded-email': email }, remoteAddress: INGRESS }
        : {}),
    });
  const list = async (query: string, email?: string): Promise<ConversationListResponse> => {
    const res = await get(`/api/conversations${query}`, email);
    expect(res.statusCode, res.body).toBe(200);
    return ConversationListResponse.parse(res.json());
  };
  const titles = async (query: string, email?: string): Promise<string[]> =>
    (await list(query, email)).items.map((item) => item.title);
  const userId = async (email: string): Promise<string> =>
    (await get('/api/me', email)).json().identity.user.id as string;

  const insertConversation = sqlite.prepare(
    `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at,
       archived_at, created_by)
     VALUES (?, ?, 'user', 'claude-local', ?, ?, ?, ?)`,
  );
  const insertRun = sqlite.prepare(
    `INSERT INTO test_runs (id, conversation_id, title, task, mode, state, result, verdict_source,
       environment_json, browser_json, limits_json, created_at, started_at, finished_at, jira_key,
       devices_json, agents_json)
     -- One specialist unless said: an attempt is "made again" only by the same one (K-453).
     VALUES (?, ?, ?, 'görev', ?, ?, ?, ?, '{}', '{}', '{}', ?, ?, ?, ?, ?,
       json_array(json_object('id', ?, 'name', 'Uzman', 'version', '2.1.0')))`,
  );
  const insertMessage = sqlite.prepare(
    `INSERT INTO messages (id, conversation_id, ordinal, role, status, parts_json, created_at)
     VALUES (?, ?, (SELECT count(*) FROM messages WHERE conversation_id = ?), 'user', 'completed',
       json_array(json_object('type', 'text', 'text', ?)), ?)`,
  );
  const insertAnswering = sqlite.prepare(
    `INSERT INTO messages (id, conversation_id, ordinal, role, status, parts_json, created_at)
     VALUES (?, ?, (SELECT count(*) FROM messages WHERE conversation_id = ?), 'assistant',
       'streaming', '[]', ?)`,
  );
  const insertGraph = sqlite.prepare(
    `INSERT INTO task_graphs (id, conversation_id, title, goal, status, policy_json, provider_kind,
       revision, created_at, started_at)
     VALUES (?, ?, 'Grafik', 'Test', ?, '{}', 'claude-local', 1, ?, ?)`,
  );
  const insertCutAnswer = sqlite.prepare(
    `INSERT INTO messages (id, conversation_id, ordinal, role, status, parts_json, created_at)
     VALUES (?, ?, (SELECT count(*) FROM messages WHERE conversation_id = ?), 'assistant',
       'cancelled', '[]', ?)`,
  );
  const insertAnswered = sqlite.prepare(
    `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status,
       answer_message_id, created_at)
     VALUES (?, ?, 'm', 'qa-orchestrator', '[]', 'answered', ?, ?)`,
  );
  const insertCase = sqlite.prepare(
    `INSERT INTO test_cases (id, run_id, idx, title, kind, technique, expected, state, result, platform)
     VALUES (?, ?, ?, ?, 'ui', 'positive', 'olur', 'finished', ?, ?)`,
  );
  const insertQuestion = sqlite.prepare(
    `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
     VALUES (?, ?, 'm', 'qa-orchestrator', '[]', ?, ?)`,
  );
  const insertFocus = sqlite.prepare(
    `INSERT INTO jira_conversation_focus (conversation_id, connection_id, issue_key, read_id, set_at)
     VALUES (?, 'site', ?, 'okuma', ?)`,
  );
  const seed = {
    conversation(
      owner: string | null,
      title: string,
      minutes: number,
      options: { archived?: boolean } = {},
    ): string {
      const id = randomUUID();
      const when = at(minutes);
      insertConversation.run(id, title, when, when, options.archived === true ? when : null, owner);
      return id;
    },
    /** A run of `kind`, opened `minutes` in; an ended one ends a minute later. */
    run(
      conversationId: string,
      kind: RunKind,
      minutes: number,
      options: {
        jiraKey?: string;
        devices?: RunDevice[];
        platform?: TestPlatform;
        title?: string;
        mode?: 'agent' | 'replay';
        agent?: string;
      } = {},
    ): string {
      const id = randomUUID();
      const shape = RUNS[kind];
      insertRun.run(
        id,
        conversationId,
        options.title ?? 'Koşu',
        options.mode ?? 'agent',
        shape.state,
        shape.result,
        shape.source,
        at(minutes),
        at(minutes),
        kind === 'running' ? null : at(minutes + 1),
        options.jiraKey ?? null,
        options.devices !== undefined ? JSON.stringify(options.devices) : null,
        options.agent ?? 'ui-test-expert',
      );
      shape.cases.forEach((result, index) =>
        insertCase.run(
          randomUUID(),
          id,
          index,
          // Every run tests something else: the same name would be the same test again (K-465).
          `${options.title ?? 'Koşu'}: test ${index + 1}`,
          result,
          options.platform ?? null,
        ),
      );
      return id;
    },
    /** K-458: the person asks for something `minutes` in: a new request. */
    request(conversationId: string, minutes: number, text = 'Test et'): void {
      insertMessage.run(randomUUID(), conversationId, conversationId, text, at(minutes));
    },
    /** An answer is being written since `minutes` in. */
    answering(conversationId: string, minutes: number): void {
      const id = randomUUID();
      insertAnswering.run(id, conversationId, conversationId, at(minutes));
      sqlite
        .prepare('UPDATE conversations SET active_message_id = ? WHERE id = ?')
        .run(id, conversationId);
    },
    /** A specialist was sent to work `minutes` in. */
    specialist(conversationId: string, minutes: number, status = 'running'): void {
      sqlite
        .prepare(
          `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, parent_run_id,
             conversation_id, task_type, input, provider_kind, status, started_at)
           VALUES (?, 'ui-test-expert', 'Uzman', 1, 'ust', ?, 'ui_test', '', 'claude-local', ?, ?)`,
        )
        .run(randomUUID(), conversationId, status, at(minutes));
    },
    /** A task graph started `minutes` in; it has more runs to open. */
    graph(conversationId: string, minutes: number, status = 'running'): void {
      insertGraph.run(randomUUID(), conversationId, status, at(minutes), at(minutes));
    },
    /** K-458: the person's answer to an agent's question: it carries the request on. */
    answer(conversationId: string, minutes: number): void {
      const id = randomUUID();
      insertMessage.run(id, conversationId, conversationId, 'Evet', at(minutes));
      insertAnswered.run(randomUUID(), conversationId, id, at(minutes));
    },
    /** The agent's answer to the last request ended before it was finished (stopped). */
    cutAnswer(conversationId: string, minutes: number): void {
      insertCutAnswer.run(randomUUID(), conversationId, conversationId, at(minutes));
    },
    /**
     * Studio's own request: the retest of a fix for `runId`, asked `minutes` in, and the state the
     * fix request was closed in.
     */
    retest(
      conversationId: string,
      owner: string,
      runId: string,
      minutes: number,
      state: FixState,
    ): void {
      const message = randomUUID();
      const fix = randomUUID();
      insertMessage.run(message, conversationId, conversationId, 'Yeniden test', at(minutes));
      sqlite
        .prepare(
          `INSERT INTO client_requests (client_request_id, conversation_id, user_message_id,
             assistant_message_id, created_at) VALUES (?, ?, ?, 'a', ?)`,
        )
        .run(`fix-${fix}`, conversationId, message, at(minutes));
      sqlite
        .prepare(
          `INSERT INTO fix_requests (id, state, jira_key, run_id, conversation_id, user_id,
             opened_by, created_at, updated_at, finished_at)
           VALUES (?, ?, 'DEMO-' || (SELECT count(*) + 1 FROM fix_requests), ?, ?, ?, 'person',
             ?, ?, ?)`,
        )
        .run(
          fix,
          state,
          runId,
          conversationId,
          owner,
          at(0),
          at(minutes + 2),
          isFixFinal(state) ? at(minutes + 2) : null,
        );
    },
    question(conversationId: string, status = 'open', minutes = 0): void {
      insertQuestion.run(randomUUID(), conversationId, status, at(minutes));
    },
    focus(conversationId: string, key: string): void {
      insertFocus.run(conversationId, key, at(0));
    },
  };
  return { app, sqlite, get, list, titles, userId, seed };
}
type World = Awaited<ReturnType<typeof world>>;

/** Every page of a query, read with the cursor each answer gives. */
async function pages(w: World, query: string, email?: string): Promise<ConversationListResponse[]> {
  const out: ConversationListResponse[] = [];
  let cursor: string | null = null;
  do {
    const page: ConversationListResponse = await w.list(
      `${query}${cursor !== null ? `&cursor=${cursor}` : ''}`,
      email,
    );
    out.push(page);
    cursor = page.nextCursor;
  } while (cursor !== null && out.length < 50);
  return out;
}

const PIXEL: RunDevice = { platform: 'android', name: 'Pixel 8', osVersion: '15', kind: 'phone' };
const IPHONE: RunDevice = {
  platform: 'ios',
  name: 'iPhone 16',
  osVersion: null,
  kind: 'simulator',
};

describe('K-450: a call without the new parameters answers as before', () => {
  it('no summary, no total, no counts; the same rows as the store’s own page', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const first = w.seed.conversation(ayse, 'Giriş akışı', 1);
    w.seed.conversation(ayse, 'Favori ilan', 2);
    w.seed.run(first, 'failed', 3, { jiraKey: 'DEMO-1', devices: [PIXEL] });
    w.seed.question(first);
    w.seed.focus(first, 'DEMO-1');

    const res = await w.get('/api/conversations', AYSE);
    const body = res.json() as { items: Record<string, unknown>[] };
    expect(Object.keys(body)).toEqual(['items', 'nextCursor']);
    const expected = w.app.studio.stores.conversations.listConversations({
      archived: false,
      limit: 50,
      viewer: { id: ayse, all: false },
    });
    expect(body).toEqual({ items: expected, nextCursor: null });
    for (const item of body.items)
      expect(Object.keys(item).sort()).toEqual(
        Object.keys(Conversation.shape)
          .filter((key) => key !== 'owner')
          .sort(),
      );
    // The parameters that change nothing by themselves leave the body as it is, byte for byte.
    for (const query of ['?scope=all', '?includeTotal=0', '?q=', '?q=%20%20'])
      expect((await w.get(`/api/conversations${query}`, AYSE)).body).toBe(res.body);
  });

  it('refuses a value outside the closed sets and a search that is too long', async () => {
    const w = await world('local');
    for (const query of [
      '?status=archive',
      '?scope=herkes',
      '?include=owner',
      '?includeTotal=evet',
      `?q=${'a'.repeat(201)}`,
      '?q=ilan&cursor=bozuk',
    ])
      expect((await w.get(`/api/conversations${query}`)).statusCode, query).toBe(400);
  });
});

describe('K-450: search', () => {
  it('finds by title and by Jira key (the last run’s, else the focus)', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    w.seed.conversation(ayse, 'Giriş akışı', 1);
    const focused = w.seed.conversation(ayse, 'Sepet', 2);
    const ran = w.seed.conversation(ayse, 'Ödeme', 3);
    const both = w.seed.conversation(ayse, 'Arama', 4);
    w.seed.focus(focused, 'DEMO-1');
    w.seed.run(ran, 'passed', 5, { jiraKey: 'KLM-7222' });
    // The key of an older run is not the conversation's key.
    w.seed.run(ran, 'passed', 4, { jiraKey: 'DEMO-9' });
    w.seed.focus(both, 'DEMO-2');
    w.seed.run(both, 'passed', 5, { jiraKey: 'KLM-7300' });

    expect(await w.titles('?q=giriş', AYSE)).toEqual(['Giriş akışı']);
    expect(await w.titles('?q=%20%20akış%20', AYSE)).toEqual(['Giriş akışı']);
    expect(await w.titles('?q=demo-1', AYSE)).toEqual(['Sepet']);
    expect(await w.titles('?q=klm-7222', AYSE)).toEqual(['Ödeme']);
    expect(await w.titles('?q=KLM', AYSE)).toEqual(['Arama', 'Ödeme']);
    expect(await w.titles('?q=DEMO', AYSE)).toEqual(['Sepet']);
    expect(await w.titles('?q=demo-9', AYSE)).toEqual([]);
    expect(await w.titles('?q=yok-böyle-bir-şey', AYSE)).toEqual([]);
  });

  it('folds İ/i and I/ı the Turkish way, on both sides', async () => {
    const w = await world('local');
    w.seed.conversation(null, 'ilan verme', 1);
    w.seed.conversation(null, 'İLAN GÜNCELLEME', 2);
    w.seed.conversation(null, 'ısı haritası', 3);
    w.seed.conversation(null, 'ISI ÖLÇÜMÜ', 4);
    w.seed.conversation(null, 'Sepet', 5);

    const ilan = ['İLAN GÜNCELLEME', 'ilan verme'];
    const isi = ['ISI ÖLÇÜMÜ', 'ısı haritası'];
    expect(await w.titles(`?q=${encodeURIComponent('İLAN')}`)).toEqual(ilan);
    expect(await w.titles('?q=ilan')).toEqual(ilan);
    expect(await w.titles('?q=ISI')).toEqual(isi);
    expect(await w.titles(`?q=${encodeURIComponent('ısı')}`)).toEqual(isi);
    expect(await w.titles(`?q=${encodeURIComponent('GÜNCELLEME')}`)).toEqual(['İLAN GÜNCELLEME']);
    expect(await w.titles(`?q=${encodeURIComponent('ölçümü')}`)).toEqual(['ISI ÖLÇÜMÜ']);
  });

  it('the matcher: Turkish pairs, and an ASCII I in a key is found by i', () => {
    expect(searcher('İLAN')('ilan')).toBe(true);
    expect(searcher('ilan')('İlan')).toBe(true);
    expect(searcher('ISI')('ısı')).toBe(true);
    expect(searcher('ısı')('ISI')).toBe(true);
    // A dotless ı is not a dotted i: the Turkish fold keeps them apart.
    expect(searcher('ısı')('isim')).toBe(false);
    expect(searcher('İLAN')('ılan')).toBe(false);
    expect(searcher('cihaz-12')('CIHAZ-12')).toBe(true);
    expect(searcher('x')(null)).toBe(false);
    expect(searcher('x')(undefined)).toBe(false);
  });

  it('an administrator’s search reads the owner’s shown name; a tester’s does not', async () => {
    const w = await world();
    const [ayse, bora, admin] = [await w.userId(AYSE), await w.userId(BORA), await w.userId(ADMIN)];
    const nameOf = (id: string): string =>
      (
        w.sqlite.prepare('SELECT display_name AS name FROM users WHERE id = ?').get(id) as {
          name: string;
        }
      ).name;
    w.seed.conversation(ayse, 'Sepet', 1);
    w.seed.conversation(ayse, 'Ödeme', 2);
    w.seed.conversation(bora, 'Arama', 3);
    w.seed.conversation(admin, 'Kayıt', 4);
    const ayseName = encodeURIComponent(nameOf(ayse).toLocaleUpperCase('tr'));

    expect(await w.titles(`?q=${ayseName}`, ADMIN)).toEqual(['Ödeme', 'Sepet']);
    // The administrator's own rows are found by the administrator's own name too.
    expect(await w.titles(`?q=${encodeURIComponent(nameOf(admin))}`, ADMIN)).toEqual(['Kayıt']);
    expect(await w.titles(`?q=${encodeURIComponent(nameOf(admin))}&scope=mine`, ADMIN)).toEqual([
      'Kayıt',
    ]);
    // For a tester no name is searched: not their own, not anybody else's.
    expect(await w.titles(`?q=${ayseName}`, AYSE)).toEqual([]);
    expect(await w.titles(`?q=${encodeURIComponent(nameOf(bora))}`, AYSE)).toEqual([]);
    const counted = await w.list(`?q=${encodeURIComponent(nameOf(bora))}&includeTotal=1`, AYSE);
    expect(counted.total).toBe(0);
    // The sign-in identity (the e-mail) is searched for nobody.
    expect(await w.titles('?q=example.test', ADMIN)).toEqual([]);
    // Nothing of another person reaches a tester's rows; the owner goes to the administrator only.
    const mine = await w.list('?include=summary&includeTotal=1', AYSE);
    expect(JSON.stringify(mine)).not.toContain('example.test');
    expect(mine.items.every((item) => item.owner === undefined)).toBe(true);
    const everyones = await w.list('?q=sepet', ADMIN);
    expect(everyones.items.map((item) => item.owner)).toEqual([{ id: ayse, name: nameOf(ayse) }]);
    expect(JSON.stringify(everyones)).not.toContain('example.test');
  });
});

describe('K-450: scope', () => {
  it('mine narrows an administrator; all is today’s rule for everybody and never an error', async () => {
    const w = await world();
    const [ayse, bora, admin] = [await w.userId(AYSE), await w.userId(BORA), await w.userId(ADMIN)];
    w.seed.conversation(ayse, 'Ayşe’nin', 1);
    w.seed.conversation(bora, 'Bora’nın', 2);
    w.seed.conversation(admin, 'Yöneticinin', 3);
    w.seed.conversation(null, 'Sahipsiz eski', 4);

    const everybody = ['Yöneticinin', 'Bora’nın', 'Ayşe’nin'];
    expect(await w.titles('', ADMIN)).toEqual(everybody);
    expect(await w.titles('?scope=all', ADMIN)).toEqual(everybody);
    expect(await w.titles('?scope=mine', ADMIN)).toEqual(['Yöneticinin']);
    expect((await w.list('?scope=mine&includeTotal=1', ADMIN)).total).toBe(1);
    expect((await w.list('?scope=all&includeTotal=1', ADMIN)).total).toBe(3);
    // The owner is said only on somebody else's row, as before.
    expect((await w.list('?scope=all', ADMIN)).items.map((item) => item.owner?.id)).toEqual([
      undefined,
      bora,
      ayse,
    ]);
    expect((await w.list('?scope=mine', ADMIN)).items[0]!.owner).toBeUndefined();

    for (const query of [
      '',
      '?scope=all',
      '?scope=mine',
      '?scope=all&q=n',
      '?scope=all&status=no_run',
    ])
      expect(await w.titles(query, AYSE), query).toEqual(['Ayşe’nin']);
    expect((await w.list('?scope=all&includeTotal=1', AYSE)).total).toBe(1);
    // What is nobody's is shown to nobody, whatever is asked.
    for (const who of [ADMIN, AYSE, BORA])
      expect(await w.titles('?scope=all&q=sahipsiz', who)).toEqual([]);
  });

  it('a local installation has no identity: both scopes are everything', async () => {
    const w = await world('local');
    w.seed.conversation(null, 'Bir', 1);
    w.seed.conversation(null, 'İki', 2);
    for (const query of ['', '?scope=mine', '?scope=all', '?scope=mine&includeTotal=1'])
      expect(await w.titles(query), query).toEqual(['İki', 'Bir']);
    expect((await w.list('?scope=mine&includeTotal=1')).total).toBe(2);
    expect((await w.list('?scope=mine')).items.every((item) => item.owner === undefined)).toBe(
      true,
    );
  });
});

/** One conversation per status, and the cases the rules have to tell apart. */
async function statusWorld() {
  const w = await world();
  const ayse = await w.userId(AYSE);
  const kinds = Object.keys(RUNS) as RunKind[];
  kinds.forEach((kind, index) => {
    const id = w.seed.conversation(ayse, `son koşu: ${kind}`, index + 1);
    w.seed.run(id, kind, 10);
  });
  w.seed.conversation(ayse, 'koşusuz', 20);
  // The LAST request decides (K-458): the failure of an earlier one does not make the
  // conversation failed.
  const recovered = w.seed.conversation(ayse, 'önce kaldı, sonra geçti', 21);
  w.seed.request(recovered, 9);
  w.seed.run(recovered, 'failed', 10);
  w.seed.request(recovered, 11.5);
  w.seed.run(recovered, 'passed', 12);
  const broke = w.seed.conversation(ayse, 'önce geçti, sonra kaldı', 22);
  w.seed.request(broke, 9);
  w.seed.run(broke, 'passed', 10);
  w.seed.request(broke, 11.5);
  w.seed.run(broke, 'failed', 12);
  // A question is its own axis: with no run, and with a live run.
  const asked = w.seed.conversation(ayse, 'koşusuz, soru bekliyor', 23);
  w.seed.question(asked);
  const asking = w.seed.conversation(ayse, 'koşuyor ve soru bekliyor', 24);
  w.seed.run(asking, 'running', 10);
  w.seed.question(asking);
  w.seed.question(asking);
  const answered = w.seed.conversation(ayse, 'sorusu yanıtlanmış', 25);
  w.seed.question(answered, 'answered');
  return { w, ayse };
}

const EXPECTED: Record<ConversationListStatus, string[]> = {
  waiting: ['koşuyor ve soru bekliyor', 'koşusuz, soru bekliyor'],
  running: ['koşuyor ve soru bekliyor', 'son koşu: running'],
  passed: ['önce kaldı, sonra geçti', 'son koşu: passed'],
  failed: ['önce geçti, sonra kaldı', 'son koşu: failed'],
  blocked: ['son koşu: blocked'],
  inconclusive: ['son koşu: inconclusive'],
  technical_error: ['son koşu: technical_error'],
  cancelled: ['son koşu: cancelled'],
  no_tests: ['son koşu: no_tests'],
  no_run: ['sorusu yanıtlanmış', 'koşusuz, soru bekliyor', 'koşusuz'],
};

describe('K-450: status', () => {
  it('each value lists exactly its conversations; the last request decides, a question is its own axis', async () => {
    const { w } = await statusWorld();
    for (const status of ConversationListStatus.options)
      expect(await w.titles(`?status=${status}`, AYSE), status).toEqual(EXPECTED[status]);
  });

  it('total and counts: asked for, they agree with the filtered list; unasked, they are absent', async () => {
    const { w } = await statusWorld();
    const plain = await w.list('?status=failed', AYSE);
    expect(plain.total).toBeUndefined();
    expect(plain.counts).toBeUndefined();

    const all = await w.list('?includeTotal=1&includeCounts=1', AYSE);
    const counts = Object.fromEntries(
      ConversationListStatus.options.map((status) => [status, EXPECTED[status].length]),
    );
    expect(all.total).toBe(14);
    expect(all.counts).toEqual(counts);
    // Each is asked for by itself: the counts cost the result of every conversation.
    const number = await w.list('?includeTotal=1', AYSE);
    expect([number.total, number.counts]).toEqual([14, undefined]);
    const numbers = await w.list('?includeCounts=1', AYSE);
    expect([numbers.total, numbers.counts]).toEqual([undefined, counts]);
    expect((await w.list('?status=failed&includeTotal=1', AYSE)).counts).toBeUndefined();
    // Every status but 'waiting' holds each conversation exactly once.
    const { waiting: _waiting, ...exclusive } = all.counts!;
    expect(Object.values(exclusive).reduce((sum, n) => sum + n, 0)).toBe(all.total);

    for (const status of ConversationListStatus.options) {
      const read = await pages(w, `?status=${status}&includeTotal=1&includeCounts=1&limit=1`, AYSE);
      const rows = read.flatMap((page) => page.items.map((item) => item.title));
      expect(rows, status).toEqual(EXPECTED[status]);
      // The total is of the filter, not of the page; the counts do not move with the chip.
      for (const page of read) {
        expect(page.total, status).toBe(EXPECTED[status].length);
        expect(page.counts, status).toEqual(counts);
      }
    }
    // Under a search the counts are of what the search finds.
    const searched = await w.list('?q=soru&includeTotal=1&includeCounts=1&status=running', AYSE);
    expect(searched.total).toBe(1);
    expect(searched.counts).toMatchObject({ waiting: 2, running: 1, no_run: 2, passed: 0 });
  });
});

describe('K-450: paging with derived filters', () => {
  it('three pages of a status filter: no gap, no repeat, newest first, ties included', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const expected: string[] = [];
    for (let n = 0; n < 21; n += 1) {
      // Three conversations share each moment: the cursor has to tell them apart by id.
      const id = w.seed.conversation(
        ayse,
        `Konuşma ${String(n).padStart(2, '0')}`,
        Math.floor(n / 3),
      );
      const failed = n % 3 !== 1;
      w.seed.run(id, failed ? 'failed' : 'passed', 30);
      if (failed) expected.push(id);
    }
    const order = (
      w.sqlite.prepare('SELECT id FROM conversations ORDER BY updated_at DESC, id DESC').all() as {
        id: string;
      }[]
    )
      .map((row) => row.id)
      .filter((id) => expected.includes(id));
    expect(order).toHaveLength(14);

    const read = await pages(w, '?status=failed&limit=5&includeTotal=1', AYSE);
    expect(read.map((page) => page.items.length)).toEqual([5, 5, 4]);
    expect(read.map((page) => page.nextCursor !== null)).toEqual([true, true, false]);
    expect(read.flatMap((page) => page.items.map((item) => item.id))).toEqual(order);
    expect(read.every((page) => page.total === 14)).toBe(true);

    // The same with a search on top, and with a page size that divides the result exactly.
    const searched = await pages(w, '?status=failed&q=konuşma&limit=7', AYSE);
    expect(searched.map((page) => page.items.length)).toEqual([7, 7]);
    expect(searched.flatMap((page) => page.items.map((item) => item.id))).toEqual(order);
    // A cursor of the unfiltered list is the same pair: it continues a filtered one from there.
    const first = await w.list('?limit=6', AYSE);
    const after = await w.list(`?status=failed&limit=100&cursor=${first.nextCursor}`, AYSE);
    const seen = new Set(first.items.map((item) => item.id));
    expect(after.items.map((item) => item.id)).toEqual(order.filter((id) => !seen.has(id)));
  });
});

describe('K-450: the row summary', () => {
  it('comes only when asked; Jira key, platforms, result and open question', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const bare = w.seed.conversation(ayse, 'koşusuz', 1);
    const mobile = w.seed.conversation(ayse, 'mobil', 2);
    const web = w.seed.conversation(ayse, 'web', 3);
    const unknown = w.seed.conversation(ayse, 'yüzeyi bilinmeyen', 4);
    // Two runs on two devices, and a test that says it ran in the mobile browser.
    const failedMobile = w.seed.run(mobile, 'failed', 10, { devices: [PIXEL], jiraKey: 'DEMO-7' });
    w.seed.run(mobile, 'passed', 12, {
      devices: [IPHONE, PIXEL],
      platform: 'mobile_web',
      jiraKey: 'KLM-7222',
    });
    w.seed.focus(mobile, 'DEMO-1');
    w.seed.question(mobile);
    // No device: the platform is the one recorded on the tests, never a guess.
    w.seed.run(web, 'passed', 8, { platform: 'api' });
    w.seed.run(web, 'failed', 10, { platform: 'web', jiraKey: 'DEMO-2' });
    const lastWeb = w.seed.run(web, 'running', 14);
    w.seed.run(unknown, 'cancelled', 10, { jiraKey: 'DEMO-3' });

    expect((await w.list('', AYSE)).items.every((item) => item.summary === undefined)).toBe(true);
    expect(
      (await w.list('?q=mobil&includeTotal=1', AYSE)).items.every(
        (item) => item.summary === undefined,
      ),
    ).toBe(true);

    const rows = new Map(
      (await w.list('?include=summary', AYSE)).items.map((item) => [item.id, item.summary!]),
    );
    expect(rows.get(bare)).toEqual({
      jiraKey: null,
      platforms: [],
      result: null,
      openQuestion: false,
    });
    // The last run's key comes before the focus (K-459); platforms in the contract's order, once each.
    // K-458: both runs are of one request, so the one that failed decides; the moment is the
    // latest of the two.
    expect(rows.get(mobile)).toEqual({
      jiraKey: 'KLM-7222',
      platforms: ['mobile_web', 'ios', 'android'],
      result: {
        id: failedMobile,
        state: 'completed',
        verdict: 'failed',
        verdictLabel: 'Başarısız',
        verdictReason: FAILED_ONE,
        at: at(13),
        runs: 2,
      },
      openQuestion: true,
    });
    // No focus: the LAST run's key, and that run has none.
    expect(rows.get(web)).toMatchObject({
      jiraKey: null,
      platforms: ['web', 'api'],
      result: { id: lastWeb, state: 'running', verdict: 'in_progress', at: at(14), runs: 3 },
      openQuestion: false,
    });
    expect(rows.get(unknown)).toMatchObject({
      jiraKey: 'DEMO-3',
      platforms: [],
      result: { state: 'cancelled', verdict: 'cancelled', at: at(11), runs: 1 },
    });
    // The same summary on the filtered path.
    const filtered = await w.list('?include=summary&status=failed&q=klm-7222', AYSE);
    expect(filtered.items.map((item) => item.summary)).toEqual([rows.get(mobile)]);
  });

  it('a single run’s verdict and name are the run list’s own, for every kind of run', async () => {
    const { w } = await statusWorld();
    const items = (await w.list('?include=summary&limit=100', AYSE)).items;
    const withRun = items.filter((item) => item.summary!.result !== null);
    expect(withRun).toHaveLength(11);
    const labels = new Set<string>();
    for (const item of withRun) {
      const runs = (await w.get(`/api/test-runs?conversationId=${item.id}`, AYSE)).json().items as {
        id: string;
        state: string;
        verdict: string;
        verdictLabel: string;
        verdictReason: string | null;
        finishedAt: string | null;
        startedAt: string | null;
        createdAt: string;
      }[];
      // The run list is newest first: its first row is the only run of the last request.
      const newest = runs[0]!;
      expect(item.summary!.result, item.title).toEqual({
        id: newest.id,
        state: newest.state,
        verdict: newest.verdict,
        verdictLabel: newest.verdictLabel,
        verdictReason: newest.verdictReason,
        at: newest.finishedAt ?? newest.startedAt ?? newest.createdAt,
        runs: 1,
      });
      labels.add(newest.verdictLabel);
    }
    // Eight kinds of run, eight names.
    expect(labels.size).toBe(8);
  });
});

describe('K-450: the archive with the new filters', () => {
  it('archived conversations are searched, filtered and counted apart', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const live = w.seed.conversation(ayse, 'İlan açık', 1);
    const kept = w.seed.conversation(ayse, 'İlan arşivde', 2, { archived: true });
    const other = w.seed.conversation(ayse, 'Sepet arşivde', 3, { archived: true });
    w.seed.run(live, 'failed', 10);
    w.seed.run(kept, 'failed', 10);
    w.seed.run(other, 'passed', 10);
    w.seed.question(kept);

    expect(await w.titles('?q=ilan', AYSE)).toEqual(['İlan açık']);
    expect(await w.titles('?q=ilan&archived=true', AYSE)).toEqual(['İlan arşivde']);
    expect(await w.titles('?status=failed&archived=true', AYSE)).toEqual(['İlan arşivde']);
    expect(await w.titles('?status=waiting', AYSE)).toEqual([]);
    const archive = await w.list(
      '?archived=true&includeTotal=1&includeCounts=1&include=summary',
      AYSE,
    );
    expect(archive.total).toBe(2);
    expect(archive.counts).toMatchObject({ failed: 1, passed: 1, waiting: 1, no_run: 0 });
    expect(archive.items.map((item) => item.summary!.openQuestion)).toEqual([false, true]);
    expect((await w.list('?includeCounts=1', AYSE)).counts).toMatchObject({ failed: 1, passed: 0 });
  });
});

describe('K-458: a row says what the last request came to, as the outcome does', () => {
  const resultOf = async (w: World, id: string) => {
    const page = await w.list('?include=summary&limit=100', AYSE);
    return page.items.find((item) => item.id === id)!.summary!.result;
  };
  const SIDEBAR = '?includeTotal=1&includeCounts=1&limit=3&scope=mine&include=summary';

  it('an answer cut short: what passed until then reads "Belirsiz" in the list, as in the outcome', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const id = w.seed.conversation(ayse, 'yanıt yarıda kesildi', 1);
    w.seed.request(id, 5);
    const run = w.seed.run(id, 'passed', 10, { title: 'Arayüz' });
    w.seed.cutAnswer(id, 12);

    const result = await resultOf(w, id);
    expect(result).toMatchObject({ id: run, verdict: 'inconclusive', verdictLabel: 'Belirsiz' });
    const outcome = (await w.get(`/api/conversations/${id}/outcome`, AYSE)).json() as {
      settled: boolean;
      verdict: string | null;
      verdictLabel: string | null;
      decidingRunId: string | null;
    };
    expect(outcome).toMatchObject({
      settled: true,
      verdict: result!.verdict,
      verdictLabel: result!.verdictLabel,
      decidingRunId: result!.id,
    });
    // It is not among the passed ones, and it is counted where it is shown.
    const passed = await w.list('?status=passed&includeTotal=1&include=summary', AYSE);
    expect(passed.items.map((item) => item.id)).not.toContain(id);
    const unsure = await w.list('?status=inconclusive&includeTotal=1&include=summary', AYSE);
    expect(unsure.items.map((item) => item.id)).toEqual([id]);
  });

  it('the retest of a fix that closed "unverified" is not "Geçti" in the list, as in the outcome', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const verdicts = async (id: string) => {
      const result = await resultOf(w, id);
      const outcome = (await w.get(`/api/conversations/${id}/outcome`, AYSE)).json() as {
        settled: boolean;
        verdict: string | null;
        verdictLabel: string | null;
      };
      expect(outcome.settled, id).toBe(true);
      expect([result?.verdict, result?.verdictLabel], id).toEqual([
        outcome.verdict,
        outcome.verdictLabel,
      ]);
      return result?.verdict;
    };
    // The same story twice: what failed, the fix, a retest whose runs all passed.
    const story = (title: string, closedAs: 'passed' | 'unverified'): string => {
      const id = w.seed.conversation(ayse, title, 1);
      w.seed.request(id, 5);
      const failed = w.seed.run(id, 'failed', 10);
      w.seed.retest(id, ayse, failed, 30, closedAs);
      w.seed.run(id, 'passed', 31);
      return id;
    };
    expect(await verdicts(story('düzeltme doğrulandı', 'passed'))).toBe('passed');
    expect(await verdicts(story('düzeltme doğrulanamadı', 'unverified'))).toBe('inconclusive');
  });

  it('one request, one run failed and one passed: failed, counted once, two runs', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const id = w.seed.conversation(ayse, 'arayüz kaldı, API geçti', 1);
    w.seed.request(id, 5);
    const screens = w.seed.run(id, 'failed', 10, { title: 'Arayüz' });
    w.seed.run(id, 'passed', 12, { title: 'API' });

    // The filter, the chip counts, the table's rows and the sidebar's three: one answer.
    expect(await w.titles('?status=failed', AYSE)).toEqual(['arayüz kaldı, API geçti']);
    expect(await w.titles('?status=passed', AYSE)).toEqual([]);
    const counted = await w.list('?includeCounts=1&include=summary', AYSE);
    expect(counted.counts).toMatchObject({ failed: 1, passed: 0, running: 0, no_run: 0 });
    const expected = {
      id: screens,
      state: 'completed',
      verdict: 'failed',
      verdictLabel: 'Başarısız',
      verdictReason: FAILED_ONE,
      at: at(13),
      runs: 2,
    };
    expect(counted.items[0]!.summary!.result).toEqual(expected);
    const sidebar = await w.list(SIDEBAR, AYSE);
    expect(sidebar.items[0]!.summary!.result).toEqual(expected);
    expect(sidebar.counts).toEqual(counted.counts);
    const filtered = await w.list('?status=failed&include=summary&includeTotal=1', AYSE);
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]!.summary!.result).toEqual(expected);
  });

  it('one passed and one still going: running', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const id = w.seed.conversation(ayse, 'biri sürüyor', 1);
    w.seed.request(id, 5);
    w.seed.run(id, 'running', 10, { title: 'Arayüz' });
    w.seed.run(id, 'passed', 12, { title: 'API' });

    expect(await w.titles('?status=running', AYSE)).toEqual(['biri sürüyor']);
    expect(await w.titles('?status=passed', AYSE)).toEqual([]);
    const counted = await w.list(SIDEBAR, AYSE);
    expect(counted.counts).toMatchObject({ running: 1, passed: 0 });
    expect(counted.items[0]!.summary!.result).toMatchObject({
      state: 'running',
      verdict: 'in_progress',
      verdictLabel: 'Koşu sürüyor',
      at: at(13),
      runs: 2,
    });
  });

  it('a failed run of an earlier request is not counted once the last one opened its own', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const id = w.seed.conversation(ayse, 'düzeltildi', 1);
    w.seed.request(id, 5);
    w.seed.run(id, 'failed', 10);
    w.seed.request(id, 20);
    const again = w.seed.run(id, 'passed', 22);

    expect(await resultOf(w, id)).toMatchObject({ id: again, verdict: 'passed', runs: 1 });
    expect((await w.list('?includeCounts=1', AYSE)).counts).toMatchObject({ passed: 1, failed: 0 });
  });

  it('an attempt without a test that was repeated under its name, and a replay, are not counted', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const id = w.seed.conversation(ayse, 'ortam ilk seferde yanıt vermedi', 1);
    w.seed.request(id, 5);
    w.seed.run(id, 'technical_error', 10, { title: 'Yorum uçları' });
    const second = w.seed.run(id, 'passed', 12, { title: 'Yorum uçları (test.example.com)' });
    // Somebody pressed "yeniden yürüt" afterwards, and that one failed: theirs, not the request's.
    w.seed.run(id, 'failed', 14, { title: 'Yorum uçları', mode: 'replay' });

    expect(await resultOf(w, id)).toEqual({
      id: second,
      state: 'completed',
      verdict: 'passed',
      verdictLabel: 'Geçti',
      verdictReason: AGENT_SAID,
      at: at(13),
      runs: 1,
    });
    expect(await w.titles('?status=passed', AYSE)).toEqual(['ortam ilk seferde yanıt vermedi']);
    // Under another name the broken attempt stays: what it was to test was never tested.
    const other = w.seed.conversation(ayse, 'API hiç sınanmadı', 2);
    w.seed.request(other, 5);
    w.seed.run(other, 'technical_error', 10, { title: 'Yorum uçları (API)' });
    w.seed.run(other, 'passed', 12, { title: 'Yorum uçları (arayüz)' });
    expect(await resultOf(w, other)).toMatchObject({ verdict: 'technical_error', runs: 2 });
  });

  it('a question of the person that opens no run leaves the result as it was', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const id = w.seed.conversation(ayse, 'neden kaldı?', 1);
    w.seed.request(id, 5);
    const screens = w.seed.run(id, 'failed', 10, { title: 'Arayüz' });
    w.seed.run(id, 'passed', 12, { title: 'API' });
    const before = await resultOf(w, id);
    expect(before).toMatchObject({ id: screens, verdict: 'failed', runs: 2 });
    w.seed.request(id, 30);
    w.seed.request(id, 31);

    expect(await resultOf(w, id)).toEqual(before);
    expect(await w.titles('?status=failed', AYSE)).toEqual(['neden kaldı?']);
    expect((await w.list('?includeCounts=1', AYSE)).counts).toMatchObject({ failed: 1, no_run: 0 });
  });

  it('a request with a run of its own is "running" until there is no more to come', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const begun = (title: string): string => {
      const id = w.seed.conversation(ayse, title, 1);
      w.seed.request(id, 5);
      w.seed.run(id, 'passed', 10, { title: 'Arayüz' });
      return id;
    };
    const going: Record<string, (id: string) => void> = {
      'yanıt yazılıyor': (id) => w.seed.answering(id, 6),
      'grafik sürüyor': (id) => w.seed.graph(id, 7),
      'uzman çalışıyor': (id) => w.seed.specialist(id, 7),
    };
    const ids = new Map(Object.keys(going).map((title) => [title, begun(title)]));
    for (const [title, id] of ids) going[title]!(id);
    for (const [title, id] of ids)
      expect(await resultOf(w, id), title).toMatchObject({
        verdict: 'in_progress',
        verdictLabel: 'Koşu sürüyor',
        verdictReason: null,
        runs: 1,
      });
    expect(await w.titles('?status=passed', AYSE)).toEqual([]);
    expect((await w.titles('?status=running', AYSE)).sort()).toEqual([...ids.keys()].sort());
    expect((await w.list(SIDEBAR, AYSE)).counts).toMatchObject({ running: 3, passed: 0 });

    // What is over by now holds nothing back, and a question that waits is its own axis: the row
    // says "Yanıtını bekliyor", and a failure stays where somebody who looks for it finds it.
    const over = begun('bitti, soru bekliyor');
    w.seed.graph(over, 7, 'completed');
    w.seed.specialist(over, 7, 'completed');
    w.seed.question(over, 'open', 12);
    expect(await resultOf(w, over)).toMatchObject({ verdict: 'passed' });
  });

  it('talk about a result leaves it in force, unless what is at work began for that request', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const asked = (title: string): string => {
      const id = w.seed.conversation(ayse, title, 1);
      w.seed.request(id, 5);
      w.seed.run(id, 'failed', 10, { title: 'Arayüz' });
      w.seed.request(id, 30, 'Neden kaldı?');
      w.seed.answering(id, 30);
      return id;
    };
    const talk = asked('neden kaldı?');
    expect(await resultOf(w, talk)).toMatchObject({ verdict: 'failed', runs: 1 });
    // The graph of the first request goes on behind the talk: it will open more runs.
    const behind = asked('grafik arkada sürüyor');
    w.seed.graph(behind, 7);
    expect(await resultOf(w, behind)).toMatchObject({ verdict: 'in_progress', runs: 1 });
  });

  it('a fix that is tested again is "running" until the fix is closed', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const story = (title: string, state: FixState, again: boolean): string => {
      const id = w.seed.conversation(ayse, title, 1);
      w.seed.request(id, 5);
      const failed = w.seed.run(id, 'failed', 10);
      w.seed.retest(id, ayse, failed, 30, state);
      if (again) w.seed.run(id, 'passed', 31);
      return id;
    };
    // Until the retest opens its run, what had failed is still the last result.
    expect(await resultOf(w, story('başlamadı', 'retesting', false))).toMatchObject({
      verdict: 'failed',
    });
    const open = story('kapanmadı', 'retesting', true);
    expect(await resultOf(w, open)).toMatchObject({ verdict: 'in_progress' });
    // What the person asks for meanwhile has a result of its own, as in the outcome (K-465).
    w.seed.request(open, 40);
    w.seed.run(open, 'passed', 41);
    expect(await resultOf(w, open)).toMatchObject({ verdict: 'passed' });
    expect(await resultOf(w, story('kapandı', 'passed', true))).toMatchObject({
      verdict: 'passed',
    });
  });

  it('a row says why as well: who gave the result when nothing was measured (K-388)', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const id = w.seed.conversation(ayse, 'ajan geçti dedi', 1);
    w.seed.request(id, 5);
    w.seed.run(id, 'passed', 10);
    expect(await resultOf(w, id)).toMatchObject({
      verdict: 'passed',
      verdictReason: AGENT_SAID,
    });
  });

  it('the list and GET /api/conversations/:id/outcome give the same verdict', async () => {
    const w = await world();
    const ayse = await w.userId(AYSE);
    const shapes: Record<string, (id: string) => void> = {
      'no run': () => undefined,
      'a request without a run': (id) => w.seed.request(id, 5),
      'runs without any message': (id) => {
        w.seed.run(id, 'passed', 10);
        w.seed.run(id, 'blocked', 12);
      },
      'failed then passed, one request': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'failed', 10, { title: 'Arayüz' });
        w.seed.run(id, 'passed', 12, { title: 'API' });
      },
      'passed then failed, one request': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'passed', 10, { title: 'Arayüz' });
        w.seed.run(id, 'failed', 12, { title: 'API' });
      },
      'two requests, the first failed': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'failed', 10);
        w.seed.request(id, 20);
        w.seed.run(id, 'passed', 22);
      },
      'an answer carries the request on': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'failed', 10, { title: 'Arayüz' });
        w.seed.answer(id, 20);
        w.seed.run(id, 'passed', 22, { title: 'API' });
      },
      'a question after the result': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'inconclusive', 10);
        w.seed.request(id, 30);
      },
      'a run that ended after the new message': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'failed', 10);
        w.seed.request(id, 10.5);
        w.seed.run(id, 'passed', 12);
      },
      'broken and repeated, then replayed': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'technical_error', 10, { title: 'Yorum uçları' });
        w.seed.run(id, 'passed', 12, { title: 'Yorum uçları' });
        w.seed.run(id, 'failed', 14, { title: 'Yorum uçları', mode: 'replay' });
      },
      'a half that never tested anything': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'no_tests', 10, { title: 'Mobil' });
        w.seed.run(id, 'passed', 12, { title: 'Web' });
      },
      'cancelled next to passed': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'passed', 10, { title: 'Arayüz' });
        w.seed.run(id, 'cancelled', 12, { title: 'API' });
      },
      'only a replay': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'failed', 10, { mode: 'replay' });
      },
      'one still going': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'failed', 10, { title: 'Arayüz' });
        w.seed.run(id, 'running', 12, { title: 'API' });
      },
      'passed, and the answer is still written': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'passed', 10);
        w.seed.answering(id, 6);
      },
      'passed in a retest that is not closed': (id) => {
        w.seed.request(id, 5);
        w.seed.retest(id, ayse, w.seed.run(id, 'failed', 10), 30, 'retesting');
        w.seed.run(id, 'passed', 31);
      },
      'cut, and the run beside the broken one passed': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'technical_error', 10, { title: 'Giriş' });
        w.seed.run(id, 'passed', 12, { title: 'Sepet' });
        w.seed.cutAnswer(id, 14);
        w.seed.request(id, 20, 'Devam et');
        w.seed.run(id, 'passed', 22, { title: 'API', agent: 'api-test-expert' });
      },
      'stopped after a failure, then something else passed': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'failed', 10, { title: 'Arayüz' });
        w.seed.cutAnswer(id, 14);
        w.seed.request(id, 20, 'Şimdi API’yi test et');
        w.seed.run(id, 'passed', 22, { title: 'API' });
      },
      'passed, then one that broke off before a run': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'passed', 10);
        w.seed.request(id, 20);
        w.seed.cutAnswer(id, 21);
      },
      'passed, and a question waits': (id) => {
        w.seed.request(id, 5);
        w.seed.run(id, 'passed', 10);
        w.seed.question(id, 'open', 12);
      },
    };
    const ids = Object.entries(shapes).map(([title, make], index) => {
      const id = w.seed.conversation(ayse, title, index + 1);
      make(id);
      return id;
    });
    const rows = new Map(
      (await w.list('?include=summary&includeTotal=1&limit=100', AYSE)).items.map((item) => [
        item.id,
        item,
      ]),
    );
    // Where the two differ on purpose. The column is "Son test", and the last thing tested had
    // passed: the outcome is asked for the last request, which has come to nothing, or may still
    // go on once the person answers (the row says that one waits).
    const differences: Record<string, Partial<ConversationOutcome>> = {
      'passed, then one that broke off before a run': { settled: true, runs: [] },
      'passed, and a question waits': { settled: false },
    };
    const verdicts: Record<string, string | null> = {};
    for (const id of ids) {
      const { title, summary } = rows.get(id)!;
      const res = await w.get(`/api/conversations/${id}/outcome`, AYSE);
      expect(res.statusCode, res.body).toBe(200);
      // Read as it is sent: the seeded runs carry no environment, which the full schema wants.
      const outcome = res.json() as Pick<
        ConversationOutcome,
        'settled' | 'verdict' | 'verdictLabel' | 'decidingRunId'
      > & { runs: { verdict: string }[] };
      const result = summary!.result;
      verdicts[title] = result?.verdict ?? null;
      const apart = differences[title];
      if (apart !== undefined) {
        expect(result, title).toMatchObject({ verdict: 'passed', runs: 1 });
        expect(outcome, title).toMatchObject({ verdict: null, ...apart });
        continue;
      }
      expect(result?.runs ?? 0, title).toBe(outcome.runs.length);
      if (result?.verdict === 'in_progress') {
        // The outcome does not name a verdict while there is more to come.
        expect(outcome, title).toMatchObject({ settled: false, verdict: null });
        if (title === 'one still going')
          expect(outcome.runs.map((run) => run.verdict)).toContain('in_progress');
        continue;
      }
      expect(outcome.settled, title).toBe(true);
      expect(result?.verdict ?? null, title).toBe(outcome.verdict);
      expect(result?.verdictLabel ?? null, title).toBe(outcome.verdictLabel);
      expect(result?.id ?? null, title).toBe(outcome.decidingRunId);
      // And the filter finds the row under the very same word.
      const status = outcome.verdict ?? 'no_run';
      expect(await w.titles(`?status=${status}&limit=100`, AYSE), title).toContain(title);
    }
    // The shapes are what they were made to be, so that "the same" is not "both wrong".
    expect(verdicts).toEqual({
      'no run': null,
      'a request without a run': null,
      'runs without any message': 'blocked',
      'failed then passed, one request': 'failed',
      'passed then failed, one request': 'failed',
      'two requests, the first failed': 'passed',
      'an answer carries the request on': 'failed',
      'a question after the result': 'inconclusive',
      'a run that ended after the new message': 'failed',
      'broken and repeated, then replayed': 'passed',
      'a half that never tested anything': 'inconclusive',
      'cancelled next to passed': 'cancelled',
      'only a replay': null,
      'one still going': 'in_progress',
      'passed, and the answer is still written': 'in_progress',
      'passed in a retest that is not closed': 'in_progress',
      'cut, and the run beside the broken one passed': 'technical_error',
      'stopped after a failure, then something else passed': 'inconclusive',
      'passed, then one that broke off before a run': 'passed',
      'passed, and a question waits': 'passed',
    });
  });
});

describe('K-450: 2 000 conversations', () => {
  it('one list call with search, status, totals and summaries stays quick', async () => {
    const w = await world();
    const [ayse, bora] = [await w.userId(AYSE), await w.userId(BORA)];
    const kinds = Object.keys(RUNS) as RunKind[];
    const TOTAL = 2000;
    w.sqlite.transaction(() => {
      for (let n = 0; n < TOTAL; n += 1) {
        const id = w.seed.conversation(n % 2 === 0 ? ayse : bora, `İlan konuşması ${n}`, n);
        // The costly case for the verdict (every test passed: the checks are read) is the usual.
        const kind = n % 4 === 0 ? kinds[(n / 4) % kinds.length]! : 'passed';
        // K-458: two requests, each with its run; the second is the one that counts.
        if (n % 10 !== 9) {
          w.seed.request(id, 0);
          w.seed.run(id, 'failed', 0, { devices: [PIXEL] });
          // One in five asked once and got both runs: both are judged, the failed one decides.
          if (n % 5 !== 1) w.seed.request(id, 1.5);
          w.seed.run(id, kind, 2, { jiraKey: `KLM-${n}`, platform: 'web' });
        }
        if (n % 3 === 0) w.seed.focus(id, `DEMO-${n}`);
        if (n % 10 === 0) w.seed.question(id);
      }
    })();

    const timed = async (query: string, email: string) => {
      const samples: number[] = [];
      let last: ConversationListResponse | null = null;
      for (let round = 0; round < 5; round += 1) {
        const started = performance.now();
        last = await w.list(query, email);
        samples.push(performance.now() - started);
      }
      samples.sort((a, b) => a - b);
      return { ms: samples[2]!, page: last! };
    };
    const full = '?q=ilan&status=passed&includeTotal=1&includeCounts=1&include=summary&limit=50';
    const admin = await timed(full, ADMIN);
    const tester = await timed(full, AYSE);
    const counted = await timed('?includeTotal=1&limit=3&scope=mine&include=summary', AYSE);
    const chips = await timed('?includeCounts=1&limit=1', ADMIN);
    const old = await timed('?limit=50', ADMIN);
    console.warn(
      `K-450 timing (median of 5, ${TOTAL} conversations): administrator, everything on: ${admin.ms.toFixed(1)} ms; ` +
        `tester (1000 own), everything on: ${tester.ms.toFixed(1)} ms; ` +
        `the chips’ counts, administrator: ${chips.ms.toFixed(1)} ms; ` +
        `sidebar call (own last 3 + total): ${counted.ms.toFixed(1)} ms; old call (SQL page): ${old.ms.toFixed(1)} ms`,
    );

    expect(admin.page.items).toHaveLength(50);
    expect(admin.page.total).toBe(admin.page.counts!.passed);
    expect(admin.page.total).toBeGreaterThan(1000);
    expect(tester.page.total).toBe(tester.page.counts!.passed);
    expect(counted.page.items).toHaveLength(3);
    expect(counted.page.total).toBe(1000);
    const everyRow: ConversationListItem[] = admin.page.items;
    expect(everyRow.every((item) => item.summary!.result!.verdict === 'passed')).toBe(true);
    // Generous: a loaded machine must not fail the suite; the measured number is far below.
    expect(admin.ms).toBeLessThan(3000);
  }, 60_000);
});
