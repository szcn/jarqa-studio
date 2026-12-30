import path from 'node:path';
import { exchange, userMessages } from './helpers/chat.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * K-393 (Düzeltme 8, F): the agent that hands the work out was refused the mobile agent because
 * the person's computer is not connected. The reply is a real one; what the agent run and the
 * bridge answer is put in place here (a local run has no bridge and no second computer). The
 * screen waits under the reply and, when the device is ready, asks for the test again, once.
 */
test('K-393 a reply whose mobile hand-over was refused waits for the device, then asks again once', async ({
  page,
  studio,
}) => {
  let ready = false;
  await page.route('**/api/device-bridge*', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({
          json: {
            available: true,
            code: ready ? 'ready' : 'not_connected',
            message: '',
            computers: [],
            installMac: studio.url + '/api/device-bridge/install/mac',
            installWindows: studio.url + '/api/device-bridge/install/windows',
          },
        })
      : route.fallback(),
  );
  await page.route('**/api/agent-runs/*', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const run = (await response.json()) as { toolCalls: object[]; startedAt: string };
    const refused = {
      id: 'call-refused-1',
      tool: 'agent.run',
      status: 'failed',
      summary: 'mobile-test-expert',
      detail: null,
      code: 'device_wait_android_virtual_not_connected',
      startedAt: run.startedAt,
      finishedAt: run.startedAt,
    };
    await route.fulfill({ response, json: { ...run, toolCalls: [...run.toolCalls, refused] } });
  });
  await gotoConnected(page, '/');
  await exchange(page, 'Android emülatöründe Notes uygulamasını test et', 1);

  const row = page.getByTestId('reply-device-wait-row');
  await expect(row).toBeVisible();
  await expect(row.getByTestId('reply-device-wait')).toBeChecked();
  await expect(row.getByTestId('reply-device-wait-status')).toContainText('bekleniyor');
  // The inside is not on the screen: no code, no field name.
  await expect(page.getByTestId('message-list')).not.toContainText('device_wait_');
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'k393-reply-device-wait.png') });
  await expect(userMessages(page)).toHaveCount(1);

  ready = true;
  await expect(userMessages(page)).toHaveCount(2, { timeout: 20_000 });
  await expect(userMessages(page).nth(1)).toContainText('Cihaz hazır; testi yeniden dene.');
  // Once. Here the answer to "try again" is refused as well (every run is, in this test) while
  // the bridge says it is ready: the control under it starts switched off, so no third message
  // follows by itself.
  await expect(row.getByTestId('reply-device-wait')).not.toBeChecked();
  await page.waitForTimeout(4000);
  await expect(userMessages(page)).toHaveCount(2);
});
