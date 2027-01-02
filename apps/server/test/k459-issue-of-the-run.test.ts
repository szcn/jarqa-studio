/**
 * K-459: a conversation is about the issue its person asked for, whatever else an agent reads on
 * the way, and a run named after an issue is that issue's.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConversationJiraContext, JiraIssueRead, JiraRunLink } from '@studio/contracts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { buildJiraTools } from '../src/jira/tools.ts';
import { createDone, idle, rid, sendDone } from './chat-helpers.ts';
import { start, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import {
  FAST_CLIENT,
  MOCK_EMAIL,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  startJiraMock,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

let mock: JiraMock;
beforeAll(async () => {
  mock = await startJiraMock({ port: 0 });
});
afterAll(() => mock.close());
beforeEach(() => mock.reset());

type Issue = Parameters<JiraMock['addIssue']>[0];
const addIssue = (key: string, more: Partial<Issue> = {}): void =>
  mock.addIssue({
    key,
    summary: `${key} özeti`,
    description: null,
    status: 'To Do',
    issueType: 'Story',
    priority: 'Medium',
    labels: [],
    components: [],
    fixVersions: [],
    created: '2026-12-01T09:00:00.000+0000',
    updated: '2026-12-10T09:00:00.000+0000',
    comments: [],
    subtasks: [],
    links: [],
    attachments: [],
    ...more,
  });

/** A conversation opened with `text`, and the hands of its agent. */
async function asked(text: string) {
  const w: World = await world({
    jira: { secrets: new MemoryJiraSecrets(), testMode: true, client: FAST_CLIENT },
  });
  const post = (url: string, payload: object) => w.app.inject({ method: 'POST', url, payload });
  const connected = await post('/api/jira/connections', {
    baseUrl: mock.url,
    deployment: 'cloud',
    authMethod: 'api_token',
    accountLabel: 'Sahte site',
    email: MOCK_EMAIL,
    token: MOCK_TOKEN,
  });
  expect(connected.statusCode, connected.body).toBe(201);
  const opened = await createDone(w.app, text);
  const conversationId = opened.conversation.id;
  const tools = buildJiraTools(
    { conversationId, signal: new AbortController().signal } as unknown as ToolRunContext,
    w.app.studio.jira.service,
  );
  return {
    w,
    conversationId,
    jira: w.app.studio.jira.service,
    say: (next: string) => sendDone(w.app, conversationId, next),
    /** The first message, edited and sent again. */
    replace: async (next: string) => {
      const res = await post(
        `/api/conversations/${conversationId}/messages/${opened.userMessage.id}/edit`,
        { text: next, clientRequestId: rid() },
      );
      expect(res.statusCode, res.body).toBe(202);
      await idle(w.app, conversationId);
    },
    /** The agent's own read. */
    agentReads: async (ref: string) => (await tools['jira.issue.get']().run({ ref })).text,
    /** The person's, in the panel. */
    personReads: async (ref: string) =>
      JiraIssueRead.parse((await post('/api/jira/issues/read', { ref, conversationId })).json()),
    propose: async (issueKey: string, text: string) =>
      tools['jira.criteria.propose']().run({
        issueKey,
        criteria: [{ kind: 'ai_suggested', text, rationale: 'Açıklamadan' }],
        questions: [],
      }),
    issue: async () => {
      const res = await w.app.inject(`/api/conversations/${conversationId}/jira`);
      return ConversationJiraContext.parse(res.json()).focus?.issueKey ?? null;
    },
    /** Opens a run and closes it; the issue it was tied to, with the criteria it took along. */
    run: async (title: string) => {
      const caller = w.caller({ conversationId });
      const { id } = await start(w, caller, { title });
      const res = await w.app.inject(`/api/test-runs/${id}/jira`);
      await w.tools.finish(id, { summary: 'Bitti' }, caller);
      if (res.statusCode === 404) return { issueKey: null, criteria: [] as string[] };
      const { issueKey, criteria } = JiraRunLink.parse(res.json());
      expect(w.execution.runs.get(id).jiraKey).toBe(issueKey);
      return { issueKey, criteria: criteria.map((item) => item.text) };
    },
  };
}

describe('K-459: the issue of a conversation', () => {
  it('stays the one asked for while an agent reads the ones around it', async () => {
    const c = await asked('DEMO-1 işini test et');
    expect(await c.agentReads('DEMO-1')).not.toContain('ODAK');
    const text = await c.agentReads('DEMO-2');
    expect(text).toContain('ODAK AYNI KALDI: bu konuşmanın işi DEMO-1, DEMO-2 yanında okundu.');
    expect(text).not.toContain('ODAK DEĞİŞTİ');
    expect(await c.issue()).toBe('DEMO-1');
    expect(c.w.events.filter((e) => e.type === 'jira.context.changed').at(-1)!.payload).toEqual({
      conversationId: c.conversationId,
      focusChange: null,
    });
    expect((await c.run('Giriş formu')).issueKey).toBe('DEMO-1');

    // A message that names none changes nothing.
    await c.say("API'yi de test et");
    await c.agentReads('DEMO-2');
    expect(await c.issue()).toBe('DEMO-1');
  });

  it('is another one as soon as the person asks for it, not before', async () => {
    const c = await asked('DEMO-1 işini test et');
    await c.agentReads('DEMO-1');
    await c.say('Şimdi de DEMO-2 işini test et, CSV çıktısı UTF-8 olsun');
    await c.agentReads('ODD-1');
    expect(await c.issue()).toBe('DEMO-1');
    expect(await c.agentReads('DEMO-2')).toContain(
      'ODAK DEĞİŞTİ: bu konuşmanın Jira odağı DEMO-1 kaydından DEMO-2',
    );
    expect(await c.issue()).toBe('DEMO-2');
    // Read again later, the first one does not come back.
    await c.agentReads('DEMO-1');
    expect(await c.issue()).toBe('DEMO-2');
  });

  it('is the first one named when a message names several, in whatever order they are read', async () => {
    for (const order of [
      ['DEMO-1', 'DEMO-2'],
      ['DEMO-2', 'DEMO-1'],
    ]) {
      const c = await asked('DEMO-1 ve DEMO-2 işlerini test et');
      for (const key of order) await c.agentReads(key);
      expect(await c.issue(), order.join()).toBe('DEMO-1');
    }
  });

  it('is the last one read when the person named none; a message that was replaced is not theirs', async () => {
    const c = await asked('DEMO-9 işini test et');
    await c.replace('Bu hafta çıkan işleri test et');
    await c.agentReads('DEMO-1');
    await c.agentReads('DEMO-2');
    expect(await c.issue()).toBe('DEMO-2');
  });

  it('is always the one the person opens in the panel', async () => {
    const c = await asked('DEMO-1 işini test et');
    await c.agentReads('DEMO-1');
    expect((await c.personReads('DEMO-2')).focusChangedFrom).toBe('DEMO-1');
    expect(await c.issue()).toBe('DEMO-2');
  });

  it('K-465: and stays that one, whatever an agent reads, until the person names another', async () => {
    const named = await asked('DEMO-1 işini test et');
    await named.agentReads('DEMO-1');
    await named.personReads('DEMO-2');
    // The message before the choice does not take it back.
    await named.agentReads('DEMO-1');
    expect(await named.issue()).toBe('DEMO-2');
    await named.say('devam et');
    await named.agentReads('DEMO-1');
    expect(await named.issue()).toBe('DEMO-2');
    await named.say('Şimdi DEMO-1 işini test et');
    await named.agentReads('DEMO-1');
    expect(await named.issue()).toBe('DEMO-1');

    // Nothing was named in the chat at all: the choice is all there is to go by.
    const silent = await asked('Bu işi test et');
    await silent.personReads('DEMO-2');
    await silent.agentReads('DEMO-2');
    await silent.agentReads('DEMO-1');
    expect(await silent.issue()).toBe('DEMO-2');
    expect((await silent.run('Giriş formu')).issueKey).toBe('DEMO-2');
  });

  it('is known by both of its keys after Jira moved it to another project', async () => {
    addIssue('ESKI-1', { responseKey: 'YENI-1' });
    addIssue('ESKI-2', { responseKey: 'YENI-2' });
    // A pasted issue text: its own key first, the ones it speaks of after it.
    const c = await asked('ESKI-1 — Menü eklenecek\n\nBağlı işler: ESKI-2, DEMO-2');
    for (const key of ['ESKI-2', 'ESKI-1', 'DEMO-2']) await c.agentReads(key);
    expect(await c.issue()).toBe('YENI-1');
    expect((await c.run('ESKI-1 menü API')).issueKey).toBe('YENI-1');
    expect((await c.run('ESKI-2 menü API')).issueKey).toBe('YENI-2');
    for (const key of ['ESKI-1', 'YENI-1'])
      expect((await c.propose(key, 'Menü görünür')).isError, key).toBeUndefined();
  });
});

describe('K-459: the issue of a run', () => {
  it('is the one it is named after, with that issue’s own criteria; otherwise the conversation’s', async () => {
    const c = await asked('DEMO-1 ve DEMO-2 işlerini test et');
    await c.agentReads('DEMO-1');
    await c.agentReads('DEMO-2');
    expect((await c.propose('DEMO-2', 'Profil kaydedilir')).isError).toBeUndefined();
    expect(await c.run('DEMO-2 · profil')).toEqual({
      issueKey: 'DEMO-2',
      criteria: expect.arrayContaining(['Profil kaydedilir']),
    });
    const first = await c.run('DEMO-1 giriş (DEMO-2 ile)');
    expect(first.issueKey).toBe('DEMO-1');
    expect(first.criteria).not.toContain('Profil kaydedilir');
    expect((await c.run('Genel bakış')).issueKey).toBe('DEMO-1');
    // Named after an issue nobody read here: there is nothing to tie it to but the conversation's.
    expect((await c.run('DEMO-5 arama')).issueKey).toBe('DEMO-1');
  });

  it('comes with the newest read of it, whether the run is named after it or not', async () => {
    const c = await asked('DEMO-1 işini test et');
    await c.agentReads('DEMO-1');
    const before = (await c.run('DEMO-1 giriş')).criteria;
    mock.update('DEMO-1');
    await c.agentReads('DEMO-1');
    const after = (await c.run('DEMO-1 giriş')).criteria;
    expect(after).not.toEqual(before);
    expect((await c.run('Genel bakış')).criteria).toEqual(after);
  });

  it('is none once the person took the issue away', async () => {
    const c = await asked('DEMO-1 işini test et');
    await c.agentReads('DEMO-1');
    await c.w.app.inject({
      method: 'DELETE',
      url: `/api/conversations/${c.conversationId}/jira/focus`,
    });
    expect((await c.run('DEMO-1 giriş')).issueKey).toBeNull();
  });
});

it('K-459: an address is looked for in every issue read, not only in the one asked for', async () => {
  addIssue('DEMO-30', { summary: 'Hazırlık ortamı hazirlik.ornek.test' });
  const c = await asked('DEMO-1 işini test et');
  await c.agentReads('DEMO-1');
  expect(c.jira.hostFromJira(c.conversationId, 'https://hazirlik.ornek.test/giris')).toBeNull();
  await c.agentReads('DEMO-30');
  expect(c.jira.hostFromJira(c.conversationId, 'https://hazirlik.ornek.test/giris')).toBe(
    'DEMO-30',
  );
});

it('K-459: criteria are refused only for an issue that was not read here', async () => {
  const c = await asked('DEMO-1 işini test et');
  await c.agentReads('DEMO-1');
  const refused = await c.propose('DEMO-2', 'Profil kaydedilir');
  expect(refused).toMatchObject({ isError: true });
  expect(refused.text).toContain('DEMO-2 bu konuşmada okunmadı');
  await c.agentReads('DEMO-2');
  expect((await c.propose('DEMO-2', 'Profil kaydedilir')).isError).toBeUndefined();
  expect(await c.issue()).toBe('DEMO-1');
});
