import type { EnvironmentSecretsResponse } from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import { createEnvironment, SPARE_URL } from './helpers/faz4.ts';
import { expect, getJson, gotoConnected, putJson, test } from './helpers/fixtures.ts';

/**
 * K-425 (#657): the vault section of the Environments page. One entry is written to two
 * environments at once, overwritten (the warning is seen) and deleted (the confirmation names
 * it). The typed value is in the PUT bodies and nowhere else: not in the page's text, the
 * address, a request address or the browser's storage. Secrets live in memory
 * (`STUDIO_E2E_MEMORY_SECRETS`): the OS keychain is never touched. Every value below is made up;
 * the two addresses are only registered, nothing is started on them.
 */
const VALUE = 'uydurma-e2e-deger-5521';
const SECOND_VALUE = 'uydurma-e2e-deger-7733';
const ENTRY = 'admin_password';

test.use({ studioEnv: { STUDIO_E2E_MEMORY_SECRETS: '1' } });

test('vault: write one entry to two environments, overwrite it, delete it; the value stays in the request body', async ({
  page,
  studio,
}) => {
  test.setTimeout(90_000);
  const first = await createEnvironment(studio.url, { name: 'Test sitesi', kind: 'test' });
  const second = await createEnvironment(studio.url, {
    name: 'İkinci site',
    baseUrl: SPARE_URL,
    kind: 'staging',
    allowWrites: false,
  });
  // A user-name entry that is already there (seeded over the API, as a loader script would).
  expect(
    await putJson(`${studio.url}/api/environments/${first.id}/secrets/admin_user`, {
      value: 'uydurma-kullanici',
    }),
  ).toBe(204);
  const names = async (id: string) =>
    (await getJson<EnvironmentSecretsResponse>(`${studio.url}/api/environments/${id}/secrets`)).body
      .names;

  const requests: { method: string; url: string; body: string }[] = [];
  page.on('request', (request) =>
    requests.push({
      method: request.method(),
      url: request.url(),
      body: request.postData() ?? '',
    }),
  );
  const consoleLines: string[] = [];
  page.on('console', (message) => consoleLines.push(message.text()));
  /** Everything the page shows or keeps, apart from the password field's own value. */
  const leaks = async (value: string) => {
    const kept = await page.evaluate(() => ({
      text: document.body.innerText,
      html: document.body.innerHTML,
      local: JSON.stringify({ ...window.localStorage }),
      session: JSON.stringify({ ...window.sessionStorage }),
    }));
    return [
      ...Object.entries(kept)
        .filter(([, text]) => text.includes(value))
        .map(([where]) => where),
      ...(page.url().includes(value) ? ['url'] : []),
      ...requests.filter((request) => request.url.includes(value)).map((r) => `request ${r.url}`),
      ...requests
        .filter((request) => request.method !== 'PUT' && request.body.includes(value))
        .map((r) => `body of ${r.method} ${r.url}`),
      ...(consoleLines.some((line) => line.includes(value)) ? ['console'] : []),
    ];
  };

  await gotoConnected(page, '/environments');
  const row = page.getByTestId(`environment-row-${first.id}`);
  const other = page.getByTestId(`environment-row-${second.id}`);
  const vault = row.getByTestId('environment-vault');
  await expect(vault).toHaveAttribute('data-state', 'ready');
  await expect(vault.getByTestId('vault-count')).toHaveText('1 girdi');
  await expect(other.getByTestId('vault-count')).toHaveText('0 girdi');
  await expect(vault.getByTestId('vault-entry')).toHaveAttribute('data-name', 'admin_user');
  await expect(vault.getByTestId('vault-entry')).toContainText('ajana açık');
  expect(await leaks('uydurma-kullanici')).toEqual([]);

  // Write one entry to both environments at once.
  await vault.getByTestId('vault-add').click();
  const form = vault.getByTestId('vault-form');
  const name = form.getByTestId('vault-name');
  const value = form.getByTestId('vault-value');
  await expect(name).toBeFocused();
  // The form opens under the section header, above the list of entries.
  expect((await form.boundingBox())!.y).toBeLessThan(
    (await vault.getByTestId('vault-entries').boundingBox())!.y,
  );
  await expect(value).toHaveAttribute('type', 'password');
  await expect(value).toHaveAttribute('autocomplete', 'new-password');
  // A name ending in _user: said while typing, together with the overwrite warning.
  await name.fill('admin_user');
  await expect(form.getByTestId('vault-public-note')).toContainText('raporda görünür');
  await expect(form.getByTestId('vault-overwrite-warning')).toContainText('"Test sitesi"');
  await name.fill(ENTRY);
  await expect(form.getByTestId('vault-public-note')).toHaveCount(0);
  await expect(form.getByTestId('vault-overwrite-warning')).toHaveCount(0);
  await value.fill(VALUE);
  await form.getByLabel('İkinci site').check();
  expect(blocking(await scan(page, 'environment-vault-form'))).toEqual([]);
  await form.getByTestId('vault-save').click();

  const result = form.getByTestId('vault-result');
  await expect(result).toHaveAttribute('data-written', '2');
  await expect(result).toHaveAttribute('data-failed', '0');
  await expect(result.getByTestId(`vault-result-${first.id}`)).toHaveAttribute('data-ok', 'true');
  await expect(result.getByTestId(`vault-result-${second.id}`)).toHaveAttribute('data-ok', 'true');
  await expect(value).toHaveValue('');
  expect(await names(first.id)).toEqual([ENTRY, 'admin_user']);
  expect(await names(second.id)).toEqual([ENTRY]);
  await expect(vault.getByTestId('vault-count')).toHaveText('2 girdi');
  await expect(other.getByTestId('vault-count')).toHaveText('1 girdi');
  const puts = requests.filter((request) => request.method === 'PUT');
  expect(puts.map((put) => new URL(put.url).pathname).sort()).toEqual(
    [first.id, second.id].map((id) => `/api/environments/${id}/secrets/${ENTRY}`).sort(),
  );
  for (const put of puts) expect(JSON.parse(put.body)).toEqual({ value: VALUE });
  expect(await leaks(VALUE)).toEqual([]);

  // Overwrite it: the warning names both environments before anything is sent.
  await name.fill(ENTRY);
  await form.getByLabel('İkinci site').check();
  const warning = form.getByTestId('vault-overwrite-warning');
  await expect(warning).toContainText('üzerine yazılır');
  await expect(warning).toContainText('"Test sitesi", "İkinci site"');
  await value.fill(SECOND_VALUE);
  await form.getByTestId('vault-save').click();
  await expect(result).toHaveAttribute('data-written', '2');
  await expect(value).toHaveValue('');
  expect(await names(first.id)).toEqual([ENTRY, 'admin_user']);
  expect(await leaks(SECOND_VALUE)).toEqual([]);
  await form.getByTestId('vault-form-close').click();
  await expect(form).toHaveCount(0);
  await expect(vault.getByTestId('vault-add')).toBeFocused();

  // Delete it here: the confirmation names the entry; the other environment keeps its own.
  await vault
    .locator('[data-testid="vault-entry"][data-name="admin_password"]')
    .getByTestId('vault-entry-remove')
    .click();
  const dialog = page.getByRole('dialog', { name: 'Kasa girdisi silinsin mi?' });
  await expect(dialog).toContainText('"Test sitesi" ortamının kasasından admin_password silinir');
  await expect(dialog.getByTestId('vault-remove-name')).toHaveText(ENTRY);
  expect(blocking(await scan(page, 'environment-vault-remove'))).toEqual([]);
  // Esc closes it without deleting; the focus goes back to the button that opened it.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(await names(first.id)).toEqual([ENTRY, 'admin_user']);
  await vault
    .locator('[data-testid="vault-entry"][data-name="admin_password"]')
    .getByTestId('vault-entry-remove')
    .click();
  await dialog.getByTestId('vault-remove-confirm').click();
  await expect(dialog).toHaveCount(0);
  await expect(vault.getByTestId('vault-count')).toHaveText('1 girdi');
  await expect(vault.getByTestId('vault-add')).toBeFocused();
  expect(await names(first.id)).toEqual(['admin_user']);
  expect(await names(second.id)).toEqual([ENTRY]);

  // More than 8 entries (seeded over the API): the list starts closed and the button opens it.
  for (let index = 0; index < 9; index += 1)
    await putJson(`${studio.url}/api/environments/${second.id}/secrets/uzun_${index}`, {
      value: 'uydurma-tohum',
    });
  await page.reload();
  const toggle = other.getByTestId('vault-list-toggle');
  await expect(toggle).toHaveText('10 girdiyi göster');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(other.getByTestId('vault-entry')).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(other.getByTestId('vault-entry')).toHaveCount(10);

  // The same screen 390 px wide: nothing scrolls sideways, and nothing kept a value.
  await page.setViewportSize({ width: 390, height: 844 });
  await vault.getByTestId('vault-add').click();
  await expect(form).toBeVisible();
  await expectNoSidewaysScroll(page);
  expect(await leaks(VALUE)).toEqual([]);
  expect(await leaks(SECOND_VALUE)).toEqual([]);
});
