import path from 'node:path';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * K-379 + Düzeltme 7: Settings → "MCP anahtarım" → "Bilgisayarını bağla", in a real browser.
 * The section exists only on a shared installation with personal keys, which this test server
 * is not; the three answers that say so (a signed-in person, the key's status, the bridge's
 * view) are given here.
 * What is checked is the screen: the Mac line, the Windows line, its steps, and that neither
 * holds a key. The scripts themselves are checked in the server tests; the Windows one has not
 * been run on Windows yet.
 */
const shot = (name: string) => path.join(SCREENSHOT_DIR, `k379-${name}.png`);

test('K-379 "Bilgisayarını bağla": a Mac line and a Windows line, each one paste', async ({
  page,
  studio,
}) => {
  const install = (os: string) => `${studio.url}/api/device-bridge/install/${os}`;
  await page.route('**/api/me', async (route) => {
    const response = await route.fetch();
    const facts = (await response.json()) as { identity: { present: boolean } };
    await route.fulfill({
      response,
      json: { ...facts, identity: { ...facts.identity, present: true } },
    });
  });
  await page.route('**/api/me/mcp-key', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: { available: true, present: false, createdAt: null, url: `${studio.url}/mcp` },
        })
      : route.abort(),
  );
  await page.route('**/api/device-bridge', (route) =>
    route.fulfill({
      json: {
        available: true,
        code: 'not_connected',
        message: '',
        computers: [],
        installMac: install('mac'),
        installWindows: install('windows'),
      },
    }),
  );
  // Düzeltme 8 (H): the tab that is open at first is the person's own system. This browser is
  // told to be a Windows one; the Mac line is one click away.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgentData', {
      configurable: true,
      get: () => ({ platform: 'Windows' }),
    });
  });
  await gotoConnected(page, '/settings');
  const bridge = page.getByTestId('mcp-key-bridge');
  await bridge.scrollIntoViewIfNeeded();
  await expect(bridge.getByRole('tab', { name: 'Windows' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(bridge.getByTestId('mcp-key-bridge-windows-command')).toBeVisible();
  await bridge.getByRole('tab', { name: 'Mac' }).click();
  await expect(bridge.getByTestId('mcp-key-bridge-command').locator('code')).toHaveText(
    `/bin/zsh -c "$(curl -fsSL ${install('mac')})"`,
  );
  await expect(bridge.getByTestId('mcp-key-bridge-windows')).toHaveCount(0);

  await bridge.getByRole('tab', { name: 'Windows' }).click();
  await expect(bridge.getByTestId('mcp-key-bridge-command')).toHaveCount(0);
  await expect(bridge.getByTestId('mcp-key-bridge-windows-command').locator('code')).toHaveText(
    `irm ${install('windows')} | iex`,
  );
  await expect(bridge.getByTestId('mcp-key-bridge-windows-steps').getByRole('listitem')).toHaveText(
    [
      'Başlat’a “Windows PowerShell” yaz, Enter.',
      'Komutu yapıştır, Enter.',
      'Sorunca anahtarını yapıştır (Ctrl + V), Enter.',
    ],
  );
  await expect(bridge.getByTestId('mcp-key-bridge-windows-new')).toHaveText(
    'Windows kurulumu yeni. Takılırsan aşağıdaki “Elle kurulum” Claude Code’u bağlar.',
  );
  await expect(bridge).not.toContainText('jsk_');
  await page.getByTestId('mcp-key-settings').screenshot({ path: shot('bridge-windows') });

  await page.setViewportSize({ width: 390, height: 844 });
  await bridge.scrollIntoViewIfNeeded();
  await expect(bridge.getByTestId('mcp-key-bridge-windows-command')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByTestId('mcp-key-settings').screenshot({ path: shot('bridge-windows-390') });
});
