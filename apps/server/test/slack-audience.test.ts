/**
 * K-438 (O3): who can read the channel Studio writes into. A channel shared with another company
 * (Slack Connect) gets no work and no content; a channel whose audience cannot be read gets none
 * either. Against the fake Slack (`conversations.info`).
 */
import { describe, expect, it } from 'vitest';
import { SlackTestResponse } from '@studio/contracts';
import { idle } from './chat-helpers.ts';
import { agentScript, deferred } from './fake-provider.ts';
import { ask } from './faz5-helpers.ts';
import { ended, start, uiCase } from './faz6-helpers.ts';
import { waitFor } from './helpers.ts';
import { at, AYSE, CHANNEL, elementsOf, slackRig, STUDIO, textOf } from './slack-helpers.ts';
import type { SlackRig } from './slack-helpers.ts';

const conversations = (r: SlackRig): string[] =>
  (
    r.app.studio.database.sqlite
      .prepare('SELECT conversation_id AS id FROM slack_threads ORDER BY created_at, rowid')
      .all() as { id: string }[]
  ).map((row) => row.id);
const asked = (r: SlackRig): number =>
  r.slack.calls.filter((call) => call.method === 'conversations.info').length;
const quiet = (ms = 120): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('O3: a channel shared with another company', () => {
  it('starts nothing there: only the asker is told, and where to write instead', async () => {
    const r = await slackRig();
    r.slack.channels.set(CHANNEL, { ext: true });
    r.slack.channels.set('C0BEKLEYEN', { pendingExt: true });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('PROJE-123 işini test et') });
    r.slack.mention({ user: AYSE.id, channel: 'C0BEKLEYEN', text: at('girişi dene') });
    await waitFor(() => r.slack.ephemerals.length === 2);
    for (const said of r.slack.ephemerals) {
      expect(said.user).toBe(AYSE.id);
      expect(said.text).toBe(
        'Bu kanal başka bir şirketle paylaşılıyor, bu yüzden burada iş başlatmam. Şirket içi bir kanalda ya da bana doğrudan mesajla yaz.',
      );
    }
    await quiet();
    expect(conversations(r)).toHaveLength(0);
    expect(r.provider.calls).toHaveLength(0);
    expect(r.slack.messages).toHaveLength(0);
    expect(r.slack.reactions).toHaveLength(0);
  });

  it('a channel of the same organization’s workspaces is ours; a direct message is not asked about', async () => {
    const r = await slackRig();
    r.slack.channels.set(CHANNEL, { org: true });
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(ts).length === 2);
    expect(asked(r)).toBeGreaterThan(0);
    const before = asked(r);
    r.slack.dm({ user: AYSE.id, channel: 'D0AYSE', text: 'sepeti dene' });
    await waitFor(() => r.thread(null, 'D0AYSE').length === 2);
    expect(asked(r)).toBe(before);
    expect(r.slack.ephemerals).toHaveLength(0);
  });

  it('who reads the channel cannot be told: nothing starts, and the reason is said', async () => {
    const r = await slackRig();
    const last = (): string => r.slack.ephemerals.at(-1)!.text;
    // Slack is away for a moment.
    r.slack.faults.push({ method: 'conversations.info', status: 503, times: 2 });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('bir') });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(last()).toBe(
      'Slack şu an yanıt vermedi, bu yüzden bu kanalın kimlerle paylaşıldığını okuyamadım. Biraz sonra yeniden yaz.',
    );
    // The app was installed without the scope.
    r.slack.scopes = r.slack.scopes!.filter((scope) => scope !== 'channels:read');
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('iki') });
    await waitFor(() => r.slack.ephemerals.length === 2);
    expect(last()).toContain('okuma iznim yok');
    expect(last()).toContain('güncel bildirimle yeniden kurmalı');
    // An answer that does not say: not taken for "not shared".
    r.slack.scopes = null;
    r.slack.channels.set(CHANNEL, { bare: true });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('üç') });
    await waitFor(() => r.slack.ephemerals.length === 3);
    expect(last()).toContain('okuyamadım');
    expect(last()).not.toContain('Biraz sonra');
    await quiet();
    expect(conversations(r)).toHaveLength(0);
    expect(r.provider.calls).toHaveLength(0);
    expect(r.slack.messages).toHaveLength(0);
    // Nothing of a failure is remembered: the next message is asked about again, and starts.
    r.slack.channels.delete(CHANNEL);
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('dört') });
    await waitFor(() => r.thread(ts).length === 2);
  });

  it('shared while a thread is open: no more content goes there, one notice with the way to Studio', async () => {
    const r = await slackRig({ slack: { audienceTtlMs: 0 } });
    const gate = deferred();
    r.provider.script = async function* (input) {
      yield { type: 'text', text: `gizli sonuç: ${input.prompt}` };
      if (input.prompt === 'ilk iş') await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('ilk iş') });
    await waitFor(() => r.thread(ts).length === 1);
    const status = r.thread(ts)[0]!;
    const [conversationId] = conversations(r);
    await waitFor(() => textOf(status).includes('Çalışıyor'));
    const edits = status.edits;

    r.slack.channels.set(CHANNEL, { ext: true });
    gate.resolve();
    await idle(r.app, conversationId!);
    await waitFor(() => r.thread(ts).length === 2);
    const notice = r.thread(ts)[1]!;
    expect(textOf(notice)).toBe(
      "Bu kanal artık başka bir şirketle paylaşılıyor. Devamı Studio'da.",
    );
    expect(elementsOf(notice).map((item) => item.url)).toEqual([`${STUDIO}/c/${conversationId}`]);
    await quiet();
    // Not the answer, not a new state of the status.
    expect(r.thread(ts)).toHaveLength(2);
    expect(status.edits).toBe(edits);
    expect(JSON.stringify(r.slack.messages)).not.toContain('gizli sonuç');

    // The opener goes on in the thread: refused (only to them), and the notice is not repeated.
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('devam et'), threadTs: ts });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]!.text).toContain('başka bir şirketle paylaşılıyor');
    await quiet();
    expect(r.provider.calls).toHaveLength(1);
    expect(r.thread(ts)).toHaveLength(2);
  });

  // Review of K-438: the reading of the mention was relied on for ten minutes, so a channel shared
  // in that time still got the result, the question and the agent's words.
  const WARM = { slack: { audienceTtlMs: 3_600_000 } };
  const NOTICE = "Bu kanal artık başka bir şirketle paylaşılıyor. Devamı Studio'da.";

  it('shared while the last reading is still trusted: the result and the agent’s words are not written', async () => {
    const r = await slackRig(WARM);
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'gizli sonuç: sepet kaldı' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const [conversationId] = conversations(r);
    const caller = r.caller({ conversationId: conversationId! });
    const run = await start(r, caller, { title: 'Sepet' });
    await uiCase(r, run.id, caller, { title: 'Ödeme adımı' });
    await waitFor(() => textOf(r.thread(ts)[0]).includes('1 test bitti'));

    r.slack.channels.set(CHANNEL, { ext: true });
    await r.tools.finish(run.id, { summary: 'bitti' }, caller);
    await ended(r, run.id);
    gate.resolve();
    await idle(r.app, conversationId!);
    await waitFor(() => r.thread(ts).length === 2);
    await quiet();
    // The status (edited, never posted anew) and the notice: no result, no answer.
    expect(r.thread(ts)).toHaveLength(2);
    const notice = r.thread(ts)[1]!;
    expect(textOf(notice)).toBe(NOTICE);
    expect(elementsOf(notice).map((item) => item.url)).toEqual([`${STUDIO}/c/${conversationId}`]);
    expect(JSON.stringify(r.slack.messages)).not.toContain('gizli sonuç');
    expect(JSON.stringify(r.slack.messages)).not.toContain(`/runs/${run.id}/report`);
  });

  it('shared while the last reading is still trusted: the agent’s question is not written', async () => {
    const r = await slackRig(WARM);
    const gate = deferred();
    r.provider.script = async function* (input, call) {
      await gate.promise;
      yield* agentScript(r.provider, [
        ask([{ text: 'Gizli hesap hangisi?', options: ['Bireysel', 'Kurumsal'] }]),
        { text: 'Yanıtını bekliyorum.' },
      ])(input, call);
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('bana sor') });
    await waitFor(() => r.thread(ts).length === 1);
    const [conversationId] = conversations(r);

    r.slack.channels.set(CHANNEL, { ext: true });
    gate.resolve();
    await waitFor(() =>
      r.app.studio.agents.questions
        .listByConversation(conversationId!)
        .some((question) => question.status === 'open'),
    );
    await waitFor(() => r.thread(ts).length >= 2);
    await quiet();
    expect(JSON.stringify(r.slack.messages)).not.toContain('Gizli hesap');
    expect(r.thread(ts)).toHaveLength(2);
    expect(textOf(r.thread(ts)[1])).toBe(NOTICE);
    expect(JSON.stringify(r.slack.messages)).not.toContain('Kurumsal');
  });

  it('the channel cannot be read when the answer is due: nothing is written; it is owed until Slack says', async () => {
    const r = await slackRig({ slack: { ...WARM.slack, retryMs: 3_600_000 } });
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'gizli sonuç: sepet kaldı' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const [conversationId] = conversations(r);
    await waitFor(() => textOf(r.thread(ts)[0]).includes('Çalışıyor'));

    const away = { method: 'conversations.info', status: 503, times: 1000 };
    r.slack.faults.push(away);
    gate.resolve();
    await idle(r.app, conversationId!);
    await waitFor(() => r.logs.join('').includes('slack channel could not be read'));
    await quiet();
    expect(r.thread(ts)).toHaveLength(1);
    expect(JSON.stringify(r.slack.messages)).not.toContain('gizli sonuç');

    // Slack answers again and the channel is still ours: what was held back is said, once.
    away.times = 0;
    r.slack.drop();
    await waitFor(() => r.thread(ts).length === 2);
    expect(textOf(r.thread(ts)[1])).toBe('gizli sonuç: sepet kaldı');
    await quiet();
    expect(r.thread(ts)).toHaveLength(2);
  });

  it('asked once for each message that carries content; the edits of the status rely on the last reading', async () => {
    const r = await slackRig();
    const gate = deferred();
    r.provider.script = async function* () {
      yield { type: 'text', text: 'tamam' };
      await gate.promise;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('girişi dene') });
    await waitFor(() => r.thread(ts).length === 1);
    const status = r.thread(ts)[0]!;
    const [conversationId] = conversations(r);
    // The mention, and the status message as it is posted.
    expect(asked(r)).toBe(2);
    const caller = r.caller({ conversationId: conversationId! });
    const run = await start(r, caller, { title: 'Giriş' });
    for (const title of ['Bir', 'İki', 'Üç']) {
      await uiCase(r, run.id, caller, { title });
      await quiet(60);
    }
    await waitFor(() => textOf(status).includes('3 testin hepsi bitti'));
    expect(status.edits).toBeGreaterThanOrEqual(2);
    expect(asked(r)).toBe(2);
    await r.tools.finish(run.id, { summary: 'bitti' }, caller);
    await ended(r, run.id);
    gate.resolve();
    await idle(r.app, conversationId!);
    await waitFor(() => r.thread(ts).length === 2);
    await waitFor(() => textOf(status).includes('Bitti'));
    await quiet();
    // The result (with the agent's words) is the third and last question to Slack.
    expect(asked(r)).toBe(3);
  });
});

describe('O3: "Bağlantıyı dene" names the scopes the bot token lacks', () => {
  const test = async (r: SlackRig): Promise<SlackTestResponse> =>
    SlackTestResponse.parse(
      (await r.app.inject({ method: 'POST', url: '/api/slack/test' })).json(),
    );

  it('an app installed from an older manifest: which scopes are missing', async () => {
    const r = await slackRig();
    expect(await test(r)).toMatchObject({ ok: true, problem: null, missingScopes: [] });
    r.slack.scopes = r.slack.scopes!.filter((scope) => !/^(channels|groups):read$/.test(scope));
    expect(await test(r)).toEqual({
      ok: false,
      workspace: 'Uydurma Takım',
      botName: 'jarqa_studio',
      problem: 'scope_missing',
      missingScopes: ['channels:read', 'groups:read'],
    });
  });

  it('Slack does not name the scopes: said as not known, not passed over', async () => {
    const r = await slackRig();
    r.slack.scopes = null;
    expect(await test(r)).toMatchObject({ ok: true, problem: null, missingScopes: null });
  });
});
