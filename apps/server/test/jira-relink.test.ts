import { randomUUID } from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ConversationJiraContext,
  JiraConnection,
  JiraIssueRead,
  JiraRunLink,
} from '@studio/contracts';
import { relinkOrphanedRows, siteOfBaseUrl, siteOfIssueUrl } from '../src/jira/relink.ts';
import type { ConnectionRow } from '../src/jira/store.ts';
import type { Logger } from '../src/logger.ts';
import { uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { captureLogger, tempDir } from './helpers.ts';
import {
  FAST_CLIENT,
  MOCK_EMAIL,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  startJiraMock,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/**
 * #227: a Jira site that is deleted and added again gets its old conversations back
 * (`src/jira/relink.ts`). The mock Jira listens on an ephemeral port.
 */
let mock: JiraMock;
beforeAll(async () => {
  mock = await startJiraMock({ port: 0 });
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

const TABLES = [
  'jira_issue_reads',
  'jira_conversation_focus',
  'jira_run_links',
  'jira_proposals',
  'jira_question_answers',
] as const;
const UNTOUCHED = ['jira_defect_drafts', 'jira_write_approvals'] as const;

const post = (w: World, url: string, payload?: object) =>
  w.app.inject({ method: 'POST', url, payload: payload ?? {} });
const get = (w: World, url: string) => w.app.inject({ method: 'GET', url });
const db = (w: World): BetterSqlite3.Database => w.app.studio.database.sqlite;

async function app(
  options: {
    dataDir?: string;
    secrets?: MemoryJiraSecrets;
    logger?: Logger;
    /** A restart on the same data directory: the environment is already registered. */
    restart?: boolean;
  } = {},
): Promise<World> {
  return world({
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.restart ? { environment: false } : {}),
    jira: {
      secrets: options.secrets ?? new MemoryJiraSecrets(),
      testMode: true,
      client: FAST_CLIENT,
      writeTimeoutMs: 600,
    },
  });
}

async function connect(w: World): Promise<JiraConnection> {
  const res = await post(w, '/api/jira/connections', {
    baseUrl: mock.url,
    deployment: 'cloud',
    authMethod: 'api_token',
    accountLabel: 'Mock Cloud',
    email: MOCK_EMAIL,
    token: MOCK_TOKEN,
  });
  expect(res.statusCode, res.body).toBe(201);
  return JiraConnection.parse(res.json());
}

function conversation(w: World): string {
  const id = randomUUID();
  w.app.studio.stores.conversations.insertConversation({
    id,
    title: 'Jira',
    providerKind: 'claude-local',
    model: null,
    now: new Date().toISOString(),
  });
  return id;
}

/** connection_id of every row, per table. */
function ids(w: World, tables: readonly string[] = TABLES): Record<string, string[]> {
  return Object.fromEntries(
    tables.map((table) => [
      table,
      (
        db(w).prepare(`SELECT connection_id AS c FROM ${table} ORDER BY rowid`).all() as {
          c: string;
        }[]
      ).map((row) => row.c),
    ]),
  );
}

/** Every row of the given tables, as stored. */
function dump(w: World, tables: readonly string[]): string {
  return JSON.stringify(
    tables.map((table) => db(w).prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
  );
}

function proposalAndAnswer(
  w: World,
  conversationId: string,
  connectionId: string,
  issueKey: string,
): void {
  const now = new Date().toISOString();
  db(w)
    .prepare(
      `INSERT INTO jira_proposals (conversation_id, id, connection_id, issue_key, kind, item_json, created_at)
       VALUES (?, ?, ?, ?, 'assumption', ?, ?)`,
    )
    .run(
      conversationId,
      randomUUID(),
      connectionId,
      issueKey,
      JSON.stringify({
        id: 'AC-0123456789',
        issueKey,
        kind: 'assumption',
        sourceField: 'agent',
        sourceLabel: 'Ajan',
        text: 'Varsayım',
        order: 0,
        rationale: 'gerekçe',
      }),
      now,
    );
  db(w)
    .prepare(
      `INSERT INTO jira_question_answers (conversation_id, connection_id, issue_key, question_id,
         answer, client_request_id, user_message_id, answered_at)
       VALUES (?, ?, ?, 'Q-0123456789', 'yanıt', ?, ?, ?)`,
    )
    .run(conversationId, connectionId, issueKey, randomUUID(), randomUUID(), now);
}

/**
 * A conversation with every kind of row on the mock site: a focus read, a proposal, a question
 * answer, a linked run, and a defect draft with a write approval (those two must never move).
 */
async function conversationWithEverything(
  w: World,
  connection: JiraConnection,
): Promise<{ conversationId: string; runId: string; readId: string }> {
  const conversationId = conversation(w);
  const res = await post(w, '/api/jira/issues/read', { ref: 'DEMO-1', conversationId });
  expect(res.statusCode, res.body).toBe(201);
  const read = JiraIssueRead.parse(res.json());
  proposalAndAnswer(w, conversationId, connection.id, 'DEMO-1');
  const caller = w.caller({ conversationId });
  const runId = await w.startRun({ conversationId });
  await uiCase(w, runId, caller);
  await w.tools.finish(runId, { summary: 'bitti' }, caller);
  const now = new Date().toISOString();
  const draftId = randomUUID();
  db(w)
    .prepare(
      `INSERT INTO jira_defect_drafts (id, run_id, case_id, connection_id, issue_key, status,
         content_hash, draft_json, created_at, updated_at)
       VALUES (?, ?, 'case-1', ?, 'DEMO-1', 'draft', 'h', '{}', ?, ?)`,
    )
    .run(draftId, runId, connection.id, now, now);
  db(w)
    .prepare(
      `INSERT INTO jira_write_approvals (id, draft_id, connection_id, site_origin, operation, issue_key,
         content_hash, idempotency_key, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'comment', 'DEMO-1', 'h', ?, 'consumed', ?, ?)`,
    )
    .run(randomUUID(), draftId, connection.id, mock.url, randomUUID(), now, now);
  expect(ids(w)).toEqual(Object.fromEntries(TABLES.map((table) => [table, [connection.id]])));
  return { conversationId, runId, readId: read.id };
}

describe('#227: silinip yeniden eklenen Jira sitesi eski konuşmalarını geri alır', () => {
  it('aynı site yeniden eklenince panel yeniden 200 döner; beş tablo yeni kimliğe geçer; taslak ve onay yerinde kalır', async () => {
    const { logger, lines } = await captureLogger('info');
    const w = await app({ logger });
    const old = await connect(w);
    const { conversationId, runId, readId } = await conversationWithEverything(w, old);
    const panel = `/api/conversations/${conversationId}/jira`;
    expect((await get(w, panel)).statusCode).toBe(200);

    expect(
      (await w.app.inject({ method: 'DELETE', url: `/api/jira/connections/${old.id}` })).statusCode,
    ).toBe(204);
    const broken = await get(w, panel);
    expect(broken.statusCode).toBe(404);
    expect(broken.body).toContain('Jira bağlantısı bulunamadı');
    const untouched = dump(w, UNTOUCHED);

    const fresh = await connect(w);
    expect(fresh.id).not.toBe(old.id);
    const healed = await get(w, panel);
    expect(healed.statusCode, healed.body).toBe(200);
    const context = ConversationJiraContext.parse(healed.json());
    expect(context.focus).toMatchObject({ connectionId: fresh.id, issueKey: 'DEMO-1', readId });
    expect(context.read).toMatchObject({ id: readId, connectionId: fresh.id });
    expect(context.read!.issue.connectionId).toBe(fresh.id);
    expect(context.answers).toHaveLength(1);
    expect(context.reads.map((r) => r.connectionId)).toEqual([fresh.id]);
    expect(ids(w)).toEqual(Object.fromEntries(TABLES.map((table) => [table, [fresh.id]])));
    const link = await get(w, `/api/test-runs/${runId}/jira`);
    expect(link.statusCode, link.body).toBe(200);
    expect(JiraRunLink.parse(link.json())).toMatchObject({
      connectionId: fresh.id,
      issueKey: 'DEMO-1',
    });
    const snapshot = db(w).prepare('SELECT snapshot_json AS j FROM jira_run_links').get() as {
      j: string;
    };
    expect(JSON.parse(snapshot.j)).toMatchObject({
      connectionId: fresh.id,
      issue: { connectionId: fresh.id },
    });

    // Write approvals and defect drafts keep whatever they had.
    expect(dump(w, UNTOUCHED)).toBe(untouched);
    expect(ids(w, UNTOUCHED)).toEqual({
      jira_defect_drafts: [old.id],
      jira_write_approvals: [old.id],
    });

    // The log: counts per table and ids; no credential, no issue text, no address.
    const logged = lines.filter((line) => String(line.msg).includes('#227'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      trigger: 'connection_added',
      connectionId: fresh.id,
      deletedConnectionId: old.id,
      reads: 1,
      focus: 1,
      runLinks: 1,
      proposals: 1,
      questionAnswers: 1,
    });
    const text = JSON.stringify(logged);
    for (const secret of [MOCK_TOKEN, MOCK_EMAIL, context.read!.issue.summary, mock.url, 'yanıt'])
      expect(text).not.toContain(secret);

    // Idempotent: a second run changes nothing.
    const before = dump(w, [...TABLES, ...UNTOUCHED]);
    expect(relinkOrphanedRows(db(w), logger, 'startup')).toEqual({
      relinked: [],
      ambiguous: [],
      ok: true,
    });
    expect(dump(w, [...TABLES, ...UNTOUCHED])).toBe(before);
    expect(lines.filter((line) => String(line.msg).includes('#227'))).toHaveLength(1);
  });

  it('sunucu açılırken: önceden öksüz kalmış satırlar bir kez onarılır; ikinci açılış bir şey değiştirmez', async () => {
    const dataDir = tempDir();
    const secrets = new MemoryJiraSecrets();
    const one = await app({ dataDir, secrets });
    const old = await connect(one);
    const { conversationId } = await conversationWithEverything(one, old);
    expect(
      (await one.app.inject({ method: 'DELETE', url: `/api/jira/connections/${old.id}` }))
        .statusCode,
    ).toBe(204);
    // The site was added again by a server that did not repair (before #227): the row is written
    // without the service, so nothing is relinked here.
    const store = one.app.studio.jira.store;
    const freshId = randomUUID();
    const now = new Date().toISOString();
    store.insertConnection(connectionRow(freshId, mock.url, now));
    expect((await get(one, `/api/conversations/${conversationId}/jira`)).statusCode).toBe(404);
    expect(ids(one)).toEqual(Object.fromEntries(TABLES.map((table) => [table, [old.id]])));
    const untouched = dump(one, UNTOUCHED);
    await one.app.close();

    const captured = await captureLogger('info');
    const two = await app({ dataDir, secrets, logger: captured.logger, restart: true });
    const healed = await get(two, `/api/conversations/${conversationId}/jira`);
    expect(healed.statusCode, healed.body).toBe(200);
    expect(ConversationJiraContext.parse(healed.json()).focus).toMatchObject({
      connectionId: freshId,
    });
    expect(ids(two)).toEqual(Object.fromEntries(TABLES.map((table) => [table, [freshId]])));
    expect(dump(two, UNTOUCHED)).toBe(untouched);
    expect(
      captured.lines
        .filter((line) => String(line.msg).includes('#227'))
        .map((line) => line.trigger),
    ).toEqual(['startup']);
    const after = dump(two, [...TABLES, ...UNTOUCHED]);
    await two.app.close();

    const again = await captureLogger('info');
    const three = await app({ dataDir, secrets, logger: again.logger, restart: true });
    expect(dump(three, [...TABLES, ...UNTOUCHED])).toBe(after);
    expect(again.lines.filter((line) => String(line.msg).includes('#227'))).toEqual([]);
  });
});

function connectionRow(id: string, baseUrl: string, now: string): ConnectionRow {
  return {
    id,
    baseUrl,
    origin: new URL(baseUrl).origin,
    deployment: 'data_center',
    authMethod: 'pat',
    cloudId: null,
    accountLabel: 'x',
    credentialStored: false,
    writesEnabled: false,
    criteriaFields: [],
    contentPolicy: 'external_model_allowed',
    extraFields: [],
    state: 'not_checked',
    stateDetail: null,
    httpStatus: null,
    retryAfterSec: null,
    checkedAt: null,
    lastConnectedAt: null,
    remoteDisplayName: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Rows of a deleted connection `from` whose record was read at `issueUrl` (no Jira involved). */
function orphan(w: World, from: string, issueUrl: string): string {
  const conversationId = conversation(w);
  const readId = randomUUID();
  const now = new Date().toISOString();
  db(w)
    .prepare(
      `INSERT INTO jira_issue_reads (id, connection_id, issue_key, conversation_id, read_at,
         jira_updated, content_hash, read_json) VALUES (?, ?, 'DEMO-1', ?, ?, ?, 'h', ?)`,
    )
    .run(
      readId,
      from,
      conversationId,
      now,
      now,
      JSON.stringify({
        id: readId,
        connectionId: from,
        issue: { connectionId: from, url: issueUrl },
      }),
    );
  db(w)
    .prepare(
      `INSERT INTO jira_conversation_focus (conversation_id, connection_id, issue_key, read_id, set_at)
       VALUES (?, ?, 'DEMO-1', ?, ?)`,
    )
    .run(conversationId, from, readId, now);
  proposalAndAnswer(w, conversationId, from, 'DEMO-1');
  return conversationId;
}

const FOUR = [
  'jira_issue_reads',
  'jira_conversation_focus',
  'jira_proposals',
  'jira_question_answers',
];

describe('#227: site eşleşmesi kesindir', () => {
  const SITE = 'https://jira.example.test/jira';

  async function withSite(): Promise<{
    w: World;
    siteId: string;
    logger: Logger;
    lines: Record<string, unknown>[];
  }> {
    const { logger, lines } = await captureLogger('info');
    const w = await app({ logger });
    const siteId = randomUUID();
    w.app.studio.jira.store.insertConnection(connectionRow(siteId, SITE, new Date().toISOString()));
    return { w, siteId, logger, lines };
  }

  it.each([
    ['başka site', 'https://other.example.test/browse/DEMO-1'],
    ['aynı yol, başka sunucu', 'https://jira2.example.test/jira/browse/DEMO-1'],
    ['benzer ad', 'https://jira.example.test.evil.test/jira/browse/DEMO-1'],
    ['bağlam yolu yok', 'https://jira.example.test/browse/DEMO-1'],
    ['başka bağlam yolu', 'https://jira.example.test/jira2/browse/DEMO-1'],
    ['bağlam yolunun harfi farklı', 'https://jira.example.test/Jira/browse/DEMO-1'],
    ['daha derin bağlam yolu', 'https://jira.example.test/jira/x/browse/DEMO-1'],
    ['http, https değil', 'http://jira.example.test/jira/browse/DEMO-1'],
    ['başka port', 'https://jira.example.test:8443/jira/browse/DEMO-1'],
    ['kayıt adresi değil', 'https://jira.example.test/jira/issues/DEMO-1'],
    ['adres okunamıyor', 'jira.example.test/jira'],
  ])('%s: hiçbir satır taşınmaz', async (_name, issueUrl) => {
    const { w, logger } = await withSite();
    const from = randomUUID();
    orphan(w, from, issueUrl);
    const before = dump(w, FOUR);
    expect(relinkOrphanedRows(db(w), logger, 'startup')).toEqual({
      relinked: [],
      ambiguous: [],
      ok: true,
    });
    expect(dump(w, FOUR)).toBe(before);
  });

  it('aynı kök ve aynı bağlam yolu: taşınır; yanındaki başka sitenin satırları kalır; ikinci koşu boş', async () => {
    const { w, siteId, logger } = await withSite();
    const from = randomUUID();
    const other = randomUUID();
    orphan(w, from, `${SITE}/browse/DEMO-1`);
    orphan(w, other, 'https://other.example.test/jira/browse/DEMO-1');
    const counts = { reads: 1, focus: 1, runLinks: 0, proposals: 1, questionAnswers: 1 };
    expect(relinkOrphanedRows(db(w), logger, 'startup')).toEqual({
      relinked: [{ from, to: siteId, counts }],
      ambiguous: [],
      ok: true,
    });
    expect(ids(w, FOUR)).toEqual(Object.fromEntries(FOUR.map((table) => [table, [siteId, other]])));
    const after = dump(w, FOUR);
    expect(relinkOrphanedRows(db(w), logger, 'startup')).toEqual({
      relinked: [],
      ambiguous: [],
      ok: true,
    });
    expect(dump(w, FOUR)).toBe(after);
  });

  it('eski bağlantı duruyorsa satırlarına dokunulmaz (adresi başka bir bağlantının sitesini gösterse bile)', async () => {
    const { w, logger } = await withSite();
    const alive = randomUUID();
    w.app.studio.jira.store.insertConnection(
      connectionRow(alive, 'https://alive.example.test', new Date().toISOString()),
    );
    orphan(w, alive, `${SITE}/browse/DEMO-1`);
    const before = dump(w, FOUR);
    expect(relinkOrphanedRows(db(w), logger, 'startup')).toEqual({
      relinked: [],
      ambiguous: [],
      ok: true,
    });
    expect(dump(w, FOUR)).toBe(before);
  });

  it('aynı siteye iki bağlantı uyuyorsa tahmin edilmez: satırlar kalır, günlüğe yazılır', async () => {
    const { w, logger, lines } = await withSite();
    // Stored by hand in another spelling: the same site for a browser, another text for UNIQUE.
    w.app.studio.jira.store.insertConnection(
      connectionRow(randomUUID(), 'https://JIRA.example.test:443/jira/', new Date().toISOString()),
    );
    const from = randomUUID();
    orphan(w, from, `${SITE}/browse/DEMO-1`);
    const before = dump(w, FOUR);
    expect(relinkOrphanedRows(db(w), logger, 'startup')).toEqual({
      relinked: [],
      ambiguous: [from],
      ok: true,
    });
    expect(dump(w, FOUR)).toBe(before);
    const logged = lines.filter((line) => String(line.msg).includes('#227'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 40, deletedConnectionId: from });
    expect(JSON.stringify(logged)).not.toContain('example.test');
  });

  it('adresi olmayan satır: konuşmanın okumaları iki ayrı site gösteriyorsa öneri ve yanıt kalır', async () => {
    const { w, siteId, logger } = await withSite();
    const from = randomUUID();
    const conversationId = orphan(w, from, `${SITE}/browse/DEMO-1`);
    const now = new Date().toISOString();
    db(w)
      .prepare(
        `INSERT INTO jira_issue_reads (id, connection_id, issue_key, conversation_id, read_at,
           jira_updated, content_hash, read_json) VALUES (?, ?, 'DEMO-1', ?, ?, ?, 'h', ?)`,
      )
      .run(
        randomUUID(),
        from,
        conversationId,
        now,
        now,
        JSON.stringify({
          connectionId: from,
          issue: { url: 'https://other.example.test/browse/DEMO-1' },
        }),
      );
    relinkOrphanedRows(db(w), logger, 'startup');
    expect(ids(w, FOUR)).toEqual({
      jira_issue_reads: [siteId, from],
      jira_conversation_focus: [siteId],
      jira_proposals: [from],
      jira_question_answers: [from],
    });
  });

  it('onarım hata verirse açılış sürer: günlüğe yazılır, hiçbir satır değişmez', async () => {
    const { w, lines, logger } = await withSite();
    orphan(w, randomUUID(), `${SITE}/browse/DEMO-1`);
    const before = dump(w, FOUR);
    const failing = {
      prepare: (sql: string) => {
        if (sql.includes('UPDATE jira_conversation_focus')) throw new Error('disk');
        return db(w).prepare(sql);
      },
      transaction: (fn: () => unknown) => db(w).transaction(fn),
    } as unknown as BetterSqlite3.Database;
    expect(relinkOrphanedRows(failing, logger, 'startup')).toEqual({
      relinked: [],
      ambiguous: [],
      ok: false,
    });
    expect(dump(w, FOUR)).toBe(before);
    expect(lines.filter((line) => String(line.msg).includes('#227'))).toMatchObject([
      { level: 50 },
    ]);
  });

  it('adres çözümü: kök + bağlam yolu', () => {
    expect(siteOfBaseUrl('https://jira.example.test/jira/')).toBe(SITE);
    expect(siteOfBaseUrl('https://user@jira.example.test/jira')).toBeNull();
    expect(siteOfIssueUrl(`${SITE}/browse/DEMO-1`)).toBe(SITE);
    expect(siteOfIssueUrl('https://jira.example.test/browse/DEMO-1')).toBe(
      'https://jira.example.test',
    );
    expect(siteOfIssueUrl('http://127.0.0.1:1234/browse/DEMO-1')).toBe('http://127.0.0.1:1234');
    expect(siteOfIssueUrl(undefined)).toBeNull();
  });
});
