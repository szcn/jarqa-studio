import http from 'node:http';
import path from 'node:path';
import type { FrameLocator, Page } from '@playwright/test';
import { blocking, scan } from './helpers/axe.ts';
import { expect, SCREENSHOT_DIR, test as base, waitConnected } from './helpers/fixtures.ts';
import { BACKEND_PORT, BACKEND_URL, FOREIGN_PORT, HOST, SINGLE_PORT_URL } from './helpers/ports.ts';

/**
 * K-437: Studio inside another application of the company. The application is a page of this test
 * at an address the installation names; the same page at an address it does not name is refused by
 * the browser itself.
 */
const PORTAL = BACKEND_URL;

const portalPage = `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Örnek portal</title>
<style>html,body{height:100%;margin:0;font:14px system-ui}body{display:flex}
nav{width:200px;padding:16px;background:#101623;color:#fff}nav button{display:block;margin:8px 0}
iframe{flex:1;border:0}</style></head>
<body><nav aria-label="Portal"><b>Örnek portal</b><button id="runs">Koşular</button></nav>
<iframe id="studio" title="Studio" allow="clipboard-write; fullscreen" src="${SINGLE_PORT_URL}/"></iframe>
<script>
  window.told = [];
  addEventListener('message', (event) => {
    if (event.origin === '${SINGLE_PORT_URL}') told.push(event.data);
  });
  document.getElementById('runs').onclick = () =>
    document.getElementById('studio').contentWindow.postMessage(
      { type: 'studio:navigate', path: '/runs' }, '${SINGLE_PORT_URL}');
</script></body></html>`;

/**
 * The application's page, served for real at that address: a page the test only hands to the
 * browser has no address of its own, and the browser lets such a page open nothing on this machine.
 */
const test = base.extend<{ openPortal: (page: Page, port: number) => Promise<FrameLocator> }>({
  // eslint-disable-next-line no-empty-pattern
  openPortal: async ({}, use) => {
    const servers: http.Server[] = [];
    await use(async (page, port) => {
      const server = http.createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(portalPage);
      });
      await new Promise<void>((resolve) => server.listen(port, HOST, resolve));
      servers.push(server);
      await page.goto(`http://${HOST}:${port}/menu`);
      return page.frameLocator('#studio');
    });
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  },
});
const told = (page: Page) =>
  page.evaluate(() => (window as unknown as { told: { path: string; title: string }[] }).told);
const last = async (page: Page) => (await told(page)).at(-1);

test.describe('in a local installation', () => {
  test.use({ studioEnv: { STUDIO_EMBED_ORIGINS: PORTAL } });

  test('K-437 a named application shows Studio: one navigation, its menu and the address in step', async ({
    page,
    openPortal,
  }) => {
    const studio = await openPortal(page, BACKEND_PORT);
    await expect(studio.getByTestId('connection-status')).toHaveAttribute(
      'data-state',
      'connected',
    );
    // 1240 px wide and still no second column: the menu button carries the navigation.
    await expect(studio.getByTestId('mobile-menu-button')).toBeVisible();
    await expect(studio.getByTestId('sidebar')).toHaveCount(0);
    await expect(studio.getByTestId('open-in-tab')).toHaveAttribute('href', '/');
    await expect.poll(async () => (await last(page))?.path).toBe('/');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '64-embed-chat.png') });

    // The application's own menu opens a page of Studio, without loading it again.
    await page.getByRole('button', { name: 'Koşular' }).click();
    await expect.poll(async () => (await last(page))?.path).toBe('/runs');
    expect((await last(page))?.title).toContain('Koşular');
    await expect(studio.getByTestId('open-in-tab')).toHaveAttribute('href', '/runs');
    // Asked for the page that is open: nothing new in the browser's history, Back still goes back.
    const steps = () => page.evaluate(() => history.length);
    const before = await steps();
    await page.getByRole('button', { name: 'Koşular' }).click();
    // Nothing on the screen says that the message was read and led nowhere: it is given the time.
    await page.waitForTimeout(500);
    expect(await steps()).toBe(before);
    // Only the frame goes back; the page around it loads nothing, so there is no load to wait for.
    await page.evaluate(() => history.back());
    await expect.poll(async () => (await last(page))?.path).toBe('/');
    await page.evaluate(() => history.forward());
    await expect.poll(async () => (await last(page))?.path).toBe('/runs');

    // Studio's own navigation tells the application where it is.
    await studio.getByTestId('mobile-menu-button').click();
    // Slid in completely: it stands at the frame's own left edge.
    const frame = (await page.locator('#studio').boundingBox())!;
    await expect
      .poll(async () => (await studio.getByTestId('sidebar').boundingBox())?.x)
      .toBe(frame.x);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '64-embed-menu.png') });
    await studio.getByTestId('nav-reports').click();
    await expect.poll(async () => (await last(page))?.path).toBe('/reports');
    await expect(studio.getByTestId('sidebar')).toHaveCount(0);
  });

  test('K-437 an application nobody named gets nothing; in a tab of its own Studio is as before', async ({
    page,
    openPortal,
  }) => {
    await openPortal(page, FOREIGN_PORT);
    await expect
      .poll(() =>
        page
          .frames()
          .find((frame) => frame !== page.mainFrame())
          ?.url(),
      )
      .toMatch(/^chrome-error:/);
    expect(await told(page)).toEqual([]);

    await page.goto('/');
    await waitConnected(page);
    await expect(page.getByTestId('sidebar')).toBeVisible();
    await expect(page.getByTestId('open-in-tab')).toHaveCount(0);
    expect(blocking(await scan(page, 'embed-own-tab'))).toEqual([]);
  });
});
