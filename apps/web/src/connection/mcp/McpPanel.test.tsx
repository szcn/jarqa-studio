import type { ExecutionEvent, McpConnectionListResponse } from '@studio/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { mcpConnectionsApi } from '../../api/mcpConnections';
import { startMcpSync } from '../../api/mcpQueries';
import { queryClient } from '../../api/queries';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { httpConnection, mcpList, mcpTestResult, stdioConnection } from '../../test/mcp';
import { initialConnectionState } from '../machine';
import { useConnection } from '../monitor';
import { McpPanel } from './McpPanel';
import { draftOf, saveErrors, toSaveInput } from './model';

const SECRET = 'synthetic-mcp-secret-4417';

function mount(data: McpConnectionListResponse | Error = mcpList([stdioConnection()])) {
  const list = vi
    .spyOn(mcpConnectionsApi, 'list')
    .mockImplementation(() =>
      data instanceof Error ? Promise.reject(data) : Promise.resolve(data),
    );
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <McpPanel />
      </ToastProvider>
    </TooltipProvider>,
  );
  return { list, user: userEvent.setup() };
}

const apiFailure = (
  status: number,
  code: ApiClientError['code'],
  message: string,
  details?: { path: string; message: string }[],
) => new ApiClientError('api', message, { status, code, serverCode: code, details });

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('MCP connections model', () => {
  it('sends the whole stdio record, names only for secrets', () => {
    const input = toSaveInput({
      ...draftOf(null),
      name: 'sorgu',
      title: 'Sorgu',
      description: 'Veritabanı\nsorgusu',
      command: 'uv',
      args: 'run\n  veritabani  \n',
      cwd: '/opt/sorgu',
      env: 'MODE=test\n\nLOG=info',
      secretEnv: 'DB_PASSWORD, DB_USER',
      scopeMode: 'list',
      scopeAgents: 'ui-test-expert api-test-expert',
      orchestrator: true,
      toolsMode: 'list',
      toolsAllow: 'list_*\nquery',
    });
    expect(input).toEqual({
      ok: true,
      body: {
        transport: 'stdio',
        name: 'sorgu',
        title: 'Sorgu',
        description: 'Veritabanı sorgusu',
        enabled: true,
        secretEnv: ['DB_PASSWORD', 'DB_USER'],
        scope: { agents: ['ui-test-expert', 'api-test-expert'], orchestrator: true },
        toolsAllow: ['list_*', 'query'],
        command: 'uv',
        args: ['run', 'veritabani'],
        cwd: '/opt/sorgu',
        env: { MODE: 'test', LOG: 'info' },
      },
    });
  });

  it('round-trips a stored record through the form', () => {
    for (const connection of [stdioConnection(), httpConnection()]) {
      const input = toSaveInput(draftOf(connection));
      expect(input.ok).toBe(true);
      const {
        id: _id,
        origin: _o,
        secretsSet: _s,
        createdAt: _c,
        updatedAt: _u,
        ...rest
      } = connection;
      if (input.ok) expect(input.body).toEqual(rest);
    }
  });

  it('refuses what can be told before sending', () => {
    const bad = toSaveInput({
      ...draftOf(null),
      name: 'playwright-x',
      env: 'ADSIZ',
      secretEnv: '1abc',
      scopeMode: 'list',
      toolsMode: 'list',
    });
    expect(bad).toEqual({
      ok: false,
      errors: {
        name: t('mcp.errors.nameReserved'),
        title: t('mcp.errors.titleRequired'),
        command: t('mcp.errors.commandRequired'),
        env: t('mcp.errors.envLine', { line: 'ADSIZ' }),
        secretEnv: t('mcp.errors.secretName', { name: '1abc' }),
        scope: t('mcp.errors.scopeEmpty'),
        toolsAllow: t('mcp.errors.toolsEmpty'),
      },
    });
    const remote = toSaveInput({
      ...draftOf(null),
      transport: 'sse',
      name: 'Ad',
      title: 'x',
      url: 'ftp://x',
    });
    expect(remote).toMatchObject({
      ok: false,
      errors: { name: t('mcp.errors.nameFormat'), url: t('mcp.errors.urlInvalid') },
    });
  });

  it('puts the server’s refusal on its field and points a secret-looking value to secretEnv', () => {
    const errors = saveErrors(
      apiFailure(400, 'validation_failed', 'Invalid request body', [
        {
          path: 'body.env.API_TOKEN',
          message:
            "sır gibi görünen değer: adı secretEnv'e ekleyin, değeri anahtar zincirine yazın",
        },
        { path: 'body.secretEnv', message: '{{secret:X}} başvurusu secretEnv içinde yok' },
      ]),
      'sorgu',
    );
    expect(errors.env).toBe(
      `API_TOKEN: sır gibi görünen değer: adı secretEnv'e ekleyin, değeri anahtar zincirine yazın. ${t('mcp.errors.useSecretEnv', { name: 'API_TOKEN' })}`,
    );
    expect(errors.secretEnv).toBe('{{secret:X}} başvurusu secretEnv içinde yok');
    // #528: a credential inside a value (an argument, the address, a connection string).
    const how = "gizli girdi yapın: adını secretEnv'e ekleyin, burada {{secret:AD}} yazın";
    const plain = saveErrors(
      apiFailure(400, 'validation_failed', 'Invalid request body', [
        {
          path: 'body.args.1',
          message: `düz metin kimlik bilgisi: "--password" bayrağının değeri; ${how}`,
        },
        {
          path: 'body.env.DATABASE_URL',
          message: `düz metin kimlik bilgisi: adreste kullanıcı:parola; ${how}`,
        },
      ]),
      'sorgu',
    );
    expect(plain.args).toBe(
      `${t('mcp.errors.argLine', { line: 2 })}düz metin kimlik bilgisi: "--password" bayrağının değeri; ${how}. ${t('mcp.errors.useSecretRef')}`,
    );
    expect(plain.env).toBe(
      `DATABASE_URL: düz metin kimlik bilgisi: adreste kullanıcı:parola; ${how}. ${t('mcp.errors.useSecretRef')}`,
    );
    const remote = saveErrors(
      apiFailure(400, 'validation_failed', 'Invalid request body', [
        { path: 'body.url', message: `düz metin kimlik bilgisi: "token=" değeri; ${how}` },
      ]),
      'uzak',
    );
    expect(remote.url).toContain(t('mcp.errors.useSecretRef'));
    expect(
      saveErrors(apiFailure(409, 'conflict', '"sorgu" adlı bir MCP bağlantısı zaten var'), 'sorgu'),
    ).toEqual({ name: t('mcp.errors.nameTaken', { name: 'sorgu' }) });
    expect(
      saveErrors(apiFailure(409, 'conflict', 'En çok 50 MCP bağlantısı olabilir'), 'x').form,
    ).toContain('En çok 50');
  });
});

describe('<McpPanel />', () => {
  it('lists each connection: transport, enabled, scope, tools, origin and which secrets are set', async () => {
    mount(
      mcpList([
        stdioConnection('mcp-1', { secretEnv: ['FIXTURE_TOKEN', 'OTHER'], secretsSet: ['OTHER'] }),
        httpConnection(),
      ]),
    );
    const first = await screen.findByTestId('mcp-mcp-1');
    expect(first.getAttribute('data-transport')).toBe('stdio');
    expect(within(first).getByTestId('mcp-mcp-1-enabled').textContent).toBe(t('mcp.enabled'));
    expect(within(first).getByTestId('mcp-mcp-1-target').textContent).toContain(
      'node fixture-server.ts',
    );
    expect(within(first).getByTestId('mcp-mcp-1-scope').textContent).toBe(
      `${t('mcp.scope.executors')} · ${t('mcp.scope.orchestratorNo')}`,
    );
    expect(within(first).getByTestId('mcp-mcp-1-tools').textContent).toBe(t('mcp.tools.all'));
    expect(within(first).getByTestId('mcp-mcp-1-secret-FIXTURE_TOKEN-state').textContent).toBe(
      t('mcp.secret.missing'),
    );
    expect(within(first).getByTestId('mcp-mcp-1-secret-OTHER-state').textContent).toBe(
      t('mcp.secret.set'),
    );
    expect(within(first).getByTestId('mcp-mcp-1-missing').textContent).toBe(
      t('mcp.secret.missingCount', { count: 1 }),
    );
    expect(within(first).queryByTestId('mcp-mcp-1-file-note')).toBeNull();

    const second = screen.getByTestId('mcp-mcp-2');
    expect(second.getAttribute('data-origin')).toBe('file');
    expect(within(second).getByTestId('mcp-mcp-2-file-note').textContent).toBe(
      t('mcp.origin.fileNote'),
    );
    expect(within(second).getByTestId('mcp-mcp-2-enabled').textContent).toBe(t('mcp.disabled'));
    expect(within(second).getByTestId('mcp-mcp-2-scope').textContent).toBe(
      `${t('mcp.scope.only', { agents: 'ui-test-expert' })} · ${t('mcp.scope.orchestratorYes')}`,
    );
    expect(within(second).getByTestId('mcp-mcp-2-tools').textContent).toBe(
      t('mcp.tools.only', { tools: 'list_*, query' }),
    );
    expect(within(second).getByTestId('mcp-mcp-2-headers').textContent).toBe('X-Kipi: deneme');
    expect(screen.getByTestId('mcp-policy-attached')).toBeTruthy();
  });

  it('says external MCP is off while guards are on, and empty when there is none', async () => {
    mount(mcpList([], { guards: 'on', attached: false, withGuards: false }));
    expect((await screen.findByTestId('mcp-policy-off')).textContent).toContain(
      t('mcp.policy.offTitle'),
    );
    expect(screen.getByTestId('mcp-empty').textContent).toContain(t('mcp.emptyTitle'));
  });

  it('adds a connection, shows the server’s refusal on the field, then saves', async () => {
    const { user, list } = mount(mcpList([]));
    const created = stdioConnection('mcp-9', { name: 'yeni', title: 'Yeni', env: {} });
    const create = vi
      .spyOn(mcpConnectionsApi, 'create')
      .mockRejectedValueOnce(
        apiFailure(400, 'validation_failed', 'Invalid request body', [
          { path: 'body.env.API_TOKEN', message: 'sır gibi görünen değer' },
        ]),
      )
      .mockImplementationOnce(async () => {
        list.mockResolvedValue(mcpList([created]));
        return created;
      });
    await user.click(await screen.findByTestId('mcp-add-open'));
    await user.type(screen.getByTestId('mcp-field-name'), 'yeni');
    await user.type(screen.getByTestId('mcp-field-title'), 'Yeni');
    await user.type(screen.getByTestId('mcp-field-command'), 'node');
    await user.type(screen.getByTestId('mcp-field-env'), 'API_TOKEN=duz-deger');
    await user.click(screen.getByTestId('mcp-save'));
    const field = screen.getByTestId('mcp-field-env');
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
    expect(document.body.textContent).toContain(
      t('mcp.errors.useSecretEnv', { name: 'API_TOKEN' }),
    );

    await user.clear(field);
    await user.type(screen.getByTestId('mcp-field-secret-env'), 'API_TOKEN');
    await user.click(screen.getByTestId('mcp-save'));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]![0]).toMatchObject({
      transport: 'stdio',
      name: 'yeni',
      env: {},
      secretEnv: ['API_TOKEN'],
      scope: { agents: 'executors', orchestrator: false },
      toolsAllow: null,
    });
    expect(await screen.findByTestId('mcp-mcp-9')).toBeTruthy();
    expect(screen.queryByTestId('mcp-add-form')).toBeNull();
  });

  it('writes a secret once: the field is emptied, the value is in no page surface, the row says set', async () => {
    const { user, list } = mount();
    const set = vi.spyOn(mcpConnectionsApi, 'setSecret').mockImplementation(async () => {
      list.mockResolvedValue(
        mcpList([stdioConnection('mcp-1', { secretsSet: ['FIXTURE_TOKEN'] })]),
      );
    });
    const input = (await screen.findByTestId(
      'mcp-mcp-1-secret-FIXTURE_TOKEN-input',
    )) as HTMLInputElement;
    expect(input.type).toBe('password');
    await user.type(input, SECRET);
    await user.click(screen.getByTestId('mcp-mcp-1-secret-FIXTURE_TOKEN-save'));
    await waitFor(() =>
      expect(screen.getByTestId('mcp-mcp-1-secret-FIXTURE_TOKEN-state').textContent).toBe(
        t('mcp.secret.set'),
      ),
    );
    expect(set).toHaveBeenCalledWith('mcp-1', 'FIXTURE_TOKEN', SECRET);
    expect(input.value).toBe('');
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain(SECRET);
    expect(screen.getByTestId('mcp-mcp-1-secret-FIXTURE_TOKEN-notice').textContent).toBe(
      t('mcp.secret.saved', { name: 'FIXTURE_TOKEN' }),
    );

    // Removing asks first; 404 (already gone) is what was asked for.
    vi.spyOn(mcpConnectionsApi, 'deleteSecret').mockRejectedValue(
      apiFailure(404, 'not_found', 'Gizli girdi bulunamadı'),
    );
    await user.click(screen.getByTestId('mcp-mcp-1-secret-FIXTURE_TOKEN-remove'));
    await user.click(screen.getByTestId('mcp-mcp-1-secret-FIXTURE_TOKEN-remove-confirm-accept'));
    expect((await screen.findByTestId('mcp-mcp-1-secret-FIXTURE_TOKEN-notice')).textContent).toBe(
      t('mcp.secret.alreadyGone', { name: 'FIXTURE_TOKEN' }),
    );
  });

  it('tests a connection: a pending state while the server starts, then its tools', async () => {
    const { user } = mount();
    let answer: (value: ReturnType<typeof mcpTestResult>) => void = () => {};
    vi.spyOn(mcpConnectionsApi, 'test').mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    await user.click(await screen.findByTestId('mcp-mcp-1-test'));
    expect(screen.getByTestId('mcp-mcp-1-testing').textContent).toContain('90');
    await act(async () => answer(mcpTestResult({ missingSecrets: ['FIXTURE_TOKEN'] })));
    const result = await screen.findByTestId('mcp-mcp-1-test-result');
    expect(result.getAttribute('data-ok')).toBe('true');
    expect(screen.queryByTestId('mcp-mcp-1-testing')).toBeNull();
    const tools = within(result).getAllByTestId('mcp-mcp-1-test-result-tool');
    expect(
      tools.map((tool) => [tool.getAttribute('data-name'), tool.getAttribute('data-allowed')]),
    ).toEqual([
      ['echo', 'true'],
      ['show_env', 'false'],
    ]);
    expect(within(result).getByTestId('mcp-mcp-1-test-result-missing').textContent).toBe(
      t('mcp.test.missing', { names: 'FIXTURE_TOKEN' }),
    );
    expect(within(result).getByTestId('mcp-mcp-1-test-result-summary').textContent).toContain(
      'studio-fixture 0.0.1',
    );
  });

  it('shows a failed start with its code and masked text', async () => {
    const { user } = mount();
    vi.spyOn(mcpConnectionsApi, 'test').mockResolvedValue(
      mcpTestResult({
        ok: false,
        toolCount: 0,
        tools: [],
        errorCode: 'spawn',
        error: 'açılış hatası: ••••••',
        serverName: null,
        serverVersion: null,
      }),
    );
    await user.click(await screen.findByTestId('mcp-mcp-1-test'));
    const result = await screen.findByTestId('mcp-mcp-1-test-result');
    expect(result.getAttribute('data-ok')).toBe('false');
    expect(result.textContent).toContain(t('mcp.test.errorCode', { code: 'spawn' }));
    expect(within(result).getByTestId('mcp-mcp-1-test-result-error').textContent).toBe(
      'açılış hatası: ••••••',
    );
  });

  it('deletes only after confirmation', async () => {
    const { user, list } = mount();
    const remove = vi.spyOn(mcpConnectionsApi, 'remove').mockImplementation(async () => {
      list.mockResolvedValue(mcpList([]));
    });
    await user.click(await screen.findByTestId('mcp-mcp-1-remove'));
    expect(remove).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('mcp-mcp-1-remove-confirm-cancel'));
    expect(screen.getByTestId('mcp-mcp-1')).toBeTruthy();
    await user.click(screen.getByTestId('mcp-mcp-1-remove'));
    await user.click(screen.getByTestId('mcp-mcp-1-remove-confirm-accept'));
    await waitFor(() => expect(screen.queryByTestId('mcp-mcp-1')).toBeNull());
    expect(remove).toHaveBeenCalledWith('mcp-1');
  });

  it('edits the whole record in place', async () => {
    const { user, list } = mount();
    const update = vi.spyOn(mcpConnectionsApi, 'update').mockImplementation(async (_id, body) => {
      const saved = stdioConnection('mcp-1', { title: body.title });
      list.mockResolvedValue(mcpList([saved]));
      return saved;
    });
    await user.click(await screen.findByTestId('mcp-mcp-1-edit'));
    const title = screen.getByTestId('mcp-field-title');
    await user.clear(title);
    await user.type(title, 'Yeni başlık');
    await user.click(screen.getByTestId('mcp-save'));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0]![1]).toMatchObject({
      transport: 'stdio',
      name: 'fixture',
      title: 'Yeni başlık',
      command: 'node',
      args: ['fixture-server.ts'],
      env: { FIXTURE_MODE: 'deneme' },
      secretEnv: ['FIXTURE_TOKEN'],
    });
    expect(await screen.findByText('Yeni başlık')).toBeTruthy();
  });

  it('reads the list again on mcp.connection.changed', async () => {
    let emit: (event: ExecutionEvent) => void = () => {};
    const stop = startMcpSync({
      onEvent: (listener) => {
        emit = listener;
        return () => {};
      },
      onSyncNeeded: () => () => {},
      onBootChanged: () => () => {},
    });
    const { list } = mount(mcpList([]));
    await screen.findByTestId('mcp-empty');
    list.mockResolvedValue(mcpList([stdioConnection()]));
    act(() =>
      emit({
        type: 'mcp.connection.changed',
        sequence: 7,
        at: '2026-12-21T10:00:00.000Z',
        payload: { connectionId: 'mcp-1', deleted: false },
      } as unknown as ExecutionEvent),
    );
    expect(await screen.findByTestId('mcp-mcp-1')).toBeTruthy();
    stop();
  });
});
