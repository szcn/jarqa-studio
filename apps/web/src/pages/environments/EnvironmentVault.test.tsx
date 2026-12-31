import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { deploymentApi } from '../../api/deployment';
import { environmentsApi } from '../../api/environments';
import { queryClient } from '../../api/queries';
import { initialConnectionState } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { environment } from '../../test/runs';
import { EnvironmentVault } from './EnvironmentVault';

/*
 * K-425 (#657): the vault section of an environment. Every value here is made up.
 */
const VALUE = 'uydurma-deger-4417';

const site = environment('env-1', { name: 'Test sitesi', baseUrl: 'https://site.example.test' });
const second = environment('env-2', { name: 'İkinci site', baseUrl: 'https://iki.example.test' });
const third = environment('env-3', { name: 'Üçüncü site', baseUrl: 'https://uc.example.test' });

const refusal = (status: number, message: string) =>
  new ApiClientError('api', message, {
    status,
    code: status === 404 ? 'not_found' : 'validation_failed',
    serverCode: status === 404 ? 'not_found' : 'validation_failed',
  });

type Vaults = Record<string, string[] | Error>;

function mount(vaults: Vaults = { 'env-1': ['admin_password', 'admin_user'] }) {
  const names = vi.spyOn(environmentsApi, 'secretNames').mockImplementation((id) => {
    const held = vaults[id] ?? [];
    return held instanceof Error ? Promise.reject(held) : Promise.resolve({ names: [...held] });
  });
  const set = vi.spyOn(environmentsApi, 'setSecret').mockImplementation(async (id, name) => {
    const held = vaults[id] ?? [];
    if (!(held instanceof Error) && !held.includes(name)) vaults[id] = [...held, name].sort();
  });
  const remove = vi.spyOn(environmentsApi, 'removeSecret').mockImplementation(async (id, name) => {
    const held = vaults[id] ?? [];
    if (!(held instanceof Error)) vaults[id] = held.filter((item) => item !== name);
  });
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <EnvironmentVault environment={site} others={[second, third]} />
      </ToastProvider>
    </TooltipProvider>,
  );
  return { names, set, remove, user: userEvent.setup() };
}

const openForm = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByTestId('vault-add'));
  return screen.findByTestId('vault-form');
};
const nameField = () => screen.getByTestId<HTMLInputElement>('vault-name');
const valueField = () => screen.getByTestId<HTMLInputElement>('vault-value');
/** Everything a browser keeps or shows outside the password field itself. */
const everywhereElse = () =>
  [
    document.body.innerHTML,
    document.body.textContent,
    window.location.href,
    JSON.stringify({ ...window.localStorage }),
    JSON.stringify({ ...window.sessionStorage }),
    JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => [query.queryKey, query.state.data, String(query.state.error)]),
    ),
  ].join('\n');

beforeEach(() => {
  useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  queryClient.clear();
  useConnection.setState(initialConnectionState);
});

describe('environment vault (K-425)', () => {
  it('lists the entry names and their count; the server gives no value and none is shown', async () => {
    const { names } = mount();
    const section = await screen.findByTestId('environment-vault');
    await waitFor(() => expect(section.getAttribute('data-state')).toBe('ready'));
    expect(section.getAttribute('aria-label')).toBe(
      t('environments.vault.sectionLabel', { environment: 'Test sitesi' }),
    );
    expect(screen.getByTestId('vault-count').textContent).toBe(
      t('environments.vault.count', { count: 2 }),
    );
    const entries = screen.getAllByTestId('vault-entry');
    expect(entries.map((entry) => entry.getAttribute('data-name'))).toEqual([
      'admin_password',
      'admin_user',
    ]);
    // The user-name entry is marked as open to the agent; the password entry is not.
    expect(entries[1]!.textContent).toContain(t('environments.vault.publicBadge'));
    expect(entries[0]!.textContent).not.toContain(t('environments.vault.publicBadge'));
    expect(names).toHaveBeenCalledWith('env-1', expect.anything());
    // Names only: no field that could hold a value is on the page until the form is opened.
    expect(section.querySelector('input')).toBeNull();
    expect(section.textContent).toContain(t('environments.vault.note'));
  });

  it('says an empty vault is empty', async () => {
    mount({ 'env-1': [] });
    expect((await screen.findByTestId('vault-empty')).textContent).toBe(
      t('environments.vault.empty'),
    );
    expect(screen.getByTestId('vault-count').textContent).toBe(
      t('environments.vault.count', { count: 0 }),
    );
  });

  it('the secret field is a password field that asks not to be saved or corrected', async () => {
    const { user } = mount();
    await openForm(user);
    const field = valueField();
    expect(field.type).toBe('password');
    expect(field.getAttribute('autocomplete')).toBe('new-password');
    expect(field.getAttribute('spellcheck')).toBe('false');
    expect(field.getAttribute('autocapitalize')).toBe('off');
    expect(field.getAttribute('autocorrect')).toBe('off');
    // Uncontrolled: React never writes what is typed into a `value` attribute.
    await user.type(field, VALUE);
    expect(field.hasAttribute('value')).toBe(false);
    expect(screen.getByLabelText(t('environments.vault.form.name'))).toBe(nameField());
    expect(screen.getByLabelText(t('environments.vault.form.value'))).toBe(field);
  });

  it('warns that an existing name is overwritten, naming every chosen environment that has it', async () => {
    const { user } = mount({
      'env-1': ['admin_password'],
      'env-2': ['admin_password'],
      'env-3': ['other_entry'],
    });
    await openForm(user);
    await user.type(nameField(), 'admin_passwor');
    expect(screen.queryByTestId('vault-overwrite-warning')).toBeNull();
    await user.type(nameField(), 'd');
    const warning = await screen.findByTestId('vault-overwrite-warning');
    expect(warning.textContent).toBe(
      t('environments.vault.form.overwrite', {
        name: 'admin_password',
        environments: '"Test sitesi"',
      }),
    );
    expect(warning.textContent).toContain('üzerine yazılır');
    expect(nameField().getAttribute('aria-describedby')).toContain(warning.id);

    // The other environment that holds the name is named once it is chosen; the one without is not.
    await user.click(screen.getByTestId('vault-also-env-2'));
    await user.click(screen.getByTestId('vault-also-env-3'));
    await waitFor(() =>
      expect(screen.getByTestId('vault-overwrite-warning').textContent).toBe(
        t('environments.vault.form.overwrite', {
          name: 'admin_password',
          environments: '"Test sitesi", "İkinci site"',
        }),
      ),
    );
    expect(screen.getByTestId('vault-also-env-2').getAttribute('aria-describedby')).toBe(
      warning.id,
    );
    expect(screen.getByTestId('vault-also-env-3').getAttribute('aria-describedby')).toBeNull();
  });

  it('says while typing that a name ending in _user is open to the agent and the report', async () => {
    const { user } = mount();
    await openForm(user);
    await user.type(nameField(), 'editor_use');
    expect(screen.queryByTestId('vault-public-note')).toBeNull();
    await user.type(nameField(), 'r');
    const note = screen.getByTestId('vault-public-note');
    expect(note.textContent).toBe(t('environments.vault.form.publicNote', { suffix: '_user' }));
    expect(note.textContent).toContain('ajana açık');
    expect(note.textContent).toContain('raporda görünür');
    expect(nameField().getAttribute('aria-describedby')).toContain(note.id);
    // The suffix alone is not a user name.
    await user.clear(nameField());
    await user.type(nameField(), '_user');
    expect(screen.queryByTestId('vault-public-note')).toBeNull();
  });

  it('refuses an empty or malformed name and an empty value before anything is sent', async () => {
    const { user, set } = mount();
    await openForm(user);
    await user.click(screen.getByTestId('vault-save'));
    expect(screen.getByText(t('environments.vault.form.nameRequired'))).toBeTruthy();
    expect(screen.getByText(t('environments.vault.form.valueRequired'))).toBeTruthy();
    await user.type(nameField(), '9-kotu ad');
    await user.type(valueField(), VALUE);
    await user.click(screen.getByTestId('vault-save'));
    expect(screen.getByText(t('environments.vault.form.nameInvalid'))).toBeTruthy();
    expect(nameField().getAttribute('aria-invalid')).toBe('true');
    expect(set).not.toHaveBeenCalled();
  });

  it('writes one entry to two environments: two PUTs, the value in the body and nowhere else', async () => {
    const calls: { method: string; url: string; body: string | null }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({
          method,
          url: String(input),
          body: typeof init?.body === 'string' ? init.body : null,
        });
        return method === 'GET'
          ? new Response(JSON.stringify({ names: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          : new Response(null, { status: 204 });
      }),
    );
    render(
      <TooltipProvider>
        <ToastProvider closeLabel="Kapat">
          <EnvironmentVault environment={site} others={[second, third]} />
        </ToastProvider>
      </TooltipProvider>,
    );
    const user = userEvent.setup();
    await openForm(user);
    await user.type(nameField(), 'admin_password');
    await user.type(valueField(), VALUE);
    await user.click(screen.getByTestId('vault-also-env-2'));
    await user.click(screen.getByTestId('vault-save'));

    const result = await screen.findByTestId('vault-result');
    expect(result.getAttribute('data-written')).toBe('2');
    expect(result.getAttribute('data-failed')).toBe('0');
    expect(result.getAttribute('role')).toBe('status');
    expect(result.textContent).toContain(
      t('environments.vault.result.allOk', { name: 'admin_password', count: 2 }),
    );
    expect(screen.getByTestId('vault-result-env-1').getAttribute('data-ok')).toBe('true');
    expect(screen.getByTestId('vault-result-env-2').getAttribute('data-ok')).toBe('true');
    expect(screen.queryByTestId('vault-result-env-3')).toBeNull();

    const puts = calls.filter((call) => call.method === 'PUT');
    expect(puts.map((call) => call.url).sort()).toEqual([
      '/api/environments/env-1/secrets/admin_password',
      '/api/environments/env-2/secrets/admin_password',
    ]);
    for (const put of puts) expect(JSON.parse(put.body ?? '')).toEqual({ value: VALUE });
    // No address and no other request carries it.
    for (const call of calls) expect(call.url).not.toContain(VALUE);
    for (const call of calls.filter((item) => item.method !== 'PUT'))
      expect(call.body ?? '').not.toContain(VALUE);
    expect(everywhereElse()).not.toContain(VALUE);
  });

  it('empties the field after a save that worked, and shows the new entry', async () => {
    const { user, set } = mount({ 'env-1': [] });
    await openForm(user);
    await user.type(nameField(), 'admin_password');
    await user.type(valueField(), VALUE);
    await user.click(screen.getByTestId('vault-save'));
    await screen.findByTestId('vault-result');
    expect(set).toHaveBeenCalledExactlyOnceWith('env-1', 'admin_password', { value: VALUE });
    expect(valueField().value).toBe('');
    expect(nameField().value).toBe('');
    await waitFor(() =>
      expect(screen.getByTestId('vault-count').textContent).toBe(
        t('environments.vault.count', { count: 1 }),
      ),
    );
    expect(screen.getByTestId('vault-entry').getAttribute('data-name')).toBe('admin_password');
    expect(everywhereElse()).not.toContain(VALUE);
  });

  it('a partial failure is told per environment and is not called a success', async () => {
    const { user, set } = mount({ 'env-1': [], 'env-2': [] });
    set.mockImplementation(async (id) => {
      if (id === 'env-2') throw refusal(400, 'Bir ortamda en çok 50 gizli girdi olabilir');
    });
    await openForm(user);
    await user.type(nameField(), 'admin_password');
    await user.type(valueField(), VALUE);
    await user.click(screen.getByTestId('vault-also-env-2'));
    await user.click(screen.getByTestId('vault-save'));

    const result = await screen.findByTestId('vault-result');
    expect(result.getAttribute('role')).toBe('alert');
    expect(result.getAttribute('data-failed')).toBe('1');
    expect(result.getAttribute('data-written')).toBe('1');
    expect(result.textContent).toContain(
      t('environments.vault.result.partial', { name: 'admin_password', failed: 1, ok: 1 }),
    );
    expect(result.textContent).not.toContain(
      t('environments.vault.result.allOk', { name: 'admin_password', count: 2 }),
    );
    const ok = screen.getByTestId('vault-result-env-1');
    const failed = screen.getByTestId('vault-result-env-2');
    expect(ok.getAttribute('data-ok')).toBe('true');
    expect(ok.textContent).toContain('Test sitesi');
    expect(failed.getAttribute('data-ok')).toBe('false');
    expect(failed.textContent).toContain('İkinci site');
    expect(failed.textContent).toContain(t('environments.vault.result.failed'));
    expect(failed.textContent).toContain('Bir ortamda en çok 50 gizli girdi olabilir');
    // For another try the name and the value stay in the open form, and only there.
    expect(nameField().value).toBe('admin_password');
    expect(valueField().value).toBe(VALUE);
    expect(screen.getByTestId<HTMLInputElement>('vault-also-env-2').checked).toBe(true);
    expect(everywhereElse()).not.toContain(VALUE);

    // Leaving the form empties the field itself.
    const field = valueField();
    await user.click(screen.getByTestId('vault-form-close'));
    expect(screen.queryByTestId('vault-form')).toBeNull();
    expect(field.value).toBe('');
  });

  it('deletes an entry only after a confirmation that names it', async () => {
    const { user, remove } = mount();
    const entry = (await screen.findAllByTestId('vault-entry'))[0]!;
    await user.click(
      within(entry).getByRole('button', {
        name: t('environments.vault.removeNamed', { name: 'admin_password' }),
      }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(remove).not.toHaveBeenCalled();
    expect(dialog.textContent).toContain(t('environments.vault.dialog.removeTitle'));
    expect(dialog.textContent).toContain(
      t('environments.vault.dialog.removeBody', {
        environment: 'Test sitesi',
        name: 'admin_password',
      }),
    );
    expect(within(dialog).getByTestId('vault-remove-name').textContent).toBe('admin_password');
    // The dialog holds the focus.
    expect(dialog.contains(document.activeElement)).toBe(true);

    await user.click(within(dialog).getByTestId('vault-remove-confirm'));
    expect(remove).toHaveBeenCalledExactlyOnceWith('env-1', 'admin_password');
    // (The toast is a dialog of its own to the accessibility tree: the confirmation is told apart.)
    await waitFor(() => expect(screen.queryByTestId('vault-remove-confirm')).toBeNull());
    await waitFor(() =>
      expect(
        screen.getAllByTestId('vault-entry').map((item) => item.getAttribute('data-name')),
      ).toEqual(['admin_user']),
    );
    expect(
      await screen.findByText(t('environments.vault.removed', { name: 'admin_password' })),
    ).toBeTruthy();
    // The button that opened the dialog went with its row; focus lands on the section's button.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('vault-add')));
  });

  it('cancelling the confirmation deletes nothing; a refusal is shown in the dialog', async () => {
    const { user, remove } = mount();
    await user.click((await screen.findAllByTestId('vault-entry-remove'))[0]!);
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: t('common.cancel') }),
    );
    await waitFor(() => expect(screen.queryByTestId('vault-remove-confirm')).toBeNull());
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getAllByTestId('vault-entry')).toHaveLength(2);

    remove.mockRejectedValue(refusal(400, 'olmadı'));
    await user.click(screen.getAllByTestId('vault-entry-remove')[0]!);
    await user.click(within(await screen.findByRole('dialog')).getByTestId('vault-remove-confirm'));
    const error = await screen.findByTestId('vault-remove-error');
    expect(error.textContent).toContain(t('environments.vault.removeFailed'));
    expect(error.textContent).toContain('olmadı');
    expect(screen.getAllByTestId('vault-entry')).toHaveLength(2);
  });

  it('"Değiştir" opens the form on that name with the overwrite warning; the value is typed again', async () => {
    const { user } = mount();
    await user.click((await screen.findAllByTestId('vault-entry-change'))[0]!);
    await screen.findByTestId('vault-form');
    expect(nameField().value).toBe('admin_password');
    expect(valueField().value).toBe('');
    expect(document.activeElement).toBe(valueField());
    expect(screen.getByTestId('vault-overwrite-warning')).toBeTruthy();
  });

  it('a list of more than 8 entries starts closed; the button opens and closes it', async () => {
    const many = Array.from(
      { length: 12 },
      (_, index) => `entry_${String(index).padStart(2, '0')}`,
    );
    const { user } = mount({ 'env-1': many });
    const toggle = await screen.findByTestId('vault-list-toggle');
    expect(screen.getByTestId('vault-count').textContent).toBe(
      t('environments.vault.count', { count: 12 }),
    );
    expect(toggle.textContent).toBe(t('environments.vault.showAll', { count: 12 }));
    expect(toggle.textContent).toBe('12 girdiyi göster');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe(screen.getByTestId('vault-list-region').id);
    expect(screen.queryAllByTestId('vault-entry')).toHaveLength(0);

    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe(t('environments.vault.hideAll', { count: 12 }));
    expect(screen.getAllByTestId('vault-entry')).toHaveLength(12);
    expect(
      screen.getByTestId('vault-list-region').contains(screen.getByTestId('vault-entries')),
    ).toBe(true);

    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByTestId('vault-entry')).toHaveLength(0);
  });

  it('a list of 8 entries is shown as before, without a button', async () => {
    mount({ 'env-1': Array.from({ length: 8 }, (_, index) => `entry_${index}`) });
    expect(await screen.findAllByTestId('vault-entry')).toHaveLength(8);
    expect(screen.queryByTestId('vault-list-toggle')).toBeNull();
  });

  it('the form opens above the list, and changes an entry by name while a long list is closed', async () => {
    const many = Array.from(
      { length: 12 },
      (_, index) => `entry_${String(index).padStart(2, '0')}`,
    );
    const { user, set } = mount({ 'env-1': many });
    const form = await openForm(user);
    const before = (other: Element) =>
      (form.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(before(screen.getByTestId('vault-list-toggle'))).toBe(true);
    expect(before(screen.getByTestId('vault-list-region'))).toBe(true);
    // The list is closed; the name typed by hand is still known to be there.
    expect(screen.queryAllByTestId('vault-entry')).toHaveLength(0);
    await user.type(nameField(), 'entry_03');
    expect(screen.getByTestId('vault-overwrite-warning').textContent).toContain('"Test sitesi"');
    await user.type(valueField(), VALUE);
    await user.click(screen.getByTestId('vault-save'));
    await screen.findByTestId('vault-result');
    expect(set).toHaveBeenCalledExactlyOnceWith('env-1', 'entry_03', { value: VALUE });
    expect(valueField().value).toBe('');

    // Opened: "Değiştir" of a row far down opens the same place, above the list, and closing it
    // gives the focus back to that row's button.
    await user.click(screen.getByTestId('vault-form-close'));
    expect(document.activeElement).toBe(screen.getByTestId('vault-add'));
    await user.click(screen.getByTestId('vault-list-toggle'));
    const change = screen.getAllByTestId('vault-entry-change')[10]!;
    await user.click(change);
    const reopened = await screen.findByTestId('vault-form');
    expect(nameField().value).toBe('entry_10');
    expect(document.activeElement).toBe(valueField());
    expect(
      reopened.compareDocumentPosition(screen.getByTestId('vault-entries')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    await user.click(screen.getByTestId('vault-form-close'));
    expect(document.activeElement).toBe(change);

    // The row's button is gone once the list is closed again: the focus goes to the add button.
    await user.click(change);
    await user.click(screen.getByTestId('vault-list-toggle'));
    await user.click(screen.getByTestId('vault-form-close'));
    expect(document.activeElement).toBe(screen.getByTestId('vault-add'));
  });

  it('a value over the limit is not cut and not sent; the error names the limit, never the value', async () => {
    const { user, set } = mount({ 'env-1': [] });
    await openForm(user);
    const long = 'uydurma-uzun-'.repeat(47).slice(0, 600);
    expect(valueField().hasAttribute('maxlength')).toBe(false);
    await user.type(nameField(), 'admin_password');
    await user.click(valueField());
    await user.paste(long);
    // Nothing was cut on the way in.
    expect(valueField().value).toHaveLength(600);
    await user.click(screen.getByTestId('vault-save'));
    const error = screen.getByText(t('environments.vault.form.valueTooLong', { max: 500 }));
    expect(error.textContent).toBe('Değer en çok 500 karakter olabilir.');
    expect(valueField().getAttribute('aria-invalid')).toBe('true');
    expect(valueField().getAttribute('aria-describedby')).toBe(error.id);
    expect(set).not.toHaveBeenCalled();
    expect(screen.queryByTestId('vault-result')).toBeNull();
    expect(everywhereElse()).not.toContain(long);
    expect(everywhereElse()).not.toContain(long.slice(0, 40));

    // Exactly at the limit it is sent whole.
    await user.clear(valueField());
    await user.paste(long.slice(0, 500));
    await user.click(screen.getByTestId('vault-save'));
    await screen.findByTestId('vault-result');
    expect(set).toHaveBeenCalledExactlyOnceWith('env-1', 'admin_password', {
      value: long.slice(0, 500),
    });
  });

  it('a name over 64 characters is not cut: the name rule is shown and nothing is sent', async () => {
    const { user, set } = mount({ 'env-1': [] });
    await openForm(user);
    const long = 'a'.repeat(70);
    expect(nameField().hasAttribute('maxlength')).toBe(false);
    await user.click(nameField());
    await user.paste(long);
    expect(nameField().value).toHaveLength(70);
    await user.type(valueField(), VALUE);
    await user.click(screen.getByTestId('vault-save'));
    expect(screen.getByText(t('environments.vault.form.nameInvalid'))).toBeTruthy();
    expect(nameField().getAttribute('aria-invalid')).toBe('true');
    expect(set).not.toHaveBeenCalled();
  });

  it('K-427: a person who does not write to vaults sees the names, the reason and no control', async () => {
    useConnection.setState({ ...initialConnectionState, health: 'ok', bootId: 'boot-1' });
    vi.spyOn(deploymentApi, 'me').mockResolvedValue({
      mode: 'pod',
      identity: { required: true, present: true, user: { id: 'u1', name: 'Biri' } },
      provider: { tokenRequired: true, tokenPresent: true, account: null },
      capabilities: {
        visibleBrowser: false,
        localMobile: false,
        localPaths: false,
        vaultWrite: false,
      },
    });
    const many = Array.from({ length: 12 }, (_, index) => `entry_${index + 10}`);
    const { user } = mount({ 'env-1': many });
    const note = await screen.findByTestId('vault-read-only');
    expect(note.textContent).toBe(t('environments.vault.readOnly'));
    expect(screen.queryByTestId('vault-add')).toBeNull();
    // A long list still opens and closes; its rows carry the name only.
    await user.click(screen.getByTestId('vault-list-toggle'));
    expect(screen.getAllByTestId('vault-entry')).toHaveLength(12);
    expect(screen.queryByTestId('vault-entry-change')).toBeNull();
    expect(screen.queryByTestId('vault-entry-remove')).toBeNull();
    useConnection.setState(initialConnectionState);
  });

  it('says plainly that this server has no vault instead of showing a form', async () => {
    mount({ 'env-1': refusal(404, 'Bu sunucuda ortam kasası yok') });
    const note = await screen.findByTestId('vault-unavailable');
    expect(note.textContent).toBe(t('environments.vault.unavailable'));
    expect(screen.getByTestId('environment-vault').getAttribute('data-state')).toBe('unavailable');
    expect(screen.queryByTestId('vault-add')).toBeNull();
    expect(screen.queryByTestId('vault-form')).toBeNull();
    expect(screen.queryByTestId('vault-count')).toBeNull();
    expect(screen.queryByTestId('vault-error')).toBeNull();
  });

  it('a vault that cannot be read says so and can be read again', async () => {
    const { user, names } = mount({ 'env-1': refusal(500, 'bozuk') });
    const error = await screen.findByTestId('vault-error');
    expect(error.textContent).toContain(t('environments.vault.loadError'));
    expect(screen.queryByTestId('vault-unavailable')).toBeNull();
    names.mockResolvedValue({ names: ['admin_user'] });
    await user.click(within(error).getByRole('button', { name: t('common.retry') }));
    await act(async () => {});
    expect((await screen.findByTestId('vault-entry')).getAttribute('data-name')).toBe('admin_user');
  });
});
