/**
 * K-438 on a shared installation (pod): who writes from Slack is the Studio user with the same
 * e-mail address, only if they signed in before; never an administrator; with their own Claude
 * account. Every write of the card is an administrator's. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';
import { SlackOverview } from '@studio/contracts';
import { currentActor } from '../src/identity/actor.ts';
import type { Actor } from '../src/identity/actor.ts';
import { count, expectApiError } from './chat-helpers.ts';
import { onCleanup, waitFor } from './helpers.ts';
import { FAKE_APP_TOKEN, FAKE_BOT_TOKEN, startFakeSlack } from './slack-fake.ts';
import type { FakeSlack } from './slack-fake.ts';
import { at, AYSE, BORA, CHANNEL, slackRig, STUDIO, textOf } from './slack-helpers.ts';
import type { SlackRig } from './slack-helpers.ts';

const ADMIN = 'sahip@example.test';
const INGRESS = '10.42.0.17';
const CLAUDE_TOKEN = ['sk-ant-oat01', 'uydurma_claude_jetonu_0123456789'].join('-');

const pod = (options: { roles?: boolean; admins?: string[]; fake?: FakeSlack } = {}) =>
  slackRig({
    ...(options.fake === undefined ? {} : { fake: options.fake }),
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      admins: options.admins ?? [ADMIN],
      ...(options.roles === false ? {} : { defaultRole: 'tester' }),
    },
  });

/** Somebody who signed in to Studio before, with a Claude account of their own. */
function signedIn(r: SlackRig, email: string, account = true): string {
  const user = r.app.studio.identity.signIn(email)!;
  if (account) {
    r.app.studio.identity.saveAccount(
      user.id,
      new Date().toISOString(),
      new Date(Date.now() + 86_400_000).toISOString(),
    );
    r.secrets.values.set(`claude-token-${user.id}`, CLAUDE_TOKEN);
  }
  return user.id;
}

const call = (r: SlackRig, method: string, url: string, email: string, payload?: object) =>
  r.app.inject({
    method: method as 'GET',
    url,
    headers: { 'x-forwarded-email': email },
    remoteAddress: INGRESS,
    ...(payload !== undefined ? { payload } : {}),
  });

describe('Slack on a shared installation: who the writer is', () => {
  it('the conversation is the person’s own, at most a Test mühendisi, even for an administrator', async () => {
    const r = await pod({ admins: [ADMIN, AYSE.email] });
    const ayse = signedIn(r, AYSE.email);
    let seen: Actor | null = null;
    r.provider.script = async function* () {
      seen = currentActor();
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('kendi işim') });
    await waitFor(() => r.thread(ts).length === 2);
    const row = r.app.studio.database.sqlite
      .prepare(
        `SELECT c.created_by, c.actor_user_id FROM conversations c
         JOIN slack_threads t ON t.conversation_id = c.id`,
      )
      .get();
    expect(row).toEqual({ created_by: ayse, actor_user_id: ayse });
    // One of `STUDIO_ADMINS`, and still not an administrator here (as through the MCP server).
    expect(seen).toEqual({ id: ayse, name: 'ayse', role: 'tester', vaultReadOnly: true });
  });

  it('somebody who never signed in is told to, once and only to them; no user is created', async () => {
    const r = await pod();
    signedIn(r, AYSE.email);
    const users = count(r.app, 'users');
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('beni tanıyor musun') });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]).toMatchObject({
      user: BORA.id,
      text: `Seni Studio'da tanımıyorum. Önce Studio'ya bir kez giriş yap: ${STUDIO} Slack'teki e-posta adresin Studio'daki ile aynı olmalı.`,
    });
    expect(count(r.app, 'users')).toBe(users);
    expect(count(r.app, 'slack_threads')).toBe(0);
    expect(r.slack.messages).toHaveLength(0);
    expect(r.provider.calls).toHaveLength(0);
  });

  it('K-457: who has not signed in themselves for 90 days is told to, and nothing starts', async () => {
    const r = await pod();
    signedIn(r, AYSE.email);
    const signedInAt = r.app.studio.database.sqlite.prepare(
      'UPDATE users SET signed_in_at = ? WHERE identity = ?',
    );
    const DAY = 86_400_000;
    signedInAt.run(new Date(Date.now() - 91 * DAY).toISOString(), AYSE.email);
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.slack.ephemerals.length === 1);
    const text = `Senin adına iş başlatabilmem için Studio'ya son 90 gün içinde kendin girmiş olman gerekiyor. Bir kez giriş yap ve yeniden yaz: ${STUDIO}`;
    expect(r.slack.ephemerals[0]).toMatchObject({ user: AYSE.id, text });
    // The same for somebody Studio only knows because an MCP client worked for them.
    signedInAt.run(null, AYSE.email);
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.slack.ephemerals.length === 2);
    expect(r.slack.ephemerals[1]!.text).toBe(text);
    expect(count(r.app, 'slack_threads')).toBe(0);
    expect(r.provider.calls).toHaveLength(0);

    signedInAt.run(new Date().toISOString(), AYSE.email);
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('sepeti dene') });
    await waitFor(() => r.provider.calls.length === 1);
  });

  it('a member of another workspace is nobody here, whatever address their profile shows', async () => {
    const r = await pod();
    signedIn(r, AYSE.email);
    // Shared channels (Slack Connect) carry the other company's members and their own profiles.
    r.slack.members.set('U0YABANCI', { email: AYSE.email, team: 'T0BASKA' });
    r.slack.members.set('U0GRID', { email: AYSE.email, team: 'T0BASKA', enterprise: 'E0BASKA' });
    r.slack.members.set('U0TANINMAZ', { email: AYSE.email, stranger: true });
    const foreign = ['U0YABANCI', 'U0GRID', 'U0TANINMAZ'];
    for (const user of foreign)
      r.slack.mention({ user, channel: CHANNEL, text: at('ayşe gibi görünüyorum') });
    await waitFor(() => r.slack.ephemerals.length === foreign.length);
    expect(new Set(r.slack.ephemerals.map((item) => item.user))).toEqual(new Set(foreign));
    for (const item of r.slack.ephemerals)
      expect(item.text).toBe('Beni yalnız bu Slack çalışma alanının üyeleri kullanabilir.');
    expect(count(r.app, 'conversations')).toBe(0);
    expect(r.provider.calls).toHaveLength(0);
  });

  it('a member of another workspace of the same Enterprise Grid is somebody here', async () => {
    const slack = await startFakeSlack();
    onCleanup(() => slack.close());
    slack.enterprise = 'E0SIRKET';
    const r = await pod({ fake: slack });
    signedIn(r, AYSE.email);
    slack.members.set('U0KARDES', { email: AYSE.email, team: 'T0BASKA', enterprise: 'E0SIRKET' });
    const { ts } = slack.mention({ user: 'U0KARDES', channel: CHANNEL, text: at('kendi işim') });
    await waitFor(() => r.thread(ts).length === 2);
    expect(textOf(r.thread(ts)[1])).toBe('yanıt: kendi işim');
    expect(slack.ephemerals).toHaveLength(0);
  });

  it('without a Claude account the person is told where to add one; nothing starts', async () => {
    const r = await pod();
    signedIn(r, AYSE.email, false);
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('hesabım yok') });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.slack.ephemerals[0]!.text).toBe(
      `Claude hesabın tanımlı değil. Ayarlar → Claude hesabım bölümünden \`claude setup-token\` ile aldığın jetonu ekle. ${STUDIO}/settings`,
    );
    expect(count(r.app, 'conversations')).toBe(0);
    expect(r.slack.reactions).toHaveLength(0);
  });

  it('another person’s conversation stays theirs: a thread is only its opener’s', async () => {
    const r = await pod();
    signedIn(r, AYSE.email);
    signedIn(r, BORA.email);
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('ayşe’nin işi') });
    await waitFor(() => r.thread(ts).length === 2);
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('araya gireyim'), threadTs: ts });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.provider.calls).toHaveLength(1);
    // Bora's own mention is Bora's own conversation; neither sees the other's in Studio.
    const own = r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('bora’nın işi') });
    await waitFor(() => r.thread(own.ts).length === 2);
    const list = (email: string) =>
      call(r, 'GET', '/api/conversations', email).then((res) =>
        (res.json() as { items: { title: string }[] }).items.map((item) => item.title),
      );
    expect(await list(AYSE.email)).toEqual(['ayşe’nin işi']);
    expect(await list(BORA.email)).toEqual(['bora’nın işi']);
    expect(textOf(r.thread(own.ts)[1])).toBe('yanıt: bora’nın işi');
  });
});

describe('Slack on a shared installation: the card’s routes', () => {
  const TOKENS = { botToken: FAKE_BOT_TOKEN, appToken: FAKE_APP_TOKEN };

  it('a Test mühendisi reads the state and changes nothing (403 role_forbidden)', async () => {
    const r = await pod();
    for (const [method, url, body] of [
      ['PUT', '/api/slack/tokens', TOKENS],
      ['DELETE', '/api/slack/tokens', undefined],
      ['PUT', '/api/slack/allowed', { emails: [AYSE.email] }],
      ['POST', '/api/slack/test', undefined],
    ] as const)
      expectApiError(await call(r, method, url, AYSE.email, body), 403, 'role_forbidden');
    const read = await call(r, 'GET', '/api/slack', AYSE.email);
    expect(SlackOverview.parse(read.json())).toMatchObject({
      state: 'connected',
      botTokenStored: true,
      // No list here: the person is whoever signed in.
      allowedEmails: null,
    });
    expect(r.logs.join('')).toContain('"event":"role.refused"');
  });

  it('an administrator writes; there is no "who may use" list to write', async () => {
    const r = await pod();
    const saved = await call(r, 'PUT', '/api/slack/tokens', ADMIN, TOKENS);
    expect(saved.statusCode, saved.body).toBe(200);
    expectApiError(
      await call(r, 'PUT', '/api/slack/allowed', ADMIN, { emails: [AYSE.email] }),
      409,
      'conflict',
    );
    const tested = await call(r, 'POST', '/api/slack/test', ADMIN);
    expect(tested.json()).toEqual({
      ok: true,
      workspace: 'Uydurma Takım',
      botName: 'jarqa_studio',
      problem: null,
      missingScopes: [],
    });
  });
});
