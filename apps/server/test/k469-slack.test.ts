/**
 * K-469 (the last review): the Slack findings that were fixed, each as the behaviour that is wanted.
 * Against the fake Slack, like `slack-flow.test.ts`; the format ones are pure.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AgentQuestion } from '@studio/contracts';
import {
  answerOfOption,
  answerView,
  questionMessage,
  resultMessage,
  resultMissingMessage,
  statusMessage,
} from '../src/slack/format.ts';
import { idle } from './chat-helpers.ts';
import { ended, failedCase, start, uiCase } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';
import { FAKE_APP_TOKEN, FAKE_BOT_TOKEN } from './slack-fake.ts';
import { at, AYSE, BORA, CHANNEL, slackRig, textOf } from './slack-helpers.ts';
import type { SlackRig } from './slack-helpers.ts';

const DM = 'D0AYSE';
const quiet = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const threads = (r: SlackRig): number =>
  r.app.studio.database.sqlite.prepare('SELECT conversation_id FROM slack_threads').all().length;
const prompts = (r: SlackRig): string[] => r.provider.calls.map((call) => call.prompt);
const calls = (r: SlackRig, method: string): number =>
  r.slack.calls.filter((call) => call.method === method).length;

const ID = '00000000-0000-4000-8000-000000000001';
const question = (items: Record<string, unknown>[]): AgentQuestion =>
  AgentQuestion.parse({
    id: ID,
    conversationId: ID,
    messageId: ID,
    agentId: 'qa-orchestrator',
    status: 'open',
    createdAt: '2026-12-31T10:00:00.000Z',
    answeredAt: null,
    answerMessageId: null,
    questions: items.map((item, n) => ({ id: `q${n + 1}`, options: [], multiple: false, ...item })),
  });

describe('K-469 (1): the notification text and the option labels pass the mask', () => {
  const secret = 'parola: Gizli12345 ve ayse@firma.example <!channel>';
  const clean = (text: string): void => {
    expect(text).not.toContain('Gizli12345');
    expect(text).not.toContain('ayse@firma.example');
    expect(text).not.toContain('<!channel>');
  };

  it('the top-level text of a question, a status and a result is masked and escaped', () => {
    const asked = questionMessage(question([{ text: secret }]), { studioUrl: null });
    clean(asked.text);
    expect(asked.text).toContain('parola: ***');
    expect(asked.text).toContain('&lt;!channel&gt;');

    const status = statusMessage({
      conversationId: 'c1',
      title: secret,
      phase: 'working',
      counts: null,
      activity: null,
      watchUrl: null,
    });
    clean(status.text);
    expect(status.text).toContain('&lt;!channel&gt;: Çalışıyor');

    const missing = resultMissingMessage({
      title: secret,
      agentText: null,
      studioUrl: null,
      studioOrigin: null,
    });
    clean(missing.text);
    expect(missing.text).toContain('Koşu bitti: parola: ***');

    const result = resultMessage({
      report: {
        run: { title: secret },
        verdict: {
          overall: 'failed',
          label: 'Başarısız',
          source: 'engine',
          agent: null,
          reasons: [],
        },
        counts: {
          total: 0,
          passed: 0,
          failed: 0,
          blocked: 0,
          skipped: 0,
          inconclusive: 0,
          error: 0,
          cancelled: 0,
          open: 0,
        },
        technical: { endedNormally: true, reason: null },
        cases: [],
      } as unknown as Parameters<typeof resultMessage>[0]['report'],
      agentText: null,
      reportUrl: null,
    });
    clean(result.text);
    expect(result.text).toContain('Başarısız: parola: ***');
  });

  it('option labels are masked on buttons, in a list and in the window; the answer is the option itself', () => {
    const label = 'parola: Gizli12345';
    const five = question([{ text: 'Hangisi?', options: [label, 'b'] }]);
    const buttons = JSON.stringify(questionMessage(five, { studioUrl: null }).blocks);
    expect(buttons).not.toContain('Gizli12345');
    expect(buttons).toContain('parola: ***');

    const six = question([{ text: 'Hangisi?', options: [label, 'b', 'c', 'd', 'e', 'f'] }]);
    const list = JSON.stringify(questionMessage(six, { studioUrl: null }).blocks);
    expect(list).not.toContain('Gizli12345');
    expect(list).toContain('parola: ***');

    const several = question([{ text: 'Hangisi?', options: [label, 'b'] }, { text: 'Neden?' }]);
    const view = JSON.stringify(answerView(several));
    expect(view).not.toContain('Gizli12345');
    expect(view).toContain('parola: ***');

    // Answers are mapped by the option's number: what Studio gets is the option as it was asked.
    expect(answerOfOption(five, 0)).toEqual([{ id: 'q1', value: label }]);
  });
});

describe('K-469 (2): an empty mention says nothing before it is known who asks and who reads', () => {
  it('a channel shared with another company: nothing is written there, the asker is told why', async () => {
    const r = await slackRig();
    r.slack.channels.set(CHANNEL, { ext: true });
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('') });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]).toMatchObject({ user: BORA.id });
    expect(r.slack.ephemerals[0]!.text).toContain('iznin yok');
    expect(calls(r, 'users.info')).toBe(1);

    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('') });
    await waitFor(() => r.slack.ephemerals.length === 2);
    expect(r.slack.ephemerals[1]).toMatchObject({ user: AYSE.id });
    expect(r.slack.ephemerals[1]!.text).toContain('başka bir şirketle paylaşılıyor');
    expect(calls(r, 'conversations.info')).toBe(1);
    await quiet(100);
    expect(r.slack.messages).toHaveLength(0);
  });

  it('in a thread somebody else opened the help goes to the asker alone', async () => {
    const r = await slackRig({ allowed: [AYSE.email, BORA.email] });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(ts).length === 2);
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at(''), threadTs: ts });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]).toMatchObject({ user: BORA.id, threadTs: ts });
    expect(r.slack.ephemerals[0]!.text).toContain('İki örnek');
    await quiet(100);
    expect(r.thread(ts)).toHaveLength(2);
  });
});

describe('K-469 (3): messages that arrive together do not open two conversations', () => {
  it('two direct messages in a row are one conversation', async () => {
    const r = await slackRig();
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'birinci iş' });
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'ikinci iş' });
    await waitFor(() => r.slack.acks.length === 2 && threads(r) >= 1);
    await quiet(500);
    expect(threads(r)).toBe(1);
  });

  it('two mentions in a thread that is not Studio’s yet: one conversation, no "could not start"', async () => {
    const r = await slackRig();
    const root = '1798761000.000100';
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('birinci iş'), threadTs: root });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('ikinci iş'), threadTs: root });
    await waitFor(() => r.slack.acks.length === 2 && threads(r) >= 1);
    await quiet(500);
    expect(threads(r)).toBe(1);
    expect(
      r
        .thread(root)
        .map((item) => item.text)
        .join('\n'),
    ).not.toContain('İş başlatılamadı');
  });
});

describe('K-469 (4): a mention on its way when Studio stops starts nothing', () => {
  it('Slack answers who it was after the stop: no conversation, no message', async () => {
    const r = await slackRig();
    r.slack.faults.push({ method: 'users.info', delayMs: 300 });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => calls(r, 'users.info') === 1);
    await r.app.close();
    await quiet(700);
    expect(prompts(r)).toEqual([]);
    expect(r.slack.messages).toHaveLength(0);
    expect(r.slack.ephemerals).toHaveLength(0);
    expect(r.slack.reactions).toHaveLength(0);
    expect(r.logs.join('')).not.toContain('slack started a conversation');
    expect(r.logs.join('')).not.toContain('slack could not start a conversation');
  });
});

describe('K-469 (6): a connection Slack ends at once is a failed attempt', () => {
  it('"disconnect" right after "hello", every time: the wait between attempts grows', async () => {
    const r = await slackRig({
      slack: { socket: { minBackoffMs: 60, maxBackoffMs: 500, retireMs: 50 } },
    });
    const before = r.slack.opened();
    r.slack.kick = 'refresh_requested';
    r.slack.disconnect('refresh_requested');
    await quiet(700);
    r.slack.kick = null;
    // 60, 120, 240, 480 ms (a quarter less at most): four or five attempts, not one after another.
    expect(r.slack.opened() - before).toBeGreaterThanOrEqual(2);
    expect(r.slack.opened() - before).toBeLessThanOrEqual(7);
    // Slack lets it be: connected again.
    await waitFor(() => r.slack.connections() >= 1);
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sonra') });
    await waitFor(() => r.thread(ts).length === 2);
  });
});

describe('K-469 (6): a connection that has held is refreshed as before', () => {
  it('"disconnect" after a while: the next connection at once, and the card stays connected', async () => {
    const r = await slackRig({ slack: { socket: { minBackoffMs: 400, steadyMs: 50 } } });
    await quiet(120);
    const lines = r.logs.length;
    r.slack.disconnect('refresh_requested');
    await waitFor(() => r.slack.opened() === 2, 300);
    await waitFor(() => r.slack.connections() === 1);
    const since = r.logs.slice(lines).join('');
    expect(since).toContain('slack socket is being refreshed');
    expect(since).not.toContain('"state":"connecting"');
  });
});

describe('K-469 (7): who a member is, read while the workspace is not known, is not remembered', () => {
  it('the tokens are saved while "users.info" is on its way: the next message is the member’s', async () => {
    const r = await slackRig();
    r.slack.faults.push({ method: 'users.info', delayMs: 250 });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('birinci') });
    await waitFor(() => calls(r, 'users.info') === 1);
    // The new connection does not know its workspace until "auth.test" answers.
    r.slack.faults.push({ method: 'auth.test', delayMs: 600 });
    const saved = await r.app.inject({
      method: 'PUT',
      url: '/api/slack/tokens',
      payload: { botToken: FAKE_BOT_TOKEN, appToken: FAKE_APP_TOKEN },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    await waitFor(() => r.slack.opened() === 2 && r.slack.connections() === 1, 5000);
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]!.text).not.toContain('çalışma alanının üyeleri');

    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('ikinci') });
    await waitFor(() => r.thread(ts).length === 2);
    expect(prompts(r)).toEqual(['ikinci']);
    expect(r.slack.ephemerals).toHaveLength(1);
  });
});

describe('K-469 (8): a status message whose first sending was cut off', () => {
  it('asks Slack nothing more about the channel for a message that cannot be edited', async () => {
    const r = await slackRig();
    r.slack.faults.push({ method: 'chat.postMessage', drop: true, times: 1 });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(ts).length === 1);
    await quiet(400);
    // The mention, the status (cut off) and the answer: one reading each.
    expect(calls(r, 'conversations.info')).toBe(3);
    expect(r.thread(ts)).toHaveLength(1);
  });
});

describe('K-469 (9): "yeni sohbet" in capitals', () => {
  it('"YENİ SOHBET" and "YENI SOHBET" open another conversation and are not part of the task', async () => {
    const r = await slackRig();
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'girişi dene' });
    await waitFor(() => r.thread(null, DM).length === 2);
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'YENİ SOHBET: sepeti dene' });
    await waitFor(() => r.thread(null, DM).length === 4);
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'YENI SOHBET ödemeyi dene' });
    await waitFor(() => r.thread(null, DM).length === 6);
    expect(threads(r)).toBe(3);
    expect(prompts(r)).toEqual(['girişi dene', 'sepeti dene', 'ödemeyi dene']);
  });
});

describe('K-469 (report 7): a task graph that goes on after the answer', () => {
  it('when it ends, the thread is told what the whole request came to, once', async () => {
    const r = await slackRig();
    const { sqlite } = r.app.studio.database;
    const graphId = randomUUID();
    r.provider.script = async function* (input) {
      const caller = r.caller({ conversationId: input.conversationId });
      // The plan is still at work when the answer ends: its runs end one by one behind it.
      sqlite
        .prepare(
          `INSERT INTO task_graphs (id, conversation_id, title, goal, status, policy_json,
             provider_kind, revision, created_at)
           VALUES (?, ?, 'Plan', '', 'running', '{}', 'claude-local', 1, ?)`,
        )
        .run(graphId, input.conversationId, new Date().toISOString());
      for (const [title, fails] of [
        ['Arayüz', true],
        ['API', false],
      ] as const) {
        const run = await start(r, caller, { title });
        await (fails ? failedCase : uiCase)(r, run.id, caller, { title: 'Giriş' });
        await r.tools.finish(run.id, { summary: 'bitti' }, caller);
        await ended(r, run.id);
      }
      yield { type: 'text', text: 'Plan sürüyor.' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('siteyi dene') });
    await waitFor(() => threads(r) === 1);
    const conversationId = (
      sqlite.prepare('SELECT conversation_id AS id FROM slack_threads').get() as { id: string }
    ).id;
    await idle(r.app, conversationId);
    const texts = (): string[] => r.thread(ts).map(textOf);
    await waitFor(() => texts().filter((text) => /\* · /.test(text)).length === 2);
    await quiet(150);
    // While the plan is at work nothing is said of the whole (K-453).
    expect(texts().join('\n')).not.toContain('İsteğin bütünü');

    const graphEnds = (): void => {
      sqlite.prepare("UPDATE task_graphs SET status = 'completed' WHERE id = ?").run(graphId);
      r.app.studio.bus.publish({
        type: 'graph.updated',
        sessionId: conversationId,
        payload: {
          graphId,
          conversationId,
          status: 'completed',
          revision: 2,
          counts: {
            total: 2,
            pending: 0,
            ready: 0,
            running: 0,
            waitingForInput: 0,
            completed: 2,
            failed: 0,
            cancelled: 0,
            skipped: 0,
            blocked: 0,
          },
        },
      });
    };
    graphEnds();
    const whole = '*İsteğin bütünü: Başarısız.* 1 testten 1 tanesi başarısız oldu.';
    await waitFor(() => texts().join('\n').includes(whole));
    // The last run said "Geçti"; the line comes after it, and a second event adds nothing.
    expect(texts().at(-1)).toContain(whole);
    graphEnds();
    await quiet(200);
    expect(texts().filter((text) => text.includes('İsteğin bütünü'))).toHaveLength(1);
  });

  it('a result that already said it is not followed by the line again', async () => {
    const r = await slackRig();
    r.provider.script = async function* (input) {
      const caller = r.caller({ conversationId: input.conversationId });
      for (const [title, fails] of [
        ['Arayüz', true],
        ['API', false],
      ] as const) {
        const run = await start(r, caller, { title });
        await (fails ? failedCase : uiCase)(r, run.id, caller, { title: 'Giriş' });
        await r.tools.finish(run.id, { summary: 'bitti' }, caller);
        await ended(r, run.id);
      }
      yield { type: 'text', text: 'Bitti.' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('siteyi dene') });
    const texts = (): string[] => r.thread(ts).map(textOf);
    await waitFor(() => texts().filter((text) => text.includes('İsteğin bütünü')).length === 1);
    const { id } = r.app.studio.database.sqlite
      .prepare('SELECT conversation_id AS id FROM slack_threads')
      .get() as { id: string };
    await idle(r.app, id);
    r.app.studio.bus.publish({
      type: 'graph.updated',
      sessionId: id,
      payload: {
        graphId: randomUUID(),
        conversationId: id,
        status: 'completed',
        revision: 2,
        counts: {
          total: 0,
          pending: 0,
          ready: 0,
          running: 0,
          waitingForInput: 0,
          completed: 0,
          failed: 0,
          cancelled: 0,
          skipped: 0,
          blocked: 0,
        },
      },
    });
    await quiet(250);
    expect(texts().filter((text) => text.includes('İsteğin bütünü'))).toHaveLength(1);
  });
});
