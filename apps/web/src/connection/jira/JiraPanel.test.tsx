import {
  JiraConnectionState,
  JiraErrorCode,
  type JiraConnection,
  type JiraConnectionListResponse,
} from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { jiraApi } from '../../api/jira';
import { queryClient } from '../../api/queries';
import { t } from '../../i18n';
import { jiraConnection } from '../../test/jira';
import { initialConnectionState } from '../machine';
import { useConnection } from '../monitor';
import { JiraPanel } from './JiraPanel';
import {
  JIRA_CREDENTIAL_KINDS,
  credentialKindOf,
  credentialKindsMatchContract,
  extraFieldOptions,
  fieldTypeText,
  isTextField,
  jiraFailureText,
  jiraStateInfo,
  mappableFields,
} from './model';

const TOKEN = 'unit-secret-token-0123456789';
const SITE = 'https://ornek.atlassian.net';
const CLOUD_ID = '0b6c1f5e-3a3d-4c8e-9a51-2f2d3c4b5a69';

const response = (
  items: JiraConnection[] = [],
  over: Partial<JiraConnectionListResponse> = {},
): JiraConnectionListResponse => ({ items, secureStoreAvailable: true, testMode: false, ...over });

function mount(data: JiraConnectionListResponse | Error = response()) {
  const list = vi
    .spyOn(jiraApi.connections, 'list')
    .mockImplementation(() =>
      data instanceof Error ? Promise.reject(data) : Promise.resolve(data),
    );
  render(<JiraPanel />);
  return { list, user: userEvent.setup() };
}

const item = (id = 'jc-1') => screen.findByTestId(`jira-connection-${id}`);
const part = (row: HTMLElement, name: string, id = 'jc-1') =>
  within(row).getByTestId(`jira-connection-${id}-${name}`);

/** Everything a secret could leak into from this card. */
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

const spyLogs = () =>
  (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );

async function fillAdd(user: ReturnType<typeof userEvent.setup>, token = TOKEN) {
  await user.click(await screen.findByTestId('jira-add-open'));
  await user.type(screen.getByTestId('jira-add-url'), SITE);
  await user.type(screen.getByTestId('jira-add-label'), 'Şirket Jira');
  if (screen.queryByTestId('jira-add-email'))
    await user.type(screen.getByTestId('jira-add-email'), 'qa-bot@example.test');
  if (token !== '') await user.type(screen.getByTestId('jira-add-token'), token);
}

beforeEach(() =>
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' }),
);
afterEach(() => {
  queryClient.clear();
  useConnection.setState(initialConnectionState);
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('Jira card: states', () => {
  it('has one table entry for every contract state, each with its own texts', () => {
    expect(Object.keys(jiraStateInfo).sort()).toEqual([...JiraConnectionState.options].sort());
    for (const key of ['labelKey', 'bodyKey', 'actionKey'] as const) {
      const texts = JiraConnectionState.options.map((state) => t(jiraStateInfo[state][key]));
      expect(new Set(texts).size).toBe(JiraConnectionState.options.length);
      for (const text of texts) expect(text).not.toMatch(/^jira\./);
    }
  });

  it.each(JiraConnectionState.options)('draws %s from the single table', async (state) => {
    mount(response([jiraConnection('jc-1', { state })]));
    const row = await item();
    const info = jiraStateInfo[state];
    expect(row.getAttribute('data-state')).toBe(state);
    expect(part(row, 'status').textContent).toBe(t(info.labelKey));
    expect(part(row, 'state').textContent).toContain(t(info.bodyKey));
    if (state === 'connected') {
      expect(row.getAttribute('data-connected')).toBe('true');
      expect(within(row).queryByTestId('jira-connection-jc-1-action')).toBeNull();
    } else {
      expect(row.getAttribute('data-connected')).toBe('false');
      expect(part(row, 'action').textContent).toBe(`Önerilen adım: ${t(info.actionKey)}`);
    }
  });

  it('says "Bağlı" for the connected state only, also when a display name is left over', async () => {
    mount(
      response(
        JiraConnectionState.options.map((state) =>
          jiraConnection(`jc-${state}`, {
            state,
            status: { remoteDisplayName: 'QA Bot', lastConnectedAt: '2026-12-19T10:00:00.000Z' },
          }),
        ),
      ),
    );
    await item('jc-connected');
    for (const state of JiraConnectionState.options) {
      const row = screen.getByTestId(`jira-connection-jc-${state}`);
      const status = part(row, 'status', `jc-${state}`).textContent;
      expect(status === 'Bağlı').toBe(state === 'connected');
      expect(row.getAttribute('data-connected')).toBe(String(state === 'connected'));
      // The remote account is shown only for a connection that is connected NOW.
      expect(part(row, 'fact-account', `jc-${state}`).textContent).toContain(
        state === 'connected' ? 'QA Bot' : t('common.notAvailable'),
      );
    }
  });

  it('shows the server detail as plain text and the retry hint of a rate limit', async () => {
    mount(
      response([
        jiraConnection('jc-1', {
          state: 'rate_limited',
          status: {
            detail: '<img src=x onerror=alert(1)> çok istek',
            httpStatus: 429,
            retryAfterSec: 30,
          },
        }),
      ]),
    );
    const row = await item();
    expect(part(row, 'retry-after').textContent).toBe(t('jira.connection.retryAfter', { n: 30 }));
    const detail = part(row, 'detail');
    expect(detail.textContent).toContain('<img src=x onerror=alert(1)> çok istek');
    expect(detail.textContent).toContain('HTTP 429');
    expect(detail.querySelector('img')).toBeNull();
  });

  it('shows the list failure, the empty list and the offline state', async () => {
    const failed = mount(new ApiClientError('http', 'HTTP 500', { status: 500 }));
    expect((await screen.findByTestId('jira-load-error')).textContent).toContain(
      t('jira.connection.loadError'),
    );
    expect(screen.getByTestId('jira-add-open')).toHaveProperty('disabled', true);
    failed.list.mockResolvedValue(response());
    await failed.user.click(screen.getByTestId('jira-retry'));
    expect((await screen.findByTestId('jira-empty')).textContent).toBe(t('jira.connection.empty'));
  });
});

describe('Jira card: store and test mode', () => {
  it('warns when there is no secure store and offers no way to enter a token', async () => {
    mount(response([jiraConnection()], { secureStoreAvailable: false }));
    const row = await item();
    expect(screen.getByTestId('jira-no-store').textContent).toContain(
      t('jira.connection.noStoreTitle'),
    );
    expect(screen.getByTestId('jira-add-open')).toHaveProperty('disabled', true);
    expect(part(row, 'credential-open')).toHaveProperty('disabled', true);
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it('marks test mode, and says nothing about it otherwise', async () => {
    const first = mount(response([], { testMode: true }));
    expect((await screen.findByTestId('jira-test-mode')).textContent).toBe('Sınama kipi');
    expect(screen.getByTestId('jira-test-mode-body')).toBeTruthy();
    expect(screen.queryByTestId('jira-no-store')).toBeNull();
    first.list.mockRestore();
  });

  it('has no test-mode mark outside test mode', async () => {
    mount(response());
    await screen.findByTestId('jira-empty');
    expect(screen.queryByTestId('jira-test-mode')).toBeNull();
  });
});

describe('Jira card: adding a connection', () => {
  it('offers the credential kinds as a choice, one table entry each', () => {
    expect(
      JIRA_CREDENTIAL_KINDS.map((kind) => [kind.deployment, kind.authMethod, kind.email]),
    ).toEqual([
      ['cloud', 'api_token', true],
      ['cloud', 'scoped_api_token', true],
      ['data_center', 'pat', false],
    ]);
    expect(credentialKindOf(jiraConnection())?.id).toBe('cloud_api_token');
    expect(credentialKindOf(jiraConnection('jc-2', { authMethod: 'scoped_api_token' }))?.id).toBe(
      'cloud_scoped_api_token',
    );
    // Exactly the methods the contract allows (`JIRA_AUTH_METHODS_FOR`), no more and no fewer.
    expect(credentialKindsMatchContract()).toBe(true);
  });

  it('K-426: the token hint says a wrongly chosen Cloud token kind is found by Studio', async () => {
    const { user } = mount();
    await user.click(await screen.findByTestId('jira-add-open'));
    const hint = t('jira.connection.add.tokenHint');
    expect(hint).toContain('Studio doğrusunu kendisi bulur');
    expect(screen.getByTestId('jira-add-form').textContent).toContain(hint);
  });

  it('adds a scoped Cloud token: bare atlassian.net site, e-mail, token; says where to make it', async () => {
    const { user } = mount();
    const create = vi.spyOn(jiraApi.connections, 'create').mockResolvedValue(
      jiraConnection('jc-s', {
        authMethod: 'scoped_api_token',
        apiRoute: 'cloud_gateway',
        cloudId: CLOUD_ID,
        apiBaseUrl: `https://api.atlassian.com/ex/jira/${CLOUD_ID}`,
      }),
    );
    await user.click(await screen.findByTestId('jira-add-open'));
    expect(screen.queryByTestId('jira-add-help')).toBeNull();
    await user.click(screen.getByTestId('jira-add-kind'));
    await user.click(
      await screen.findByRole('option', {
        name: t('jira.connection.kind.cloud_scoped_api_token.label'),
      }),
    );
    const help = await screen.findByTestId('jira-add-help');
    for (const piece of [
      'id.atlassian.com',
      'API tokens',
      'Create API token with scopes',
      'read:jira-work',
      'read:jira-user',
    ])
      expect(help.textContent).toContain(piece);
    // No cloudId field: the server resolves it.
    expect(
      [...screen.getByTestId('jira-add-form').querySelectorAll('input[data-testid]')].map((input) =>
        input.getAttribute('data-testid'),
      ),
    ).toEqual(['jira-add-url', 'jira-add-label', 'jira-add-email', 'jira-add-token']);

    // A path, a port or another host is refused before anything is sent.
    await user.type(screen.getByTestId('jira-add-label'), 'Kapsamlı');
    await user.type(screen.getByTestId('jira-add-email'), 'qa-bot@example.test');
    // The token stays in its field while another field is wrong: typed once.
    await user.type(screen.getByTestId('jira-add-token'), TOKEN);
    for (const bad of [
      'https://ornek.atlassian.net/jira',
      'https://ornek.atlassian.net:8443',
      'https://jira.example.test',
      'http://ornek.atlassian.net',
    ]) {
      await user.clear(screen.getByTestId('jira-add-url'));
      await user.type(screen.getByTestId('jira-add-url'), bad);
      await user.click(screen.getByTestId('jira-add-submit'));
      expect(screen.getByTestId('jira-add-form').textContent, bad).toContain(
        t('jira.connection.add.baseUrlNotAtlassian'),
      );
      // B71-11: focus goes to the field that was refused, not left on the button.
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('jira-add-url')));
    }
    expect(create).not.toHaveBeenCalled();

    await user.clear(screen.getByTestId('jira-add-url'));
    await user.type(screen.getByTestId('jira-add-url'), SITE);
    await user.click(screen.getByTestId('jira-add-submit'));
    await waitFor(() =>
      expect(create).toHaveBeenCalledExactlyOnceWith({
        baseUrl: SITE,
        deployment: 'cloud',
        authMethod: 'scoped_api_token',
        accountLabel: 'Kapsamlı',
        email: 'qa-bot@example.test',
        token: TOKEN,
      }),
    );
    const row = await item('jc-s');
    // "Bağlantıyı sına" result: the route the check used, and the site id it resolved.
    const route = part(row, 'route', 'jc-s');
    expect(route.getAttribute('data-route')).toBe('cloud_gateway');
    expect(route.textContent).toBe(
      `Bağlantı şu yoldan sınandı: Atlassian ağ geçidi (cloud gateway) · https://api.atlassian.com/ex/jira/${CLOUD_ID}`,
    );
    expect(part(row, 'fact-cloud-id', 'jc-s').textContent).toContain(CLOUD_ID);
    expect(part(row, 'fact-method', 'jc-s').textContent).toContain(
      t('jira.connection.kind.cloud_scoped_api_token.label'),
    );
    expect(leakSurfaces()).not.toContain(TOKEN);
  });

  it('says a classic connection was checked on the site itself, and nothing before a check', async () => {
    mount(
      response([
        jiraConnection('jc-1', { apiRoute: 'site', cloudId: null, apiBaseUrl: SITE }),
        jiraConnection('jc-2', {
          baseUrl: 'https://baska.atlassian.net',
          status: { ...jiraConnection().status, state: 'not_checked', checkedAt: null },
        }),
      ]),
    );
    const row = await item();
    expect(part(row, 'route').getAttribute('data-route')).toBe('site');
    expect(part(row, 'route').textContent).toContain(`Sitenin kendi adresi · ${SITE}`);
    expect(within(row).queryByTestId('jira-connection-jc-1-fact-cloud-id')).toBeNull();
    expect(within(await item('jc-2')).queryByTestId('jira-connection-jc-2-route')).toBeNull();
  });

  it('draws `scope_missing` as its own state: not connected, with what to do', async () => {
    mount(
      response([
        jiraConnection('jc-1', {
          authMethod: 'scoped_api_token',
          apiRoute: 'cloud_gateway',
          cloudId: CLOUD_ID,
          status: { ...jiraConnection().status, state: 'scope_missing', remoteDisplayName: null },
        }),
      ]),
    );
    const row = await item();
    expect(row.getAttribute('data-connected')).toBe('false');
    expect(part(row, 'status').textContent).toBe('Belirtecin kapsamı yetersiz');
    expect(part(row, 'action').textContent).toContain('read:jira-work');
    expect(part(row, 'action').textContent).toContain('read:jira-user');
  });

  it('adds a Cloud connection: the token goes into the request body and nowhere else', async () => {
    const logs = spyLogs();
    const { user } = mount();
    let release!: (connection: JiraConnection) => void;
    const create = vi.spyOn(jiraApi.connections, 'create').mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await fillAdd(user);
    const input = screen.getByTestId<HTMLInputElement>('jira-add-token');
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(input.hasAttribute('name')).toBe(false);
    // Uncontrolled: React never writes the value back as an attribute.
    expect(input.hasAttribute('value')).toBe(false);
    await user.click(screen.getByTestId('jira-add-submit'));

    await waitFor(() =>
      expect(create).toHaveBeenCalledExactlyOnceWith({
        baseUrl: SITE,
        deployment: 'cloud',
        authMethod: 'api_token',
        accountLabel: 'Şirket Jira',
        email: 'qa-bot@example.test',
        token: TOKEN,
      }),
    );
    // Cleared as soon as it is handed to the request, before the server answers.
    expect(input.value).toBe('');
    expect(leakSurfaces()).not.toContain(TOKEN);

    release(jiraConnection('jc-9'));
    const row = await item('jc-9');
    expect(row.getAttribute('data-state')).toBe('connected');
    expect(screen.getByTestId('jira-notice').textContent).toBe(
      'Bağlantı eklendi. Denetim sonucu: Bağlı.',
    );
    expect(screen.queryByTestId('jira-add-form')).toBeNull();
    expect(leakSurfaces()).not.toContain(TOKEN);
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it('adds a Data Center connection with a PAT and no e-mail', async () => {
    const { user } = mount();
    const create = vi
      .spyOn(jiraApi.connections, 'create')
      .mockResolvedValue(
        jiraConnection('jc-dc', { deployment: 'data_center', authMethod: 'pat', apiVersion: '2' }),
      );
    await user.click(await screen.findByTestId('jira-add-open'));
    await user.click(screen.getByTestId('jira-add-kind'));
    await user.click(
      await screen.findByRole('option', { name: t('jira.connection.kind.data_center_pat.label') }),
    );
    await waitFor(() => expect(screen.queryByTestId('jira-add-email')).toBeNull());
    await user.type(screen.getByTestId('jira-add-url'), 'https://jira.example.test');
    await user.type(screen.getByTestId('jira-add-label'), 'DC');
    await user.type(screen.getByTestId('jira-add-token'), TOKEN);
    await user.click(screen.getByTestId('jira-add-submit'));
    await waitFor(() =>
      expect(create).toHaveBeenCalledExactlyOnceWith({
        baseUrl: 'https://jira.example.test',
        deployment: 'data_center',
        authMethod: 'pat',
        accountLabel: 'DC',
        token: TOKEN,
      }),
    );
    const row = await item('jc-dc');
    expect(part(row, 'deployment', 'jc-dc').textContent).toBe('Data Center');
    expect(leakSurfaces()).not.toContain(TOKEN);
  });

  it('shows a connection that was added but is not connected as what it is', async () => {
    const { user } = mount();
    vi.spyOn(jiraApi.connections, 'create').mockResolvedValue(
      jiraConnection('jc-9', { state: 'forbidden' }),
    );
    await fillAdd(user);
    await user.click(screen.getByTestId('jira-add-submit'));
    const row = await item('jc-9');
    expect(part(row, 'status', 'jc-9').textContent).toBe('Yetki yok');
    expect(row.getAttribute('data-connected')).toBe('false');
    expect(screen.getByTestId('jira-notice').textContent).toContain('Yetki yok');
  });

  it('sends nothing while a field is wrong, and keeps the token out of state', async () => {
    const { user } = mount();
    const create = vi.spyOn(jiraApi.connections, 'create');
    await user.click(await screen.findByTestId('jira-add-open'));
    expect(screen.getByTestId('jira-add-submit')).toHaveProperty('disabled', true);
    await user.type(screen.getByTestId('jira-add-url'), 'ornek');
    await user.type(screen.getByTestId('jira-add-token'), 'kısa 1');
    await user.click(screen.getByTestId('jira-add-submit'));
    const form = screen.getByTestId('jira-add-form');
    expect(form.textContent).toContain(t('jira.connection.add.baseUrlInvalid'));
    expect(form.textContent).toContain(t('jira.connection.add.labelRequired'));
    expect(form.textContent).toContain(t('jira.connection.add.emailInvalid'));

    await user.clear(screen.getByTestId('jira-add-url'));
    await user.type(screen.getByTestId('jira-add-url'), SITE);
    await user.type(screen.getByTestId('jira-add-label'), 'x');
    await user.type(screen.getByTestId('jira-add-email'), 'qa-bot@example.test');
    await user.click(screen.getByTestId('jira-add-submit'));
    expect(form.textContent).toContain(t('jira.connection.add.tokenInvalid'));
    expect(screen.getByTestId<HTMLInputElement>('jira-add-token').value).toBe('');
    expect(create).not.toHaveBeenCalled();
  });

  it('clears the token on a failed add and redacts it from the error', async () => {
    const logs = spyLogs();
    const { user } = mount();
    vi.spyOn(jiraApi.connections, 'create').mockRejectedValue(
      new ApiClientError('api', `reddedildi ${TOKEN}`, {
        status: 400,
        code: 'validation_failed',
        serverCode: 'validation_failed',
        details: [{ path: 'token', message: `kötü ${TOKEN}` }],
      }),
    );
    await fillAdd(user);
    await user.click(screen.getByTestId('jira-add-submit'));
    const error = await screen.findByTestId('jira-add-error');
    expect(error.textContent).toContain(t('jira.connection.add.error'));
    expect(error.textContent).toContain('reddedildi •••');
    expect(error.textContent).toContain('token: kötü •••');
    expect(screen.getByTestId<HTMLInputElement>('jira-add-token').value).toBe('');
    expect(leakSurfaces()).not.toContain(TOKEN);
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it('drops a typed token when the form is cancelled', async () => {
    const { user } = mount();
    await fillAdd(user);
    const input = screen.getByTestId<HTMLInputElement>('jira-add-token');
    await user.click(screen.getByTestId('jira-add-cancel'));
    expect(input.value).toBe('');
    expect(leakSurfaces()).not.toContain(TOKEN);
  });
});

describe('Jira card: failures', () => {
  const failed = (status: number, code: string, details?: { path: string; message: string }[]) =>
    new ApiClientError('api', 'sunucu iletisi', {
      status,
      code: JiraErrorCode.safeParse(code).success ? (code as JiraErrorCode) : 'unknown',
      serverCode: code,
      requestId: 'r-7',
      details,
    });

  it('has its own sentence for every known Jira code', () => {
    const texts = JiraErrorCode.options.map((code) => jiraFailureText(failed(502, code)).summary);
    expect(new Set(texts).size).toBe(JiraErrorCode.options.length);
    expect(jiraFailureText(failed(502, 'jira_forbidden'))).toEqual({
      summary: 'Jira yetkisi yok.',
      detail: 'sunucu iletisi\nKod: jira_forbidden\nİstek: r-7',
    });
  });

  it('tells an unknown jira_* code with a general sentence and the code itself', () => {
    expect(jiraFailureText(failed(502, 'jira_future_code'))).toEqual({
      summary: 'Jira isteği başarısız oldu.',
      detail: 'sunucu iletisi\nKod: jira_future_code\nİstek: r-7',
    });
    expect(jiraFailureText(new Error('x')).summary).toBe('İstek başarısız oldu.');
    expect(jiraFailureText(new ApiClientError('network', 'yok')).summary).toBe(
      'Studio sunucusuna ulaşılamadı.',
    );
  });

  it('#152: tells a server error from a server that cannot be reached', () => {
    const crashed = new ApiClientError('api', 'iç hata', {
      status: 500,
      code: 'unknown',
      requestId: 'r-8',
    });
    expect(jiraFailureText(crashed).summary).toBe(
      t('jira.connection.error.serverError', { status: 500 }),
    );
    expect(jiraFailureText(new ApiClientError('timeout', 'süre')).summary).toBe(
      'Studio sunucusuna ulaşılamadı.',
    );
  });

  it('#151: says in Turkish why a request clashed with what is stored, with the reason', () => {
    const clash = new ApiClientError('api', 'Bu site zaten kayıtlı', {
      status: 409,
      code: 'conflict',
    });
    expect(jiraFailureText(clash).summary).toBe(
      t('jira.connection.error.conflict', { reason: 'Bu site zaten kayıtlı' }),
    );
  });

  it('carries the reason and the wait of a rate limit into the detail', () => {
    const text = jiraFailureText(
      failed(429, 'jira_rate_limited', [
        { path: 'retryAfterSec', message: '12' },
        { path: 'reason', message: 'server' },
      ]),
    );
    expect(text.summary).toBe('Jira hız sınırına takıldı.');
    expect(text.detail).toContain('Neden: server');
    expect(text.detail).toContain(t('jira.connection.retryAfter', { n: 12 }));
  });

  it('shows a failed check without changing the state it did not learn', async () => {
    const { user } = mount(response([jiraConnection()]));
    vi.spyOn(jiraApi.connections, 'check').mockRejectedValue(failed(502, 'jira_future_code'));
    const row = await item();
    await user.click(part(row, 'check'));
    const error = await within(row).findByTestId('jira-connection-jc-1-error');
    expect(error.textContent).toContain(t('jira.connection.check.error'));
    expect(error.textContent).toContain('Jira isteği başarısız oldu.');
    expect(error.textContent).toContain('Kod: jira_future_code');
    expect(row.getAttribute('data-state')).toBe('connected');
  });
});

describe('Jira card: one connection', () => {
  it('checks and draws the state the server answered', async () => {
    const { user } = mount(response([jiraConnection('jc-1', { state: 'not_checked' })]));
    const check = vi
      .spyOn(jiraApi.connections, 'check')
      .mockResolvedValue(jiraConnection('jc-1', { state: 'invalid_credentials' }));
    const row = await item();
    expect(part(row, 'status').textContent).toBe('Denetlenmedi');
    await user.click(part(row, 'check'));
    await waitFor(() => expect(row.getAttribute('data-state')).toBe('invalid_credentials'));
    expect(check).toHaveBeenCalledExactlyOnceWith('jc-1');
    expect(part(row, 'status').textContent).toBe('Belirteç geçersiz');
  });

  it('replaces the token without leaking it, and redacts it from a failure', async () => {
    const logs = spyLogs();
    const { user } = mount(response([jiraConnection('jc-1', { state: 'invalid_credentials' })]));
    const put = vi
      .spyOn(jiraApi.connections, 'putCredential')
      .mockRejectedValueOnce(new ApiClientError('api', `olmadı ${TOKEN}`, { status: 502 }))
      .mockResolvedValueOnce(jiraConnection('jc-1'));
    const row = await item();
    await user.click(part(row, 'credential-open'));
    const email = part(row, 'credential-email');
    const input = part(row, 'credential-token') as HTMLInputElement;
    await user.type(email, 'qa-bot@example.test');
    await user.type(input, TOKEN);
    await user.click(part(row, 'credential-submit'));
    const error = await within(row).findByTestId('jira-connection-jc-1-credential-error');
    expect(error.textContent).toContain('olmadı •••');
    expect(input.value).toBe('');
    expect(leakSurfaces()).not.toContain(TOKEN);

    await user.type(input, TOKEN);
    await user.click(part(row, 'credential-submit'));
    await waitFor(() => expect(row.getAttribute('data-state')).toBe('connected'));
    expect(put).toHaveBeenLastCalledWith('jc-1', { token: TOKEN, email: 'qa-bot@example.test' });
    expect(part(row, 'notice').textContent).toBe('Belirteç kaydedildi. Denetim sonucu: Bağlı.');
    expect(within(row).queryByTestId('jira-connection-jc-1-credential')).toBeNull();
    expect(leakSurfaces()).not.toContain(TOKEN);
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it('#150: a Cloud token can be replaced without typing the e-mail again; the stored one stays', async () => {
    const { user } = mount(response([jiraConnection('jc-1', { state: 'invalid_credentials' })]));
    const put = vi
      .spyOn(jiraApi.connections, 'putCredential')
      .mockResolvedValue(jiraConnection('jc-1'));
    const row = await item();
    await user.click(part(row, 'credential-open'));
    expect(row.textContent).toContain(t('jira.connection.credential.emailHint'));
    await user.type(part(row, 'credential-token'), TOKEN);
    await user.click(part(row, 'credential-submit'));
    await waitFor(() => expect(put).toHaveBeenCalledWith('jc-1', { token: TOKEN }));
  });

  it('saves a changed account label', async () => {
    const { user } = mount(response([jiraConnection()]));
    const update = vi
      .spyOn(jiraApi.connections, 'update')
      .mockResolvedValue(jiraConnection('jc-1', { accountLabel: 'Yeni ad' }));
    const row = await item();
    expect(part(row, 'label-save')).toHaveProperty('disabled', true);
    await user.clear(part(row, 'label'));
    await user.type(part(row, 'label'), ' Yeni ad ');
    await user.click(part(row, 'label-save'));
    await waitFor(() =>
      expect(update).toHaveBeenCalledExactlyOnceWith('jc-1', { accountLabel: 'Yeni ad' }),
    );
    await within(row).findByRole('heading', { name: 'Yeni ad' });
  });

  it('keeps writes off until the in-page warning is accepted', async () => {
    const { user } = mount(response([jiraConnection()]));
    const update = vi
      .spyOn(jiraApi.connections, 'update')
      .mockResolvedValueOnce(jiraConnection('jc-1', { writes: 'enabled' }))
      .mockResolvedValueOnce(jiraConnection('jc-1'));
    const row = await item();
    const toggle = part(row, 'writes');
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(part(row, 'writes-body').textContent).toBe(t('jira.connection.writes.bodyOff'));

    await user.click(toggle);
    const confirm = part(row, 'writes-confirm');
    expect(confirm.getAttribute('role')).toBe('alertdialog');
    expect(confirm.textContent).toContain(t('jira.connection.writes.confirmBody'));
    expect(update).not.toHaveBeenCalled();
    // Focus starts on the safe choice; Esc and "Vazgeç" change nothing.
    expect(document.activeElement).toBe(part(row, 'writes-confirm-cancel'));
    await user.keyboard('{Escape}');
    expect(within(row).queryByTestId('jira-connection-jc-1-writes-confirm')).toBeNull();
    expect(update).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    await user.click(toggle);
    await user.click(part(row, 'writes-confirm-accept'));
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(update).toHaveBeenLastCalledWith('jc-1', { writesEnabled: true });
    expect(row.getAttribute('data-writes')).toBe('enabled');
    expect(part(row, 'writes-body').textContent).toBe(t('jira.connection.writes.bodyOn'));

    // Turning it off needs no confirmation.
    await user.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(update).toHaveBeenLastCalledWith('jc-1', { writesEnabled: false });
  });

  it('deletes after an in-page confirmation', async () => {
    const { user } = mount(response([jiraConnection()]));
    const remove = vi.spyOn(jiraApi.connections, 'remove').mockResolvedValue(undefined);
    const row = await item();
    await user.click(part(row, 'remove'));
    expect(remove).not.toHaveBeenCalled();
    await user.click(part(row, 'remove-confirm-cancel'));
    expect(remove).not.toHaveBeenCalled();
    await user.click(part(row, 'remove'));
    await user.click(part(row, 'remove-confirm-accept'));
    await waitFor(() => expect(screen.queryByTestId('jira-connection-jc-1')).toBeNull());
    expect(remove).toHaveBeenCalledExactlyOnceWith('jc-1');
    expect(screen.getByTestId('jira-notice').textContent).toBe('Şirket Jira bağlantısı silindi.');
    expect(screen.getByTestId('jira-empty')).toBeTruthy();
    // #149: the focus does not fall to the page; it goes to the way to add one again.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement).toBe(screen.getByTestId('jira-add-open'));
  });

  it('says why a delete was refused while a write is unsettled, and keeps the connection', async () => {
    const { user } = mount(response([jiraConnection()]));
    vi.spyOn(jiraApi.connections, 'remove').mockRejectedValue(
      new ApiClientError('api', 'Bu bağlantıda sonucu belirsiz bir yazma var', {
        status: 409,
        code: 'jira_write_refused',
        serverCode: 'jira_write_refused',
        details: [{ path: 'reason', message: 'unsettled' }],
      }),
    );
    const row = await item();
    await user.click(part(row, 'remove'));
    await user.click(part(row, 'remove-confirm-accept'));
    const refused = await within(row).findByTestId('jira-connection-jc-1-unsettled');
    expect(refused.getAttribute('role')).toBe('alert');
    expect(refused.textContent).toContain(t('jira.connection.remove.unsettledTitle'));
    expect(refused.textContent).toContain(t('jira.connection.remove.unsettledBody'));
    expect(refused.textContent).toContain('Bu bağlantıda sonucu belirsiz bir yazma var');
    expect(within(row).queryByTestId('jira-connection-jc-1-error')).toBeNull();
    expect(screen.getByTestId('jira-connection-jc-1')).toBeTruthy();
  });
});

describe('Jira card: acceptance-criteria field mapping', () => {
  const FIELDS = {
    items: [
      { id: 'summary', name: 'Summary', custom: false, schemaType: 'string' },
      { id: 'description', name: 'Description', custom: false, schemaType: 'string' },
      { id: 'customfield_10050', name: 'Acceptance Criteria', custom: true, schemaType: 'string' },
      { id: 'customfield_abc', name: 'Bozuk', custom: true, schemaType: null },
    ],
  };

  it('offers only fields the contract can map, custom ones first', () => {
    expect(mappableFields(FIELDS.items).map((field) => field.id)).toEqual([
      'customfield_10050',
      'description',
    ]);
  });

  it('asks Jira for the fields only on request and saves a mapping with PATCH', async () => {
    const { user } = mount(response([jiraConnection()]));
    const fields = vi.spyOn(jiraApi.connections, 'fields').mockResolvedValue(FIELDS);
    const mapping = {
      fieldId: 'customfield_10050',
      name: 'Acceptance Criteria',
      projectKey: 'DEMO',
    };
    const update = vi
      .spyOn(jiraApi.connections, 'update')
      .mockResolvedValueOnce(jiraConnection('jc-1', { criteriaFields: [mapping] }))
      .mockResolvedValueOnce(jiraConnection());
    const row = await item();
    expect(part(row, 'fields-none').textContent).toBe(t('jira.connection.fields.none'));
    expect(fields).not.toHaveBeenCalled();

    await user.click(part(row, 'fields-load'));
    await within(row).findByTestId('jira-connection-jc-1-fields-form');
    expect(fields).toHaveBeenCalledTimes(1);
    expect(part(row, 'fields-select').textContent).toContain(
      'Acceptance Criteria (customfield_10050)',
    );

    await user.type(part(row, 'fields-project'), 'demo-1');
    await user.click(part(row, 'fields-add'));
    expect(within(row).getByRole('alert').textContent).toBe(
      t('jira.connection.fields.projectInvalid'),
    );
    expect(update).not.toHaveBeenCalled();

    await user.clear(part(row, 'fields-project'));
    await user.type(part(row, 'fields-project'), 'demo');
    await user.click(part(row, 'fields-add'));
    await waitFor(() =>
      expect(update).toHaveBeenCalledExactlyOnceWith('jc-1', { criteriaFields: [mapping] }),
    );
    const saved = await within(row).findByTestId('jira-connection-jc-1-fields-item');
    expect(saved.textContent).toContain('Acceptance Criteria');
    expect(saved.textContent).toContain('yalnız DEMO');

    // The same field for the same scope is not sent twice.
    await user.type(part(row, 'fields-project'), 'DEMO');
    await user.click(part(row, 'fields-add'));
    expect(within(row).getByRole('alert').textContent).toBe(t('jira.connection.fields.duplicate'));
    expect(update).toHaveBeenCalledTimes(1);

    await user.click(part(row, 'fields-remove'));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith('jc-1', { criteriaFields: [] }));
    await within(row).findByTestId('jira-connection-jc-1-fields-none');
  });

  it('shows why the field list could not be read', async () => {
    const { user } = mount(response([jiraConnection('jc-1', { state: 'forbidden' })]));
    vi.spyOn(jiraApi.connections, 'fields').mockRejectedValue(
      new ApiClientError('api', 'izin yok', {
        status: 502,
        code: 'jira_forbidden',
        serverCode: 'jira_forbidden',
      }),
    );
    const row = await item();
    await user.click(part(row, 'fields-load'));
    const error = await within(row).findByTestId('jira-connection-jc-1-fields-load-error');
    expect(error.textContent).toContain(t('jira.connection.fields.loadError'));
    expect(error.textContent).toContain('Jira yetkisi yok.');
  });
});

const TEXTAREA = 'com.atlassian.jira.plugin.system.customfieldtypes:textarea';
const DEV_SUMMARY = 'com.atlassian.jira.plugins.jira-development-integration-plugin:devsummarycf';

describe('Jira card: a criteria field that is not text', () => {
  const FIELDS = {
    items: [
      { id: 'customfield_10000', name: 'Development', custom: true, schemaType: DEV_SUMMARY },
      { id: 'customfield_10050', name: 'Kabul Kriterleri', custom: true, schemaType: TEXTAREA },
      { id: 'customfield_10060', name: 'Bilinmeyen', custom: true, schemaType: null },
      { id: 'description', name: 'Description', custom: false, schemaType: 'string' },
    ],
  };

  it('tells text fields from the rest by the type Jira reports', () => {
    expect(FIELDS.items.map(isTextField)).toEqual([false, true, false, true]);
    expect(isTextField({ schemaType: 'array' })).toBe(false);
    expect(
      isTextField({ schemaType: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield' }),
    ).toBe(true);
    expect(fieldTypeText(FIELDS.items[0]!)).toBe('devsummarycf');
    expect(fieldTypeText({ schemaType: 'array' })).toBe('array');
    expect(fieldTypeText({ schemaType: null })).toBeNull();
    // Text fields are offered before the others, so the first choice is never a doubtful one.
    expect(mappableFields(FIELDS.items).map((field) => field.id)).toEqual([
      'customfield_10050',
      'customfield_10060',
      'customfield_10000',
      'description',
    ]);
  });

  it('warns when a non-text field is picked, and still lets it be mapped', async () => {
    const { user } = mount(response([jiraConnection()]));
    vi.spyOn(jiraApi.connections, 'fields').mockResolvedValue(FIELDS);
    const mapping = { fieldId: 'customfield_10000', name: 'Development', projectKey: null };
    const update = vi
      .spyOn(jiraApi.connections, 'update')
      .mockResolvedValue(jiraConnection('jc-1', { criteriaFields: [mapping] }));
    const row = await item();
    await user.click(part(row, 'fields-load'));
    await within(row).findByTestId('jira-connection-jc-1-fields-form');
    // The default choice is a text field: nothing to warn about.
    expect(within(row).queryByTestId('jira-connection-jc-1-fields-type-warning')).toBeNull();

    await user.click(part(row, 'fields-select'));
    await user.click(await screen.findByRole('option', { name: /Development/ }));
    const warning = await within(row).findByTestId('jira-connection-jc-1-fields-type-warning');
    expect(warning.textContent).toContain(t('jira.connection.fields.typeWarningTitle'));
    expect(warning.textContent).toContain('"Development" alanının türü devsummarycf');

    await user.click(part(row, 'fields-select'));
    await user.click(await screen.findByRole('option', { name: /Bilinmeyen/ }));
    expect(part(row, 'fields-type-warning').textContent).toContain(
      'Jira "Bilinmeyen" alanının türünü bildirmedi',
    );

    await user.click(part(row, 'fields-select'));
    await user.click(await screen.findByRole('option', { name: /Development/ }));
    await user.click(part(row, 'fields-add'));
    await waitFor(() =>
      expect(update).toHaveBeenCalledExactlyOnceWith('jc-1', { criteriaFields: [mapping] }),
    );
    // The saved mapping keeps saying it, as long as the field list is known.
    const saved = await within(row).findByTestId('jira-connection-jc-1-fields-item');
    expect(saved.getAttribute('data-text')).toBe('false');
    expect(saved.textContent).toContain(t('jira.connection.fields.notText'));
    expect(part(row, 'fields-item-warning').textContent).toContain('devsummarycf');
  });

  it('says nothing about a mapped field before the field list is read', async () => {
    mount(
      response([
        jiraConnection('jc-1', {
          criteriaFields: [{ fieldId: 'customfield_10000', name: 'Development', projectKey: null }],
        }),
      ]),
    );
    const row = await item();
    expect(part(row, 'fields-item').getAttribute('data-text')).toBeNull();
    expect(within(row).queryByTestId('jira-connection-jc-1-fields-item-warning')).toBeNull();
  });
});

describe('Jira card: extra fields', () => {
  const FIELDS = {
    items: [
      { id: 'summary', name: 'Summary', custom: false, schemaType: 'string' },
      { id: 'customfield_10020', name: 'Sprint', custom: true, schemaType: 'array' },
      { id: 'customfield_10071', name: 'Etki', custom: true, schemaType: TEXTAREA },
      { id: 'customfield_bozuk', name: 'Bozuk', custom: true, schemaType: null },
    ],
  };

  it('offers custom fields only, without the ones already chosen', () => {
    expect(extraFieldOptions(FIELDS.items, []).map((field) => field.id)).toEqual([
      'customfield_10071',
      'customfield_10020',
    ]);
    expect(extraFieldOptions(FIELDS.items, ['customfield_10071']).map((f) => f.id)).toEqual([
      'customfield_10020',
    ]);
  });

  it('reads the field list once for both pickers and saves the whole list with PATCH', async () => {
    const { user } = mount(response([jiraConnection()]));
    const fields = vi.spyOn(jiraApi.connections, 'fields').mockResolvedValue(FIELDS);
    const update = vi
      .spyOn(jiraApi.connections, 'update')
      .mockResolvedValueOnce(jiraConnection('jc-1', { extraFields: ['customfield_10071'] }))
      .mockResolvedValueOnce(
        jiraConnection('jc-1', { extraFields: ['customfield_10071', 'customfield_10020'] }),
      )
      .mockResolvedValueOnce(jiraConnection('jc-1', { extraFields: ['customfield_10020'] }));
    const row = await item();
    expect(part(row, 'extra-none').textContent).toBe(t('jira.connection.extra.none'));
    expect(part(row, 'extra-policy').textContent).toBe(t('jira.connection.extra.policyExternal'));
    expect(fields).not.toHaveBeenCalled();

    await user.click(part(row, 'extra-load'));
    await within(row).findByTestId('jira-connection-jc-1-extra-form');
    // The criteria picker got the same list without a second request.
    expect(within(row).getByTestId('jira-connection-jc-1-fields-form')).toBeTruthy();
    expect(fields).toHaveBeenCalledTimes(1);
    expect(part(row, 'extra-select').textContent).toContain('Etki (customfield_10071)');

    await user.click(part(row, 'extra-add'));
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith('jc-1', { extraFields: ['customfield_10071'] }),
    );
    const first = await within(row).findByTestId('jira-connection-jc-1-extra-item');
    expect(first.textContent).toContain('Etki');
    expect(first.textContent).toContain('customfield_10071');
    expect(part(row, 'extra-count').textContent).toBe('1 / 20 alan');
    expect(part(row, 'extra-notice').textContent).toBe(t('jira.connection.extra.saved'));

    // The next free field is offered; adding sends the WHOLE list.
    await waitFor(() =>
      expect(part(row, 'extra-select').textContent).toContain('Sprint (customfield_10020)'),
    );
    await user.click(part(row, 'extra-add'));
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith('jc-1', {
        extraFields: ['customfield_10071', 'customfield_10020'],
      }),
    );
    await waitFor(() =>
      expect(part(row, 'extra-empty').textContent).toBe(t('jira.connection.extra.noMore')),
    );

    await user.click(within(row).getAllByTestId('jira-connection-jc-1-extra-remove')[0]!);
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith('jc-1', { extraFields: ['customfield_10020'] }),
    );
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('shows stored ids before the list is read, stops at 20, and says what a local-only site does', async () => {
    const twenty = Array.from({ length: 20 }, (_, index) => `customfield_${10100 + index}`);
    mount(response([jiraConnection('jc-1', { extraFields: twenty, contentPolicy: 'local_only' })]));
    const row = await item();
    const items = within(row).getAllByTestId('jira-connection-jc-1-extra-item');
    expect(items).toHaveLength(20);
    expect(items[0]!.textContent).toContain('customfield_10100');
    expect(part(row, 'extra-count').textContent).toBe('20 / 20 alan');
    expect(part(row, 'extra-limit').textContent).toContain('En çok 20 ek alan');
    expect(within(row).queryByTestId('jira-connection-jc-1-extra-load')).toBeNull();
    expect(part(row, 'extra-policy').textContent).toBe(t('jira.connection.extra.policyLocal'));
  });

  it('keeps the list and shows the reason when saving fails', async () => {
    const { user } = mount(response([jiraConnection('jc-1', { extraFields: ['customfield_1'] })]));
    vi.spyOn(jiraApi.connections, 'update').mockRejectedValue(
      new ApiClientError('api', 'geçersiz', {
        status: 400,
        code: 'validation_failed',
        serverCode: 'validation_failed',
      }),
    );
    const row = await item();
    await user.click(part(row, 'extra-remove'));
    const error = await within(row).findByTestId('jira-connection-jc-1-extra-error');
    expect(error.textContent).toContain(t('jira.connection.extra.error'));
    expect(within(row).getAllByTestId('jira-connection-jc-1-extra-item')).toHaveLength(1);
  });
});

describe('Jira card: content policy', () => {
  it('draws the policy the server reports, with what each choice means', async () => {
    mount(
      response([
        jiraConnection('jc-1'),
        jiraConnection('jc-2', {
          baseUrl: 'https://baska.atlassian.net',
          contentPolicy: 'local_only',
        }),
      ]),
    );
    const open = await item();
    expect(part(open, 'policy').getAttribute('data-policy')).toBe('external_model_allowed');
    expect((part(open, 'policy-external_model_allowed') as HTMLInputElement).checked).toBe(true);
    expect((part(open, 'policy-local_only') as HTMLInputElement).checked).toBe(false);
    expect(part(open, 'policy').textContent).toContain('Claude ile işlenebilir');
    expect(part(open, 'policy').textContent).toContain('Yalnız yerel');
    expect(part(open, 'policy-local_only-note').textContent).toBe(
      'İçerik modele gönderilmez; ajan yalnız kimlikleri görür.',
    );
    const local = await item('jc-2');
    expect((part(local, 'policy-local_only', 'jc-2') as HTMLInputElement).checked).toBe(true);
  });

  it('narrows to local-only at once with PATCH', async () => {
    const { user } = mount(response([jiraConnection()]));
    const update = vi
      .spyOn(jiraApi.connections, 'update')
      .mockResolvedValue(jiraConnection('jc-1', { contentPolicy: 'local_only' }));
    const row = await item();
    await user.click(part(row, 'policy-local_only'));
    await waitFor(() =>
      expect(update).toHaveBeenCalledExactlyOnceWith('jc-1', { contentPolicy: 'local_only' }),
    );
    await waitFor(() => expect(part(row, 'policy').getAttribute('data-policy')).toBe('local_only'));
    expect(part(row, 'policy-notice').textContent).toBe(
      t('jira.connection.contentPolicy.saved.local_only'),
    );
  });

  it('asks before content may go to the model again, and sends nothing when cancelled', async () => {
    const { user } = mount(response([jiraConnection('jc-1', { contentPolicy: 'local_only' })]));
    const update = vi.spyOn(jiraApi.connections, 'update').mockResolvedValue(jiraConnection());
    const row = await item();
    await user.click(part(row, 'policy-external_model_allowed'));
    const confirm = await within(row).findByTestId('jira-connection-jc-1-policy-confirm');
    expect(confirm.textContent).toContain(t('jira.connection.contentPolicy.confirmTitle'));
    expect(update).not.toHaveBeenCalled();
    // Still drawn as the server has it.
    expect((part(row, 'policy-local_only') as HTMLInputElement).checked).toBe(true);

    await user.click(part(row, 'policy-confirm-cancel'));
    expect(within(row).queryByTestId('jira-connection-jc-1-policy-confirm')).toBeNull();
    expect(update).not.toHaveBeenCalled();

    await user.click(part(row, 'policy-external_model_allowed'));
    await user.click(await within(row).findByTestId('jira-connection-jc-1-policy-confirm-accept'));
    await waitFor(() =>
      expect(update).toHaveBeenCalledExactlyOnceWith('jc-1', {
        contentPolicy: 'external_model_allowed',
      }),
    );
    await waitFor(() =>
      expect(part(row, 'policy').getAttribute('data-policy')).toBe('external_model_allowed'),
    );
  });

  it('keeps the server value and shows the reason when the change fails', async () => {
    const { user } = mount(response([jiraConnection()]));
    vi.spyOn(jiraApi.connections, 'update').mockRejectedValue(
      new ApiClientError('network', 'ulaşılamadı', { status: 0 }),
    );
    const row = await item();
    await user.click(part(row, 'policy-local_only'));
    const error = await within(row).findByTestId('jira-connection-jc-1-policy-error');
    expect(error.textContent).toContain(t('jira.connection.contentPolicy.error'));
    expect(part(row, 'policy').getAttribute('data-policy')).toBe('external_model_allowed');
    expect((part(row, 'policy-external_model_allowed') as HTMLInputElement).checked).toBe(true);
  });
});

describe('Jira card: projects', () => {
  const PROJECTS = {
    items: [
      { key: 'DEMO', id: '10000', name: 'Demo Projesi' },
      { key: 'WIKI', id: '10001', name: '<b>Wiki</b>' },
    ],
    truncated: false,
  };

  it('asks Jira for the projects only on request and lists key and name as plain text', async () => {
    const { user } = mount(response([jiraConnection()]));
    const projects = vi.spyOn(jiraApi.connections, 'projects').mockResolvedValue(PROJECTS);
    const row = await item();
    expect(projects).not.toHaveBeenCalled();
    await user.click(part(row, 'projects-load'));
    const list = await within(row).findByTestId('jira-connection-jc-1-projects-list');
    expect(projects).toHaveBeenCalledTimes(1);
    expect(projects.mock.calls[0]![0]).toBe('jc-1');
    const items = within(list).getAllByTestId('jira-connection-jc-1-projects-item');
    expect(items.map((entry) => entry.getAttribute('data-project'))).toEqual(['DEMO', 'WIKI']);
    expect(items[0]!.textContent).toBe('DEMODemo Projesi');
    // A name is Jira text: never markup.
    expect(items[1]!.textContent).toBe('WIKI<b>Wiki</b>');
    expect(list.querySelector('b')).toBeNull();
    expect(part(row, 'projects-count').textContent).toBe('2 proje');
    expect(within(row).queryByTestId('jira-connection-jc-1-projects-truncated')).toBeNull();
  });

  it('says so when Jira has more projects than are shown', async () => {
    const { user } = mount(response([jiraConnection()]));
    const items = Array.from({ length: 50 }, (_, index) => ({
      key: `P${index}X`,
      id: String(20000 + index),
      name: `Proje ${index}`,
    }));
    vi.spyOn(jiraApi.connections, 'projects').mockResolvedValue({ items, truncated: true });
    const row = await item();
    await user.click(part(row, 'projects-load'));
    const note = await within(row).findByTestId('jira-connection-jc-1-projects-truncated');
    expect(note.textContent).toContain('Yalnız ilk 50 proje gösteriliyor');
    expect(within(row).getAllByTestId('jira-connection-jc-1-projects-item')).toHaveLength(50);
  });

  it('tells an empty list from a failed one, and retries', async () => {
    const { user } = mount(
      response([jiraConnection('jc-1'), jiraConnection('jc-2', { baseUrl: 'https://b.example' })]),
    );
    const projects = vi.spyOn(jiraApi.connections, 'projects').mockImplementation((id) =>
      id === 'jc-2'
        ? Promise.resolve({ items: [], truncated: false })
        : Promise.reject(
            new ApiClientError('api', 'izin yok', {
              status: 502,
              code: 'jira_forbidden',
              serverCode: 'jira_forbidden',
            }),
          ),
    );
    const row = await item();
    await user.click(part(row, 'projects-load'));
    const error = await within(row).findByTestId('jira-connection-jc-1-projects-load-error');
    expect(error.textContent).toContain(t('jira.connection.projects.loadError'));
    expect(error.textContent).toContain('Jira yetkisi yok.');
    await user.click(part(row, 'projects-retry'));
    await waitFor(() => expect(projects).toHaveBeenCalledTimes(2));

    const other = await item('jc-2');
    await user.click(part(other, 'projects-load', 'jc-2'));
    const empty = await within(other).findByTestId('jira-connection-jc-2-projects-empty');
    expect(empty.textContent).toBe(t('jira.connection.projects.empty'));
  });
});
