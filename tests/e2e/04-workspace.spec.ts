import { WorkspaceLayout } from '../../packages/contracts/src/index.ts';
import type { Page } from '@playwright/test';
import { expect, getJson, gotoConnected, putJson, test } from './helpers/fixtures.ts';

const LAYOUT_URL = '/api/preferences/workspace/layout';
/** Pixel floors and percentage bounds from apps/web/src/workspace/layout.ts. */
const MIN_PX = 360;
const CHAT_MAX_PERCENT = 80;

type PrefValues = { values: { layout?: WorkspaceLayout } };

async function serverLayout(baseUrl: string): Promise<WorkspaceLayout | undefined> {
  const { body } = await getJson<PrefValues>(`${baseUrl}/api/preferences/workspace`);
  return body.values.layout === undefined ? undefined : WorkspaceLayout.parse(body.values.layout);
}

async function widths(page: Page) {
  const chat = (await page.getByTestId('chat-pane').boundingBox())!.width;
  const workspace = (await page.getByTestId('workspace-pane').boundingBox())!.width;
  return {
    chat,
    workspace,
    total: chat + workspace,
    chatPercent: (chat / (chat + workspace)) * 100,
  };
}

async function dragHandleTo(page: Page, x: number) {
  const box = (await page.getByTestId('workspace-resize-handle').boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move((box.x + x) / 2, y, { steps: 5 });
  await page.mouse.move(x, y, { steps: 5 });
  await page.mouse.up();
}

test('11 panel resize works by dragging the handle and respects min/max', async ({ page }) => {
  await gotoConnected(page, '/');
  await expect(page.getByTestId('workspace')).toHaveCount(0);
  await page.getByTestId('workspace-toggle').click();
  await expect(page.getByTestId('workspace')).toBeVisible();
  await expect(page.getByTestId('workspace-toggle')).toHaveAttribute('aria-pressed', 'true');
  const handle = page.getByTestId('workspace-resize-handle');
  await expect(handle).toBeVisible();

  const initial = await widths(page);
  expect(initial.chatPercent).toBeCloseTo(42, 0); // contract default

  // Drag right by 150px: chat grows by ~150px, workspace shrinks by the same amount.
  const start = (await handle.boundingBox())!;
  await dragHandleTo(page, start.x + 150);
  const grown = await widths(page);
  expect(grown.chat - initial.chat).toBeGreaterThan(140);
  expect(grown.chat - initial.chat).toBeLessThan(160);
  expect(grown.total).toBeCloseTo(initial.total, 0);

  // Drag far left: chat stops at its 360px floor.
  await dragHandleTo(page, 5);
  const atMin = await widths(page);
  expect(atMin.chat).toBeGreaterThanOrEqual(MIN_PX - 1);
  expect(atMin.chat).toBeLessThan(MIN_PX + 4);

  // Drag far right: workspace keeps its 360px floor and chat never exceeds 80%.
  await dragHandleTo(page, page.viewportSize()!.width - 2);
  const atMax = await widths(page);
  expect(atMax.workspace).toBeGreaterThanOrEqual(MIN_PX - 1);
  expect(atMax.chatPercent).toBeLessThanOrEqual(CHAT_MAX_PERCENT + 0.1);
  expect(atMax.chat).toBeGreaterThan(grown.chat);

  // The composer stays usable in the narrowest chat column.
  await dragHandleTo(page, 5);
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await expect(page.getByTestId('quick-action-run-skill')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
  ).toBe(true);
});

test('11b panel resize works from the keyboard and respects min/max', async ({ page }) => {
  await gotoConnected(page, '/');
  await page.getByTestId('workspace-toggle').click();
  const handle = page.getByTestId('workspace-resize-handle');
  await expect(handle).toHaveAttribute('role', 'separator');
  await expect(handle).toHaveAccessibleName(/.+/);

  const initial = await widths(page);
  await handle.focus();
  await expect(handle).toBeFocused();

  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  const right = await widths(page);
  expect(right.chat).toBeGreaterThan(initial.chat + 5);
  expect(Number(await handle.getAttribute('aria-valuenow'))).toBeCloseTo(right.chatPercent, 0);

  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  const left = await widths(page);
  expect(left.chat).toBeLessThan(initial.chat - 2);

  await page.keyboard.press('Home');
  const atMin = await widths(page);
  expect(atMin.chat).toBeGreaterThanOrEqual(MIN_PX - 1);
  expect(atMin.chat).toBeLessThan(MIN_PX + 4);
  await page.keyboard.press('ArrowLeft');
  expect((await widths(page)).chat).toBeCloseTo(atMin.chat, 0);

  await page.keyboard.press('End');
  const atMax = await widths(page);
  expect(atMax.workspace).toBeGreaterThanOrEqual(MIN_PX - 1);
  expect(atMax.chatPercent).toBeLessThanOrEqual(CHAT_MAX_PERCENT + 0.1);
  await page.keyboard.press('ArrowRight');
  expect((await widths(page)).chat).toBeCloseTo(atMax.chat, 0);
});

test('12 panel preference (size, collapse, open/closed) persists across reload and on the server', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  expect(await serverLayout(studio.url)).toBeUndefined();

  // Size.
  await page.getByTestId('workspace-toggle').click();
  const start = (await page.getByTestId('workspace-resize-handle').boundingBox())!;
  await dragHandleTo(page, start.x + 120);
  const resized = await widths(page);
  await expect
    .poll(async () => (await serverLayout(studio.url))?.chatSize)
    .toBeCloseTo(resized.chatPercent, 0);
  expect(await serverLayout(studio.url)).toMatchObject({
    mode: 'split',
    workspaceCollapsed: false,
  });

  await page.reload();
  await expect(page.getByTestId('workspace')).toBeVisible();
  await expect.poll(async () => (await widths(page)).chat).toBeCloseTo(resized.chat, 0);

  // Collapse to the rail.
  await page.getByTestId('workspace-collapse').click();
  await expect(page.getByTestId('workspace-rail')).toBeVisible();
  await expect(page.getByTestId('workspace')).toHaveCount(0);
  await expect.poll(async () => (await serverLayout(studio.url))?.workspaceCollapsed).toBe(true);

  await page.reload();
  await expect(page.getByTestId('workspace-rail')).toBeVisible();
  await expect(page.getByTestId('workspace')).toHaveCount(0);

  // Expanding restores the same size.
  await page.getByTestId('workspace-expand').click();
  await expect(page.getByTestId('workspace')).toBeVisible();
  await expect.poll(async () => (await widths(page)).chat).toBeCloseTo(resized.chat, 0);
  await expect.poll(async () => (await serverLayout(studio.url))?.workspaceCollapsed).toBe(false);

  // A different browser profile (no local storage) gets the layout from the server.
  const other = await page.context().browser()!.newContext({ viewport: page.viewportSize() });
  const otherPage = await other.newPage();
  await otherPage.goto(studio.url + '/');
  await expect(otherPage.getByTestId('workspace')).toBeVisible();
  await expect.poll(async () => (await widths(otherPage)).chat).toBeCloseTo(resized.chat, 0);
  await other.close();

  // Closing (Ctrl/⌘+J) persists as well.
  await page.keyboard.press('Control+j');
  await expect(page.getByTestId('workspace')).toHaveCount(0);
  await expect.poll(async () => (await serverLayout(studio.url))?.mode).toBe('chat');
  await page.reload();
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await expect(page.getByTestId('workspace')).toHaveCount(0);
  await expect(page.getByTestId('workspace-rail')).toHaveCount(0);
});

test('12b a layout with panels stored on the server is restored: tabs, fullscreen and Esc', async ({
  page,
  studio,
}) => {
  // Test setup through the public API: a contract-valid layout with real registry kinds.
  const layout: WorkspaceLayout = WorkspaceLayout.parse({
    version: 1,
    mode: 'split',
    chatSize: 55,
    workspaceCollapsed: false,
    fullscreenPanelId: null,
    activePanelId: 'test-plan',
    panels: [
      { id: 'test-plan', kind: 'test_plan' },
      { id: 'api-inspector', kind: 'api_inspector' },
    ],
  });
  expect(await putJson(studio.url + LAYOUT_URL, { value: layout })).toBe(200);

  await gotoConnected(page, '/');
  const workspace = page.getByTestId('workspace');
  await expect(workspace).toHaveAttribute('data-panel-count', '2');
  await expect.poll(async () => (await widths(page)).chatPercent).toBeCloseTo(55, 0);
  await expect(page.getByTestId('workspace-tab-test-plan')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByTestId('workspace-tab-test-plan')).toHaveText('Test planı');

  // Phase 1 panels are honest placeholders: no rows, no numbers pretending to be results.
  await expect(workspace.locator('table, [role="row"], [role="grid"]')).toHaveCount(0);

  await page.getByTestId('workspace-tab-api-inspector').click();
  await expect(page.getByTestId('workspace-tab-api-inspector')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect
    .poll(async () => (await serverLayout(studio.url))?.activePanelId)
    .toBe('api-inspector');

  await page.getByTestId('workspace-fullscreen').click();
  await expect(workspace).toHaveAttribute('data-fullscreen', 'true');
  const box = (await workspace.boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(page.viewportSize()!.width);
  await expect(page.getByTestId('workspace-collapse')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(workspace).toHaveAttribute('data-fullscreen', 'false');
  await expect(page.getByTestId('workspace-resize-handle')).toBeVisible();
});

/** A contract-valid layout with real registry kinds, stored through the public API. */
function seededLayout(overrides: Partial<WorkspaceLayout> = {}): WorkspaceLayout {
  return WorkspaceLayout.parse({
    version: 1,
    mode: 'split',
    chatSize: 50,
    workspaceCollapsed: false,
    fullscreenPanelId: null,
    activePanelId: 'api-inspector',
    panels: [
      { id: 'test-plan', kind: 'test_plan' },
      { id: 'api-inspector', kind: 'api_inspector', target: {} },
      { id: 'evidence-viewer', kind: 'evidence_viewer' },
    ],
    ...overrides,
  });
}

test('11c double-click on the resize handle resets the split to the default size', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await page.getByTestId('workspace-toggle').click();
  const handle = page.getByTestId('workspace-resize-handle');
  await expect(handle).toBeVisible();

  // The divider is a 1px rule with a 12px hit area: grabbing 5px beside the rule still resizes.
  const rule = (await handle.boundingBox())!;
  expect(rule.width).toBeLessThanOrEqual(2);
  const before = await widths(page);
  const y = rule.y + rule.height / 2;
  await page.mouse.move(rule.x + 5, y);
  await page.mouse.down();
  await page.mouse.move(rule.x + 80, y, { steps: 5 });
  await page.mouse.move(rule.x + 165, y, { steps: 5 });
  await page.mouse.up();
  const moved = await widths(page);
  expect(moved.chat - before.chat).toBeGreaterThan(140);
  await expect
    .poll(async () => (await serverLayout(studio.url))?.chatSize)
    .toBeCloseTo(moved.chatPercent, 0);

  await handle.dblclick();
  await expect.poll(async () => (await widths(page)).chatPercent).toBeCloseTo(42, 0);
  await expect.poll(async () => (await serverLayout(studio.url))?.chatSize).toBe(42);
  await expect(page.getByTestId('workspace')).toBeVisible();

  // Still the default after a reload, and the handle keeps working afterwards.
  await page.reload();
  await expect.poll(async () => (await widths(page)).chatPercent).toBeCloseTo(42, 0);
  const again = (await handle.boundingBox())!;
  await dragHandleTo(page, again.x + 100);
  expect((await widths(page)).chatPercent).toBeGreaterThan(45);
});

test('12c tabs close from the keyboard and every persisted layout stays contract-valid', async ({
  page,
  studio,
}) => {
  expect(await putJson(studio.url + LAYOUT_URL, { value: seededLayout() })).toBe(200);
  // What the server stores is validated with the contract schema on every read below
  // (`serverLayout` parses with `WorkspaceLayout`, which rejects dangling ids).
  const raw = async () =>
    (await getJson<{ values: { layout?: unknown } }>(`${studio.url}/api/preferences/workspace`))
      .body.values.layout;

  await gotoConnected(page, '/');
  const workspace = page.getByTestId('workspace');
  await expect(workspace).toHaveAttribute('data-panel-count', '3');
  const tab = (id: string) => page.getByTestId(`workspace-tab-${id}`);
  await expect(tab('api-inspector')).toHaveAttribute('aria-selected', 'true');

  // Every tab has its own close button with a name that says which panel it closes.
  await expect(page.getByTestId('workspace-tab-close-test-plan')).toHaveAccessibleName(
    'Test planı panelini kapat',
  );
  await expect(page.locator('[data-testid^="workspace-tab-close-"]')).toHaveCount(3);
  // The tab list itself contains only tabs.
  await expect(page.getByRole('tablist').getByRole('button')).toHaveCount(0);

  // Delete on the focused ACTIVE tab closes it; the neighbour becomes active and focused.
  await tab('api-inspector').focus();
  await page.keyboard.press('Delete');
  await expect(workspace).toHaveAttribute('data-panel-count', '2');
  await expect(tab('api-inspector')).toHaveCount(0);
  await expect(tab('evidence-viewer')).toHaveAttribute('aria-selected', 'true');
  await expect(tab('evidence-viewer')).toBeFocused();
  await expect(page.locator('[role="tabpanel"]:not([inert])')).toBeVisible();
  await expect
    .poll(async () => (await serverLayout(studio.url))?.panels.map((panel) => panel.id))
    .toEqual(['test-plan', 'evidence-viewer']);
  const afterDelete = WorkspaceLayout.parse(await raw());
  expect(afterDelete.activePanelId).toBe('evidence-viewer');
  expect(afterDelete.fullscreenPanelId).toBeNull();
  expect(afterDelete.mode).toBe('split');

  // Arrow keys move between tabs; the close button is the next Tab stop and Enter activates it.
  await page.keyboard.press('ArrowLeft');
  await expect(tab('test-plan')).toBeFocused();
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
    if (focused?.startsWith('workspace-tab-close-')) break;
  }
  const closeButton = page.locator('[data-testid^="workspace-tab-close-"]:focus');
  await expect(closeButton).toHaveCount(1);
  await expect(closeButton).toHaveCSS('opacity', '1'); // visible when focused, not hover-only
  const closing = (await closeButton.getAttribute('data-tab-close'))!;
  const remaining = closing === 'test-plan' ? 'evidence-viewer' : 'test-plan';
  await page.keyboard.press('Enter');
  await expect(workspace).toHaveAttribute('data-panel-count', '1');
  await expect(tab(remaining)).toHaveAttribute('aria-selected', 'true');
  await expect(tab(remaining)).toBeFocused();
  await expect
    .poll(async () => (await serverLayout(studio.url))?.panels.map((panel) => panel.id))
    .toEqual([remaining]);
  expect(WorkspaceLayout.parse(await raw()).activePanelId).toBe(remaining);

  // Closing the last panel leaves an empty, still valid layout and the honest empty state.
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('workspace-empty')).toBeVisible();
  await expect(workspace).toHaveAttribute('data-panel-count', '0');
  await expect.poll(async () => (await serverLayout(studio.url))?.panels.length).toBe(0);
  const empty = WorkspaceLayout.parse(await raw());
  expect(empty.activePanelId).toBeNull();
  expect(empty.fullscreenPanelId).toBeNull();

  // The persisted state survives a reload.
  await page.reload();
  await expect(page.getByTestId('workspace-empty')).toBeVisible();
});

test('12d closing the active panel while it is fullscreen leaves a valid layout', async ({
  page,
  studio,
}) => {
  expect(await putJson(studio.url + LAYOUT_URL, { value: seededLayout() })).toBe(200);
  await gotoConnected(page, '/');
  const workspace = page.getByTestId('workspace');
  await page.getByTestId('workspace-fullscreen').click();
  await expect(workspace).toHaveAttribute('data-fullscreen', 'true');
  await expect
    .poll(async () => (await serverLayout(studio.url))?.fullscreenPanelId)
    .toBe('api-inspector');
  await page.getByTestId('workspace-tab-close-api-inspector').click();
  await expect(workspace).toHaveAttribute('data-panel-count', '2');
  await expect(workspace).toHaveAttribute('data-fullscreen', 'false');
  await expect
    .poll(async () => (await serverLayout(studio.url))?.panels.length) // parse = contract-valid
    .toBe(2);
  const stored = (await serverLayout(studio.url))!;
  expect(stored.fullscreenPanelId).toBeNull();
  expect(stored.panels.map((panel) => panel.id)).toContain(stored.activePanelId);
});

test('12e the server rejects layouts the contract forbids (duplicate ids, dangling ids, unknown target fields) and never stores a legacy props bag', async ({
  studio,
}) => {
  const base = seededLayout();
  const put = (value: unknown) => putJson(studio.url + LAYOUT_URL, { value });
  const panel = (extra: object) => ({
    ...base,
    activePanelId: 'p',
    panels: [{ id: 'p', kind: 'test_plan', ...extra }],
  });
  expect(await put({ ...base, panels: [...base.panels, base.panels[0]] })).toBe(400);
  expect(await put({ ...base, activePanelId: 'yok' })).toBe(400);
  expect(await put({ ...base, fullscreenPanelId: 'yok' })).toBe(400);
  expect(await put(panel({ target: { url: 'http://x' } }))).toBe(400);
  expect(await put(panel({ target: { html: '<b>x</b>' } }))).toBe(400);
  expect(await put(panel({ kind: 'custom_html' }))).toBe(400);
  expect(await serverLayout(studio.url)).toBeUndefined();

  // A panel of the old shape (free-form `props`) is accepted, but the bag is dropped: what is
  // stored carries ids only.
  expect(await put(panel({ props: { html: '<b>x</b>' } }))).toBe(200);
  const stored = (
    await getJson<{ values: { layout: { panels: unknown[] } } }>(
      `${studio.url}/api/preferences/workspace`,
    )
  ).body.values.layout;
  expect(stored.panels).toEqual([{ id: 'p', kind: 'test_plan', pinned: false, target: {} }]);
  expect(JSON.stringify(stored)).not.toContain('props');
  expect(await put(base)).toBe(200);
});

test.describe('workspace scoping', () => {
  for (const route of ['/settings', '/connections', '/agents'] as const) {
    test(`workspace belongs to Skill Mode: ${route} has no toggle, no pane and no shortcut`, async ({
      page,
      studio,
    }) => {
      // Even with an OPEN workspace with panels stored for Skill Mode.
      const stored = seededLayout();
      expect(await putJson(studio.url + LAYOUT_URL, { value: stored })).toBe(200);
      await gotoConnected(page, route);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

      const absent = [
        'workspace-toggle',
        'workspace-pane',
        'workspace',
        'workspace-rail',
        'workspace-layer',
        'workspace-resize-handle',
      ];
      for (const id of absent) await expect(page.getByTestId(id), id).toHaveCount(0);
      // The page uses the full width next to the sidebar.
      const sidebar = (await page.getByTestId('sidebar').boundingBox())!;
      const scroller = (await page.getByTestId('page-scroll').boundingBox())!;
      expect(scroller.width).toBeGreaterThan(page.viewportSize()!.width - sidebar.width - 4);

      // Ctrl/⌘+J does nothing here.
      await page.keyboard.press('Control+j');
      await page.keyboard.press('Meta+j');
      await page.waitForTimeout(600);
      for (const id of absent) await expect(page.getByTestId(id), id).toHaveCount(0);
      expect(await serverLayout(studio.url)).toEqual(stored);

      // Back on Skill Mode the stored workspace is there again, untouched.
      await page.getByTestId('nav-skill-mode').click();
      await expect(page.getByTestId('workspace-toggle')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId('workspace')).toHaveAttribute('data-panel-count', '3');
      await expect(page.getByTestId('workspace-pane')).toBeVisible();
      // And leaving again removes it (client-side navigation, not only on load).
      await page.getByTestId(`nav-${route.slice(1)}`).click();
      for (const id of absent) await expect(page.getByTestId(id), id).toHaveCount(0);
      expect(await serverLayout(studio.url)).toEqual(stored);
    });
  }
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1000, height: 768 },
]) {
  test.describe(`narrow ${viewport.width}px`, () => {
    test.use({ viewport });

    test(`below 1024px (${viewport.width}): the layer never opens from synced state and its toggle state is not persisted`, async ({
      page,
      studio,
    }) => {
      // A layout saved on a wide screen: workspace open with panels.
      const stored = seededLayout();
      expect(await putJson(studio.url + LAYOUT_URL, { value: stored })).toBe(200);

      await gotoConnected(page, '/');
      const toggle = page.getByTestId('workspace-toggle');
      const layer = page.getByTestId('workspace-layer');
      await expect(page.getByTestId('composer-input')).toBeVisible();
      await page.waitForTimeout(500); // give a wrong implementation time to open it
      await expect(layer).toHaveCount(0);
      await expect(page.getByTestId('workspace')).toHaveCount(0);
      await expect(page.getByTestId('workspace-rail')).toHaveCount(0);
      await expect(toggle).toHaveAttribute('aria-pressed', 'false');

      // The toggle opens the layer for this visit; it shows the stored panels, full width.
      await toggle.click();
      await expect(layer).toBeVisible();
      await expect(page.getByTestId('workspace')).toHaveAttribute('data-panel-count', '3');
      const box = (await layer.boundingBox())!;
      const main = (await page.locator('main#main').boundingBox())!;
      expect(box.width).toBe(main.width);
      await expect(page.getByTestId('workspace-resize-handle')).toHaveCount(0);

      // Opening/closing here is not a preference: the server value does not change ...
      await page.waitForTimeout(700);
      expect(await serverLayout(studio.url)).toEqual(stored);
      // ... and a reload starts closed again.
      await page.reload();
      await expect(page.getByTestId('connection-status')).toHaveAttribute(
        'data-state',
        'connected',
      );
      await page.waitForTimeout(300);
      await expect(layer).toHaveCount(0);
      await expect(toggle).toHaveAttribute('aria-pressed', 'false');

      // Closing on a narrow screen must not close the workspace of the wide layout either.
      await toggle.click();
      await expect(layer).toBeVisible();
      await page.keyboard.press('Control+j');
      await expect(layer).toHaveCount(0);
      await page.waitForTimeout(700);
      expect(await serverLayout(studio.url)).toEqual(stored);

      // Leaving the page ends the layer; coming back does not reopen it.
      await toggle.click();
      await expect(layer).toBeVisible();
      await page.goto('/settings');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ayarlar');
      await expect(layer).toHaveCount(0);
      await page.goBack();
      await expect(page.getByTestId('composer-input')).toBeVisible();
      await expect(layer).toHaveCount(0);

      // Widening the window shows the stored split instead.
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(page.getByTestId('workspace-pane')).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-pressed', 'true');
      await expect(layer).toHaveCount(0);
    });
  });
}
