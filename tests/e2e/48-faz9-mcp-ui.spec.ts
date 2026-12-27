import path from 'node:path';
import type { McpConnectionListResponse } from '../../packages/contracts/src/index.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';
import { REPO_ROOT } from './helpers/server.ts';

/**
 * FAZ 9 interface: external MCP connections (#526, K-332) on the Connections page, and the guards
 * badge of the top bar (#504, K-330). The MCP server is the server suite's synthetic stdio
 * fixture (`apps/server/test/mcp-fixture-server.ts`, tools `echo`, `show_env`, `cwd`), started
 * by Studio itself on "Bağlantıyı dene". Secrets live in memory (`STUDIO_E2E_MEMORY_SECRETS`):
 * the OS keychain is never touched. The value below is synthetic.
 */

const FIXTURE = path.join(REPO_ROOT, 'apps/server/test/mcp-fixture-server.ts');
const SECRET = 'synthetic-e2e-mcp-value-7731';

test.describe('guards off (skill mode)', () => {
  test.use({ studioEnv: { STUDIO_GUARDS: 'off', STUDIO_E2E_MEMORY_SECRETS: '1' } });

  test('F9-UI-1 MCP connection: create → refused secret-looking env → secret set → test → delete', async ({
    page,
    studio,
  }) => {
    test.setTimeout(120_000);
    const list = () => getJson<McpConnectionListResponse>(`${studio.url}/api/mcp-connections`);

    // Settings says the server runs without guards (K-344: no longer in the top bar).
    await gotoConnected(page, '/settings');
    await expect(page.getByTestId('settings-guards')).toHaveAttribute('data-guards', 'off');
    await expect(page.getByTestId('guards-badge')).toHaveCount(0);
    await gotoConnected(page, '/connections');

    const panel = page.getByTestId('mcp-panel');
    await expect(panel.getByTestId('mcp-empty')).toBeVisible();
    await expect(panel.getByTestId('mcp-policy-attached')).toHaveAttribute('data-guards', 'off');

    await panel.getByTestId('mcp-add-open').click();
    const form = panel.getByTestId('mcp-add-form');
    await form.getByTestId('mcp-field-name').fill('fixture');
    await form.getByTestId('mcp-field-title').fill('Fixture MCP');
    await form.getByTestId('mcp-field-description').fill('Deneme sunucusu (sentetik)');
    await form.getByTestId('mcp-field-command').fill(process.execPath);
    await form.getByTestId('mcp-field-args').fill(FIXTURE);
    // A secret-looking plain value: the SERVER refuses it and the form says where it belongs.
    await form.getByTestId('mcp-field-env').fill('API_TOKEN=duz-metin');
    const refused = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/mcp-connections') && response.request().method() === 'POST',
    );
    await form.getByTestId('mcp-save').click();
    expect((await refused).status()).toBe(400);
    await expect(form.getByTestId('mcp-field-env')).toHaveAttribute('aria-invalid', 'true');
    await expect(form).toContainText(
      '“API_TOKEN” adını Gizli girdiler (secretEnv) alanına ekleyin',
    );
    expect((await list()).body.items).toHaveLength(0);

    await form.getByTestId('mcp-field-env').fill('FIXTURE_MODE=e2e');
    await form.getByTestId('mcp-field-secret-env').fill('FIXTURE_TOKEN');
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/mcp-connections') && response.request().method() === 'POST',
    );
    await form.getByTestId('mcp-save').click();
    expect((await created).status()).toBe(201);
    await expect(form).toHaveCount(0);

    const [stored] = (await list()).body.items;
    expect(stored).toMatchObject({
      name: 'fixture',
      transport: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      env: { FIXTURE_MODE: 'e2e' },
      secretEnv: ['FIXTURE_TOKEN'],
      secretsSet: [],
      origin: 'api',
    });
    const id = stored!.id;
    const row = panel.getByTestId(`mcp-${id}`);
    await expect(row).toHaveAttribute('data-transport', 'stdio');
    await expect(row.getByTestId(`mcp-${id}-scope`)).toHaveText(
      'Test yürüten ajanlar · orkestratör almaz',
    );
    await expect(row.getByTestId(`mcp-${id}-tools`)).toHaveText('Bütün araçlar');
    const secretState = row.getByTestId(`mcp-${id}-secret-FIXTURE_TOKEN-state`);
    await expect(secretState).toHaveText('eksik');

    // The value is written once: the field empties, the row says "girildi", nothing reads it back.
    const input = row.getByTestId(`mcp-${id}-secret-FIXTURE_TOKEN-input`);
    await input.fill(SECRET);
    const written = page.waitForResponse((response) =>
      response.url().endsWith(`/api/mcp-connections/${id}/secrets/FIXTURE_TOKEN`),
    );
    await row.getByTestId(`mcp-${id}-secret-FIXTURE_TOKEN-save`).click();
    expect((await written).status()).toBe(204);
    await expect(secretState).toHaveText('girildi');
    await expect(input).toHaveValue('');
    const after = await list();
    expect(after.body.items[0]!.secretsSet).toEqual(['FIXTURE_TOKEN']);
    expect(JSON.stringify(after.body)).not.toContain(SECRET);
    expect(await page.content()).not.toContain(SECRET);

    // "Bağlantıyı dene": Studio starts the fixture, lists its tools, stops it.
    await row.getByTestId(`mcp-${id}-test`).click();
    const result = row.getByTestId(`mcp-${id}-test-result`);
    await expect(result).toHaveAttribute('data-ok', 'true', { timeout: 95_000 });
    await expect(result).toHaveAttribute('data-tool-count', '3');
    await expect(result.getByTestId(`mcp-${id}-test-result-summary`)).toContainText(
      'studio-fixture 0.0.1',
    );
    await expect(result.getByTestId(`mcp-${id}-test-result-tool`)).toHaveCount(3);
    await expect(result.getByTestId(`mcp-${id}-test-result-missing`)).toHaveCount(0);
    for (const name of ['echo', 'show_env', 'cwd'])
      await expect(result.locator(`[data-name="${name}"]`)).toHaveAttribute('data-allowed', 'true');

    // Delete asks first.
    await row.getByTestId(`mcp-${id}-remove`).click();
    await row.getByTestId(`mcp-${id}-remove-confirm-cancel`).click();
    await expect(row).toBeVisible();
    await row.getByTestId(`mcp-${id}-remove`).click();
    await row.getByTestId(`mcp-${id}-remove-confirm-accept`).click();
    await expect(row).toHaveCount(0);
    await expect(panel.getByTestId('mcp-empty')).toBeVisible();
    expect((await list()).body.items).toHaveLength(0);
  });
});

test.describe('guards on', () => {
  test('F9-UI-2 the badge says guards are on and the MCP card says external MCP is off', async ({
    page,
  }) => {
    await gotoConnected(page, '/settings');
    await expect(page.getByTestId('settings-guards')).toHaveAttribute('data-guards', 'on');
    await gotoConnected(page, '/connections');
    await expect(page.getByTestId('mcp-policy-off')).toContainText(
      'Korumalar açıkken dış MCP kapalı',
    );
  });
});
