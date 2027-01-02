import { describe, expect, it } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import {
  APP_TOKEN,
  BOT_TOKEN,
  MANIFEST,
  slackConnected,
  slackOverview,
  slackTest,
} from '../test/slack';
import { createSlackApi, SLACK_TEST_TIMEOUT_MS } from './slack';

const apiWith = withFetch(createSlackApi);

describe('slack api', () => {
  it('reads the overview and the manifest', async () => {
    const overview = apiWith(() => json(slackOverview()));
    await expect(overview.api.overview()).resolves.toEqual(slackOverview());
    expect(call(overview.fetch)).toMatchObject({ url: '/api/slack', method: 'GET' });

    const manifest = apiWith(() => json({ manifest: MANIFEST }));
    await expect(manifest.api.manifest()).resolves.toEqual({ manifest: MANIFEST });
    expect(call(manifest.fetch)).toMatchObject({ url: '/api/slack/manifest', method: 'GET' });
  });

  it('saves the two tokens together; the values are only in the request body', async () => {
    const saved = apiWith(() => json(slackConnected({ state: 'connecting', workspace: null })));
    const answer = await saved.api.saveTokens({ botToken: BOT_TOKEN, appToken: APP_TOKEN });
    expect(JSON.stringify(answer)).not.toContain('xoxb');
    expect(call(saved.fetch)).toEqual({
      url: '/api/slack/tokens',
      method: 'PUT',
      body: { botToken: BOT_TOKEN, appToken: APP_TOKEN },
    });

    const removed = apiWith(() => json(slackOverview()));
    await expect(removed.api.removeTokens()).resolves.toEqual(slackOverview());
    expect(call(removed.fetch)).toEqual({
      url: '/api/slack/tokens',
      method: 'DELETE',
      body: undefined,
    });
  });

  it('saves who may use it', async () => {
    const body = slackOverview({ allowedEmails: ['ayse@example.test', 'bora@example.test'] });
    const { api, fetch } = apiWith(() => json(body));
    await expect(api.saveAllowed(['ayse@example.test', 'bora@example.test'])).resolves.toEqual(
      body,
    );
    expect(call(fetch)).toEqual({
      url: '/api/slack/allowed',
      method: 'PUT',
      body: { emails: ['ayse@example.test', 'bora@example.test'] },
    });
  });

  it('asks for the test without a body; a refusal by Slack is an answer, not an error', async () => {
    const refused = slackTest({
      ok: false,
      workspace: null,
      botName: null,
      problem: 'bot_token_rejected',
    });
    const { api, fetch } = apiWith(() => json(refused));
    await expect(api.test()).resolves.toEqual(refused);
    expect(call(fetch)).toEqual({ url: '/api/slack/test', method: 'POST', body: undefined });
    expect(SLACK_TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
  });

  it('a Test mühendisi’s write is the server’s refusal', async () => {
    const { api } = apiWith(() => apiError(403, 'role_forbidden'));
    await expect(api.removeTokens()).rejects.toMatchObject({ status: 403 });
  });
});
