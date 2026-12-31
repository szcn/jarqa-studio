import {
  APP_ACQUIRE_TEXT,
  AppBuildAccessCode,
  type AppBuildsOverview,
  type DeploymentFacts,
  type ExecutionEvent,
} from '@studio/contracts';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appBuildsApi } from '../../api/appBuilds';
import { refreshAppBuilds, startAppBuildSync } from '../../api/appBuildsQueries';
import { ApiClientError } from '../../api/client';
import { deploymentApi } from '../../api/deployment';
import { queryClient } from '../../api/queries';
import { t } from '../../i18n';
import { ANDROID_SLUG, appBuildAccess, appBuildsOverview, IOS_SLUG } from '../../test/appBuilds';
import { runEvent } from '../../test/runs';
import { initialConnectionState } from '../machine';
import { useConnection } from '../monitor';
import { BitrisePanel } from './BitrisePanel';

const TOKEN = 'synthetic-bitrise-token-7731';

function facts(localMobile: boolean): DeploymentFacts {
  return {
    mode: localMobile ? 'local' : 'pod',
    identity: { required: false, present: false, user: null },
    provider: { tokenRequired: false, tokenPresent: false, account: null },
    capabilities: { visibleBrowser: true, localMobile, localPaths: true },
  };
}

function mount(data: AppBuildsOverview | Error = appBuildsOverview(), localMobile = true) {
  vi.spyOn(deploymentApi, 'me').mockResolvedValue(facts(localMobile));
  const overview = vi
    .spyOn(appBuildsApi, 'overview')
    .mockImplementation(() =>
      data instanceof Error ? Promise.reject(data) : Promise.resolve(data),
    );
  render(<BitrisePanel />);
  return { overview, user: userEvent.setup() };
}

/** An answer the test gives when it wants to, so two requests can overlap. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const lostAnswer = () => new ApiClientError('timeout', 'No answer: /api/app-builds/token');
const isDisabled = (testId: string) => screen.getByTestId(testId).matches(':disabled');
const accessShown = () => screen.queryByTestId(`bitrise-access-${ANDROID_SLUG}`) !== null;

/** What the server says now, read again by the panel. */
async function serverSays(
  overview: ReturnType<typeof mount>['overview'],
  tokenStored: boolean,
  status: string,
) {
  overview.mockResolvedValue(appBuildsOverview({ tokenStored }));
  act(() => refreshAppBuilds());
  await waitFor(() => expect(screen.getByTestId('bitrise-token-status').textContent).toBe(status));
}

const failure = (status: number, message: string) =>
  new ApiClientError('api', message, { status, code: 'unknown', serverCode: 'x', requestId: 'r' });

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

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
});

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('Bitrise panel: states', () => {
  it('feature off: says how to turn it on, offers no token field, test or application', async () => {
    mount(appBuildsOverview({ enabled: false, tokenStored: false, apps: [] }));
    const off = await screen.findByTestId('bitrise-disabled');
    expect(off.textContent).toContain('STUDIO_MOBILE_BUILDS_FILE');
    for (const id of ['bitrise-token', 'bitrise-test', 'bitrise-replace', 'bitrise-apps'])
      expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByTestId('bitrise-token-status')).toBeNull();
  });

  it('feature off with a token left behind: the token can still be removed, not replaced', async () => {
    mount(appBuildsOverview({ enabled: false, apps: [] }));
    expect(await screen.findByTestId('bitrise-remove')).toBeTruthy();
    expect(screen.getByTestId('bitrise-token-body').textContent).toBe(
      t('appBuilds.connection.token.storedDisabledBody'),
    );
    expect(screen.queryByTestId('bitrise-replace')).toBeNull();
    expect(screen.queryByTestId('bitrise-test')).toBeNull();
  });

  it('no secure store: says why and offers no token field', async () => {
    mount(appBuildsOverview({ tokenStored: false, secureStoreAvailable: false }));
    expect((await screen.findByTestId('bitrise-no-store')).textContent).toContain(
      t('appBuilds.connection.noStoreTitle'),
    );
    expect(screen.queryByTestId('bitrise-token')).toBeNull();
    expect(screen.getByTestId('bitrise-test').hasAttribute('disabled')).toBe(true);
    // The applications are the server's own file and are still told.
    expect(screen.getByTestId(`bitrise-app-${ANDROID_SLUG}`)).toBeTruthy();
  });

  it('no token: the field is there, the access test is not possible', async () => {
    mount(appBuildsOverview({ tokenStored: false }));
    const field = (await screen.findByTestId('bitrise-token')) as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.value).toBe('');
    expect(screen.getByTestId('bitrise-token-status').textContent).toBe('Belirteç yok');
    expect(screen.getByTestId('bitrise-save').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('bitrise-test').hasAttribute('disabled')).toBe(true);
    expect(screen.queryByTestId('bitrise-remove')).toBeNull();
  });

  it('a stored token: says so, shows no value and no field until "replace"', async () => {
    const { user } = mount();
    expect((await screen.findByTestId('bitrise-token-status')).textContent).toBe(
      'Belirteç kayıtlı',
    );
    expect(document.querySelectorAll('input')).toHaveLength(0);
    await user.click(screen.getByTestId('bitrise-replace'));
    const field = screen.getByTestId('bitrise-token') as HTMLInputElement;
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('');
    await user.type(field, TOKEN);
    await user.click(screen.getByTestId('bitrise-cancel'));
    expect(screen.queryByTestId('bitrise-token')).toBeNull();
    expect(field.value).toBe('');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('bitrise-replace')));
  });

  it('lists the applications with their platform and allowed packages; iOS says it is not supported', async () => {
    mount();
    const android = await screen.findByTestId(`bitrise-app-${ANDROID_SLUG}`);
    expect(android.textContent).toContain('ornek-android');
    expect(android.textContent).toContain('Android');
    expect(android.textContent).toContain('com.ornek.test');
    expect(android.textContent).toContain('com.ornek.beta');
    expect(android.textContent).not.toContain(APP_ACQUIRE_TEXT.platform_desteklenmiyor);
    const ios = screen.getByTestId(`bitrise-app-${IOS_SLUG}`);
    expect(ios.textContent).toContain('com.ornek.ios.dev');
    expect(ios.textContent).toContain(APP_ACQUIRE_TEXT.platform_desteklenmiyor);
    // Nothing was tested yet, so no result is shown.
    expect(screen.queryByTestId(`bitrise-access-${ANDROID_SLUG}`)).toBeNull();
  });

  it('a failed read is an error with a retry, not "feature off"', async () => {
    const { overview, user } = mount(failure(404, 'bulunamadı'));
    expect(await screen.findByTestId('bitrise-load-error')).toBeTruthy();
    expect(screen.queryByTestId('bitrise-disabled')).toBeNull();
    overview.mockResolvedValue(appBuildsOverview());
    await user.click(screen.getByTestId('bitrise-retry'));
    expect(await screen.findByTestId('bitrise-token-status')).toBeTruthy();
  });

  it('says so while the server cannot be reached', () => {
    useConnection.setState({ ...initialConnectionState, health: 'failed' });
    const { overview } = mount();
    expect(screen.getByTestId('bitrise-offline')).toBeTruthy();
    expect(overview).not.toHaveBeenCalled();
  });

  it('a shared installation says that nothing can be installed there; a local one does not', async () => {
    mount(appBuildsOverview(), false);
    expect((await screen.findByTestId('setup-note-localMobile')).textContent).toBe(
      t('appBuilds.connection.podNote'),
    );
    // The note explains; the token can still be managed.
    expect(await screen.findByTestId('bitrise-replace')).toBeTruthy();
  });

  it('the local installation has no such note', async () => {
    mount();
    await screen.findByTestId('bitrise-token-status');
    await waitFor(() => expect(deploymentApi.me).toHaveBeenCalled());
    expect(screen.queryByTestId('setup-note-localMobile')).toBeNull();
  });
});

describe('Bitrise panel: token', () => {
  it('sends the trimmed token once, empties the field and leaves the value nowhere', async () => {
    const { overview, user } = mount(appBuildsOverview({ tokenStored: false }));
    const save = vi.spyOn(appBuildsApi, 'saveToken').mockResolvedValue({ tokenStored: true });
    const field = (await screen.findByTestId('bitrise-token')) as HTMLInputElement;
    await user.type(field, ` ${TOKEN} `);
    overview.mockResolvedValue(appBuildsOverview());
    await user.click(screen.getByTestId('bitrise-save'));
    expect(save.mock.calls).toEqual([[TOKEN]]);
    expect((await screen.findByTestId('bitrise-token-status')).textContent).toBe(
      'Belirteç kayıtlı',
    );
    expect(screen.getByTestId('bitrise-notice').textContent).toBe(
      t('appBuilds.connection.token.saved'),
    );
    expect(field.value).toBe('');
    expect(screen.queryByTestId('bitrise-token')).toBeNull();
    expect(leakSurfaces()).not.toContain(TOKEN);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('bitrise-test')));
  });

  it('a refused save: the field is empty, an answer that repeats the token is masked', async () => {
    const { overview, user } = mount(appBuildsOverview({ tokenStored: false }));
    vi.spyOn(appBuildsApi, 'saveToken').mockRejectedValue(
      new ApiClientError('api', `reddedildi: ${TOKEN}`, {
        status: 400,
        code: 'validation_failed',
        serverCode: 'validation_failed',
        details: [{ path: 'body.token', message: `geçersiz ${TOKEN}` }],
      }),
    );
    const field = (await screen.findByTestId('bitrise-token')) as HTMLInputElement;
    await user.type(field, TOKEN);
    const reads = overview.mock.calls.length;
    await user.click(screen.getByTestId('bitrise-save'));
    const error = await screen.findByTestId('bitrise-token-error');
    expect(error.textContent).toContain(t('appBuilds.connection.token.saveError'));
    expect(error.textContent).toContain('•••');
    expect(field.value).toBe('');
    expect(leakSurfaces()).not.toContain(TOKEN);
    // A lost answer may still have stored it: what is stored is read again.
    await waitFor(() => expect(overview.mock.calls.length).toBeGreaterThan(reads));
  });

  it('refuses a token the contract refuses, without a request and without keeping it', async () => {
    const { user } = mount(appBuildsOverview({ tokenStored: false }));
    const save = vi.spyOn(appBuildsApi, 'saveToken');
    const field = (await screen.findByTestId('bitrise-token')) as HTMLInputElement;
    await user.type(field, 'iki parça');
    await user.click(screen.getByTestId('bitrise-save'));
    expect(screen.getByText(t('appBuilds.connection.token.invalid'))).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    expect(field.value).toBe('');
  });

  it('replacing drops an earlier access result: it was the old token’s', async () => {
    const { user } = mount();
    vi.spyOn(appBuildsApi, 'test').mockResolvedValue(appBuildAccess('yetki_yok'));
    vi.spyOn(appBuildsApi, 'saveToken').mockResolvedValue({ tokenStored: true });
    await user.click(await screen.findByTestId('bitrise-test'));
    expect(await screen.findByTestId(`bitrise-access-${ANDROID_SLUG}`)).toBeTruthy();
    await user.click(screen.getByTestId('bitrise-replace'));
    await user.type(screen.getByTestId('bitrise-token'), TOKEN);
    await user.click(screen.getByTestId('bitrise-save'));
    await screen.findByTestId('bitrise-notice');
    expect(screen.queryByTestId(`bitrise-access-${ANDROID_SLUG}`)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('bitrise-test')));
  });

  it('removes after a confirmation; cancel sends nothing', async () => {
    const { overview, user } = mount();
    const remove = vi.spyOn(appBuildsApi, 'removeToken').mockResolvedValue({ tokenStored: false });
    await user.click(await screen.findByTestId('bitrise-remove'));
    await user.click(screen.getByTestId('bitrise-remove-confirm-cancel'));
    expect(remove).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('bitrise-remove')));

    await user.click(screen.getByTestId('bitrise-remove'));
    overview.mockResolvedValue(appBuildsOverview({ tokenStored: false }));
    await user.click(screen.getByTestId('bitrise-remove-confirm-accept'));
    expect(await screen.findByTestId('bitrise-token')).toBeTruthy();
    expect(screen.getByTestId('bitrise-token-status').textContent).toBe('Belirteç yok');
    expect(screen.getByTestId('bitrise-notice').textContent).toBe(
      t('appBuilds.connection.token.removed'),
    );
    // The focused button is gone; the focus is not lost to the page.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('bitrise-token')));
  });

  it('says when the token could not be removed; it stays shown as stored', async () => {
    const { user } = mount();
    vi.spyOn(appBuildsApi, 'removeToken').mockRejectedValue(failure(500, 'depo hatası'));
    await user.click(await screen.findByTestId('bitrise-remove'));
    await user.click(screen.getByTestId('bitrise-remove-confirm-accept'));
    expect((await screen.findByTestId('bitrise-error')).textContent).toContain(
      t('appBuilds.connection.token.removeError'),
    );
    expect(screen.getByTestId('bitrise-token-status').textContent).toBe('Belirteç kayıtlı');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('bitrise-remove')));
  });
});

describe('Bitrise panel: access test', () => {
  it.each(AppBuildAccessCode.options)('shows %s beside its application, in words', async (code) => {
    const { user } = mount();
    vi.spyOn(appBuildsApi, 'test').mockResolvedValue(appBuildAccess(code));
    await user.click(await screen.findByTestId('bitrise-test'));
    const shown = await screen.findByTestId(`bitrise-access-${ANDROID_SLUG}`);
    expect(shown.getAttribute('data-code')).toBe(code);
    expect(within(shown).getByTestId('bitrise-access-label').textContent).toBe(
      t(`appBuilds.connection.test.code.${code}`),
    );
    // The words of a refusal are the contract's.
    const body = within(shown).getByTestId('bitrise-access-body').textContent;
    if (code === 'yetki_yok' || code === 'bitrise_ulasilamadi')
      expect(body).toBe(APP_ACQUIRE_TEXT[code]);
    else expect(body).toBe(t(`appBuilds.connection.test.body.${code}`));
    // iOS is never asked and never drawn as accessible.
    expect(screen.getByTestId(`bitrise-access-${IOS_SLUG}`).getAttribute('data-code')).toBe(
      'denenmedi',
    );
    expect(screen.getByTestId('bitrise-tested-at')).toBeTruthy();
  });

  it('drops the result when the server says the token is gone (removed in another tab)', async () => {
    const { user, overview } = mount();
    vi.spyOn(appBuildsApi, 'test').mockResolvedValue(appBuildAccess('tamam'));
    await user.click(await screen.findByTestId('bitrise-test'));
    expect(await screen.findByTestId(`bitrise-access-${ANDROID_SLUG}`)).toBeTruthy();
    overview.mockResolvedValue(appBuildsOverview({ tokenStored: false }));
    act(() => refreshAppBuilds());
    await waitFor(() =>
      expect(screen.getByTestId('bitrise-token-status').textContent).toBe('Belirteç yok'),
    );
    expect(screen.queryByTestId(`bitrise-access-${ANDROID_SLUG}`)).toBeNull();
    expect(screen.queryByTestId('bitrise-tested-at')).toBeNull();
  });

  it('a failed request is an error and leaves no result', async () => {
    const { user } = mount();
    vi.spyOn(appBuildsApi, 'test').mockRejectedValue(failure(500, 'olmadı'));
    await user.click(await screen.findByTestId('bitrise-test'));
    expect((await screen.findByTestId('bitrise-error')).textContent).toContain(
      t('appBuilds.connection.test.error'),
    );
    expect(screen.queryByTestId(`bitrise-access-${ANDROID_SLUG}`)).toBeNull();
    expect(screen.queryByTestId('bitrise-tested-at')).toBeNull();
  });

  it('reads the overview again on app.build.changed', async () => {
    let emit: (event: ExecutionEvent) => void = () => {};
    const stop = startAppBuildSync({
      onEvent: (listener) => ((emit = listener), () => {}),
      onSyncNeeded: () => () => {},
      onBootChanged: () => () => {},
    });
    const { overview } = mount(appBuildsOverview({ tokenStored: false }));
    await screen.findByTestId('bitrise-token');
    overview.mockResolvedValue(appBuildsOverview());
    act(() =>
      emit(
        runEvent({
          type: 'app.build.changed',
          payload: {
            appBuildId: 'app-build-1',
            agentRunId: null,
            conversationId: null,
            state: 'running',
            code: null,
          },
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('bitrise-token-status').textContent).toBe('Belirteç kayıtlı'),
    );
    stop();
  });
});

/*
 * One request at a time, and a result only ever beside the token it was asked with: a late or a
 * lost answer must not make the old token's result look like the new one's.
 */
describe('Bitrise panel: overlapping and lost answers', () => {
  it('a new token cannot be saved while the old one is being tested; what was typed is kept', async () => {
    const { user } = mount();
    const answer = deferred<ReturnType<typeof appBuildAccess>>();
    vi.spyOn(appBuildsApi, 'test').mockReturnValue(answer.promise);
    const save = vi.spyOn(appBuildsApi, 'saveToken').mockResolvedValue({ tokenStored: true });
    await user.click(await screen.findByTestId('bitrise-replace'));
    const field = screen.getByTestId('bitrise-token') as HTMLInputElement;
    await user.type(field, TOKEN);
    await user.click(screen.getByTestId('bitrise-test'));
    expect(isDisabled('bitrise-save')).toBe(true);
    // Not by the keyboard either, and the text is not lost to a form that did not go.
    fireEvent.submit(screen.getByTestId('bitrise-token-form'));
    expect(save).not.toHaveBeenCalled();
    expect(field.value).toBe(TOKEN);

    answer.resolve(appBuildAccess('tamam'));
    await waitFor(() => expect(accessShown()).toBe(true));
    // Now it can, and the old token's result goes with it.
    await user.click(screen.getByTestId('bitrise-save'));
    await screen.findByTestId('bitrise-notice');
    expect(save.mock.calls).toEqual([[TOKEN]]);
    expect(accessShown()).toBe(false);
  });

  it.each(['result', 'failure'] as const)(
    'a late %s of a test is dropped when the token was found gone meanwhile',
    async (kind) => {
      const { user, overview } = mount();
      const answer = deferred<ReturnType<typeof appBuildAccess>>();
      vi.spyOn(appBuildsApi, 'test').mockReturnValue(answer.promise);
      await user.click(await screen.findByTestId('bitrise-test'));
      // Another tab removes the token and stores a new one.
      await serverSays(overview, false, 'Belirteç yok');
      await serverSays(overview, true, 'Belirteç kayıtlı');
      if (kind === 'result') answer.resolve(appBuildAccess('tamam'));
      else answer.reject(failure(500, 'olmadı'));
      await waitFor(() => expect(isDisabled('bitrise-test')).toBe(false));
      expect(accessShown()).toBe(false);
      expect(screen.queryByTestId('bitrise-error')).toBeNull();
    },
  );

  it('the old result is gone from the moment a new token is sent, also when the answer is lost', async () => {
    const { user } = mount();
    vi.spyOn(appBuildsApi, 'test').mockResolvedValue(appBuildAccess('tamam'));
    const answer = deferred<{ tokenStored: boolean }>();
    vi.spyOn(appBuildsApi, 'saveToken').mockReturnValue(answer.promise);
    await user.click(await screen.findByTestId('bitrise-test'));
    await waitFor(() => expect(accessShown()).toBe(true));
    await user.click(screen.getByTestId('bitrise-replace'));
    await user.type(screen.getByTestId('bitrise-token'), TOKEN);
    await user.click(screen.getByTestId('bitrise-save'));
    expect(accessShown()).toBe(false);
    // The server may have stored it; which token is there is not known, so neither is its access.
    answer.reject(lostAnswer());
    expect(await screen.findByTestId('bitrise-token-error')).toBeTruthy();
    expect(screen.getByTestId('bitrise-token-status').textContent).toBe('Belirteç kayıtlı');
    expect(accessShown()).toBe(false);
    expect(screen.queryByTestId('bitrise-tested-at')).toBeNull();
    expect(leakSurfaces()).not.toContain(TOKEN);
  });

  it('a result does not come back with the next token after the token was found gone', async () => {
    const { user, overview } = mount();
    vi.spyOn(appBuildsApi, 'test').mockResolvedValue(appBuildAccess('tamam'));
    await user.click(await screen.findByTestId('bitrise-test'));
    await waitFor(() => expect(accessShown()).toBe(true));
    await serverSays(overview, false, 'Belirteç yok');
    expect(accessShown()).toBe(false);
    await serverSays(overview, true, 'Belirteç kayıtlı');
    expect(accessShown()).toBe(false);
  });

  it('nothing else can be started while a token is being saved, and a failure stays on the page', async () => {
    const { user } = mount();
    const answer = deferred<{ tokenStored: boolean }>();
    vi.spyOn(appBuildsApi, 'saveToken').mockReturnValue(answer.promise);
    const remove = vi.spyOn(appBuildsApi, 'removeToken');
    const test = vi.spyOn(appBuildsApi, 'test');
    await user.click(await screen.findByTestId('bitrise-replace'));
    await user.type(screen.getByTestId('bitrise-token'), TOKEN);
    await user.click(screen.getByTestId('bitrise-save'));
    for (const id of ['bitrise-remove', 'bitrise-test', 'bitrise-replace', 'bitrise-cancel'])
      expect(isDisabled(id), id).toBe(true);
    await user.click(screen.getByTestId('bitrise-remove'));
    expect(screen.queryByTestId('bitrise-remove-confirm')).toBeNull();
    expect(screen.getByTestId('bitrise-token-form')).toBeTruthy();

    answer.reject(failure(500, 'depo hatası'));
    expect((await screen.findByTestId('bitrise-token-error')).textContent).toContain(
      t('appBuilds.connection.token.saveError'),
    );
    expect(isDisabled('bitrise-remove')).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(test).not.toHaveBeenCalled();
  });

  it('starting a test closes an open removal question: the two never run together', async () => {
    const { user } = mount();
    const answer = deferred<ReturnType<typeof appBuildAccess>>();
    vi.spyOn(appBuildsApi, 'test').mockReturnValue(answer.promise);
    const remove = vi.spyOn(appBuildsApi, 'removeToken');
    await user.click(await screen.findByTestId('bitrise-remove'));
    await user.click(screen.getByTestId('bitrise-test'));
    expect(screen.queryByTestId('bitrise-remove-confirm')).toBeNull();
    expect(isDisabled('bitrise-remove')).toBe(true);
    answer.resolve(appBuildAccess('tamam'));
    await waitFor(() => expect(accessShown()).toBe(true));
    expect(remove).not.toHaveBeenCalled();
  });
});
