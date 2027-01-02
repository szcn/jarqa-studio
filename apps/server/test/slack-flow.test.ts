/**
 * K-438 – K-440: Slack, end to end against the fake Slack (HTTP + Socket Mode): the real server,
 * the real conversation engine and execution engine; only the model and the browser are scripted.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { deviceQueueText } from '@studio/contracts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { DEFAULT_EXECUTION_CONFIG } from '../src/config.ts';
import { count, createDone, idle, ofType, post } from './chat-helpers.ts';
import { agentScript, deferred } from './fake-provider.ts';
import type { AgentStep } from './fake-provider.ts';
import { ask } from './faz5-helpers.ts';
import { ended, failedCase, start, uiCase } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';
import { FAKE_APP_TOKEN, FAKE_BOT, FAKE_BOT_TOKEN, startFakeSlack } from './slack-fake.ts';
import { at, AYSE, BORA, CHANNEL, elementsOf, slackRig, STUDIO, textOf } from './slack-helpers.ts';
import type { SlackRig } from './slack-helpers.ts';

const DM = 'D0AYSE';
const conversations = (r: SlackRig): string[] =>
  (
    r.app.studio.database.sqlite
      .prepare('SELECT conversation_id AS id FROM slack_threads ORDER BY created_at, rowid')
      .all() as { id: string }[]
  ).map((row) => row.id);
const prompts = (r: SlackRig): string[] => r.provider.calls.map((call) => call.prompt);

/** The agent asks when told "sor"; anything else it acknowledges. */
function asking(r: SlackRig, questions: unknown[]): void {
  r.provider.script = (input, call) => {
    const steps: AgentStep[] = input.prompt.includes('sor')
      ? [ask(questions), { text: 'Yanıtını bekliyorum.' }]
      : [{ text: `Aldım: ${input.prompt}` }];
    return agentScript(r.provider, steps)(input, call);
  };
}

/** A thread of Ayşe's whose agent asked `questions`; resolves with the question's message. */
async function asked(r: SlackRig, questions: unknown[]) {
  asking(r, questions);
  const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('bana sor') });
  await waitFor(() =>
    r.thread(ts).some((item) => textOf(item).includes('Soru') || textOf(item).includes('soru')),
  );
  const [conversationId] = conversations(r);
  await idle(r.app, conversationId!);
  const message = r.thread(ts).find((item) => /[Ss]oru/.test(textOf(item)))!;
  const question = r.app.studio.agents.questions.listByConversation(conversationId!).at(-1)!;
  return { ts, conversationId: conversationId!, message, question };
}

describe('a mention becomes a conversation and the thread tells how it goes', () => {
  it('eyes, one status message that is edited, the result with the report, the agent’s words', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield {
        type: 'text',
        text: '**Bitti.** Sepet testi kaldı, [rapora](https://ornek.test/r) bak.',
      };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({
      user: AYSE.id,
      channel: CHANNEL,
      text: at('PROJE-123 işini test et'),
    });

    await waitFor(() => r.thread(ts).length === 1);
    expect(r.slack.reactions).toEqual([{ channel: CHANNEL, timestamp: ts, name: 'eyes' }]);
    const conversationId = r.app.studio.database.sqlite
      .prepare('SELECT conversation_id AS id FROM slack_threads')
      .get() as { id: string };
    const status = r.thread(ts)[0]!;
    expect(textOf(status)).toContain('Çalışıyor');
    expect(elementsOf(status).map((item) => item.action_id)).toEqual([
      'studio_link_0',
      'studio_stop',
    ]);
    expect(elementsOf(status)[0]!.url).toBe(`${STUDIO}/c/${conversationId.id}`);

    const caller = r.caller({ conversationId: conversationId.id });
    const run = await start(r, caller, { title: 'PROJE-123 sepet' });
    await uiCase(r, run.id, caller, { title: 'Giriş' });
    await waitFor(() => textOf(status).includes('1 test bitti: 1 geçti.'));
    await failedCase(r, run.id, caller, { title: 'Sepet' });
    await r.tools.finish(run.id, { summary: 'bitti' }, caller);
    await ended(r, run.id);
    gate.resolve();
    await idle(r.app, conversationId.id);

    await waitFor(() => r.thread(ts).length === 2);
    await waitFor(() => textOf(status).includes('Bitti'));
    const [, result] = r.thread(ts);
    expect(textOf(result)).toContain('*Başarısız* · PROJE-123 sepet');
    expect(textOf(result)).toContain('2 test: 1 geçti, 1 başarısız.');
    expect(textOf(result)).toContain('• Sepet (başarısız)');
    // D3: an address that is not Studio's own is written out, not hidden behind its label.
    expect(textOf(result)).toContain(
      '*Bitti.* Sepet testi kaldı, rapora (https://ornek.test/r) bak.',
    );
    // Slack does not open the addresses of a message by itself (no preview is fetched).
    const posted = r.slack.calls.filter((call) => call.method === 'chat.postMessage');
    expect(posted.length).toBeGreaterThan(0);
    expect(
      posted.every(
        (call) => call.args.unfurl_links === 'false' && call.args.unfurl_media === 'false',
      ),
    ).toBe(true);
    expect(elementsOf(result).map((item) => item.url)).toEqual([`${STUDIO}/runs/${run.id}/report`]);
    // The work is over: nothing left to stop.
    expect(elementsOf(status).map((item) => item.action_id)).toEqual(['studio_link_0']);
    expect(textOf(status)).toContain('2 testin hepsi bitti: 1 geçti, 1 kaldı.');
    // The conversation is the machine's own, as from the web (local installation).
    expect(r.provider.calls[0]!.prompt).toBe('PROJE-123 işini test et');
  });

  it('K-466: a test that waits in line says so in the thread, and can be stopped there', async () => {
    const r = await slackRig({
      config: { execution: { ...DEFAULT_EXECUTION_CONFIG, maxTestRuns: 1 } },
    });
    const { conversation } = await createDone(r.app, 'başka bir iş');
    const elsewhere = r.caller({ conversationId: conversation.id });
    const before = await start(r, elsewhere, { title: 'Önceki' });
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'session', sessionId: null, mode: 'new' };
      await gate.promise;
      yield { type: 'text', text: 'Bitti.' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const status = r.thread(ts)[0]!;
    expect(textOf(status)).toContain('Çalışıyor');
    // Nothing else is on its way to Slack: the waiting itself has to change the message.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const waiting = start(r, r.caller({ conversationId: conversations(r)[0]! }), {
      title: 'Sepet',
    });
    await waitFor(() => textOf(status).includes('Sırada'));
    expect(textOf(status)).toContain(
      '_Test sırada: aynı anda en çok 1 koşu yürür ve hepsi dolu. Sıradaki ilk test bu. Süren koşulardan biri bitince kendiliğinden başlar._',
    );
    expect(elementsOf(status).map((item) => item.action_id)).toEqual([
      'studio_link_0',
      'studio_stop',
    ]);
    await r.tools.finish(before.id, { summary: 'bitti' }, elsewhere);
    await waiting;
    await waitFor(() => textOf(status).includes('Çalışıyor'));
    expect(textOf(status)).not.toContain('Test sırada');
    gate.resolve();
    await idle(r.app, conversations(r)[0]!);
  });

  it('K-466: in a channel a test that waits for a device names neither the computer nor the other chat', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'session', sessionId: null, mode: 'new' };
      await gate.promise;
      yield { type: 'text', text: 'Bitti.' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const message = deviceQueueText({ platform: 'ios', ahead: 0 });
    vi.spyOn(r.app.studio.line, 'of').mockReturnValue({
      ahead: 0,
      running: 1,
      limit: 1,
      since: new Date().toISOString(),
      reason: 'device',
      device: {
        platform: 'ios',
        computer: 'Ayse MacBook',
        holder: { conversationId: 'c-baska', title: 'Ödeme iadesi hatası' },
      },
      message,
    });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.thread(ts).some((item) => textOf(item).includes('Sırada')));
    expect(textOf(r.thread(ts)[0]!)).toContain(`_${message}_`);
    gate.resolve();
    await idle(r.app, conversations(r)[0]!);
    const sent = JSON.stringify(r.slack.calls.map((call) => call.args));
    for (const name of ['Ayse MacBook', 'Ödeme iadesi', 'c-baska'])
      expect(sent).not.toContain(name);
  });

  it('a run that ends just before its answer is still one message, with the agent’s words', async () => {
    const r = await slackRig();
    // Slack answers slowly: both ends are waiting behind the status message when it does.
    const slow = deferred();
    r.slack.hold = slow.promise;
    r.provider.script = async function* (input) {
      const caller = r.caller({ conversationId: input.conversationId });
      const run = await start(r, caller, { title: 'Sepet' });
      await uiCase(r, run.id, caller, { title: 'Giriş' });
      await r.tools.finish(run.id, { summary: 'bitti' }, caller);
      await ended(r, run.id);
      yield { type: 'text', text: 'Hepsi geçti.' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => conversations(r).length === 1);
    await idle(r.app, conversations(r)[0]!);
    slow.resolve();
    await waitFor(() => r.thread(ts).length === 2);
    await waitFor(() => textOf(r.thread(ts)[0]).includes('Bitti'));
    expect(r.thread(ts)).toHaveLength(2);
    expect(textOf(r.thread(ts)[1])).toContain('*Geçti* · Sepet');
    expect(textOf(r.thread(ts)[1])).toContain('Hepsi geçti.');
  });
});

describe('K-453: the closing message knows the whole request', () => {
  /** A mention whose answer opens these runs and then `end`s; the thread once it is quiet. */
  async function asks(
    runs: { title: string; fails?: boolean }[],
    end: 'answers' | 'breaks' | 'leaves an agent at work',
  ) {
    const r = await slackRig();
    r.provider.script = async function* (input) {
      const caller = r.caller({ conversationId: input.conversationId });
      for (const { title, fails } of runs) {
        const run = await start(r, caller, { title });
        await (fails ? failedCase : uiCase)(r, run.id, caller, { title: 'Giriş' });
        await r.tools.finish(run.id, { summary: 'bitti' }, caller);
        await ended(r, run.id);
      }
      if (end === 'breaks') {
        const error = { code: 'network', message: 'bağlantı koptu', retryable: false } as const;
        yield { type: 'error', error };
        return;
      }
      if (end === 'leaves an agent at work')
        r.app.studio.database.sqlite
          .prepare(
            `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, conversation_id,
               task_type, input, provider_kind, status, started_at)
             VALUES ('suren', 'api-test-expert', 'API Test Expert', 1, ?, 'api_test', 'test et',
               'claude-local', 'running', ?)`,
          )
          .run(input.conversationId, new Date().toISOString());
      yield { type: 'text', text: 'Bitti.' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => conversations(r).length === 1);
    await idle(r.app, conversations(r)[0]!);
    const results = () => r.thread(ts).filter((item) => /\* · /.test(textOf(item)));
    await waitFor(() => results().length === runs.length);
    return results().map(textOf);
  }

  it('the answer broke off: the run passed, the request did not', async () => {
    const [only] = await asks([{ title: 'Sepet' }], 'breaks');
    expect(only).toContain('*Geçti* · Sepet');
    expect(only).toContain(
      '*İsteğin bütünü: Belirsiz.* Ajanın yanıtı yarıda kesildi, yürütülmemiş test kalmış olabilir: bağlantı koptu',
    );
  });

  it('one of its runs failed: said with the last one, and only there', async () => {
    const [first, last] = await asks(
      [{ title: 'Arayüz', fails: true }, { title: 'API' }],
      'answers',
    );
    expect(first).toContain('*Başarısız* · Arayüz');
    expect(first).not.toContain('İsteğin bütünü');
    expect(last).toContain('*Geçti* · API');
    expect(last).toContain('*İsteğin bütünü: Başarısız.* 1 testten 1 tanesi başarısız oldu.');
  });

  it('when it is what the last run says, nothing is added', async () => {
    const both = await asks([{ title: 'Arayüz' }, { title: 'API' }], 'answers');
    expect(both.join('\n')).not.toContain('İsteğin bütünü');
    // Nor to the one before it, which came to something else.
    const [first, last] = await asks(
      [{ title: 'Arayüz' }, { title: 'API', fails: true }],
      'answers',
    );
    expect(first).toContain('*Geçti* · Arayüz');
    expect(last).toContain('*Başarısız* · API');
    expect(`${first}\n${last}`).not.toContain('İsteğin bütünü');
  });

  it('while more of it may come, nothing is said of the whole', async () => {
    const both = await asks(
      [{ title: 'Arayüz', fails: true }, { title: 'API' }],
      'leaves an agent at work',
    );
    expect(both[1]).toContain('*Geçti* · API');
    expect(both.join('\n')).not.toContain('İsteğin bütünü');
  });
});

describe('whose thread it is', () => {
  it('a conversation without a run is only the agent’s answer; the opener goes on in the thread', async () => {
    const r = await slackRig();
    const first = r.slack.mention({
      user: AYSE.id,
      channel: CHANNEL,
      text: at('selam &amp; merhaba'),
    });
    await waitFor(() => r.thread(first.ts).length === 2);
    expect(textOf(r.thread(first.ts)[1])).toBe('yanıt: selam &amp; merhaba');
    expect(prompts(r)).toEqual(['selam & merhaba']);

    // A new mention in the same thread: the same conversation.
    const again = r.slack.mention({
      user: AYSE.id,
      channel: CHANNEL,
      text: at('bir de şunu dene'),
      threadTs: first.ts,
    });
    await waitFor(() => r.thread(first.ts).length === 3);
    expect(conversations(r)).toHaveLength(1);
    expect(prompts(r)).toEqual(['selam & merhaba', 'bir de şunu dene']);
    expect(r.slack.reactions.map((item) => item.timestamp)).toEqual([first.ts, again.ts]);
    // Still one status message, edited.
    expect(r.thread(first.ts).filter((item) => elementsOf(item).length > 0)).toHaveLength(1);

    // A mention outside the thread: a conversation of its own.
    const other = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('başka iş') });
    await waitFor(() => r.thread(other.ts).length === 2);
    expect(conversations(r)).toHaveLength(2);
  });

  it('somebody else in the thread is refused, kindly and only to them', async () => {
    const r = await slackRig({ allowed: [AYSE.email, BORA.email] });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('ilk iş') });
    await waitFor(() => r.thread(ts).length === 2);
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('ben de yazayım'), threadTs: ts });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]).toEqual({
      channel: CHANNEL,
      user: BORA.id,
      threadTs: ts,
      text: `Bu başlığı <@${AYSE.id}> açtı ve buraya yalnız o yazabilir. Kendi işin için kanala yeni bir ileti yazıp beni an.`,
    });
    expect(prompts(r)).toEqual(['ilk iş']);
    expect(conversations(r)).toHaveLength(1);
    expect(r.thread(ts)).toHaveLength(2);
  });

  it('an empty mention is answered with a short help and starts nothing', async () => {
    const r = await slackRig();
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('') });
    await waitFor(() => r.thread(ts).length === 1);
    expect(r.thread(ts)[0]!.text).toContain('İki örnek');
    expect(r.thread(ts)[0]!.text.match(/• `@JARQA Studio/g)).toHaveLength(2);
    expect(conversations(r)).toHaveLength(0);
    expect(r.provider.calls).toHaveLength(0);
  });

  it('local: an address that is not on the list is refused; nothing is started or stored', async () => {
    const r = await slackRig();
    r.slack.members.set('U0NOMAIL', { email: null });
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('ben kimim') });
    r.slack.mention({ user: 'U0NOMAIL', channel: CHANNEL, text: at('ya ben') });
    await waitFor(() => r.slack.ephemerals.length === 2);
    const said = new Map(r.slack.ephemerals.map((item) => [item.user, item]));
    expect(said.get(BORA.id)!.text).toContain("Slack'ten kullanma iznin yok");
    // No thread yet: the sentence is in the channel, seen by them only.
    expect(said.get(BORA.id)!.threadTs).toBeNull();
    expect(said.get('U0NOMAIL')!.text).toContain('e-posta adresini okuyamadım');
    expect(conversations(r)).toHaveLength(0);
    expect(r.slack.messages).toHaveLength(0);
    expect(count(r.app, 'users')).toBe(0);
    // The address is read from Slack and kept nowhere.
    const dump = JSON.stringify(
      ['slack_threads', 'slack_posts', 'slack_events'].map((table) =>
        r.app.studio.database.sqlite.prepare(`SELECT * FROM ${table}`).all(),
      ),
    );
    expect(dump + r.logs.join('')).not.toContain(BORA.email);
  });

  it('D-4: Slack not answering is said as that, not as a missing e-mail address', async () => {
    const r = await slackRig();
    r.slack.faults.push({ method: 'users.info', status: 503, times: 2 });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]!.text).toBe(
      'Slack şu an yanıt vermedi, bu yüzden kim olduğunu okuyamadım. Biraz sonra yeniden yaz.',
    );
    expect(conversations(r)).toHaveLength(0);
    // Nothing is remembered of the failure: the next message is read again and starts the work.
    const next = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(next.ts).length === 2);
    // A lasting reason keeps its own sentence.
    r.slack.faults.push({ method: 'users.info', error: 'missing_scope' });
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('ya ben') });
    await waitFor(() => r.slack.ephemerals.length === 2);
    expect(r.slack.ephemerals[1]!.text).toContain('e-posta adresini okuyamadım');
  });

  it('a direct message is a conversation without a thread; "yeni sohbet" opens another', async () => {
    const r = await slackRig();
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'girişi dene' });
    await waitFor(() => r.thread(null, DM).length === 2);
    expect(textOf(r.thread(null, DM)[1])).toBe('yanıt: girişi dene');
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'şimdi çıkışı dene' });
    await waitFor(() => r.thread(null, DM).length === 3);
    expect(conversations(r)).toHaveLength(1);
    r.slack.dm({ user: AYSE.id, channel: DM, text: 'Yeni sohbet: sepeti dene' });
    await waitFor(() => conversations(r).length === 2);
    await waitFor(() => r.thread(null, DM).length === 5);
    expect(prompts(r)).toEqual(['girişi dene', 'şimdi çıkışı dene', 'sepeti dene']);
    // The bot's own messages and edits come back as events too: they are nobody's task.
    r.slack.event({
      type: 'message',
      channel: DM,
      channel_type: 'im',
      bot_id: FAKE_BOT.botId,
      text: 'x',
      ts: '1.1',
    });
    r.slack.event({
      type: 'message',
      channel: DM,
      channel_type: 'im',
      subtype: 'message_changed',
      user: AYSE.id,
      ts: '1.2',
    });
    r.slack.event({
      type: 'message',
      channel: CHANNEL,
      channel_type: 'channel',
      user: AYSE.id,
      text: 'kanal',
      ts: '1.3',
    });
    await waitFor(() => r.slack.acks.length === 6);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(r.provider.calls).toHaveLength(3);
  });
});

describe('the agent’s question in the thread', () => {
  it('options are buttons; only the opener answers; the answer goes on and the buttons go', async () => {
    const r = await slackRig({ allowed: [AYSE.email, BORA.email] });
    const { ts, message, question, conversationId } = await asked(r, [
      { text: 'Hangi hesapla gireyim?', options: ['Bireysel', 'Kurumsal', 'Misafir'] },
    ]);
    expect(textOf(message)).toBe('*Soru*\nHangi hesapla gireyim?');
    expect(elementsOf(message).map((item) => [item.action_id, item.text?.text])).toEqual([
      ['studio_answer_0', 'Bireysel'],
      ['studio_answer_1', 'Kurumsal'],
      ['studio_answer_2', 'Misafir'],
      ['studio_write', 'Yanıt yaz'],
    ]);
    // The status says whom it waits for.
    await waitFor(() => textOf(r.thread(ts)[0]).includes('Senden yanıt bekliyor'));

    r.slack.click({ user: BORA.id, message, actionId: 'studio_answer_1' });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]).toMatchObject({
      user: BORA.id,
      threadTs: ts,
      text: 'Bu soruyu yalnız başlığı açan kişi yanıtlayabilir.',
    });
    expect(r.app.studio.agents.runtime.question(question.id).status).toBe('open');

    r.slack.click({ user: AYSE.id, message, actionId: 'studio_answer_1' });
    await waitFor(() => r.app.studio.agents.runtime.question(question.id).status === 'answered');
    await idle(r.app, conversationId);
    await waitFor(() => textOf(message).startsWith('*Yanıtlandı*'));
    expect(elementsOf(message)).toEqual([]);
    expect(prompts(r).at(-1)).toContain('Kurumsal');
    // A second press (an old window, a retry) changes nothing.
    r.slack.click({
      user: AYSE.id,
      message: {
        ...message,
        blocks: [
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                action_id: 'studio_answer_0',
                value: JSON.stringify({ q: question.id, o: 0 }),
              },
            ],
          },
        ],
      },
      actionId: 'studio_answer_0',
    });
    await waitFor(() => r.slack.ephemerals.length === 2);
    expect(r.slack.ephemerals[1]!.text).toBe('Bu soru artık açık değil.');
    expect(ofType(r.events, 'question.answered')).toHaveLength(1);
  });

  it('more than five options are a list', async () => {
    const r = await slackRig();
    const options = ['Bir', 'İki', 'Üç', 'Dört', 'Beş', 'Altı', 'Yedi'];
    const { message, question } = await asked(r, [{ text: 'Kaç ilan açayım?', options }]);
    const [list, write] = elementsOf(message) as unknown as [
      { type: string; action_id: string; options: { text: { text: string }; value: string }[] },
      { action_id: string },
    ];
    expect([list.type, list.action_id, write.action_id]).toEqual([
      'static_select',
      'studio_pick',
      'studio_write',
    ]);
    expect(list.options.map((item) => item.text.text)).toEqual(options);
    r.slack.click({
      user: AYSE.id,
      message,
      actionId: 'studio_pick',
      selected: list.options[5]!.value,
    });
    await waitFor(() => r.app.studio.agents.runtime.question(question.id).status === 'answered');
    await waitFor(() => prompts(r).length === 2);
    expect(prompts(r)[1]).toContain('Altı');
  });

  it('"Yanıt yaz" opens a window; several items are answered together in it', async () => {
    const r = await slackRig();
    const { message, question, conversationId } = await asked(r, [
      { text: 'Hangi şehir?' },
      {
        text: 'Hangi kategoriler?',
        options: ['Otomobil', 'Motosiklet', 'Kiralık'],
        multiple: true,
      },
    ]);
    expect(textOf(message)).toBe('*2 soru*\n1. Hangi şehir?\n2. Hangi kategoriler?');
    expect(elementsOf(message).map((item) => [item.action_id, item.text?.text])).toEqual([
      ['studio_write', 'Yanıtla'],
    ]);
    const trigger = r.slack.click({ user: AYSE.id, message, actionId: 'studio_write' });
    await waitFor(() => r.slack.views.length === 1);
    const { view, triggerId } = r.slack.views[0]!;
    expect(triggerId).toBe(trigger);
    const blocks = view.blocks as { block_id: string; element: { type: string } }[];
    expect(blocks.map((block) => block.element.type)).toEqual([
      'plain_text_input',
      'multi_static_select',
    ]);
    // An empty field: told so, nothing is answered.
    r.slack.submit({
      user: AYSE.id,
      view,
      values: { i0: { v: { type: 'plain_text_input', value: '  ' } } },
    });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]!.text).toBe('Yanıt boş olamaz. Yeniden dene.');
    r.slack.submit({
      user: AYSE.id,
      view,
      values: {
        i0: { v: { type: 'plain_text_input', value: 'İzmir' } },
        i1: {
          v: { type: 'multi_static_select', selected_options: [{ value: '0' }, { value: '2' }] },
        },
      },
    });
    await waitFor(() => r.app.studio.agents.runtime.question(question.id).status === 'answered');
    await idle(r.app, conversationId);
    expect(prompts(r).at(-1)).toContain('İzmir');
    expect(prompts(r).at(-1)).toContain('Otomobil, Kiralık');
  });

  it('a question that wants a secret is never answered in Slack: only the way to Studio', async () => {
    const r = await slackRig();
    // A secret is asked inside a run; here the question is put where the run's tool puts it.
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('giriş yap') });
    await waitFor(() => r.thread(ts).length === 2);
    const conversationId = conversations(r)[0]!;
    const questionId = randomUUID();
    const messageId = randomUUID();
    r.app.studio.database.sqlite
      .prepare(
        `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
         VALUES (?, ?, ?, 'ui-test-expert', ?, 'open', ?)`,
      )
      .run(
        questionId,
        conversationId,
        messageId,
        JSON.stringify([
          {
            id: 'q1',
            kind: 'secret',
            text: 'Test hesabının parolası?',
            secretName: 'PAROLA',
            options: [],
            multiple: false,
          },
        ]),
        new Date().toISOString(),
      );
    r.app.studio.bus.publish({
      type: 'question.asked',
      sessionId: conversationId,
      payload: { questionId, conversationId, messageId, testRunId: null },
    });
    await waitFor(() => r.thread(ts).length === 3);
    const message = r.thread(ts)[2]!;
    const question = r.app.studio.agents.runtime.question(questionId);
    expect(textOf(message)).toContain("Gizli bilgi Slack'e yazılmaz. Yanıtı Studio'da ver.");
    expect(elementsOf(message)).toEqual([
      expect.objectContaining({ action_id: 'studio_link_0', url: `${STUDIO}/c/${conversationId}` }),
    ]);
    // A hand-made submission is refused: the value never reaches the conversation.
    r.slack.submit({
      user: AYSE.id,
      view: {
        callback_id: 'studio_answer_view',
        private_metadata: JSON.stringify({ q: question.id }),
      },
      values: { i0: { v: { type: 'plain_text_input', value: 'cok-gizli-parola-91' } } },
    });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.app.studio.agents.runtime.question(question.id).status).toBe('open');
    expect(JSON.stringify(r.events) + r.logs.join('')).not.toContain('cok-gizli-parola-91');
  });

  it('answered somewhere else (the web): the Slack message says so and loses its buttons', async () => {
    const r = await slackRig();
    const { message, question } = await asked(r, [
      { text: 'Devam edeyim mi?', options: ['Evet', 'Hayır'] },
    ]);
    const res = await post(r.app, `/api/questions/${question.id}/answer`, {
      answers: [{ id: question.questions[0]!.id, value: 'Evet' }],
    });
    expect(res.statusCode, res.body).toBe(200);
    await waitFor(() => textOf(message).startsWith('*Yanıtlandı*'));
    expect(elementsOf(message)).toEqual([]);
    expect(message.edits).toBe(1);
  });
});

describe('stopping', () => {
  it('"Durdur" stops the opener’s work; nobody else’s press does', async () => {
    const r = await slackRig({ allowed: [AYSE.email, BORA.email] });
    r.provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'başlıyorum' };
      await new Promise((resolve) => input.signal.addEventListener('abort', resolve));
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('uzun iş') });
    await waitFor(() => r.thread(ts).length === 1);
    const status = r.thread(ts)[0]!;
    r.slack.click({ user: BORA.id, message: status, actionId: 'studio_stop' });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]!.text).toBe('Bu işi yalnız başlığı açan kişi durdurabilir.');
    expect(r.provider.running).toBe(1);

    r.slack.click({ user: AYSE.id, message: status, actionId: 'studio_stop' });
    await waitFor(() => textOf(status).includes('Durduruldu'));
    expect(r.provider.running).toBe(0);
    expect(elementsOf(status).map((item) => item.action_id)).toEqual(['studio_link_0']);
    // A stopped answer is not announced as an answer.
    expect(r.thread(ts)).toHaveLength(1);
  });
});

describe('robustness', () => {
  it('every envelope is acknowledged at once; an event delivered twice is taken once', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      await gate.promise;
      yield { type: 'text', text: 'geç geldim' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const first = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('bir kez') });
    // Slack's retry: the same event in a new envelope.
    r.slack.mention({
      user: AYSE.id,
      channel: CHANNEL,
      text: at('bir kez'),
      ts: first.ts,
      eventId: first.eventId,
    });
    await waitFor(() => r.slack.acks.length === 2);
    // Acknowledged while the work has not even started to answer.
    expect(r.slack.acks.every((ack) => ack.afterMs < 1000)).toBe(true);
    await waitFor(() => r.thread(first.ts).length === 1);
    gate.resolve();
    await waitFor(() => r.thread(first.ts).length === 2);
    expect(conversations(r)).toHaveLength(1);
    expect(r.provider.calls).toHaveLength(1);
    expect(r.slack.reactions).toHaveLength(1);
  });

  it('D-5: an edited mention arrives as a new event of the same message and starts nothing more', async () => {
    const r = await slackRig();
    const first = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(first.ts).length === 2);
    // The same message (channel + ts), edited: another event id, once with the thread it opened.
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene!'), ts: first.ts });
    r.slack.mention({
      user: AYSE.id,
      channel: CHANNEL,
      text: at('girişi bir daha dene'),
      ts: first.ts,
      threadTs: first.ts,
    });
    await waitFor(() => r.slack.acks.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(conversations(r)).toHaveLength(1);
    expect(prompts(r)).toEqual(['girişi dene']);
    expect(r.slack.reactions).toHaveLength(1);
    expect(r.thread(first.ts)).toHaveLength(2);
    // Long after (the taken events are forgotten in a day): the thread itself still says that
    // this message opened it.
    r.app.studio.database.sqlite.prepare('DELETE FROM slack_events').run();
    r.slack.mention({
      user: AYSE.id,
      channel: CHANNEL,
      text: at('yine düzenledim'),
      ts: first.ts,
      threadTs: first.ts,
    });
    await waitFor(() => r.slack.acks.length === 4);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(prompts(r)).toEqual(['girişi dene']);
  });

  it('a cut connection is opened again; Slack’s refresh is followed without a gap', async () => {
    const r = await slackRig();
    expect(r.slack.opened()).toBe(1);
    r.slack.drop();
    await waitFor(() => r.slack.opened() === 2 && r.slack.connections() === 1);
    const first = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('koptuktan sonra') });
    await waitFor(() => r.thread(first.ts).length === 2);

    // "refresh_requested": the next connection first, then the old one goes.
    r.slack.disconnect('refresh_requested');
    await waitFor(() => r.slack.opened() === 3);
    await waitFor(() => r.slack.connections() === 1);
    const second = r.slack.mention({
      user: AYSE.id,
      channel: CHANNEL,
      text: at('yenilendikten sonra'),
    });
    await waitFor(() => r.thread(second.ts).length === 2);
    expect((await r.app.inject({ method: 'GET', url: '/api/slack' })).json()).toMatchObject({
      state: 'connected',
      problem: null,
      workspace: 'Uydurma Takım',
    });

    // Socket Mode switched off in the app's settings: said as it is, tried again later.
    r.slack.disconnect('link_disabled');
    await waitFor(() => r.logs.join('').includes('"problem":"socket_mode_off"'));
    expect((await r.app.inject({ method: 'GET', url: '/api/slack' })).json()).toMatchObject({
      state: 'problem',
      problem: 'socket_mode_off',
    });
  });

  it('429: waits as long as Slack says and sends the message once', async () => {
    const waits: number[] = [];
    const r = await slackRig({
      slack: { sleep: async (ms) => void waits.push(ms) },
    });
    r.slack.faults.push({ method: 'chat.postMessage', status: 429, retryAfterSec: 7, times: 2 });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('yoğun saat') });
    await waitFor(() => r.thread(ts).length === 2);
    expect(waits.slice(0, 2)).toEqual([7000, 7000]);
    expect(r.slack.calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(4);
    expect(r.thread(ts).map((item) => textOf(item))[1]).toBe('yanıt: yoğun saat');
  });

  it('D-2: a result Slack did not take (rate limit spent) is owed and sent later, once', async () => {
    const r = await slackRig({ slack: { retryMs: 60 } });
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'geç gelen yanıt' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('yoğun saat') });
    await waitFor(() => r.thread(ts).length === 1);
    // Longer than Studio waits: the send gives up, knowing Slack did not post it.
    r.slack.faults.push({ method: 'chat.postMessage', status: 429, retryAfterSec: 120, times: 1 });
    gate.resolve();
    await waitFor(() => r.logs.join('').includes('"failure":"rate_limited"'));
    expect(r.thread(ts)).toHaveLength(1);
    await waitFor(() => r.thread(ts).length === 2);
    expect(textOf(r.thread(ts)[1])).toBe('geç gelen yanıt');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(r.thread(ts)).toHaveLength(2);
  });

  it('D-2: a result whose sending was cut off is not sent again; the status tells it instead', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'Sepet kaldı.' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const [conversationId] = conversations(r);
    const caller = r.caller({ conversationId: conversationId! });
    const run = await start(r, caller, { title: 'Sepet' });
    await failedCase(r, run.id, caller, { title: 'Sepet' });
    await r.tools.finish(run.id, { summary: 'bitti' }, caller);
    await ended(r, run.id);
    // Nothing comes back from Slack for the result: sent or not, nobody knows.
    r.slack.faults.push({ method: 'chat.postMessage', drop: true, times: 1 });
    gate.resolve();
    const status = r.thread(ts)[0]!;
    await waitFor(() => textOf(status).includes('Sonuç: *Başarısız*'));
    expect(textOf(status)).toContain('Bitti');
    expect(elementsOf(status).map((item) => [item.text?.text, item.url])).toEqual([
      ["Studio'da izle", `${STUDIO}/c/${conversationId}`],
      ['Raporu aç', `${STUDIO}/runs/${run.id}/report`],
    ]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(r.slack.calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(2);
    expect(r.thread(ts)).toHaveLength(1);
  });

  it('D-2, K-453: there too it is said what the whole request came to, when that is something else', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'Sepet geçti.' };
      await gate.promise;
      const error = { code: 'network', message: 'bağlantı koptu', retryable: false } as const;
      yield { type: 'error', error };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const caller = r.caller({ conversationId: conversations(r)[0]! });
    const run = await start(r, caller, { title: 'Sepet' });
    await uiCase(r, run.id, caller, { title: 'Sepet' });
    await r.tools.finish(run.id, { summary: 'bitti' }, caller);
    await ended(r, run.id);
    r.slack.faults.push({ method: 'chat.postMessage', drop: true, times: 1 });
    gate.resolve();
    const status = r.thread(ts)[0]!;
    await waitFor(() => textOf(status).includes('Sonuç: *Geçti*'));
    expect(textOf(status)).toContain(
      '*İsteğin bütünü: Belirsiz.* Ajanın yanıtı yarıda kesildi, yürütülmemiş test kalmış olabilir: bağlantı koptu',
    );
  });

  // K-440: an edit may be repeated. Without that the thread says "Çalışıyor" for good when Slack
  // was away at the very moment the work ended.
  const awayAtTheEnd = async (retryMs: number) => {
    const r = await slackRig({ slack: { retryMs } });
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'tamam' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const status = r.thread(ts)[0]!;
    const away = { method: 'chat.update', drop: true, times: 1000 };
    r.slack.faults.push(away);
    gate.resolve();
    await waitFor(() => r.logs.join('').includes('slack edit failed'));
    expect(textOf(status)).toContain('Çalışıyor');
    return { r, status, back: () => void (away.times = 0) };
  };

  it('the last edit of the status is made later when Slack was away as the work ended', async () => {
    const { status, back } = await awayAtTheEnd(60);
    back();
    await waitFor(() => textOf(status).includes('Bitti'));
  });

  it('what is owed is sent as soon as the connection is back, without waiting for the next try', async () => {
    const { r, status, back } = await awayAtTheEnd(3_600_000);
    back();
    r.slack.drop();
    await waitFor(() => textOf(status).includes('Bitti'));
  });

  it('D-3: a run whose report cannot be made still gets its closing message, with the way to Studio', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'Hepsi geçti.' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const [conversationId] = conversations(r);
    const caller = r.caller({ conversationId: conversationId! });
    const run = await start(r, caller, { title: 'Giriş' });
    await uiCase(r, run.id, caller, { title: 'Giriş' });
    await r.tools.finish(run.id, { summary: 'bitti' }, caller);
    await ended(r, run.id);
    const exported = vi.spyOn(r.app.studio.reports, 'exported');
    exported.mockResolvedValueOnce(undefined);
    gate.resolve();
    await waitFor(() => r.thread(ts).length === 2);
    const closing = r.thread(ts)[1]!;
    expect(textOf(closing)).toContain('*Koşu bitti* · Giriş');
    expect(textOf(closing)).toContain("Rapor şu an hazırlanamadı. Sonuç Studio'da.");
    expect(textOf(closing)).toContain('Hepsi geçti.');
    expect(elementsOf(closing).map((item) => item.url)).toEqual([`${STUDIO}/c/${conversationId}`]);
    // Said once: the run's place in the thread is taken.
    await idle(r.app, conversationId!);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.thread(ts)).toHaveLength(2);
    exported.mockRestore();
  });

  it('the status message is edited no more often than the interval', async () => {
    const r = await slackRig({ slack: { statusIntervalMs: 150 } });
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'tamam' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    // A slow road: steps go on while an edit is on its way. The next one still waits its turn.
    r.slack.faults.push({ method: 'chat.update', delayMs: 100, times: 1000 });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('çok adımlı iş') });
    await waitFor(() => r.thread(ts).length === 1);
    const [conversationId] = conversations(r);
    const caller = r.caller({ conversationId: conversationId! });
    const run = await start(r, caller);
    for (const title of ['Bir', 'İki', 'Üç', 'Dört']) {
      await uiCase(r, run.id, caller, { title });
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    await r.tools.finish(run.id, { summary: 'bitti' }, caller);
    gate.resolve();
    const status = r.thread(ts)[0]!;
    await waitFor(() => textOf(status).includes('Bitti'));
    expect(textOf(status)).toContain('4 testin hepsi bitti: 4 geçti.');
    const gaps = status.at.slice(1).map((time, n) => time - status.at[n]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(140);
  });

  it('Slack being away stops nothing of Studio', async () => {
    const slack = await startFakeSlack();
    const r = await slackRig({ fake: slack });
    await slack.close();
    const res = await post(r.app, '/api/conversations', {
      text: 'web’den iş',
      clientRequestId: 'web-is-000001',
    });
    expect(res.statusCode, res.body).toBe(202);
    await idle(r.app, (res.json() as { conversation: { id: string } }).conversation.id);
    await waitFor(() => r.logs.join('').includes('slack socket could not be opened'));
    expect((await r.app.inject({ method: 'GET', url: '/api/slack' })).json()).toMatchObject({
      problem: 'unreachable',
    });
    expect((await r.app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
  });
});

describe('a restart', () => {
  it('goes on with the open threads and sends nothing twice', async () => {
    const slack = await startFakeSlack();
    const secrets = new MemoryJiraSecrets();
    secrets.values.set('slack-bot-token', FAKE_BOT_TOKEN);
    secrets.values.set('slack-app-token', FAKE_APP_TOKEN);
    secrets.values.set('slack-allowed-emails', JSON.stringify([AYSE.email]));
    const before = await slackRig({ fake: slack, secrets });
    const { ts, message, question, conversationId } = await asked(before, [
      { text: 'Hangi ortam?', options: ['Test', 'Hazırlık'] },
    ]);
    // A finished conversation of the same day, and a result whose answer from Slack was cut off
    // after Slack took the message.
    const done = before.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('kısa iş') });
    await waitFor(() => before.thread(done.ts).length === 2);
    const sentBefore = slack.messages.length;
    const libraryDir = before.libraryDir;
    await before.app.close();
    await waitFor(() => slack.connections() === 0);

    const after = await slackRig({
      fake: slack,
      secrets,
      dataDir: before.dataDir,
      environment: false,
      config: { libraryDir },
    });
    await waitFor(() => after.logs.join('').includes('"state":"connected"'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Nothing is said again: not the status, not the question, not the finished answer.
    expect(slack.messages).toHaveLength(sentBefore);
    expect(after.thread(ts).filter((item) => /Soru/.test(textOf(item)))).toHaveLength(1);

    // The thread of before the restart still works: its question is answered from Slack.
    asking(after, []);
    after.slack.click({ user: AYSE.id, message, actionId: 'studio_answer_0' });
    await waitFor(
      () => after.app.studio.agents.runtime.question(question.id).status === 'answered',
    );
    await idle(after.app, conversationId);
    await waitFor(() => textOf(message).startsWith('*Yanıtlandı*'));
    await waitFor(() => after.thread(ts).some((item) => textOf(item).startsWith('Aldım:')));
    expect(after.thread(ts).filter((item) => textOf(item).startsWith('Aldım:'))).toHaveLength(1);
    await slack.close();
  });

  it('O-4: a stopped thread still says "Durduruldu" after a restart, not "Bitti"', async () => {
    const slack = await startFakeSlack();
    const secrets = new MemoryJiraSecrets();
    secrets.values.set('slack-bot-token', FAKE_BOT_TOKEN);
    secrets.values.set('slack-app-token', FAKE_APP_TOKEN);
    secrets.values.set('slack-allowed-emails', JSON.stringify([AYSE.email]));
    const before = await slackRig({ fake: slack, secrets });
    before.provider.script = async function* (input) {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield { type: 'text', text: 'başlıyorum' };
      await new Promise((resolve) => input.signal.addEventListener('abort', resolve));
    };
    const { ts } = before.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('uzun iş') });
    await waitFor(() => before.thread(ts).length === 1);
    const status = before.thread(ts)[0]!;
    before.slack.click({ user: AYSE.id, message: status, actionId: 'studio_stop' });
    await waitFor(() => textOf(status).includes('Durduruldu'));
    await idle(before.app, conversations(before)[0]!);
    const edits = status.edits;
    const libraryDir = before.libraryDir;
    await before.app.close();
    await waitFor(() => slack.connections() === 0);

    const after = await slackRig({
      fake: slack,
      secrets,
      dataDir: before.dataDir,
      environment: false,
      config: { libraryDir },
    });
    await waitFor(() => after.logs.join('').includes('"state":"connected"'));
    // The look after a restart goes over the day's threads: what it says comes from what is stored.
    await waitFor(() => slack.calls.filter((call) => call.method === 'chat.update').length > edits);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(textOf(status)).toContain('Durduruldu');
    expect(textOf(status)).not.toContain('Bitti');
    expect(after.thread(ts)).toHaveLength(1);
    await slack.close();
  });

  it.each([
    ['went down', false],
    ['was killed', true],
  ])(
    'K-466: what was cut off when it %s says so and what to do; nobody stopped it',
    async (_how, killed) => {
      const slack = await startFakeSlack();
      const secrets = new MemoryJiraSecrets();
      secrets.values.set('slack-bot-token', FAKE_BOT_TOKEN);
      secrets.values.set('slack-app-token', FAKE_APP_TOKEN);
      secrets.values.set('slack-allowed-emails', JSON.stringify([AYSE.email]));
      const before = await slackRig({ fake: slack, secrets });
      before.provider.script = async function* (input) {
        yield { type: 'session', sessionId: null, mode: 'new' };
        yield { type: 'text', text: 'başlıyorum' };
        await new Promise((resolve) => input.signal.addEventListener('abort', resolve));
      };
      const { ts } = before.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('uzun iş') });
      await waitFor(() => before.thread(ts).length === 1);
      const status = before.thread(ts)[0]!;
      const libraryDir = before.libraryDir;
      await before.app.close();
      await waitFor(() => slack.connections() === 0);
      if (killed) {
        // A killed process could not write the end of the answer: the next one finds it streaming.
        const db = new DatabaseSync(path.join(before.dataDir, 'studio.db'));
        db.exec(`UPDATE messages SET status = 'streaming', completed_at = NULL WHERE role = 'assistant';
        UPDATE conversations SET active_message_id =
          (SELECT id FROM messages WHERE role = 'assistant' AND conversation_id = conversations.id)`);
        db.close();
      }
      const after = await slackRig({
        fake: slack,
        secrets,
        dataDir: before.dataDir,
        environment: false,
        config: { libraryDir },
      });
      await waitFor(() => textOf(status).includes('yarıda kaldı'));
      expect(textOf(status)).toContain(
        'Studio yeniden başladığı için yarıda kaldı. İsteğini yeniden yaz',
      );
      expect(textOf(status)).not.toContain('Durduruldu');
      expect(elementsOf(status).map((item) => item.action_id)).toEqual(['studio_link_0']);
      expect(after.thread(ts)).toHaveLength(1);
      await slack.close();
    },
  );

  it('a message whose sending was cut off is not sent a second time', async () => {
    const r = await slackRig();
    // Slack took the message; Studio never heard so.
    r.slack.faults.push({ method: 'chat.postMessage', drop: true, afterDone: true, times: 2 });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('kesilen') });
    await waitFor(() => r.thread(ts).length >= 1);
    const [conversationId] = conversations(r);
    await idle(r.app, conversationId!);
    await new Promise((resolve) => setTimeout(resolve, 200));
    // D-1: a send whose end is not known is not tried again by the client either: Slack saw each
    // message once, and the service keeps its claim.
    const posts = r.app.studio.database.sqlite
      .prepare('SELECT key, message_ts FROM slack_posts ORDER BY key')
      .all() as { key: string; message_ts: string | null }[];
    expect(posts.map((row) => row.key.split(':')[0])).toEqual(['answer', 'status']);
    expect(r.slack.calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(2);
    expect(r.slack.messages).toHaveLength(2);
  });

  it('D-1: a 5xx is tried again only where a repeat is harmless (an edit, not a post)', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'tamam' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('düzenlenen') });
    await waitFor(() => r.thread(ts).length === 1);
    // The edit of the status fails once and is sent again; the answer's post fails and is not.
    r.slack.faults.push({ method: 'chat.update', status: 503, times: 1 });
    r.slack.faults.push({ method: 'chat.postMessage', status: 503, times: 1 });
    gate.resolve();
    await waitFor(() => textOf(r.thread(ts)[0]).includes('Bitti'));
    await idle(r.app, conversations(r)[0]!);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(r.slack.calls.filter((call) => call.method === 'chat.update').length).toBe(2);
    expect(r.slack.calls.filter((call) => call.method === 'chat.postMessage')).toHaveLength(2);
    expect(r.thread(ts)).toHaveLength(1);
  });

  it('Slack refusing a message outright frees the claim: it may be said later', async () => {
    const r = await slackRig();
    r.slack.faults.push({ method: 'chat.postMessage', error: 'channel_not_found', times: 1 });
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'tamam' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('reddedilen') });
    await waitFor(() => r.logs.join('').includes('slack post failed'));
    expect(r.thread(ts)).toHaveLength(0);
    gate.resolve();
    // The next change of the status posts it.
    await waitFor(() => r.thread(ts).some((item) => textOf(item).includes('Bitti')));
    expect(r.logs.join('')).toContain('"code":"channel_not_found"');
  });
});
