import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../../api/client';
import { t } from '../../i18n';
import { APP_TOKEN, BOT_TOKEN, slackConnected, slackOverview } from '../../test/slack';
import { parseAllowed, parseTokens, slackFailure, stateBody, stateLabel } from './model';

describe('slack card model', () => {
  it('takes each token only in its own field', () => {
    expect(parseTokens(` ${BOT_TOKEN} `, APP_TOKEN)).toEqual({
      ok: true,
      tokens: { botToken: BOT_TOKEN, appToken: APP_TOKEN },
    });
    expect(parseTokens(APP_TOKEN, BOT_TOKEN)).toEqual({ ok: false, bot: true, app: true });
    expect(parseTokens(BOT_TOKEN, '')).toEqual({ ok: false, bot: false, app: true });
    expect(parseTokens(`${BOT_TOKEN} x`, APP_TOKEN)).toEqual({ ok: false, bot: true, app: false });
  });

  it('reads the list one address per line, or separated by commas and spaces', () => {
    expect(parseAllowed('Ayse@Example.test\n bora@example.test, ayse@example.test;')).toEqual({
      ok: true,
      emails: ['ayse@example.test', 'bora@example.test'],
    });
    expect(parseAllowed('  \n')).toEqual({ ok: true, emails: [] });
    expect(parseAllowed('ayse@example.test\nbora')).toEqual({
      ok: false,
      reason: 'invalid',
      entry: 'bora',
    });
    const many = Array.from({ length: 101 }, (_, n) => `kisi${n}@example.test`).join('\n');
    expect(parseAllowed(many)).toEqual({ ok: false, reason: 'tooMany' });
  });

  it('says the state in the pill and the reason under it', () => {
    expect(stateLabel(slackOverview())).toBe('Bağlı değil');
    expect(stateLabel(slackConnected())).toBe('Bağlı · Uydurma Takım');
    expect(stateLabel(slackConnected({ workspace: null }))).toBe('Bağlı');
    expect(stateLabel(slackConnected({ state: 'connecting' }))).toBe('Bağlanıyor');
    const problem = slackConnected({ state: 'problem', problem: 'socket_mode_off' });
    expect(stateLabel(problem)).toBe('Bağlanamıyor');
    expect(stateBody(problem)).toBe(t('slack.problem.socket_mode_off'));
    expect(stateBody(slackOverview({ botTokenStored: true }))).toContain('biri eksik');
    expect(stateBody(slackOverview())).toContain('iki belirteç');
  });

  it('a failure that repeats a token is shown without it', () => {
    const cause = new ApiClientError('api', `refused ${BOT_TOKEN} and ${APP_TOKEN}`, {
      status: 400,
      code: 'unknown',
      serverCode: 'x',
      requestId: 'r',
    });
    const failure = slackFailure('Kaydedilemedi', cause, [BOT_TOKEN, APP_TOKEN]);
    expect(JSON.stringify(failure)).not.toContain(BOT_TOKEN);
    expect(JSON.stringify(failure)).not.toContain(APP_TOKEN);
  });
});
