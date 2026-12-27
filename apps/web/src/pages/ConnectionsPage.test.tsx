import {
  ProviderRemedy,
  ProviderState,
  type ProviderStatus,
  type ProvidersResponse,
} from '@studio/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { providersApi } from '../api/providers';
import { initialConnectionState } from '../connection/machine';
import { useConnection } from '../connection/monitor';
import { providerRemedyInfo, providerStateInfo } from '../connection/providerState';
import { t } from '../i18n';
import { providerStatus, providersResponse } from '../test/providers';
import { ProvidersPanel } from './ConnectionsPage';

const KEY = 'test-key-0123456789-abcdefghij';

let queryClient: QueryClient;

function online() {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
}

function mount(data: ProvidersResponse | Error = providersResponse()) {
  const list = vi
    .spyOn(providersApi, 'list')
    .mockImplementation(() =>
      data instanceof Error ? Promise.reject(data) : Promise.resolve(data),
    );
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <ProvidersPanel />
    </QueryClientProvider>,
  );
  return { list, user: userEvent.setup() };
}

const card = (kind: ProviderStatus['kind']) => screen.findByTestId(`provider-${kind}`);

/** Everything a secret could leak into from this page. */
function leakSurfaces(): string {
  const storage = (area: Storage) =>
    Array.from({ length: area.length }, (_, index) => {
      const key = area.key(index) ?? '';
      return `${key}=${area.getItem(key) ?? ''}`;
    }).join('\n');
  const inputs = [...document.querySelectorAll('input, textarea')]
    .map((element) => (element as HTMLInputElement).value)
    .join('\n');
  const cache = JSON.stringify({
    queries: queryClient
      .getQueryCache()
      .getAll()
      .map((query) => [query.queryKey, query.state]),
    mutations: queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  });
  return [
    document.documentElement.outerHTML,
    inputs,
    storage(localStorage),
    storage(sessionStorage),
    document.cookie,
    location.href,
    cache,
  ].join('\n');
}

beforeEach(online);
afterEach(() => {
  useConnection.setState(initialConnectionState);
  sessionStorage.clear();
});

describe('Connections: provider states', () => {
  it('has one table entry for every contract state', () => {
    expect(Object.keys(providerStateInfo).sort()).toEqual([...ProviderState.options].sort());
  });

  it.each(ProviderState.options)('draws the %s state from the single table', async (state) => {
    mount(providersResponse({ state, remedy: null }, { state, remedy: null }));
    const info = providerStateInfo[state];
    for (const kind of ['claude-local', 'anthropic-api'] as const) {
      const row = await card(kind);
      expect(row.getAttribute('data-state')).toBe(state);
      expect(within(row).getByTestId(`provider-${kind}-status`).textContent).toBe(t(info.labelKey));
      expect(within(row).getByTestId(`provider-${kind}-state`).textContent).toContain(
        t(info.bodyKey),
      );
      // No remedy from the server: no advice is invented from the state.
      expect(within(row).queryByTestId(`provider-${kind}-action`)).toBeNull();
      expect(within(row).queryByTestId(`provider-${kind}-command`)).toBeNull();
    }
  });

  it('has text for every contract remedy', () => {
    expect(Object.keys(providerRemedyInfo).sort()).toEqual([...ProviderRemedy.options].sort());
  });

  it.each(ProviderRemedy.options)('shows the %s remedy the server chose', async (remedy) => {
    // The state is deliberately unrelated: the advice follows `remedy`, not `state`.
    mount(providersResponse({ state: 'error', remedy }, { state: 'error', remedy }));
    const info = providerRemedyInfo[remedy];
    for (const kind of ['claude-local', 'anthropic-api'] as const) {
      const row = await card(kind);
      const action = within(row).getByTestId(`provider-${kind}-action`);
      expect(action.getAttribute('data-remedy')).toBe(remedy);
      expect(action.textContent).toBe(`Önerilen adım: ${t(info.actionKey)}`);
      const command = within(row).queryByTestId(`provider-${kind}-command`);
      if (kind === 'claude-local' && info.commandKey !== undefined)
        expect(command?.textContent).toBe(t(info.commandKey));
      else expect(command).toBeNull();
    }
  });

  it('tells the user which command to run for authentication, without offering to run it', async () => {
    mount(
      providersResponse({
        state: 'authentication_required',
        authenticated: false,
        authMethod: 'none',
        remedy: 'login',
      }),
    );
    const row = await card('claude-local');
    expect(within(row).getByTestId('provider-claude-local-command').textContent).toBe(
      'claude auth login',
    );
    expect(row.textContent).toContain('Studio bu komutu çalıştırmaz ve kimlik bilgini okumaz.');
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Yeniden kontrol', 'Bağlantıyı sına']);
  });

  it('shows the facts the server reported and no roadmap kicker', async () => {
    mount();
    const row = await card('claude-local');
    const fact = (label: string) =>
      [...row.querySelectorAll('dt')].find((term) => term.textContent === label)?.nextElementSibling
        ?.textContent;
    expect(fact('Kurulu mu')).toBe('Kurulu');
    expect(fact('Sürüm')).toBe('9.9.9');
    expect(fact('Bağlantı yöntemi')).toBe('Claude aboneliği (max)');
    expect(fact('Kimlik doğrulama')).toBe('Doğrulandı');
    expect(fact('Çalışma zamanı erişimi')).toBe('Erişilebilir');
    expect(fact('Yetenekler')).toBe('akış, oturum sürdürme, iptal, model seçimi');
    expect(fact('Son başarılı model çağrısı')).not.toBe('Henüz yok');
    expect(within(row).getByText('Varsayılan', { selector: 'h3 *' })).toBeTruthy();

    const remote = await card('anthropic-api');
    const remoteFact = (label: string) =>
      [...remote.querySelectorAll('dt')].find((term) => term.textContent === label)
        ?.nextElementSibling?.textContent;
    expect(remoteFact('Kimlik doğrulama')).toBe('Bilinmiyor');
    expect(remoteFact('Çalışma zamanı erişimi')).toBe('Henüz denetlenmedi');
    expect(remote.textContent).toContain('Henüz yok');
    expect(screen.getByTestId('providers-panel').textContent).not.toMatch(/FAZ/);
  });

  it('shows authentication and runtime access from the server fields, not from the state', async () => {
    mount(
      providersResponse(
        { state: 'connected', authenticated: false, runtimeReachable: false },
        {
          state: 'connected',
          authenticated: true,
          runtimeReachable: null,
          checkedAt: '2026-12-19T08:00:00.000Z',
        },
      ),
    );
    const fact = (row: HTMLElement, label: string) =>
      [...row.querySelectorAll('dt')].find((term) => term.textContent === label)?.nextElementSibling
        ?.textContent;
    const local = await card('claude-local');
    expect(fact(local, 'Kimlik doğrulama')).toBe('Gerekli');
    expect(fact(local, 'Çalışma zamanı erişimi')).toBe('Erişilemiyor');
    const remote = await card('anthropic-api');
    expect(fact(remote, 'Kimlik doğrulama')).toBe('Doğrulandı');
    expect(fact(remote, 'Çalışma zamanı erişimi')).toBe('Denenemedi');
  });

  it('names the providers "Claude", never after the Claude Code product', async () => {
    mount();
    const local = await card('claude-local');
    const remote = await card('anthropic-api');
    expect(local.querySelector('h3')?.firstChild?.textContent).toBe('Claude · yerel');
    expect(remote.querySelector('h3')?.firstChild?.textContent).toBe('Claude · API anahtarı');
    for (const heading of screen.getByTestId('providers-panel').querySelectorAll('h2, h3, h4'))
      expect(heading.textContent).not.toMatch(/Claude Code/i);
    expect(within(local).getByTestId('provider-claude-local-note').textContent).toBe(
      'Abonelik girişi yalnız kendi kullanımın içindir.',
    );
    expect(within(remote).queryByTestId('provider-claude-local-note')).toBeNull();
  });

  it('renders the error detail as text inside a closed disclosure', async () => {
    const detail = 'spawn claude ENOENT <img src=x onerror=alert(1)>';
    mount(providersResponse({ state: 'error', detail }));
    const disclosure = within(await card('claude-local')).getByTestId(
      'provider-claude-local-detail',
    );
    expect(disclosure.tagName).toBe('DETAILS');
    expect((disclosure as HTMLDetailsElement).open).toBe(false);
    expect(disclosure.querySelector('pre')?.textContent).toBe(detail);
    expect(disclosure.querySelector('img')).toBeNull();
  });

  it('shows the rate limit the server observed', async () => {
    mount(
      providersResponse({
        state: 'rate_limited',
        rateLimit: {
          status: 'rejected',
          type: 'five_hour',
          resetsAt: '2026-12-19T12:00:00.000Z',
          observedAt: '2026-12-19T08:00:00.000Z',
        },
      }),
    );
    const line = within(await card('claude-local')).getByTestId('provider-claude-local-rate-limit');
    expect(line.textContent).toContain('Kullanım sınırı: Sınır aşıldı · five_hour · Sıfırlanma:');
  });
});

describe('Connections: models', () => {
  it('lists the models from the server answer, marking the default', async () => {
    mount();
    const models = within(await card('claude-local')).getByTestId('provider-claude-local-models');
    expect([...models.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      'Alphatest-alpha-1Varsayılan',
      'Betabeta',
      'Gammagamma',
    ]);
  });

  it('shows an explicit "no models" state for an empty list', async () => {
    mount(providersResponse({ models: [], defaultModel: null }));
    const models = within(await card('claude-local')).getByTestId('provider-claude-local-models');
    expect(models.getAttribute('data-count')).toBe('0');
    expect(models.querySelector('li')).toBeNull();
    expect(models.textContent).toContain('Sağlayıcı model bildirmedi.');
  });
});

describe('Connections: loading and failure', () => {
  it('shows the load error with its detail and retries on demand', async () => {
    const { list, user } = mount(
      new ApiClientError('api', 'route not found', {
        status: 404,
        code: 'not_found',
        serverCode: 'not_found',
        requestId: 'req-9',
      }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Sağlayıcı durumu okunamadı');
    // B71-08: the shared wording: what happened, then the server's message, code and request.
    expect(alert.textContent).toContain('Studio sunucusu isteği reddetti (HTTP 404).');
    expect(alert.textContent).toContain('route not found');
    expect(alert.textContent).toContain('Kod: not_found');
    expect(alert.textContent).toContain('İstek: req-9');
    expect(screen.queryByTestId('provider-claude-local')).toBeNull();
    list.mockResolvedValue(providersResponse());
    await user.click(screen.getByTestId('providers-retry'));
    expect(await card('claude-local')).toBeTruthy();
  });

  it('does not read providers while the server is unreachable', () => {
    useConnection.setState({ ...initialConnectionState, health: 'failed' });
    const { list } = mount();
    expect(screen.getByTestId('providers-offline').textContent).toBe(
      'Sunucuya ulaşılamadığı için sağlayıcı durumu okunamıyor.',
    );
    expect(list).not.toHaveBeenCalled();
  });
});

describe('Connections: recheck and test', () => {
  it('recheck asks the server and draws the returned status', async () => {
    const { user, list } = mount(providersResponse({ state: 'authentication_required' }));
    const check = vi.spyOn(providersApi, 'check').mockResolvedValue(providerStatus());
    const test = vi.spyOn(providersApi, 'test');
    const row = await card('claude-local');
    await user.click(within(row).getByTestId('provider-claude-local-check'));
    await waitFor(() => expect(row.getAttribute('data-state')).toBe('connected'));
    expect(check).toHaveBeenCalledExactlyOnceWith('claude-local');
    expect(test).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('shows why a recheck failed', async () => {
    const { user } = mount();
    vi.spyOn(providersApi, 'check').mockRejectedValue(
      new ApiClientError('timeout', 'Request timed out'),
    );
    const row = await card('claude-local');
    await user.click(within(row).getByTestId('provider-claude-local-check'));
    const alert = await within(row).findByRole('alert');
    expect(alert.textContent).toContain('Yeniden kontrol başarısız');
    expect(alert.textContent).toContain('Request timed out');
  });

  it('asks before the real model call and makes none when the user backs out', async () => {
    const { user } = mount();
    const confirm = vi.spyOn(window, 'confirm');
    const test = vi.spyOn(providersApi, 'test');
    const row = await card('claude-local');
    const button = within(row).getByTestId('provider-claude-local-test');
    await user.click(button);
    const dialog = within(row).getByRole('alertdialog');
    expect(dialog.textContent).toContain('Gerçek bir model çağrısı yapılacak');
    expect(dialog.textContent).toContain('Bu istek Claude abonelik kotandan düşer.');
    expect(test).not.toHaveBeenCalled();
    expect(document.activeElement?.textContent).toBe('Vazgeç');

    await user.keyboard('{Escape}');
    expect(within(row).queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button));

    await user.click(button);
    await user.click(within(row).getByTestId('provider-claude-local-test-confirm-cancel'));
    expect(within(row).queryByRole('alertdialog')).toBeNull();
    expect(test).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('warns about API billing for the API key provider', async () => {
    const { user } = mount(providersResponse({}, { state: 'connected', credentialStored: true }));
    const row = await card('anthropic-api');
    await user.click(within(row).getByTestId('provider-anthropic-api-test'));
    expect(within(row).getByRole('alertdialog').textContent).toContain(
      'Bu istek API anahtarının hesabına ücretlendirilir.',
    );
  });

  it('runs the test after confirmation and shows the measured result', async () => {
    const { user } = mount(providersResponse({ lastConnectedAt: null }));
    const test = vi.spyOn(providersApi, 'test').mockResolvedValue({
      ok: true,
      kind: 'claude-local',
      model: 'test-alpha-1',
      firstTokenMs: 420,
      durationMs: 1310,
      detail: null,
      status: providerStatus({ lastConnectedAt: '2026-12-19T09:00:00.000Z' }),
    });
    const row = await card('claude-local');
    expect(row.textContent).toContain('Henüz yok');
    await user.click(within(row).getByTestId('provider-claude-local-test'));
    await user.click(within(row).getByTestId('provider-claude-local-test-confirm-accept'));
    const result = await within(row).findByTestId('provider-claude-local-test-result');
    expect(test).toHaveBeenCalledExactlyOnceWith('claude-local');
    expect(result.getAttribute('data-ok')).toBe('true');
    expect(result.textContent).toContain('Sınama başarılı');
    expect(result.textContent).toContain(
      'Model: test-alpha-1 · ilk yanıt: 420 ms · toplam: 1.310 ms',
    );
    // The status that came back with the result replaces the card's facts.
    await waitFor(() => expect(row.textContent).not.toContain('Henüz yok'));
  });

  it('shows a failed test with its detail and the new provider state', async () => {
    const { user } = mount();
    vi.spyOn(providersApi, 'test').mockResolvedValue({
      ok: false,
      kind: 'claude-local',
      model: null,
      firstTokenMs: null,
      durationMs: 80,
      detail: 'exit code 1: not logged in',
      status: providerStatus({ state: 'authentication_required' }),
    });
    const row = await card('claude-local');
    await user.click(within(row).getByTestId('provider-claude-local-test'));
    await user.click(within(row).getByTestId('provider-claude-local-test-confirm-accept'));
    const result = await within(row).findByTestId('provider-claude-local-test-result');
    expect(result.getAttribute('data-ok')).toBe('false');
    expect(result.textContent).toContain('Sınama başarısız');
    expect(result.textContent).toContain('exit code 1: not logged in');
    await waitFor(() => expect(row.getAttribute('data-state')).toBe('authentication_required'));
  });

  it.each(['not_installed', 'not_configured', 'unsupported'] as const)(
    'does not offer a test while the provider is %s, and says so',
    async (state) => {
      mount(providersResponse({ state }));
      const row = await card('claude-local');
      expect(within(row).getByTestId('provider-claude-local-test')).toHaveProperty(
        'disabled',
        true,
      );
      expect(row.textContent).toContain('Sınama bu durumda yapılamaz.');
      expect(within(row).getByTestId('provider-claude-local-check')).toHaveProperty(
        'disabled',
        false,
      );
    },
  );
});

describe('Connections: API key', () => {
  const stored = { state: 'connected', credentialStored: true, authMethod: 'api_key' } as const;

  it('offers the key field only on the API key provider, as a password field', async () => {
    mount();
    expect(within(await card('claude-local')).queryByTestId('credential')).toBeNull();
    const input = within(await card('anthropic-api')).getByTestId('credential-input');
    expect(input.getAttribute('type')).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.hasAttribute('name')).toBe(false);
    expect(screen.getByTestId('credential-state').textContent).toBe('Kayıtlı bir anahtar yok.');
    expect(screen.queryByTestId('credential-remove')).toBeNull();
    expect(screen.getByTestId('credential-save')).toHaveProperty('disabled', true);
  });

  it('saves the key, clears the field and keeps the key out of the DOM, storage, cache and logs', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    const { user } = mount();
    let release!: (status: ProviderStatus) => void;
    const put = vi.spyOn(providersApi, 'putCredential').mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const row = await card('anthropic-api');
    const input = within(row).getByTestId<HTMLInputElement>('credential-input');
    await user.type(input, KEY);
    expect(input.value).toBe(KEY);
    await user.keyboard('{Enter}');

    // Cleared as soon as it is handed to the request, before the server answers.
    await waitFor(() => expect(put).toHaveBeenCalledExactlyOnceWith(KEY));
    expect(input.value).toBe('');
    expect(leakSurfaces()).not.toContain(KEY);

    release(providerStatus({ kind: 'anthropic-api', ...stored, models: [] }));
    await waitFor(() =>
      expect(screen.getByTestId('credential-notice').textContent).toBe('Anahtar kaydedildi'),
    );
    expect(row.getAttribute('data-state')).toBe('connected');
    expect(screen.getByTestId('credential-state').textContent).toContain('Bir anahtar kayıtlı.');
    expect(input.value).toBe('');
    expect(leakSurfaces()).not.toContain(KEY);
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
  });

  it('does not send a value that cannot be a key', async () => {
    const { user } = mount();
    const put = vi.spyOn(providersApi, 'putCredential');
    const row = await card('anthropic-api');
    await user.type(within(row).getByTestId('credential-input'), 'short{Enter}');
    expect(within(row).getByRole('alert').textContent).toBe(
      'Bu bir API anahtarına benzemiyor; anahtarın tamamını yapıştır.',
    );
    expect(put).not.toHaveBeenCalled();
  });

  it('clears the field on a failed save and redacts the key from the error', async () => {
    const { user } = mount();
    vi.spyOn(providersApi, 'putCredential').mockRejectedValue(
      new ApiClientError('api', `rejected key ${KEY}`, { status: 400, serverCode: 'bad_request' }),
    );
    const row = await card('anthropic-api');
    const input = within(row).getByTestId<HTMLInputElement>('credential-input');
    await user.type(input, KEY);
    await user.click(within(row).getByTestId('credential-save'));
    const alert = await within(row).findByRole('alert');
    expect(alert.textContent).toContain('Anahtar kaydedilemedi.');
    expect(alert.textContent).toContain('rejected key •••');
    expect(input.value).toBe('');
    expect(leakSurfaces()).not.toContain(KEY);
  });

  it('never shows a stored key, only that one is stored', async () => {
    mount(providersResponse({}, stored));
    const row = await card('anthropic-api');
    expect(within(row).getByTestId('credential').getAttribute('data-stored')).toBe('true');
    expect(within(row).getByTestId<HTMLInputElement>('credential-input').value).toBe('');
    expect(within(row).getByTestId('credential-input').getAttribute('placeholder')).toBeNull();
    expect(row.textContent).toContain('Anahtar geri gösterilmez');
  });

  it('deletes the key only after the in-page confirmation', async () => {
    const { user } = mount(providersResponse({}, stored));
    const confirm = vi.spyOn(window, 'confirm');
    const remove = vi
      .spyOn(providersApi, 'deleteCredential')
      .mockResolvedValue(
        providerStatus({ kind: 'anthropic-api', state: 'not_configured', models: [] }),
      );
    const row = await card('anthropic-api');
    await user.click(within(row).getByTestId('credential-remove'));
    expect(within(row).getByRole('alertdialog').textContent).toContain(
      'Kayıtlı anahtar silinsin mi?',
    );
    expect(remove).not.toHaveBeenCalled();
    await user.click(within(row).getByTestId('credential-remove-confirm-cancel'));
    expect(within(row).queryByRole('alertdialog')).toBeNull();
    expect(remove).not.toHaveBeenCalled();

    await user.click(within(row).getByTestId('credential-remove'));
    await user.click(within(row).getByTestId('credential-remove-confirm-accept'));
    await waitFor(() =>
      expect(screen.getByTestId('credential-notice').textContent).toBe('Anahtar silindi'),
    );
    expect(remove).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(row.getAttribute('data-state')).toBe('not_configured');
    expect(screen.queryByTestId('credential-remove')).toBeNull();
  });
});
