import type { Page } from '@playwright/test';
import http from 'node:http';
import { WorkspaceLayout } from '../../packages/contracts/src/index.ts';
import { expect, getJson, gotoConnected, putJson, test as base } from './helpers/fixtures.ts';
import { FOREIGN_PORT, FOREIGN_URL, SINGLE_PORT } from './helpers/ports.ts';
import { startBlankPage, type StaticProxy } from './helpers/server.ts';

const DRAFT_PATH = '/api/drafts/new-conversation';
type DraftBody = { id: string; text: string; updatedAt: string | null };

/** A blank page on another loopback port (8914): for the server this is a foreign origin. */
const test = base.extend<{ foreign: StaticProxy }>({
  // eslint-disable-next-line no-empty-pattern
  foreign: async ({}, use) => {
    const server = await startBlankPage(FOREIGN_PORT);
    try {
      await use(server);
    } finally {
      await server.stop();
    }
  },
});

interface FetchOutcome {
  ok: boolean;
  status: number | null;
  type: string | null;
  error: string | null;
}

/** Runs `fetch` INSIDE the page, so the browser sets Origin / Sec-Fetch-* itself. */
function browserFetch(page: Page, url: string, init: RequestInit): Promise<FetchOutcome> {
  return page.evaluate(
    async ([target, options]) => {
      try {
        const response = await fetch(target, options);
        return { ok: response.ok, status: response.status, type: response.type, error: null };
      } catch (error) {
        return { ok: false, status: null, type: null, error: String(error) };
      }
    },
    [url, init] as const,
  );
}

/** Opens a WebSocket INSIDE the page and reports what happened within 3s. */
function browserSocket(page: Page, url: string): Promise<{ opened: boolean; events: string[] }> {
  return page.evaluate(
    (target) =>
      new Promise<{ opened: boolean; events: string[] }>((resolve) => {
        const events: string[] = [];
        let opened = false;
        const socket = new WebSocket(target);
        const finish = () => {
          socket.close();
          resolve({ opened, events });
        };
        socket.onopen = () => {
          opened = true;
          events.push('open');
        };
        socket.onmessage = (message) => {
          events.push(`message:${String(message.data).slice(0, 60)}`);
          finish();
        };
        socket.onerror = () => events.push('error');
        socket.onclose = (event) => {
          events.push(`close:${event.code}`);
          finish();
        };
        setTimeout(finish, 3000);
      }),
    url,
  );
}

test('security: a page on another localhost port cannot write a draft or open the event stream; the app origin can', async ({
  page,
  studio,
  foreign,
}) => {
  const api = `http://127.0.0.1:${SINGLE_PORT}`;
  const draft = async () => (await getJson<DraftBody>(studio.url + DRAFT_PATH)).body;

  // --- The app's own origin: both work (control, so the refusals below mean something). ---
  await gotoConnected(page, '/');
  const own = await browserFetch(page, DRAFT_PATH, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'kendi kökenimden' }),
  });
  expect(own).toMatchObject({ ok: true, status: 200 });
  expect((await draft()).text).toBe('kendi kökenimden');
  const ownSocket = await browserSocket(page, `ws://127.0.0.1:${SINGLE_PORT}/api/events`);
  expect(ownSocket.opened, `own-origin WebSocket: ${ownSocket.events.join(', ')}`).toBe(true);
  expect(ownSocket.events.some((event) => event.startsWith('message:'))).toBe(true);

  // --- Foreign origin: http://127.0.0.1:8914 ---
  const seen: string[] = [];
  const attacker = await page.context().newPage();
  attacker.on('response', (response) => {
    const url = new URL(response.url());
    if (url.port === String(SINGLE_PORT))
      seen.push(`${response.request().method()} ${url.pathname} -> ${response.status()}`);
  });
  await attacker.goto(foreign.url + '/');
  expect(await attacker.evaluate(() => window.location.origin)).toBe(FOREIGN_URL);

  // 1. The straightforward attack: PUT with JSON. The browser preflights; the server sends no
  //    CORS headers, so the request never goes out.
  const jsonPut = await browserFetch(attacker, api + DRAFT_PATH, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'saldırgan 1' }),
  });
  expect(jsonPut.ok).toBe(false);
  expect(jsonPut.status === null || jsonPut.status === 403, JSON.stringify(jsonPut)).toBe(true);

  // 2. Without a preflight-triggering header the PUT still preflights (PUT is not "simple");
  //    `no-cors` refuses PUT outright.
  const plainPut = await browserFetch(attacker, api + DRAFT_PATH, {
    method: 'PUT',
    body: JSON.stringify({ text: 'saldırgan 2' }),
  });
  expect(plainPut.ok).toBe(false);

  // 3. "Simple" cross-origin requests need no preflight (classic CSRF): a no-cors POST with a
  //    text/plain body. Whatever the browser does with it, the page learns nothing ...
  for (const path of [DRAFT_PATH, '/api/preferences/app/sidebar.collapsed']) {
    const simple = await browserFetch(attacker, api + path, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ text: 'saldırgan 3', value: true }),
    });
    expect(simple.ok).toBe(false);
    expect(simple.type === 'opaque' || simple.error !== null, JSON.stringify(simple)).toBe(true);
  }

  // 4. The event stream: the upgrade is refused, the socket never opens.
  for (const host of ['127.0.0.1', 'localhost']) {
    const socket = await browserSocket(attacker, `ws://${host}:${SINGLE_PORT}/api/events`);
    expect(socket.opened, `foreign WebSocket via ${host}: ${socket.events.join(', ')}`).toBe(false);
    expect(socket.events.filter((event) => event.startsWith('message:'))).toEqual([]);
    expect(socket.events).toContain('error');
  }

  // 5. Reads are not readable cross-origin either (no CORS headers at all).
  const read = await browserFetch(attacker, api + DRAFT_PATH, { method: 'GET' });
  expect(read.ok).toBe(false);
  expect(read.error).not.toBeNull();

  // 6. ... and a real cross-origin FORM POST (a navigation, so the browser shows the answer):
  //    it reaches the server with Origin http://127.0.0.1:8914 and is refused with 403.
  const [formResponse] = await Promise.all([
    attacker.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === DRAFT_PATH,
    ),
    attacker.evaluate((action) => {
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = action;
      form.enctype = 'text/plain';
      const field = document.createElement('input');
      field.name = '{"text":"saldırgan 6","pad":"';
      field.value = '"}';
      form.append(field);
      document.body.append(form);
      form.submit();
    }, api + DRAFT_PATH),
  ]);
  expect(formResponse.status()).toBe(403);
  expect((await formResponse.request().allHeaders())['origin']).toBe(FOREIGN_URL);
  expect(seen).toContain(`POST ${DRAFT_PATH} -> 403`);

  // Nothing changed on the server.
  expect((await draft()).text).toBe('kendi kökenimden');
  const prefs = await getJson<{ values: Record<string, unknown> }>(
    `${studio.url}/api/preferences/app`,
  );
  expect(prefs.body.values['sidebar.collapsed']).toBeUndefined();
  await attacker.close();

  // The app page is still connected and unaffected.
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
});

test('security: the server decides by exact Origin, not by "it is loopback" (requests with forged headers)', async ({
  studio,
}) => {
  const url = studio.url + DRAFT_PATH;
  const put = async (headers: Record<string, string>) => {
    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ text: 'x' }),
    });
    const body = (await response.json()) as { error?: { code?: string } };
    return {
      status: response.status,
      code: body.error?.code,
      cors: response.headers.get('access-control-allow-origin'),
    };
  };

  // Own origin (both spellings) and non-browser clients pass.
  expect((await put({ origin: `http://127.0.0.1:${SINGLE_PORT}` })).status).toBe(200);
  expect((await put({ origin: `http://localhost:${SINGLE_PORT}` })).status).toBe(200);
  expect((await put({})).status).toBe(200);

  // Every other origin is refused, loopback or not; no CORS header is ever sent.
  for (const origin of [
    `http://127.0.0.1:${FOREIGN_PORT}`,
    `http://localhost:${FOREIGN_PORT}`,
    'http://127.0.0.1',
    `https://127.0.0.1:${SINGLE_PORT}`,
    `http://127.0.0.1:${SINGLE_PORT}.evil.test`,
    `http://evil.test:${SINGLE_PORT}`,
    'null',
  ]) {
    const refused = await put({ origin });
    expect(refused, `Origin ${origin}`).toEqual({ status: 403, code: 'forbidden', cors: null });
  }
  // A browser request that hides its Origin still identifies itself through Sec-Fetch-Site.
  expect((await put({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);

  // With STUDIO_ALLOWED_ORIGINS unset the default dev origin (web port 8900) is the only extra.
  expect((await put({ origin: 'http://127.0.0.1:8900' })).status).toBe(200);
  expect((await put({ origin: 'http://127.0.0.1:8901' })).status).toBe(403);

  // DNS rebinding: a foreign Host is refused even for reads.
  const withHost = (host: string) =>
    new Promise<number>((resolve, reject) => {
      http
        .get(
          { host: '127.0.0.1', port: SINGLE_PORT, path: '/api/health', headers: { host } },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        )
        .on('error', reject);
    });
  expect(await withHost('evil.test')).toBe(403);
  expect(await withHost(`evil.test:${SINGLE_PORT}`)).toBe(403);
  expect(await withHost(`localhost:${SINGLE_PORT}`)).toBe(200);
  expect(await withHost(`127.0.0.1:${SINGLE_PORT}`)).toBe(200);
});

test('security: /api responses carry the boot id and sequence watermark; documents carry a strict CSP', async ({
  studio,
}) => {
  const health = await fetch(studio.url + '/api/health');
  const bootId = ((await health.json()) as { bootId: string }).bootId;
  expect(health.headers.get('x-studio-boot-id')).toBe(bootId);
  const before = Number(health.headers.get('x-studio-sequence'));
  expect(Number.isInteger(before)).toBe(true);

  expect(await putJson(studio.url + DRAFT_PATH, { text: 'sıra' })).toBe(200);
  const after = await fetch(studio.url + DRAFT_PATH);
  expect(after.headers.get('x-studio-boot-id')).toBe(bootId);
  expect(Number(after.headers.get('x-studio-sequence'))).toBeGreaterThan(before);

  const document = await fetch(studio.url + '/');
  expect(document.headers.get('x-studio-boot-id')).toBeNull(); // API only
  const csp = document.headers.get('content-security-policy') ?? '';
  const directive = (name: string) =>
    csp
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(name + ' '));
  expect(directive('default-src')).toBe("default-src 'self'");
  expect(directive('script-src')).toBe("script-src 'self'");
  expect(directive('connect-src')).toBe("connect-src 'self'");
  expect(directive('object-src')).toBe("object-src 'none'");
  expect(directive('frame-ancestors')).toBe("frame-ancestors 'none'");
  // Inline <style> blocks are pinned by hash: one hash per block of the BUILT index.html.
  const html = await document.text();
  const blocks = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)];
  expect(blocks.length).toBeGreaterThan(0);
  const style = directive('style-src')!;
  expect(style).not.toContain("'unsafe-inline'");
  expect(style.match(/'sha256-[A-Za-z0-9+/=]+'/g)?.length).toBe(blocks.length);
  expect(csp).not.toMatch(/unsafe-eval|\*/);
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i); // no inline scripts
});

/**
 * Regression guard for two fixed bugs, both raised by libraries and blocked by the server's CSP:
 *
 *  CSP-1  zod probed `new Function("")` on every load (script-src, blocked eval). Fixed with
 *         `config({ jitless: true })` in apps/web/src/zod-config.ts, evaluated before any schema.
 *  CSP-2  Base UI rendered an inline `<style>` for the select popup (style-src-elem). Fixed with
 *         `CSPProvider disableStyleElements` and the rule in the app stylesheet.
 */
{
  test('CSP: a full interaction tour raises NO securitypolicyviolation at all, and the policy is really enforced', async ({
    page,
    studio,
    issues,
  }) => {
    test.setTimeout(90_000); // a long tour: every screen of the app, twice the usual budget
    const violations: string[] = [];
    // Each violation is recorded with the step of the tour during which it was raised.
    let step = 'load';
    const at = (name: string) => (step = name);
    await page.exposeFunction('e2eReportCsp', (detail: string) =>
      violations.push(`[${step}] ${detail}`),
    );
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        const report = (window as unknown as { e2eReportCsp(detail: string): void }).e2eReportCsp;
        report(
          `${event.effectiveDirective} blocked=${event.blockedURI} at ${event.sourceFile ?? '?'}:${event.lineNumber} sample=${event.sample}`,
        );
      });
    });

    // Panels stored up front so the tour covers tabs, menu and fullscreen.
    const layout = WorkspaceLayout.parse({
      version: 1,
      mode: 'chat',
      chatSize: 42,
      workspaceCollapsed: false,
      fullscreenPanelId: null,
      activePanelId: 'test-plan',
      panels: [
        { id: 'test-plan', kind: 'test_plan' },
        { id: 'live-browser', kind: 'live_browser' },
        { id: 'workflow-graph', kind: 'workflow_graph' },
        { id: 'report-viewer', kind: 'report_viewer' },
      ],
    });
    expect(await putJson(`${studio.url}/api/preferences/workspace/layout`, { value: layout })).toBe(
      200,
    );

    const response = await page.goto('/');
    expect(response?.headers()['content-security-policy']).toContain("connect-src 'self'");
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');

    // Composer, templates, notices, tooltips.
    at('composer');
    await page.getByTestId('quick-action-jira').click();
    // Enter with the placeholder still in the text: refused, with a notice.
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('composer-notice')).toHaveAttribute('data-kind', 'placeholder');
    await page.getByTestId('composer-send').hover();
    await page.waitForTimeout(700); // tooltip delay
    await page.getByTestId('connection-status').hover();
    await page.waitForTimeout(700);
    await page.getByTestId('composer-clear').click();
    await page.getByTestId('composer-undo').click();
    await page
      .getByTestId('composer-input')
      .fill(Array.from({ length: 30 }, () => 'satır').join('\n'));
    await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');

    // Sidebar and workspace: open, drag the divider (resize libraries like to inject styles),
    // keyboard resize, tabs, each lazily loaded panel, menu, fullscreen, collapse, rail.
    at('sidebar+workspace');
    await page.getByTestId('sidebar-toggle').click();
    await page.getByTestId('sidebar-toggle').click();
    await page.getByTestId('workspace-toggle').click();
    await expect(page.getByTestId('workspace')).toHaveAttribute('data-panel-count', '4');
    const handle = page.getByTestId('workspace-resize-handle');
    const box = (await handle.boundingBox())!;
    await page.mouse.move(box.x, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 200, { steps: 6 });
    await page.mouse.move(box.x + 120, box.y + 220, { steps: 6 });
    await page.mouse.up();
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    await handle.dblclick();
    for (const id of ['live-browser', 'workflow-graph', 'report-viewer']) {
      await page.getByTestId(`workspace-tab-${id}`).click();
      await expect(page.getByTestId(`workspace-tab-${id}`)).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(page.locator('[role="tabpanel"]:not([inert])')).toBeVisible();
    }
    at('fullscreen');
    await page.getByTestId('workspace-fullscreen').click();
    await expect(page.getByTestId('workspace')).toHaveAttribute('data-fullscreen', 'true');
    await page.keyboard.press('Escape');
    at('panel menu');
    await page.getByRole('button', { name: 'Panel seçenekleri' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.getByRole('menuitem', { name: 'Paneli kapat' }).click();
    await expect(page.getByTestId('workspace')).toHaveAttribute('data-panel-count', '3');
    at('tab close, collapse, rail');
    await page.getByTestId('workspace-tab-close-test-plan').click();
    await page.getByTestId('workspace-collapse').click();
    await expect(page.getByTestId('workspace-rail')).toBeVisible();
    await page.getByTestId('workspace-expand').click();

    // Every route, the settings dialog and a toast.
    at('routes');
    for (const id of ['agents', 'skills', 'runs', 'reports', 'connections', 'settings']) {
      await page.getByTestId(`nav-${id}`).click();
      await expect(page.getByTestId(`nav-${id}`)).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      // Leaving cuts a read nobody waits for, and this one asks the keychain: it takes longer.
      if (id === 'connections') await expect(page.getByTestId('bitrise-disabled')).toBeVisible();
    }
    at('settings select');
    await page.waitForTimeout(300);
    await page.getByTestId('setting-sidebar-select').click();
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.getByRole('option').last().click();
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await page.waitForTimeout(300);
    at('settings dialog');
    await page.getByTestId('setting-clear-draft').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByTestId('setting-clear-draft-confirm').click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.waitForTimeout(300);
    at('reset layout + 404 document');
    // The reset is a real server request (K-170): wait for its answer before leaving the page,
    // or the browser aborts it and the tour reports a failed request.
    const reset = page.waitForResponse(
      (r) => r.url().endsWith('/api/workspace-layouts') && r.request().method() === 'DELETE',
    );
    await page.getByTestId('setting-reset-layout').click();
    expect((await reset).ok()).toBe(true);
    await page.goto('/boyle-bir-sayfa-yok');
    await expect(page.getByTestId('not-found')).toBeVisible();

    // A conversation: streaming, Markdown with highlighted code and a table (renderers like to
    // inject styles), stop, message actions, edit, the model picker and the list's row menu.
    await page.waitForTimeout(300);
    at('conversation document');
    await page.goto('/');
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    const replies = page.locator('[data-testid="message"][data-role="assistant"]');
    const input = page.getByTestId('composer-input');
    at('model picker');
    await page.getByTestId('model-picker').click();
    await expect(page.getByTestId('model-picker-option')).toHaveCount(2);
    await page.getByTestId('model-picker-option').last().click();
    at('send + markdown');
    await input.fill('[[markdown]] CSP turu');
    await input.press('Enter');
    await expect(page).toHaveURL(/\/c\/[^/]+$/);
    await expect(replies.first()).toHaveAttribute('data-status', 'completed');
    await expect(replies.first().locator('pre span[class]').first()).toBeVisible();
    await expect(replies.first().getByRole('table')).toBeVisible();
    // The reply's raw <script> is text; had it become an element, CSP would report it here.
    await expect(replies.first()).toContainText('<script>alert(1)</script>');
    at('message actions');
    await replies.first().hover();
    await replies.first().getByTestId('message-copy').click();
    await replies.first().locator('pre').hover();
    const prompt = page.locator('[data-testid="message"][data-role="user"]').first();
    await prompt.hover();
    await prompt.getByTestId('message-edit').click();
    await expect(page.getByTestId('message-editor-input')).toBeFocused();
    // #566: under a full run a key press is now and then lost; an editor left open swallows the
    // next send. Press until it has closed.
    await expect(async () => {
      await page.getByTestId('message-editor-input').press('Escape');
      await expect(page.getByTestId('message-editor')).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 10_000 });
    at('stream + stop');
    await input.fill('[[slow]] CSP turu');
    await input.press('Enter');
    await expect(replies.nth(1)).toHaveAttribute('data-status', 'streaming');
    await expect(replies.nth(1)).toContainText('satır 3');
    await page.getByTestId('composer-stop').hover();
    await page.getByTestId('composer-stop').click();
    await expect(replies.nth(1)).toHaveAttribute('data-status', 'cancelled');
    at('failed reply + retry');
    await input.fill('[[once-fail]] CSP turu');
    await input.press('Enter');
    await expect(replies.nth(2)).toHaveAttribute('data-status', 'failed');
    await page.getByTestId('message-retry').click();
    await expect(replies.nth(2)).toHaveAttribute('data-status', 'completed');
    at('conversation list');
    // The settings step above may have left the sidebar collapsed; the list needs it open.
    if ((await page.getByTestId('sidebar').getAttribute('data-collapsed')) === 'true') {
      await page.getByTestId('sidebar-toggle').click();
    }
    // K-450: the list is the full-page table now; the sidebar keeps the last conversations.
    await expect(page.getByTestId('recent-chat')).toHaveCount(1);
    await page.getByTestId('nav-chats').click();
    await expect(page.getByTestId('conversation-row')).toHaveCount(1);
    await page.getByTestId('conversation-row').hover();
    await page.getByTestId('conversation-menu').click();
    await expect(page.getByRole('menu')).toBeVisible();
    await page.getByRole('menuitem', { name: 'Yeniden adlandır', exact: true }).click();
    await page.getByTestId('conversation-rename-input').fill('CSP turu');
    await page.getByTestId('conversation-rename-input').press('Enter');
    await expect(page.getByTestId('conversation-link')).toHaveText('CSP turu');
    await expect(page.getByTestId('recent-chat-title')).toHaveText('CSP turu');
    // Search, the archive chip and back: the table's controls under the CSP.
    await page.getByTestId('chats-search').fill('CSP');
    await expect(page).toHaveURL(/[?&]q=CSP/);
    await expect(page.getByTestId('conversation-row')).toHaveCount(1);
    await page.getByTestId('chats-view-archived').click();
    await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', 'archived');
    await expect(page.getByTestId('chats-no-match')).toBeVisible();
    await page.getByTestId('chats-view-all').click();
    await expect(page.getByTestId('chats-page')).toHaveAttribute('data-view', 'all');
    await expect(page.getByTestId('conversation-row')).toHaveCount(1);
    at('connections: provider card');
    await page.getByTestId('nav-connections').click();
    await page.getByTestId('provider-claude-local-check').click();
    await page.getByTestId('provider-claude-local-test').click();
    await page.getByTestId('provider-claude-local-test-confirm-cancel').click();
    await expect(page.getByTestId('provider-claude-local-check')).toBeEnabled();

    // Narrow: drawer and workspace layer (their code is loaded lazily).
    await page.waitForTimeout(300);
    at('narrow document');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
    await page.waitForTimeout(300);
    at('drawer + layer');
    await page.getByTestId('mobile-menu-button').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByTestId('workspace-toggle').click();
    await expect(page.getByTestId('workspace-layer')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    at('proof');

    expect(violations).toEqual([]);
    expect(issues.all()).toEqual([]);
    violations.length = 0;

    // Proof that the listener works and the policy is enforced, not just declared: an injected
    // inline <style>, an inline script and a foreign connection are each blocked and reported.
    await page.evaluate(async (foreignUrl) => {
      const style = document.createElement('style');
      style.textContent = 'body { outline: 0 }';
      document.head.append(style);
      const script = document.createElement('script');
      script.textContent = 'window.e2eInlineRan = true';
      document.head.append(script);
      await fetch(`${foreignUrl}/`).catch(() => undefined);
    }, FOREIGN_URL);
    await expect
      .poll(() =>
        violations.map((line) => line.replace(/^\[[^\]]*\] /, '').split(' ', 1)[0]).sort(),
      )
      .toEqual(['connect-src', 'script-src-elem', 'style-src-elem']);
    expect(
      await page.evaluate(() => (window as unknown as { e2eInlineRan?: boolean }).e2eInlineRan),
    ).toBeUndefined();
  });
}
