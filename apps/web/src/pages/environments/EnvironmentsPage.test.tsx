import { EnvironmentProxy, type ExecutionEvent } from '@studio/contracts';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { environmentsApi } from '../../api/environments';
import { queryClient } from '../../api/queries';
import { startRunSync } from '../../api/runQueries';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { READ_FAILURES } from '../../runs/testing';
import { environment, runEvent, TARGET_URL } from '../../test/runs';
import EnvironmentsPage, {
  httpOrigin,
  parseProxy,
  proxyProblemText,
  saveErrors,
  toSaveInput,
  type ProxyProblem,
} from './EnvironmentsPage';

type Env = ReturnType<typeof environment>;

const local = environment('env-1');
const production = environment('env-2', {
  name: 'Canlı vitrin',
  baseUrl: 'https://vitrin.example.test',
  extraOrigins: ['https://api.example.test'],
  kind: 'production',
  allowWrites: false,
});

function mount(items: Env[] | Error = [local, production]) {
  const list = vi
    .spyOn(environmentsApi, 'list')
    .mockImplementation(() =>
      items instanceof Error ? Promise.reject(items) : Promise.resolve({ items }),
    );
  // K-425 (#657): every row reads its vault's names; an empty one here.
  vi.spyOn(environmentsApi, 'secretNames').mockResolvedValue({ names: [] });
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <EnvironmentsPage />
      </ToastProvider>
    </TooltipProvider>,
  );
  return { list, user: userEvent.setup() };
}

const tunnelled = environment('env-7', {
  name: 'Örnek',
  baseUrl: 'https://ornek.example.test',
  kind: 'test',
  allowWrites: false,
  proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 },
});

const row = (id: string) => screen.findByTestId(`environment-row-${id}`);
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
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('/environments', () => {
  it('lists what the server returns: name, kind, address as text and write permission', async () => {
    mount();
    const first = await row('env-1');
    expect(first.textContent).toContain('Pazar (yerel)');
    expect(first.textContent).toContain(t('environments.kind.local'));
    expect(first.textContent).toContain(t('environments.writes.allowed'));
    expect(within(first).getByTestId('environment-url').textContent).toBe(TARGET_URL);

    const second = await row('env-2');
    expect(second.getAttribute('data-kind')).toBe('production');
    expect(second.textContent).toContain(t('environments.writes.readOnly'));
    expect(second.textContent).toContain(t('environments.writes.productionLocked'));
    expect(second.textContent).toContain('https://api.example.test');
    // Addresses are text: nothing on the page links to them.
    expect(screen.getByTestId('environments-list').querySelector('a')).toBeNull();
    expect(screen.getByTestId('environments-count').textContent).toBe(
      t('environments.count', { count: 2 }),
    );
  });

  it('every environment has its vault section, offering the others as "also write to" (K-425)', async () => {
    const { user } = mount();
    const first = await row('env-1');
    const vault = within(first).getByTestId('environment-vault');
    expect(within(vault).getByRole('heading', { level: 3 }).textContent).toBe(
      t('environments.vault.title'),
    );
    expect((await within(vault).findByTestId('vault-count')).textContent).toBe(
      t('environments.vault.count', { count: 0 }),
    );
    expect(within(await row('env-2')).getByTestId('environment-vault')).toBeTruthy();
    await user.click(within(vault).getByTestId('vault-add'));
    const also = within(vault).getByTestId('vault-also');
    expect(within(also).getByLabelText('Canlı vitrin')).toBeTruthy();
    expect(within(also).queryByLabelText('Pazar (yerel)')).toBeNull();
  });

  it('says so when there is none, and when the list cannot be read', async () => {
    const empty = mount([]);
    expect(await screen.findByText(t('environments.emptyTitle'))).toBeTruthy();
    expect(screen.getByTestId('environment-add')).toBeTruthy();
    empty.list.mockRejectedValue(apiFailure(500, 'internal_error', 'bozuk'));
    await act(() => queryClient.resetQueries());
    expect(await screen.findByText(t('environments.loadError'))).toBeTruthy();
  });

  it('adds an environment and shows it without waiting for the event', async () => {
    const { user, list } = mount([local]);
    const created = environment('env-9', {
      name: 'Ön üretim',
      baseUrl: 'https://on.example.test',
      kind: 'staging',
      allowWrites: true,
    });
    const create = vi.spyOn(environmentsApi, 'create').mockImplementation(async () => {
      list.mockResolvedValue({ items: [local, created] });
      return created;
    });
    await row('env-1');
    await user.click(screen.getByTestId('environment-add'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(t('environments.dialog.addTitle'));
    // Writes are off until the user turns them on.
    expect(within(dialog).getByTestId('environment-allow-writes')).toHaveProperty('checked', false);

    await user.type(within(dialog).getByTestId('environment-name'), ' Ön üretim ');
    await user.type(within(dialog).getByTestId('environment-base-url'), 'https://on.example.test');
    await user.click(within(dialog).getByTestId('environment-kind-staging'));
    await user.click(within(dialog).getByTestId('environment-allow-writes'));
    await user.type(
      within(dialog).getByTestId('environment-extra-origins'),
      'https://api.on.example.test\n',
    );
    await user.click(within(dialog).getByTestId('environment-save'));

    // The saved toast is a dialog too: the form going away is what says the dialog closed.
    await waitFor(() => expect(screen.queryByTestId('environment-form')).toBeNull());
    expect(screen.getByText(t('environments.saved'))).toBeTruthy();
    expect(create).toHaveBeenCalledWith({
      name: 'Ön üretim',
      baseUrl: 'https://on.example.test',
      extraOrigins: ['https://api.on.example.test'],
      kind: 'staging',
      allowWrites: true,
      proxy: null,
      authOrigins: [],
    });
    expect((await row('env-9')).textContent).toContain('Ön üretim');
  });

  it('locks writes off for a production environment', async () => {
    const { user, list } = mount([local]);
    const saved = { ...local, kind: 'production' as const, allowWrites: false };
    const update = vi.spyOn(environmentsApi, 'update').mockImplementation(async () => {
      list.mockResolvedValue({ items: [saved] });
      return saved;
    });
    await user.click(within(await row('env-1')).getByTestId('environment-edit'));
    const dialog = await screen.findByRole('dialog');
    const writes = within(dialog).getByTestId('environment-allow-writes') as HTMLInputElement;
    expect(writes.checked).toBe(true);
    expect((within(dialog).getByTestId('environment-name') as HTMLInputElement).value).toBe(
      'Pazar (yerel)',
    );

    await user.click(within(dialog).getByTestId('environment-kind-production'));
    expect(writes.checked).toBe(false);
    expect(writes.disabled).toBe(true);
    expect(within(dialog).getByTestId('environment-writes-hint').textContent).toBe(
      t('environments.writes.productionLocked'),
    );
    // Going back does not turn writes on again by itself.
    await user.click(within(dialog).getByTestId('environment-kind-test'));
    expect(writes.checked).toBe(false);
    await user.click(within(dialog).getByTestId('environment-kind-production'));
    await user.click(within(dialog).getByTestId('environment-save'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith('env-1', {
      name: 'Pazar (yerel)',
      baseUrl: TARGET_URL,
      extraOrigins: [],
      kind: 'production',
      allowWrites: false,
      proxy: null,
      authOrigins: [],
    });
    await waitFor(() =>
      expect(screen.getByTestId('environment-row-env-1').getAttribute('data-kind')).toBe(
        'production',
      ),
    );
  });

  it('checks the address before sending anything', async () => {
    const { user } = mount([local]);
    const create = vi.spyOn(environmentsApi, 'create');
    await row('env-1');
    await user.click(screen.getByTestId('environment-add'));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByTestId('environment-base-url'), 'file:///etc/passwd');
    await user.click(within(dialog).getByTestId('environment-save'));
    expect(dialog.textContent).toContain(t('environments.errors.nameRequired'));
    expect(dialog.textContent).toContain(t('environments.errors.invalidUrl'));
    expect(create).not.toHaveBeenCalled();
  });

  it('explains an address the server forbids, on the address field', async () => {
    const { user } = mount([local]);
    const reason = "Studio'nun kendi adresi test ortamı olamaz";
    vi.spyOn(environmentsApi, 'create').mockRejectedValue(
      apiFailure(400, 'validation_failed', 'Geçersiz istek', [
        { path: 'baseUrl', message: reason },
      ]),
    );
    await row('env-1');
    await user.click(screen.getByTestId('environment-add'));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByTestId('environment-name'), 'Studio');
    await user.type(within(dialog).getByTestId('environment-base-url'), 'http://127.0.0.1:8901');
    await user.click(within(dialog).getByTestId('environment-save'));
    const field = within(dialog).getByTestId('environment-base-url');
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
    expect(dialog.textContent).toContain(reason);
    // Nothing was saved and the dialog stays for a correction.
    expect(screen.queryByTestId('environment-row-env-9')).toBeNull();
  });

  it('maps every refusal to the field it is about', () => {
    const reason = 'Adres yalnız şema, sunucu ve port içermeli (yol olmadan)';
    expect(
      saveErrors(
        apiFailure(400, 'validation_failed', reason, [{ path: 'body.baseUrl', message: reason }]),
      ),
    ).toEqual({ baseUrl: reason });
    expect(
      saveErrors(
        apiFailure(400, 'validation_failed', 'x', [{ path: 'body.extraOrigins.1', message: 'y' }]),
      ),
    ).toEqual({ extraOrigins: 'y' });
    expect(saveErrors(apiFailure(409, 'conflict', 'Bu adres zaten "A" ortamında kayıtlı'))).toEqual(
      { baseUrl: 'Bu adres zaten "A" ortamında kayıtlı' },
    );
    expect(saveErrors(apiFailure(403, 'environment_forbidden', ''))).toEqual({
      baseUrl: t('environments.errors.forbiddenPlain'),
    });
    expect(saveErrors(apiFailure(404, 'not_found', 'yok'))).toEqual({
      form: t('environments.errors.notFound'),
    });
    // What is not about a field is told the shared way (#211).
    expect(saveErrors(new ApiClientError('network', 'x'))).toEqual({
      form: `${t('environments.errors.saveFailed')}\n${t('common.failure.unreachable')}\nx`,
    });
    expect(saveErrors(apiFailure(500, 'internal_error', 'bozuk')).form).toBe(
      [
        t('environments.errors.saveFailed'),
        t('common.failure.server', { status: 500 }),
        'bozuk',
        t('common.failure.code', { code: 'internal_error' }),
      ].join('\n'),
    );
    expect(
      saveErrors(new ApiClientError('invalid_response', 'şema', { status: 200 })).form,
    ).toContain(t('common.failure.invalidResponse'));
    expect(saveErrors(new Error('x')).form).toContain(t('common.failure.unexpected'));
  });

  it('K-316: reads a proxy by the contract rules, each refusal with its own sentence', () => {
    const ok = (text: string) => parseProxy(text);
    expect(ok(' 127.0.0.1:1080 ')).toEqual({
      proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 },
    });
    expect(ok('socks5://[::1]:1080')).toEqual({
      proxy: { kind: 'socks5', host: '::1', port: 1080 },
    });
    expect(ok('SOCKS5://LOCALHOST:9050/')).toEqual({
      proxy: { kind: 'socks5', host: 'localhost', port: 9050 },
    });
    expect(ok('127.0.0.1:65535')).toMatchObject({ proxy: { port: 65_535 } });
    const problems: [string, ProxyProblem][] = [
      ['', 'empty'],
      ['   ', 'empty'],
      ['127.0.0.1', 'format'],
      ['[::1]', 'format'],
      [':1080', 'format'],
      ['::1:1080', 'format'],
      ['http://127.0.0.1:1080', 'scheme'],
      ['socks5h://127.0.0.1:1080', 'scheme'],
      ['socks4://127.0.0.1:1080', 'scheme'],
      ['10.0.0.5:1080', 'host'],
      ['192.168.1.2:1080', 'host'],
      ['proxy.example.test:1080', 'host'],
      ['127.0.0.2:1080', 'host'],
      ['0.0.0.0:1080', 'host'],
      ['[fe80::1]:1080', 'host'],
      ['127.0.0.1:0', 'port'],
      ['127.0.0.1:65536', 'port'],
      ['127.0.0.1:99999', 'port'],
      ['127.0.0.1:abc', 'port'],
      ['127.0.0.1:-1', 'port'],
      ['127.0.0.1:10.5', 'port'],
    ];
    for (const [text, problem] of problems) expect(ok(text), text).toEqual({ problem });
    // Every proxy the form accepts is one the contract accepts: the server says the same.
    for (const text of ['127.0.0.1:1', '[::1]:65535', 'localhost:8080']) {
      const read = ok(text);
      expect('proxy' in read && EnvironmentProxy.safeParse(read.proxy).success, text).toBe(true);
    }
    const sentences = new Set(
      (['empty', 'format', 'scheme', 'host', 'port'] as const).map(proxyProblemText),
    );
    expect(sentences.size).toBe(5);
    expect(proxyProblemText('host')).toContain('127.0.0.1');
    expect(proxyProblemText('port')).toContain('65535');
  });

  it('K-316: what is saved: null for "Vekil yok", the proxy when one is chosen, never left out', () => {
    const draft = {
      name: 'Örnek',
      baseUrl: 'https://ornek.example.test',
      extraOrigins: '',
      kind: 'test' as const,
      allowWrites: false,
      proxyOn: true,
      proxy: '192.168.1.2:1080',
      authOrigins: '',
    };
    expect(toSaveInput(draft)).toEqual({
      ok: false,
      errors: { proxy: t('environments.errors.proxy.host') },
    });
    expect(toSaveInput({ ...draft, proxy: '127.0.0.1:0' })).toEqual({
      ok: false,
      errors: { proxy: t('environments.errors.proxy.port') },
    });
    // Choosing a tunnel and leaving its address empty is not "no proxy": it is asked for.
    expect(toSaveInput({ ...draft, proxy: '' })).toEqual({
      ok: false,
      errors: { proxy: t('environments.errors.proxy.empty') },
    });
    expect(toSaveInput({ ...draft, proxy: '127.0.0.1:1080' })).toMatchObject({
      ok: true,
      body: { proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 } },
    });
    // "Vekil yok": whatever is still typed is not sent, and the field is there as null.
    const none = toSaveInput({ ...draft, proxyOn: false });
    expect(none).toMatchObject({ ok: true, body: { proxy: null } });
    expect(none.ok && 'proxy' in none.body).toBe(true);
    expect(
      saveErrors(
        apiFailure(400, 'validation_failed', 'x', [{ path: 'body.proxy.host', message: 'yalnız' }]),
      ),
    ).toEqual({ proxy: 'yalnız' });
    expect(
      saveErrors(apiFailure(400, 'validation_failed', 'x', [{ path: 'proxy.port', message: 'p' }])),
    ).toEqual({ proxy: 'p' });
  });

  it('K-316: shows the proxy on the card, and nothing for a direct environment', async () => {
    mount([tunnelled, local]);
    const line = within(await row('env-7')).getByTestId('environment-proxy-line');
    expect(line.textContent).toBe(
      t('environments.proxyVia', { address: 'socks5://127.0.0.1:1080' }),
    );
    expect(line.getAttribute('data-proxy')).toBe('socks5://127.0.0.1:1080');
    expect(within(await row('env-1')).queryByTestId('environment-proxy-line')).toBeNull();
    cleanup();
    mount([environment('env-8', { proxy: { kind: 'socks5', host: '::1', port: 9050 } })]);
    expect(within(await row('env-8')).getByTestId('environment-proxy-line').textContent).toBe(
      t('environments.proxyVia', { address: 'socks5://[::1]:9050' }),
    );
  });

  it('K-316: a new environment has no proxy until a tunnel is chosen', async () => {
    const { user } = mount([local]);
    const create = vi.spyOn(environmentsApi, 'create').mockResolvedValue(tunnelled);
    await row('env-1');
    await user.click(screen.getByTestId('environment-add'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('environment-proxy-none')).toHaveProperty('checked', true);
    expect(within(dialog).queryByTestId('environment-proxy')).toBeNull();
    await user.type(within(dialog).getByTestId('environment-name'), 'Örnek');
    await user.type(
      within(dialog).getByTestId('environment-base-url'),
      'https://ornek.example.test',
    );
    await user.click(within(dialog).getByTestId('environment-proxy-socks5'));
    const field = within(dialog).getByTestId('environment-proxy');
    expect(dialog.textContent).toContain(t('environments.field.proxyHint'));
    // An address that is not on this machine is told when the box is left, before any save.
    await user.type(field, '10.0.0.5:1080');
    await user.tab();
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(dialog.textContent).toContain(t('environments.errors.proxy.host'));
    await user.clear(field);
    await user.type(field, '127.0.0.1:70000');
    await user.click(within(dialog).getByTestId('environment-save'));
    expect(dialog.textContent).toContain(t('environments.errors.proxy.port'));
    expect(create).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, '127.0.0.1:1080');
    // Adding one is no change to a saved environment: no note about running runs.
    expect(within(dialog).queryByTestId('environment-proxy-change-note')).toBeNull();
    await user.click(within(dialog).getByTestId('environment-save'));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      name: 'Örnek',
      proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 },
    });
  });

  it('K-316: an edit keeps the proxy it did not touch', async () => {
    const { user } = mount([tunnelled]);
    const update = vi
      .spyOn(environmentsApi, 'update')
      .mockImplementation(async (_id, body) => ({ ...tunnelled, name: body.name }));
    await user.click(within(await row('env-7')).getByTestId('environment-edit'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('environment-proxy-socks5')).toHaveProperty('checked', true);
    expect(within(dialog).getByTestId('environment-proxy')).toHaveProperty(
      'value',
      '127.0.0.1:1080',
    );
    const name = within(dialog).getByTestId('environment-name');
    await user.clear(name);
    await user.type(name, 'Örnek 2');
    await user.click(within(dialog).getByTestId('environment-allow-writes'));
    expect(within(dialog).queryByTestId('environment-proxy-change-note')).toBeNull();
    expect(within(dialog).queryByTestId('environment-proxy-remove-note')).toBeNull();
    await user.click(within(dialog).getByTestId('environment-save'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith('env-7', {
      name: 'Örnek 2',
      baseUrl: 'https://ornek.example.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
      proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080 },
      authOrigins: [],
    });
  });

  it('K-316: an IPv6 and a localhost proxy survive an edit as they were', async () => {
    const v6 = environment('env-6', { proxy: { kind: 'socks5', host: '::1', port: 9050 } });
    const named = environment('env-5', {
      baseUrl: 'https://named.example.test',
      proxy: { kind: 'socks5', host: 'localhost', port: 1081 },
    });
    const { user } = mount([v6, named]);
    const update = vi.spyOn(environmentsApi, 'update').mockResolvedValue(v6);
    for (const item of [v6, named]) {
      await user.click(within(await row(item.id)).getByTestId('environment-edit'));
      // The saved toast is a dialog too: the form is what is looked for.
      const form = await screen.findByTestId('environment-form');
      await user.click(within(form.closest('[role="dialog"]')!).getByTestId('environment-save'));
      await waitFor(() => expect(screen.queryByTestId('environment-form')).toBeNull());
      expect(update).toHaveBeenLastCalledWith(
        item.id,
        expect.objectContaining({ proxy: item.proxy }),
      );
    }
  });

  it('K-316: "Vekil yok" removes the proxy, and says so before the save', async () => {
    const { user, list } = mount([tunnelled]);
    const cleared = { ...tunnelled, proxy: null };
    const update = vi.spyOn(environmentsApi, 'update').mockImplementation(async () => {
      list.mockResolvedValue({ items: [cleared] });
      return cleared;
    });
    await user.click(within(await row('env-7')).getByTestId('environment-edit'));
    const dialog = await screen.findByRole('dialog');
    // Emptying the box is not a removal: it asks for an address or "Vekil yok".
    await user.clear(within(dialog).getByTestId('environment-proxy'));
    await user.click(within(dialog).getByTestId('environment-save'));
    expect(dialog.textContent).toContain(t('environments.errors.proxy.empty'));
    expect(update).not.toHaveBeenCalled();

    await user.click(within(dialog).getByTestId('environment-proxy-none'));
    expect(within(dialog).queryByTestId('environment-proxy')).toBeNull();
    expect(within(dialog).getByTestId('environment-proxy-remove-note').textContent).toBe(
      t('environments.field.proxyRemoveNote', { address: 'socks5://127.0.0.1:1080' }),
    );
    expect(within(dialog).getByTestId('environment-proxy-change-note').textContent).toBe(
      t('environments.field.proxyChangeNote'),
    );
    await user.click(within(dialog).getByTestId('environment-save'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[1]).toMatchObject({ proxy: null });
    await waitFor(() =>
      expect(
        within(screen.getByTestId('environment-row-env-7')).queryByTestId('environment-proxy-line'),
      ).toBeNull(),
    );
  });

  it('K-316: changing the proxy warns that running runs stop; switching back keeps what was typed', async () => {
    const { user } = mount([tunnelled]);
    await user.click(within(await row('env-7')).getByTestId('environment-edit'));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByTestId('environment-proxy');
    await user.clear(field);
    await user.type(field, '127.0.0.1:1081');
    expect(within(dialog).getByTestId('environment-proxy-change-note')).toBeTruthy();
    expect(within(dialog).queryByTestId('environment-proxy-remove-note')).toBeNull();
    await user.click(within(dialog).getByTestId('environment-proxy-none'));
    await user.click(within(dialog).getByTestId('environment-proxy-socks5'));
    expect(within(dialog).getByTestId('environment-proxy')).toHaveProperty(
      'value',
      '127.0.0.1:1081',
    );
  });

  it('K-316: a proxy the server refuses is told on the proxy field', async () => {
    const { user } = mount([tunnelled]);
    const reason = 'Ağ vekili yalnız bu makinede olabilir';
    vi.spyOn(environmentsApi, 'update').mockRejectedValue(
      apiFailure(400, 'validation_failed', 'Geçersiz istek', [
        { path: 'body.proxy.host', message: reason },
      ]),
    );
    await user.click(within(await row('env-7')).getByTestId('environment-edit'));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByTestId('environment-save'));
    const field = within(dialog).getByTestId('environment-proxy');
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
    expect(dialog.textContent).toContain(reason);
  });

  it('reads an http(s) origin and nothing else', () => {
    expect(httpOrigin(' https://a.example.test/yol ')).toBe('https://a.example.test');
    expect(httpOrigin('ftp://a.example.test')).toBeNull();
    expect(httpOrigin('javascript:alert(1)')).toBeNull();
    expect(httpOrigin('a.example.test')).toBeNull();
    const draft = {
      name: 'A',
      baseUrl: 'https://a.example.test',
      extraOrigins: '',
      kind: 'production' as const,
      allowWrites: true,
      proxyOn: false,
      proxy: '',
      authOrigins: '',
    };
    // Whatever the form held, production is sent without writes.
    expect(toSaveInput(draft)).toMatchObject({ ok: true, body: { allowWrites: false } });
  });

  it('deletes only after a confirmation on the page', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    const { user, list } = mount();
    const remove = vi.spyOn(environmentsApi, 'remove').mockImplementation(async () => {
      list.mockResolvedValue({ items: [production] });
    });
    await user.click(within(await row('env-1')).getByTestId('environment-remove'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(
      t('environments.dialog.removeBody', { name: 'Pazar (yerel)' }),
    );
    expect(within(dialog).getByTestId('environment-remove-address').textContent).toBe(TARGET_URL);
    expect(remove).not.toHaveBeenCalled();

    // Cancelling deletes nothing.
    await user.click(within(dialog).getByRole('button', { name: t('common.cancel') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(remove).not.toHaveBeenCalled();

    await user.click(within(await row('env-1')).getByTestId('environment-remove'));
    await user.click(await screen.findByTestId('environment-remove-confirm'));
    await waitFor(() => expect(screen.queryByTestId('environment-row-env-1')).toBeNull());
    expect(remove).toHaveBeenCalledWith('env-1');
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId('environment-row-env-2')).toBeTruthy();
  });

  it('keeps the environment and says why when the delete fails', async () => {
    const { user } = mount();
    vi.spyOn(environmentsApi, 'remove').mockRejectedValue(
      apiFailure(409, 'conflict', 'Süren bir koşu bu ortamı kullanıyor'),
    );
    await user.click(within(await row('env-1')).getByTestId('environment-remove'));
    await user.click(await screen.findByTestId('environment-remove-confirm'));
    expect((await screen.findByTestId('environment-remove-error')).textContent).toBe(
      `${t('environments.errors.removeFailed')} Süren bir koşu bu ortamı kullanıyor`,
    );
    expect(screen.getByTestId('environment-row-env-1')).toBeTruthy();
  });

  it('follows environment.changed: the list is read again', async () => {
    const { list } = mount([local]);
    await row('env-1');
    let emit: (event: ExecutionEvent) => void = () => {};
    const stop = startRunSync({
      onEvent: (listener) => {
        emit = listener;
        return () => {};
      },
      onSyncNeeded: () => () => {},
      onBootChanged: () => () => {},
    });
    list.mockResolvedValue({ items: [local, production] });
    act(() => emit(runEvent({ type: 'environment.changed', payload: { environmentId: 'env-2' } })));
    expect((await row('env-2')).textContent).toContain('Canlı vitrin');
    stop();
  });
  it.each(READ_FAILURES)(
    'tells a $name failure of the list the shared way (#211)',
    async (failure) => {
      mount(failure.error());
      const title = await screen.findByText(t('environments.loadError'));
      const shown = title.closest('[role="alert"]') ?? document.body;
      expect(shown.textContent).toContain(failure.summary);
      expect(shown.textContent).toContain(failure.detail);
    },
  );

  it.each(READ_FAILURES)(
    'tells a $name failure of a delete the shared way (#211)',
    async (failure) => {
      const { user } = mount();
      const remove = vi.spyOn(environmentsApi, 'remove').mockRejectedValue(failure.error());
      await user.click(within(await row('env-1')).getByTestId('environment-remove'));
      await user.click(await screen.findByTestId('environment-remove-confirm'));
      // Already gone is what was asked for: no error, the row leaves.
      if (failure.name === '404') {
        expect(await screen.findByText(t('environments.removed'))).toBeTruthy();
        expect(screen.queryByTestId('environment-remove-error')).toBeNull();
        expect(remove).toHaveBeenCalledWith('env-1');
        return;
      }
      const shown = (await screen.findByTestId('environment-remove-error')).textContent;
      expect(shown).toContain(t('environments.errors.removeFailed'));
      // A 409 is the server's own reason; anything else carries the shared sentence.
      if (failure.name === '409')
        expect(shown).toBe(`${t('environments.errors.removeFailed')} ${failure.detail}`);
      else expect(shown).toContain(failure.summary);
      expect(shown).toContain(failure.detail);
      expect(screen.getByTestId('environment-row-env-1')).toBeTruthy();
    },
  );

  it.each(READ_FAILURES)(
    'tells a $name failure of a save the shared way (#211)',
    async (failure) => {
      const { user } = mount([local]);
      vi.spyOn(environmentsApi, 'update').mockRejectedValue(failure.error());
      await user.click(within(await row('env-1')).getByTestId('environment-edit'));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByTestId('environment-save'));
      await waitFor(() =>
        expect(
          failure.name === '409'
            ? dialog.textContent
            : within(dialog).queryByTestId('environment-form-error')?.textContent,
        ).toContain(
          failure.name === '404'
            ? t('environments.errors.notFound')
            : failure.name === '409'
              ? failure.detail
              : `${t('environments.errors.saveFailed')}\n${failure.summary}`,
        ),
      );
    },
  );
});
