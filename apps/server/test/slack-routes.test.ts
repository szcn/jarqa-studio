/**
 * K-438: `/api/slack`, the card's routes, against the fake Slack. The secret store is in memory;
 * nothing here reaches the keychain or the network.
 */
import { describe, expect, it } from 'vitest';
import {
  SLACK_BOT_EVENTS,
  SLACK_BOT_SCOPES,
  SlackManifestResponse,
  SlackOverview,
  SlackTestResponse,
} from '@studio/contracts';
import { expectApiError } from './chat-helpers.ts';
import { waitFor } from './helpers.ts';
import { SlackClient } from '../src/slack/client.ts';
import { socketAddressAllowed } from '../src/slack/socket.ts';
import { FAKE_APP_TOKEN, FAKE_BOT_TOKEN } from './slack-fake.ts';
import { at, AYSE, BORA, CHANNEL, slackRig } from './slack-helpers.ts';
import type { SlackRig } from './slack-helpers.ts';

const BASE = '/api/slack';
const TOKENS = { botToken: FAKE_BOT_TOKEN, appToken: FAKE_APP_TOKEN };
const call = (r: SlackRig, method: string, url: string, payload?: object) =>
  r.app.inject({ method: method as 'GET', url, ...(payload !== undefined ? { payload } : {}) });
const overview = async (r: SlackRig): Promise<SlackOverview> =>
  SlackOverview.parse((await call(r, 'GET', BASE)).json());
const connected = (r: SlackRig) => waitFor(() => r.logs.join('').includes('"state":"connected"'));

describe('/api/slack', () => {
  it('without tokens the connection is off and nothing is dialled', async () => {
    const r = await slackRig({ tokens: false });
    expect(await overview(r)).toEqual({
      secureStoreAvailable: true,
      botTokenStored: false,
      appTokenStored: false,
      state: 'off',
      workspace: null,
      problem: null,
      allowedEmails: [AYSE.email],
    });
    expectApiError(await call(r, 'POST', `${BASE}/test`), 409, 'conflict');
    expect(r.slack.calls).toHaveLength(0);
  });

  it('two tokens are saved together and the connection opens; removing them closes it', async () => {
    const r = await slackRig({ tokens: false });
    const saved = await call(r, 'PUT', `${BASE}/tokens`, TOKENS);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(SlackOverview.parse(saved.json())).toMatchObject({
      botTokenStored: true,
      appTokenStored: true,
      state: 'connecting',
    });
    await connected(r);
    expect(await overview(r)).toMatchObject({ state: 'connected', workspace: 'Uydurma Takım' });
    expect(r.secrets.values.get('slack-bot-token')).toBe(FAKE_BOT_TOKEN);
    expect(r.secrets.values.get('slack-app-token')).toBe(FAKE_APP_TOKEN);

    const tested = SlackTestResponse.parse((await call(r, 'POST', `${BASE}/test`)).json());
    expect(tested).toEqual({
      ok: true,
      workspace: 'Uydurma Takım',
      botName: 'jarqa_studio',
      problem: null,
      // O3: the scopes Slack names for the token cover the manifest's.
      missingScopes: [],
    });
    // Asking is not connecting: still the one socket.
    expect(r.slack.opened()).toBe(1);

    const removed = await call(r, 'DELETE', `${BASE}/tokens`);
    expect(SlackOverview.parse(removed.json())).toMatchObject({
      state: 'off',
      botTokenStored: false,
      appTokenStored: false,
      // Who may use it is not a token: it stays for the next connection.
      allowedEmails: [AYSE.email],
    });
    await waitFor(() => r.slack.connections() === 0);
    expect([...r.secrets.values.keys()]).toEqual(['slack-allowed-emails']);
  });

  it('a token of the wrong kind is refused before anything is stored', async () => {
    const r = await slackRig({ tokens: false });
    for (const body of [
      { botToken: FAKE_APP_TOKEN, appToken: FAKE_APP_TOKEN },
      { botToken: FAKE_BOT_TOKEN, appToken: FAKE_BOT_TOKEN },
      { botToken: FAKE_BOT_TOKEN },
      { botToken: `${FAKE_BOT_TOKEN} x`, appToken: FAKE_APP_TOKEN },
      { ...TOKENS, extra: 1 },
    ]) {
      const res = await call(r, 'PUT', `${BASE}/tokens`, body);
      expectApiError(res, 400, 'validation_failed');
      expect(res.body).not.toContain(FAKE_BOT_TOKEN);
      expect(res.body).not.toContain(FAKE_APP_TOKEN);
    }
    expect(r.secrets.values.has('slack-bot-token')).toBe(false);
  });

  it('local: the list is required; the connection opens when somebody is on it', async () => {
    const r = await slackRig({ allowed: [] });
    expect(await overview(r)).toMatchObject({
      state: 'problem',
      problem: 'allow_list_empty',
      allowedEmails: [],
    });
    expect(r.slack.opened()).toBe(0);
    expectApiError(
      await call(r, 'PUT', `${BASE}/allowed`, { emails: ['adres değil'] }),
      400,
      'validation_failed',
    );
    const saved = await call(r, 'PUT', `${BASE}/allowed`, {
      emails: [' Ayse@Example.test ', AYSE.email, BORA.email],
    });
    expect(SlackOverview.parse(saved.json()).allowedEmails).toEqual([AYSE.email, BORA.email]);
    await connected(r);
    // Taking somebody off the list works at once: the list is read on every message.
    await call(r, 'PUT', `${BASE}/allowed`, { emails: [AYSE.email] });
    r.slack.mention({ user: BORA.id, channel: CHANNEL, text: at('hâlâ yazabilir miyim') });
    await waitFor(() => r.slack.ephemerals.length === 1);
    expect(r.provider.calls).toHaveLength(0);
    // Nobody left: the connection is closed.
    await call(r, 'PUT', `${BASE}/allowed`, { emails: [] });
    await waitFor(() => r.slack.connections() === 0);
    expect(await overview(r)).toMatchObject({ state: 'problem', problem: 'allow_list_empty' });
  });

  it('"Bağlantıyı dene" says which token Slack refuses, or that Slack is away', async () => {
    const r = await slackRig({ connect: false });
    await connected(r);
    const test = async () =>
      SlackTestResponse.parse((await call(r, 'POST', `${BASE}/test`)).json());
    r.secrets.values.set('slack-bot-token', 'xoxb-baska-bir-belirtec-0000');
    expect(await test()).toMatchObject({ ok: false, problem: 'bot_token_rejected' });
    r.secrets.values.set('slack-bot-token', FAKE_BOT_TOKEN);
    r.secrets.values.set('slack-app-token', 'xapp-baska-bir-belirtec-0000');
    expect(await test()).toMatchObject({ ok: false, problem: 'app_token_rejected' });
    r.secrets.values.set('slack-app-token', FAKE_APP_TOKEN);
    r.slack.faults.push({ method: 'auth.test', error: 'missing_scope' });
    expect(await test()).toMatchObject({ ok: false, problem: 'scope_missing' });
    r.slack.faults.push({ method: 'auth.test', status: 503, times: 2 });
    expect(await test()).toMatchObject({ ok: false, problem: 'unreachable' });
    r.slack.faults.push({ method: 'auth.test', status: 429, retryAfterSec: 120 });
    expect(await test()).toMatchObject({ ok: false, problem: 'rate_limited' });
  });

  it('a refused bot token is a state of the card, not an error of the server', async () => {
    const r = await slackRig({ tokens: false });
    await call(r, 'PUT', `${BASE}/tokens`, {
      ...TOKENS,
      botToken: 'xoxb-iptal-edilmis-belirtec-1',
    });
    await waitFor(() => r.logs.join('').includes('"problem":"bot_token_rejected"'));
    expect(await overview(r)).toMatchObject({ state: 'problem', problem: 'bot_token_rejected' });
    expect(r.slack.opened()).toBe(0);
  });

  it('without a secret store nothing can be saved', async () => {
    const r = await slackRig({ tokens: false });
    r.secrets.available = false;
    expectApiError(await call(r, 'PUT', `${BASE}/tokens`, TOKENS), 503, 'provider_unavailable');
    expect((await overview(r)).secureStoreAvailable).toBe(false);
  });

  it('the manifest: Socket Mode, interactivity, the narrowest scopes, no channel history', async () => {
    const r = await slackRig({ tokens: false });
    const { manifest } = SlackManifestResponse.parse(
      (await call(r, 'GET', `${BASE}/manifest`)).json(),
    );
    const parsed = JSON.parse(manifest) as {
      display_information: { name: string; description: string };
      features: { bot_user: { display_name: string }; app_home: Record<string, boolean> };
      oauth_config: { scopes: { bot: string[] } };
      settings: {
        socket_mode_enabled: boolean;
        interactivity: Record<string, unknown>;
        event_subscriptions: Record<string, unknown>;
      };
    };
    expect(parsed.display_information.name).toBe('JARQA Studio');
    // Slack's limits: a name of 35, a description of 140 characters.
    expect(parsed.display_information.description.length).toBeLessThanOrEqual(140);
    expect(parsed.features.bot_user.display_name).toBe('JARQA Studio');
    expect(parsed.features.app_home.messages_tab_enabled).toBe(true);
    expect(parsed.features.app_home.messages_tab_read_only_enabled).toBe(false);
    expect(parsed.settings.socket_mode_enabled).toBe(true);
    // No address anywhere: Studio is not reachable from Slack's side.
    expect(parsed.settings.interactivity).toEqual({ is_enabled: true });
    expect(parsed.settings.event_subscriptions).toEqual({ bot_events: [...SLACK_BOT_EVENTS] });
    expect(parsed.oauth_config.scopes.bot).toEqual([...SLACK_BOT_SCOPES]);
    // O3: `channels:read` / `groups:read` only tell whom a channel is shared with
    // (`conversations.info`); they read no message.
    expect(parsed.oauth_config.scopes.bot).toEqual([
      'app_mentions:read',
      'channels:read',
      'chat:write',
      'groups:read',
      'im:history',
      'reactions:write',
      'users:read',
      'users:read.email',
    ]);
    expect(manifest).not.toMatch(/history(?<!im:history)|request_url|https?:/);
  });
});

describe('the tokens appear nowhere', () => {
  it('not in an answer, a log line, an event, a table or a request’s fields', async () => {
    const r = await slackRig({ tokens: false });
    const answers: string[] = [];
    const keep = async (method: string, url: string, payload?: object) => {
      const res = await call(r, method, url, payload);
      answers.push(res.body, JSON.stringify(res.headers));
    };
    await keep('PUT', `${BASE}/tokens`, TOKENS);
    await connected(r);
    await keep('GET', BASE);
    await keep('POST', `${BASE}/test`);
    await keep('GET', `${BASE}/manifest`);
    const { ts } = r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('iş') });
    await waitFor(() => r.thread(ts).length === 2);
    // A failure too: what the client throws must not carry the header.
    r.slack.faults.push({ method: 'chat.postMessage', drop: true, times: 2 });
    r.slack.mention({ user: AYSE.id, channel: CHANNEL, text: at('kesilen iş') });
    await waitFor(() => r.logs.join('').includes('slack post failed'));
    await keep('DELETE', `${BASE}/tokens`);

    const sqlite = r.app.studio.database.sqlite;
    const tables = (
      sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
        name: string;
      }[]
    ).map(({ name }) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()));
    const everything = [
      ...answers,
      r.logs.join(''),
      JSON.stringify(r.events),
      ...tables,
      JSON.stringify(r.slack.calls.map((item) => item.args)),
      JSON.stringify(r.slack.messages),
    ].join('\n');
    for (const token of [FAKE_BOT_TOKEN, FAKE_APP_TOKEN]) {
      expect(everything).not.toContain(token);
      expect(everything).not.toContain(token.slice(5));
    }
    // And each call carried the token of its own kind, as a header.
    expect(r.slack.calls.length).toBeGreaterThan(8);
    for (const item of r.slack.calls)
      expect(item.auth, item.method).toBe(item.method === 'apps.connections.open' ? 'app' : 'bot');
  });
});

describe('where Studio may reach Slack', () => {
  it('the real address, or the loopback only in test mode', () => {
    const token = async () => null;
    expect(
      () => new SlackClient({ apiBase: 'https://slack.com/api', testMode: false, token }),
    ).not.toThrow();
    expect(
      () => new SlackClient({ apiBase: 'http://127.0.0.1:5000', testMode: true, token }),
    ).not.toThrow();
    for (const [apiBase, testMode] of [
      ['http://127.0.0.1:5000', false],
      ['https://slack.example.test/api', true],
      ['http://10.0.0.5:5000', true],
      ['http://127.0.0.1:5000/x', true],
    ] as const)
      expect(() => new SlackClient({ apiBase, testMode, token }), apiBase).toThrow();
  });

  it('a socket only to Slack’s own hosts (wss), or to the loopback in test mode', () => {
    expect(socketAddressAllowed('wss://wss-primary.slack.com/link/?ticket=1', false)).toBe(true);
    expect(socketAddressAllowed('wss://wss.slack.com/link/?ticket=1', false)).toBe(true);
    expect(socketAddressAllowed('ws://127.0.0.1:5000/link/?ticket=1', true)).toBe(true);
    for (const address of [
      'ws://127.0.0.1:5000/link/',
      'ws://wss.slack.com/link/',
      'wss://slack.com.example.test/link/',
      'wss://notslack.com/link/',
      'https://wss.slack.com/',
      'not an address',
    ])
      expect(socketAddressAllowed(address, false), address).toBe(false);
    expect(socketAddressAllowed('ws://10.0.0.5:5000/link/', true)).toBe(false);
  });
});
