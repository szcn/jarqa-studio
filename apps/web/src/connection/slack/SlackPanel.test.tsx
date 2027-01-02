import type { SlackOverview } from '@studio/contracts';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { queryClient } from '../../api/queries';
import { slackApi } from '../../api/slack';
import { SLACK_CONNECTING_POLL_MS } from '../../api/slackQueries';
import { t } from '../../i18n';
import { asRole, resetRole, type RoleKind } from '../../test/roles';
import {
  APP_TOKEN,
  BOT_TOKEN,
  MANIFEST,
  slackConnected,
  slackOverview,
  slackTest,
} from '../../test/slack';
import { SlackPanel } from './SlackPanel';

function mount(data: SlackOverview | Error = slackOverview(), role: RoleKind = 'none') {
  asRole(role, role === 'none' ? { mode: 'local' } : {});
  const overview = vi
    .spyOn(slackApi, 'overview')
    .mockImplementation(() =>
      data instanceof Error ? Promise.reject(data) : Promise.resolve(data),
    );
  const manifest = vi.spyOn(slackApi, 'manifest').mockResolvedValue({ manifest: MANIFEST });
  render(<SlackPanel />);
  return { overview, manifest, user: userEvent.setup() };
}

const state = () => screen.getByTestId('slack-state');
const type = (testId: string, value: string) =>
  fireEvent.input(screen.getByTestId(testId), { target: { value } });
const isDisabled = (testId: string) => screen.getByTestId(testId).matches(':disabled');

/** Everything of this page a token could leak into. */
function leakSurfaces(): string {
  const storage = (area: Storage) =>
    Array.from({ length: area.length }, (_, i) => {
      const key = area.key(i) ?? '';
      return `${key}=${area.getItem(key) ?? ''}`;
    }).join('\n');
  return [
    document.documentElement.outerHTML,
    ...[...document.querySelectorAll('input, textarea')].map((e) => (e as HTMLInputElement).value),
    storage(localStorage),
    storage(sessionStorage),
    document.cookie,
    location.href,
    JSON.stringify([
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => [query.queryKey, query.state]),
      queryClient
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ]),
  ].join('\n');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetRole();
});

describe('SlackPanel', () => {
  it('without tokens: says so, offers the two fields and the steps with the manifest', async () => {
    mount();
    await waitFor(() => expect(state().textContent).toBe('Bağlı değil'));
    expect(screen.getByTestId('slack-state-body').textContent).toBe(t('slack.body.off'));
    expect(screen.getByLabelText('Bot belirteci')).toHaveProperty('type', 'password');
    expect(screen.getByLabelText('Uygulama belirteci')).toHaveProperty('type', 'password');
    // Nothing to try or remove yet; saving needs both fields.
    expect(isDisabled('slack-test')).toBe(true);
    expect(screen.queryByTestId('slack-remove')).toBeNull();
    expect(isDisabled('slack-save')).toBe(true);
    type('slack-bot-token', BOT_TOKEN);
    expect(isDisabled('slack-save')).toBe(true);
    type('slack-app-token', APP_TOKEN);
    expect(isDisabled('slack-save')).toBe(false);

    const steps = screen.getByTestId('slack-steps');
    expect(within(steps).getAllByRole('listitem')).toHaveLength(6);
    await waitFor(() => expect(steps.textContent).toContain('socket_mode_enabled'));
    expect(within(steps).getByRole('button', { name: 'Bildirimi kopyala' })).toBeTruthy();
  });

  it('saves the two tokens: sent once, gone from the page, the state follows the server', async () => {
    const { user } = mount();
    await waitFor(() => expect(state().textContent).toBe('Bağlı değil'));
    const save = vi
      .spyOn(slackApi, 'saveTokens')
      .mockResolvedValue(slackConnected({ state: 'connecting', workspace: null }));
    type('slack-bot-token', ` ${BOT_TOKEN} `);
    type('slack-app-token', APP_TOKEN);
    await user.click(screen.getByTestId('slack-save'));
    await waitFor(() => expect(state().textContent).toBe('Bağlanıyor'));
    expect(save).toHaveBeenCalledExactlyOnceWith({ botToken: BOT_TOKEN, appToken: APP_TOKEN });
    expect(screen.getByTestId('slack-notice').textContent).toBe(t('slack.tokens.saved'));
    expect(screen.queryByTestId('slack-tokens-form')).toBeNull();
    for (const token of [BOT_TOKEN, APP_TOKEN]) expect(leakSurfaces()).not.toContain(token);
  });

  it('a token in the wrong field is not sent; the field says what it expects', async () => {
    const { user } = mount();
    await waitFor(() => expect(state().textContent).toBe('Bağlı değil'));
    const save = vi.spyOn(slackApi, 'saveTokens');
    type('slack-bot-token', APP_TOKEN);
    type('slack-app-token', APP_TOKEN);
    await user.click(screen.getByTestId('slack-save'));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(t('slack.tokens.botInvalid'));
    expect(leakSurfaces()).not.toContain(APP_TOKEN);
  });

  it('a failed save says why without repeating a token, and reads what is stored', async () => {
    const { user, overview } = mount();
    await waitFor(() => expect(state().textContent).toBe('Bağlı değil'));
    vi.spyOn(slackApi, 'saveTokens').mockRejectedValue(
      new ApiClientError('api', `refused: ${BOT_TOKEN}`, {
        status: 503,
        code: 'unknown',
        serverCode: 'provider_unavailable',
        requestId: 'r',
      }),
    );
    type('slack-bot-token', BOT_TOKEN);
    type('slack-app-token', APP_TOKEN);
    const reads = overview.mock.calls.length;
    await user.click(screen.getByTestId('slack-save'));
    await waitFor(() => expect(screen.getByTestId('slack-tokens-error')).toBeTruthy());
    expect(screen.getByTestId('slack-tokens-error').textContent).toContain(
      t('slack.tokens.saveError'),
    );
    expect(leakSurfaces()).not.toContain(BOT_TOKEN);
    await waitFor(() => expect(overview.mock.calls.length).toBeGreaterThan(reads));
  });

  it('connected: names the workspace; "Bağlantıyı dene" shows Slack’s answer', async () => {
    const { user } = mount(slackConnected());
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
    expect(state().getAttribute('data-state')).toBe('connected');
    expect(screen.queryByTestId('slack-tokens-form')).toBeNull();

    const test = vi.spyOn(slackApi, 'test').mockResolvedValue(slackTest());
    await user.click(screen.getByTestId('slack-test'));
    const result = await screen.findByTestId('slack-test-result');
    expect(result.getAttribute('data-ok')).toBe('true');
    expect(result.textContent).toContain('Uydurma Takım');
    expect(result.textContent).toContain('jarqa_studio');

    test.mockResolvedValue(
      slackTest({ ok: false, workspace: null, botName: null, problem: 'app_token_rejected' }),
    );
    await user.click(screen.getByTestId('slack-test'));
    await waitFor(() =>
      expect(screen.getByTestId('slack-test-result').getAttribute('data-ok')).toBe('false'),
    );
    expect(screen.getByTestId('slack-test-result').textContent).toContain(
      t('slack.problem.app_token_rejected'),
    );
  });

  it('O3: "Bağlantıyı dene" names the missing scopes, and says when they are not known', async () => {
    const { user } = mount(slackConnected());
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
    const test = vi.spyOn(slackApi, 'test').mockResolvedValue(
      slackTest({
        ok: false,
        problem: 'scope_missing',
        missingScopes: ['channels:read', 'groups:read'],
      }),
    );
    await user.click(screen.getByTestId('slack-test'));
    const result = await screen.findByTestId('slack-test-result');
    expect(result.getAttribute('data-ok')).toBe('false');
    expect(result.textContent).toContain(t('slack.problem.scope_missing'));
    expect(result.textContent).toContain('Eksik izinler: channels:read, groups:read.');

    test.mockResolvedValue(slackTest({ missingScopes: null }));
    await user.click(screen.getByTestId('slack-test'));
    await waitFor(() =>
      expect(screen.getByTestId('slack-test-result').getAttribute('data-ok')).toBe('true'),
    );
    expect(screen.getByTestId('slack-test-result').textContent).toContain(
      'Eksik izin olup olmadığı bilinmiyor.',
    );
    // All there: nothing is added to the answer.
    test.mockResolvedValue(slackTest());
    await user.click(screen.getByTestId('slack-test'));
    await waitFor(() =>
      expect(screen.getByTestId('slack-test-result').textContent).not.toContain('izin'),
    );
  });

  it('a problem is said in one sentence, the same one the server words', async () => {
    mount(slackConnected({ state: 'problem', workspace: null, problem: 'bot_token_rejected' }));
    await waitFor(() => expect(state().textContent).toBe('Bağlanamıyor'));
    expect(screen.getByTestId('slack-state-body').textContent).toBe(
      t('slack.problem.bot_token_rejected'),
    );
  });

  it('while connecting the card asks again by itself, and rests once connected', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { overview } = mount(slackConnected({ state: 'connecting', workspace: null }));
    await waitFor(() => expect(state().textContent).toBe('Bağlanıyor'));
    overview.mockResolvedValue(slackConnected());
    await act(() => vi.advanceTimersByTimeAsync(SLACK_CONNECTING_POLL_MS + 50));
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
    const reads = overview.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(SLACK_CONNECTING_POLL_MS * 3));
    expect(overview.mock.calls.length).toBe(reads);
  });

  it('removing asks first; Esc keeps the connection, confirming closes it', async () => {
    const { user } = mount(slackConnected());
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
    const remove = vi.spyOn(slackApi, 'removeTokens').mockResolvedValue(slackOverview());
    await user.click(screen.getByTestId('slack-remove'));
    const confirm = screen.getByTestId('slack-remove-confirm');
    expect(confirm.getAttribute('role')).toBe('alertdialog');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('slack-remove-confirm')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('slack-remove')));

    await user.click(screen.getByTestId('slack-remove'));
    await user.click(
      within(screen.getByTestId('slack-remove-confirm')).getByRole('button', { name: 'Kaldır' }),
    );
    await waitFor(() => expect(state().textContent).toBe('Bağlı değil'));
    expect(screen.getByTestId('slack-notice').textContent).toBe(t('slack.tokens.removed'));
    expect(screen.getByTestId('slack-tokens-form')).toBeTruthy();
  });

  it('replacing opens the two fields and can be given up', async () => {
    const { user } = mount(slackConnected());
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
    await user.click(screen.getByTestId('slack-replace'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('slack-bot-token')));
    type('slack-bot-token', BOT_TOKEN);
    await user.click(screen.getByTestId('slack-cancel'));
    expect(screen.queryByTestId('slack-tokens-form')).toBeNull();
    expect(leakSurfaces()).not.toContain(BOT_TOKEN);
  });

  it('local: "Kimler kullanabilir" is saved as a clean list; a bad entry is named', async () => {
    const { user } = mount(slackConnected());
    const input = (await screen.findByTestId('slack-allowed-input')) as HTMLTextAreaElement;
    expect(input.value).toBe('ayse@example.test');
    expect(isDisabled('slack-allowed-save')).toBe(true);
    const save = vi
      .spyOn(slackApi, 'saveAllowed')
      .mockImplementation(async (emails) => slackConnected({ allowedEmails: emails }));

    await user.type(input, '\nbora');
    await user.click(screen.getByTestId('slack-allowed-save'));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('“bora” bir e-posta adresi değil.');

    await user.type(input, '@Example.test');
    await user.click(screen.getByTestId('slack-allowed-save'));
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith(['ayse@example.test', 'bora@example.test']),
    );
    await waitFor(() => expect(input.value).toBe('ayse@example.test\nbora@example.test'));
    expect(screen.getByTestId('slack-notice').textContent).toBe(t('slack.allowed.saved'));
  });

  it('local with an empty list: the card says the connection waits for it', async () => {
    mount(
      slackConnected({
        state: 'problem',
        workspace: null,
        problem: 'allow_list_empty',
        allowedEmails: [],
      }),
    );
    await waitFor(() => expect(state().textContent).toBe('Bağlanamıyor'));
    expect(screen.getByTestId('slack-state-body').textContent).toBe(
      t('slack.problem.allow_list_empty'),
    );
    expect((screen.getByTestId('slack-allowed-input') as HTMLTextAreaElement).value).toBe('');
  });

  it('shared installation: no list; an administrator writes', async () => {
    mount(slackConnected({ allowedEmails: null }), 'admin');
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
    expect(screen.queryByTestId('slack-allowed')).toBeNull();
    expect(screen.getByTestId('slack-pod-people').textContent).toBe(t('slack.podPeople'));
    expect(screen.getByTestId('slack-test')).toBeTruthy();
    expect(screen.getByTestId('slack-remove')).toBeTruthy();
  });

  it('a Test mühendisi sees the state and no way to change it (K-429)', async () => {
    const { manifest } = mount(slackOverview({ allowedEmails: null }), 'tester');
    await waitFor(() => expect(state().textContent).toBe('Bağlı değil'));
    for (const testId of [
      'slack-test',
      'slack-replace',
      'slack-remove',
      'slack-tokens-form',
      'slack-steps',
    ])
      expect(screen.queryByTestId(testId), testId).toBeNull();
    expect(screen.getByTestId('slack-read-only').textContent).toBe(t('slack.readOnly'));
    expect(manifest).not.toHaveBeenCalled();
  });

  it('without a secret store nothing can be entered', async () => {
    mount(slackOverview({ secureStoreAvailable: false }));
    await waitFor(() => expect(screen.getByTestId('slack-no-store')).toBeTruthy());
    expect(screen.queryByTestId('slack-tokens-form')).toBeNull();
    expect(screen.queryByTestId('slack-allowed-save')).toBeNull();
  });

  it('a failed read is said and can be tried again', async () => {
    const { overview, user } = mount(new ApiClientError('network', 'no answer'));
    await waitFor(() => expect(screen.getByTestId('slack-load-error')).toBeTruthy());
    overview.mockResolvedValue(slackConnected());
    await user.click(screen.getByTestId('slack-retry'));
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
  });

  it('every control has a name and is reached with the keyboard in order', async () => {
    const { user } = mount(slackConnected());
    await waitFor(() => expect(state().textContent).toBe('Bağlı · Uydurma Takım'));
    await waitFor(() => expect(screen.getByTestId('slack-steps').textContent).toContain('{'));
    const panel = screen.getByTestId('slack-panel');
    for (const control of panel.querySelectorAll('button, input, textarea'))
      expect(
        control.textContent !== '' ||
          control.getAttribute('aria-label') !== null ||
          (control as HTMLInputElement).labels?.length,
        control.outerHTML,
      ).toBeTruthy();
    const order: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await user.tab();
      order.push(document.activeElement?.getAttribute('data-testid') ?? '');
    }
    expect(order).toEqual(['slack-test', 'slack-replace', 'slack-remove', 'slack-allowed-input']);
  });
});
