import { DesignAccessCode, type DesignProvider, type SourcesOverview } from '@studio/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { queryClient } from '../../api/queries';
import { sourcesApi } from '../../api/sources';
import { t } from '../../i18n';
import { initialConnectionState } from '../machine';
import { useConnection } from '../monitor';
import { DesignPanel } from './DesignPanel';
import { DESIGN_PROVIDERS } from './model';

const TOKEN = 'synthetic-design-token-4417';

const overviewOf = (
  stored: Partial<Record<DesignProvider, boolean>> = {},
  secureStoreAvailable = true,
): SourcesOverview => ({
  secureStoreAvailable,
  providers: DESIGN_PROVIDERS.map((provider) => ({
    provider,
    tokenStored: stored[provider] ?? false,
  })),
});

function mount(provider: DesignProvider, data: SourcesOverview | Error = overviewOf()) {
  const overview = vi
    .spyOn(sourcesApi, 'overview')
    .mockImplementation(() =>
      data instanceof Error ? Promise.reject(data) : Promise.resolve(data),
    );
  render(<DesignPanel provider={provider} />);
  return { overview, user: userEvent.setup() };
}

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
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => [query.queryKey, query.state]),
    ),
  ].join('\n');
}

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
});

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
});

describe.each(DESIGN_PROVIDERS)('%s card', (provider) => {
  const other = provider === 'figma' ? 'zeplin' : 'figma';
  const name = provider === 'figma' ? 'Figma' : 'Zeplin';
  const id = (part: string) => `${provider}-${part}`;

  it('no token: says what that means for a test, offers the field, cannot try or remove', async () => {
    mount(provider, overviewOf({ [other]: true }));
    const field = (await screen.findByTestId(id('token'))) as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(screen.getByTestId(id('panel')).textContent).toContain(name);
    expect(screen.getByTestId(id('token-status')).textContent).toBe('Belirteç yok');
    expect(screen.getByTestId(id('token-body')).textContent).toContain(`“${name} bağlı değil”`);
    expect(screen.getByTestId(id('save')).matches(':disabled')).toBe(true);
    expect(screen.getByTestId(id('test')).matches(':disabled')).toBe(true);
    expect(screen.queryByTestId(id('remove'))).toBeNull();
    // The other service's token is not this card's.
    expect(screen.queryByTestId(`${other}-panel`)).toBeNull();
  });

  it('saves the token: sent once, the field emptied, the value nowhere on the page', async () => {
    const { user, overview } = mount(provider);
    // The write is folded in at once and the overview read again: the server knows it by then.
    const save = vi.spyOn(sourcesApi, 'saveToken').mockImplementation(() => {
      overview.mockResolvedValue(overviewOf({ [provider]: true }));
      return Promise.resolve({ provider, tokenStored: true });
    });
    await user.type(await screen.findByTestId(id('token')), `  ${TOKEN} `);
    await user.click(screen.getByTestId(id('save')));
    await waitFor(() =>
      expect(screen.getByTestId(id('token-status')).textContent).toBe('Belirteç kayıtlı'),
    );
    expect(save).toHaveBeenCalledExactlyOnceWith(provider, TOKEN);
    expect(screen.queryByTestId(id('token'))).toBeNull();
    expect(screen.getByTestId(id('notice')).textContent).toBe(t('sources.connection.token.saved'));
    expect(leakSurfaces()).not.toContain(TOKEN);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId(id('test'))));
  });

  it('refuses a token with a space before anything is sent', async () => {
    const { user } = mount(provider);
    const save = vi.spyOn(sourcesApi, 'saveToken');
    await user.type(await screen.findByTestId(id('token')), 'iki parca');
    await user.click(screen.getByTestId(id('save')));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByTestId(id('panel')).textContent).toContain(
      t('sources.connection.token.invalid'),
    );
  });

  it('a failed save says so and never repeats the token', async () => {
    const { user, overview } = mount(provider);
    vi.spyOn(sourcesApi, 'saveToken').mockRejectedValue(
      new ApiClientError('api', `reddedildi: ${TOKEN}`, {
        status: 500,
        code: 'unknown',
        serverCode: 'x',
        requestId: 'r',
      }),
    );
    await user.type(await screen.findByTestId(id('token')), TOKEN);
    await user.click(screen.getByTestId(id('save')));
    const error = await screen.findByTestId(id('token-error'));
    expect(error.textContent).toContain(t('sources.connection.token.saveError'));
    expect(leakSurfaces()).not.toContain(TOKEN);
    // What is stored now is read again: the answer may be what was lost.
    await waitFor(() => expect(overview.mock.calls.length).toBeGreaterThan(1));
  });

  it.each(DesignAccessCode.options)('"Erişimi dene": %s', async (code) => {
    const { user } = mount(provider, overviewOf({ [provider]: true }));
    const test = vi.spyOn(sourcesApi, 'test').mockResolvedValue({ provider, code });
    await user.click(await screen.findByTestId(id('test')));
    const access = await screen.findByTestId(id('access'));
    expect(test).toHaveBeenCalledExactlyOnceWith(provider);
    expect(access.getAttribute('data-code')).toBe(code);
    expect(screen.getByTestId(id('access-label')).textContent).toBe(
      t(`sources.connection.test.code.${code}`),
    );
    expect(access.textContent).toContain(t(`sources.connection.test.body.${code}`, { name }));
    expect(access.getAttribute('role')).toBe('status');
  });

  it('"Kaldır" asks first; cancelling keeps the token and gives the focus back', async () => {
    const { user, overview } = mount(provider, overviewOf({ [provider]: true }));
    const remove = vi.spyOn(sourcesApi, 'removeToken').mockImplementation(() => {
      overview.mockResolvedValue(overviewOf());
      return Promise.resolve({ provider, tokenStored: false });
    });
    await user.click(await screen.findByTestId(id('remove')));
    expect(screen.getByTestId(id('remove-confirm')).textContent).toContain(
      t('sources.connection.token.removeTitle', { name }),
    );
    await user.click(screen.getByTestId(`${id('remove-confirm')}-cancel`));
    expect(remove).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId(id('remove'))));

    await user.click(screen.getByTestId(id('remove')));
    await user.click(screen.getByTestId(`${id('remove-confirm')}-accept`));
    await waitFor(() =>
      expect(screen.getByTestId(id('token-status')).textContent).toBe('Belirteç yok'),
    );
    expect(remove).toHaveBeenCalledExactlyOnceWith(provider);
    expect(screen.getByTestId(id('notice')).textContent).toBe(
      t('sources.connection.token.removed'),
    );
    // The field is back for the next token.
    expect(screen.getByTestId(id('token'))).toBeTruthy();
  });

  it('the whole card works from the keyboard', async () => {
    const { user, overview } = mount(provider);
    vi.spyOn(sourcesApi, 'saveToken').mockImplementation(() => {
      overview.mockResolvedValue(overviewOf({ [provider]: true }));
      return Promise.resolve({ provider, tokenStored: true });
    });
    const test = vi.spyOn(sourcesApi, 'test').mockResolvedValue({ provider, code: 'tamam' });
    const field = await screen.findByTestId(id('token'));
    field.focus();
    await user.keyboard(`${TOKEN}{Enter}`);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId(id('test'))));
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId(id('access'))).toBeTruthy();
    expect(test).toHaveBeenCalledTimes(1);
  });

  it('no secure store: says why and offers no field', async () => {
    mount(provider, overviewOf({}, false));
    expect((await screen.findByTestId(id('no-store'))).textContent).toContain(
      t('sources.connection.noStoreTitle'),
    );
    expect(screen.queryByTestId(id('token'))).toBeNull();
  });

  it('a failed read is an error with a retry; offline says so and asks nothing', async () => {
    const { overview, user } = mount(provider, new ApiClientError('network', 'yok'));
    expect(await screen.findByTestId(id('load-error'))).toBeTruthy();
    overview.mockResolvedValue(overviewOf());
    await user.click(screen.getByTestId(id('retry')));
    expect(await screen.findByTestId(id('token-status'))).toBeTruthy();
  });

  it('says so while the server cannot be reached', () => {
    useConnection.setState({ ...initialConnectionState, health: 'failed' });
    const { overview } = mount(provider);
    expect(screen.getByTestId(id('offline')).textContent).toContain(name);
    expect(overview).not.toHaveBeenCalled();
  });
});
