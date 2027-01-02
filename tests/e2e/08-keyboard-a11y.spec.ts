import type { Page } from '@playwright/test';
import { blocking, scan } from './helpers/axe.ts';
import { expect, gotoConnected, putJson, test } from './helpers/fixtures.ts';

/** The focused element: its test id (or tag:text), and whether a focus indicator is drawn. */
function focusInfo(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const ring = (node: Element | null) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 1;
    };
    const rect = el.getBoundingClientRect();
    return {
      id:
        el === document.body
          ? 'body'
          : (el.getAttribute('data-testid') ??
            `${el.tagName.toLowerCase()}:${(el.textContent ?? '').trim()}`),
      // Text fields draw the ring on their `.field` wrapper (styles/index.css).
      ring: ring(el) || ring(el.closest('.field')),
      inViewport:
        rect.width > 0 &&
        rect.left >= 0 &&
        rect.top >= 0 &&
        rect.right <= window.innerWidth &&
        rect.bottom <= window.innerHeight,
      inDialog: el.closest('[role="dialog"]') !== null,
      // Topmost element at the centre of the focused one: is it (inside) the focused element?
      obscured: (() => {
        const top = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return !(top && (el.contains(top) || top.contains(el)));
      })(),
    };
  });
}

const SKIP_LINK = 'a:İçeriğe geç';

/**
 * "role:name" of every node Chromium exposes to assistive technology (ignored nodes left out).
 * Used where Playwright's role selectors do not account for `inert`.
 */
async function exposedRoles(page: Page): Promise<string[]> {
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = (await session.send('Accessibility.getFullAXTree')) as {
      nodes: { ignored: boolean; role?: { value: string }; name?: { value: string } }[];
    };
    return nodes
      .filter((node) => !node.ignored)
      .map((node) => `${node.role?.value ?? ''}:${node.name?.value ?? ''}`);
  } finally {
    await session.detach();
  }
}

/** Shift+Tab from wherever focus is until the skip link (the first stop of the page) has it. */
async function shiftTabToSkipLink(page: Page) {
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Shift+Tab');
    if ((await focusInfo(page)).id === SKIP_LINK) return;
  }
  throw new Error('Shift+Tab never reached the skip link');
}

test('keyboard-only: the composer has focus on load; Tab order is skip link → top bar → sidebar → composer → quick actions, always visibly focused', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  // Defined starting point: with a fine pointer the composer is focused on load, so a keyboard
  // user can type at once.
  await expect(page.getByTestId('composer-input')).toBeFocused();
  // The agent and model selectors are locked until the server's lists have been read (FAZ 3
  // added the agent list); a locked control is not a Tab stop. The order is that of the
  // loaded page.
  await expect(page.getByTestId('agent-picker')).toBeEnabled();
  await expect(page.getByTestId('model-picker')).toBeEnabled();

  // One full Tab cycle from the composer back to the composer. Leaving the last control wraps
  // through the document start, so the cycle contains every stop exactly once.
  const cycle: string[] = [];
  for (let i = 0; i < 45; i += 1) {
    await page.keyboard.press('Tab');
    const info = await focusInfo(page);
    if (info.id === 'body') continue; // the wrap between last and first stop
    if (info.id === 'composer-input') break;
    expect(cycle, `Tab visits ${info.id} once`).not.toContain(info.id);
    cycle.push(info.id);
    expect(info.ring, `visible focus indicator on ${info.id}`).toBe(true);
    expect(info.inViewport, `${info.id} is inside the viewport when focused`).toBe(true);
    expect(info.obscured, `${info.id} is not covered when focused`).toBe(false);
  }
  await expect(page.getByTestId('composer-input')).toBeFocused();
  const composerRing = await focusInfo(page);
  expect(composerRing.ring, 'composer shows a focus ring for keyboard users').toBe(true);

  // Rotate so the order starts at the document start (the skip link).
  const start = cycle.indexOf(SKIP_LINK);
  expect(start, 'the skip link is a Tab stop').toBeGreaterThanOrEqual(0);
  const order = [...cycle.slice(start), 'composer-input', ...cycle.slice(0, start)];

  const expectedSubsequence = [
    SKIP_LINK,
    // K-451: no top bar. The sidebar's head (logo, collapse), the navigation, the sidebar's
    // foot (connection), then the page: the workspace button beside the heading, the composer.
    'home-link',
    'sidebar-toggle',
    // The start page's entry is "Yeni sohbet" (K-468: it and "Skill Mode" are one entry);
    // then the table of all conversations (K-450: the archive is a chip there; the last
    // conversations come between these two).
    'new-chat',
    'nav-chats',
    'nav-agents',
    'nav-skills',
    'nav-runs',
    'nav-reports',
    'nav-environments',
    'nav-knowledge',
    'nav-connections',
    'nav-settings',
    'connection-status',
    'workspace-toggle',
    'composer-input',
    'composer-more',
    // Who answers, then with which model (FAZ 3 added the agent selector).
    'agent-picker',
    'model-picker',
    'composer-send',
    // K-452: the composer card's own row, the three described starts, the five earlier ones,
    // then the connection pills that lead somewhere.
    'composer-add-jira',
    'quick-action-jira',
    'quick-action-scenario',
    'quick-action-knowledge',
    'quick-action-app',
    'quick-action-api',
    'quick-action-skill',
    'quick-action-agent',
    'quick-action-run-skill',
    'connection-pill-link-jira',
    'connection-pill-link-bitrise',
  ];
  expect(order.filter((id) => expectedSubsequence.includes(id))).toEqual(expectedSubsequence);
  // Nothing comes before the skip link, and the connection pills are the end of the page.
  expect(order[0]).toBe(SKIP_LINK);
  expect(order.at(-1)).toBe('connection-pill-link-bitrise');
});

test('keyboard-only: skip link moves focus to main; a full task is possible without a mouse', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/');
  await expect(page.getByTestId('composer-input')).toBeFocused();
  // Back to the first stop of the page with the keyboard alone.
  await shiftTabToSkipLink(page);
  const skip = page.getByRole('link', { name: 'İçeriğe geç' });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await expect(skip).toHaveAttribute('href', '#main');
  await page.keyboard.press('Enter');
  await expect(page.locator('main#main')).toBeFocused();
  // The landmark holds the page: its scroller and the composer are inside it.
  await expect(page.locator('main#main').getByTestId('page-scroll')).toBeVisible();
  // The next Tabs stay in the page, not back in the navigation: the workspace button beside
  // the heading (K-451: it moved here from the top bar), then the composer.
  await page.keyboard.press('Tab');
  await expect(page.locator('main#main').getByTestId('workspace-toggle')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('composer-input')).toBeFocused();
  await page.keyboard.type('yalnız klavye');

  // Tab does not get trapped in the textarea; a quick action is reachable and activatable.
  // (K-452: the card's own row and the three described starts come before it.)
  for (let i = 0; i < 16; i += 1) {
    await page.keyboard.press('Tab');
    if ((await focusInfo(page)).id === 'quick-action-api') break;
  }
  await expect(page.getByTestId('quick-action-api')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('composer-input')).toBeFocused();
  await expect(page.getByTestId('composer-input')).toHaveValue(
    /^yalnız klavye\n\n<API adresi> adresindeki API'yi test et\./,
  );
  // The placeholder is selected: typing fills it in, Enter sends, the reply arrives. The whole
  // task without a mouse, and the composer keeps the focus for the next message.
  await page.keyboard.type('https://ornek.test/api');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/c\/[^/]+$/);
  const reply = page.locator('[data-testid="message"][data-role="assistant"]');
  await expect(reply).toHaveAttribute('data-status', 'completed');
  await expect(reply).toContainText('yanıt: yalnız klavye');
  await expect(reply).toContainText('https://ornek.test/api adresindeki API');
  await expect(page.getByTestId('composer-input')).toBeFocused();
  await expect(page.getByTestId('composer-input')).toHaveValue('');
  // The reply's actions are reachable by Tab as well (they are not hover-only).
  for (let i = 0; i < 30; i += 1) {
    await page.keyboard.press('Shift+Tab');
    if ((await focusInfo(page)).id === 'message-copy') break;
  }
  const copyFocus = await focusInfo(page);
  expect(copyFocus.id).toBe('message-copy');
  expect(copyFocus.ring, 'visible focus on the copy control').toBe(true);
  await expect(reply.getByTestId('message-actions')).toHaveCSS('opacity', '1');

  // Navigate with the keyboard.
  await page.getByTestId('nav-connections').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(studio.url + '/connections');

  // On a page without a composer nothing is focused on load, so the first Tab IS the skip link.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bağlantılar');
  await page.keyboard.press('Tab');
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('main#main')).toBeFocused();
});

test('keyboard-only: typing with nothing focused goes to the composer', async ({ page }) => {
  await gotoConnected(page, '/');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator('body')).toBeFocused();
  await page.keyboard.type('doğrudan yaz');
  await expect(page.getByTestId('composer-input')).toBeFocused();
  await expect(page.getByTestId('composer-input')).toHaveValue('doğrudan yaz');
});

test.describe('mobile 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('mobile menu button opens the drawer, focus is trapped, Esc restores focus, links navigate', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/');
    const button = page.getByTestId('mobile-menu-button');
    await expect(page.getByTestId('sidebar')).toHaveCount(0);

    // Open with the keyboard so focus-visible applies throughout.
    await button.focus();
    await page.keyboard.press('Enter');
    const drawer = page.getByRole('dialog', { name: 'Gezinme menüsü' });
    await expect(drawer).toBeVisible();
    const sidebar = drawer.getByTestId('sidebar');
    await expect(sidebar).toBeVisible();
    await expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    await expect(drawer.locator('[data-testid^="nav-"]')).toHaveCount(9);
    const box = (await drawer.boundingBox())!;
    await expect.poll(async () => (await drawer.boundingBox())!.x).toBe(0);
    expect(box.width).toBeLessThanOrEqual(390 - 48);
    expect((await focusInfo(page)).inDialog).toBe(true);

    // Focus trap: two full cycles forward and one backward never leave the dialog.
    const seen = new Set<string>();
    for (let i = 0; i < 22; i += 1) {
      await page.keyboard.press('Tab');
      const info = await focusInfo(page);
      expect(info.inDialog, `Tab #${i + 1} stays in the drawer (focused: ${info.id})`).toBe(true);
      expect(info.ring, `visible focus on ${info.id}`).toBe(true);
      seen.add(info.id);
    }
    for (let i = 0; i < 11; i += 1) {
      await page.keyboard.press('Shift+Tab');
      expect((await focusInfo(page)).inDialog, `Shift+Tab #${i + 1} stays in the drawer`).toBe(
        true,
      );
    }
    // 9 destinations ("Tüm sohbetler" among them, K-450) + "Yeni sohbet", which is the start
    // page's entry + close
    expect([...seen].sort()).toEqual(
      [
        'button:', // the drawer's close button (icon only)
        'nav-agents',
        'nav-chats',
        'nav-connections',
        'nav-environments',
        'nav-knowledge',
        'nav-reports',
        'nav-runs',
        'nav-settings',
        'nav-skills',
        'new-chat',
      ].sort(),
    );
    // The page behind is not reachable by pointer either.
    await expect(page.getByTestId('composer-input')).not.toBeFocused();

    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(button).toBeFocused();

    // Pointer: open, pick a destination, drawer closes and the route changes.
    await button.click();
    await expect(drawer).toBeVisible();
    await drawer.getByTestId('nav-connections').click();
    await expect(page).toHaveURL(studio.url + '/connections');
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bağlantılar');

    // Close button works; current page is marked inside the drawer.
    await button.click();
    await expect(drawer.getByTestId('nav-connections')).toHaveAttribute('aria-current', 'page');
    await drawer.getByRole('button', { name: 'Kapat' }).click();
    await expect(drawer).toHaveCount(0);
  });

  test('narrow workspace layer: covered page is inert, focus moves into the layer, Esc closes and returns focus to the toggle', async ({
    page,
  }) => {
    await gotoConnected(page, '/');
    const toggle = page.getByTestId('workspace-toggle');
    const layer = page.getByTestId('workspace-layer');
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(layer).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    // Focus moved into the layer (at once, before its lazily loaded content is there).
    await expect
      .poll(() =>
        page.evaluate(
          () => document.activeElement?.closest('[data-testid="workspace-layer"]') !== null,
        ),
      )
      .toBe(true);
    // The covered page is inert: out of reach for focus, pointer and assistive tech.
    const covered = await page.evaluate(() => {
      const inInert = (testId: string) =>
        Boolean(document.querySelector(`[data-testid="${testId}"]`)?.closest('[inert]'));
      return {
        composer: inInert('composer-input'),
        quickAction: inInert('quick-action-jira'),
        pageScroll: inInert('page-scroll'),
        layer: inInert('workspace-layer'),
        toggle: inInert('workspace-toggle'),
      };
    });
    expect(covered).toEqual({
      composer: true,
      quickAction: true,
      pageScroll: true,
      layer: false,
      toggle: false,
    });
    // Chromium's accessibility tree agrees: the covered heading and text field are gone.
    expect(await exposedRoles(page)).not.toContain('heading:Bugün neyi test etmek istiyorsun?');
    expect((await exposedRoles(page)).filter((role) => role.startsWith('textbox:'))).toEqual([]);

    // Esc closes the layer and focus returns to the control that opened it.
    await page.keyboard.press('Escape');
    await expect(layer).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(
      await page.evaluate(() =>
        Boolean(document.querySelector('[data-testid="composer-input"]')?.closest('[inert]')),
      ),
    ).toBe(false);
    expect(await exposedRoles(page)).toContain('heading:Bugün neyi test etmek istiyorsun?');
    expect((await exposedRoles(page)).filter((role) => role.startsWith('textbox:'))).toHaveLength(
      1,
    );

    // Open again; the layer has its controls from the first frame (see KBD-2 below).
    await page.keyboard.press('Enter');
    await expect(layer).toBeVisible();
    await expect(page.getByTestId('workspace-collapse')).toBeVisible();

    // Two full Tab rounds: focus never lands on something the layer covers.
    const visited = new Set<string>();
    for (let i = 0; i < 16; i += 1) {
      await page.keyboard.press('Tab');
      let info = await focusInfo(page);
      if (info.id === 'body') continue;
      // The view selector (FAZ 5) is right under the header: the toggle's focus tooltip fades
      // out over it for a moment after focus has left the toggle.
      if (info.id.startsWith('view-')) {
        await expect.poll(async () => (await focusInfo(page)).obscured).toBe(false);
        info = await focusInfo(page);
      }
      visited.add(info.id);
      expect(info.obscured, `focused element ${info.id} is covered by the workspace layer`).toBe(
        false,
      );
      expect(
        await page.evaluate(() => Boolean(document.activeElement?.closest('[inert]'))),
        `${info.id} is inside the inert page`,
      ).toBe(false);
    }
    expect([...visited]).toContain('workspace-collapse');
    expect(
      [...visited].filter((id) =>
        /^(composer|quick-action|model-picker|message|provider-notice)/.test(id),
      ),
    ).toEqual([]);
    // Typing does not reach the covered composer either.
    await page.keyboard.type('x');
    await expect(page.getByTestId('composer-input')).toHaveValue('');

    // The layer's own close button closes it too, and focus goes back to the toggle. The view
    // selector (FAZ 5) is a stop between the toggle and the layer; from it Tab goes on into
    // the layer, to its close button (no tooltip of the toggle lies over it then).
    expect([...visited]).toContain('view-panel');
    await page.getByTestId('view-panel').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('workspace-collapse')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(layer).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(page.getByTestId('composer-input')).toHaveValue('');
  });

  // KBD-1 (fixed): with keyboard focus on a control that shows a tooltip, one Esc closes the
  // layer; the tooltip going away at the same time is fine. Covers the layer's own close button,
  // whose tooltip advertises "Esc".
  test('KBD-1 narrow workspace layer: Esc closes on the first press while its close button has focus', async ({
    page,
  }) => {
    await gotoConnected(page, '/');
    await page.getByTestId('workspace-toggle').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('workspace-collapse')).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('workspace-collapse')).toBeFocused();
    await page.waitForTimeout(800); // tooltip shown
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('workspace-layer')).toHaveCount(0, { timeout: 1500 });
    await expect(page.getByTestId('workspace-toggle')).toBeFocused();
  });

  // KBD-2 (fixed): the workspace ships with the shell, so the layer has its header and close
  // control in the frame it covers the page; there is no empty window to Tab out of.
  test('KBD-2 narrow workspace layer: has its close control as soon as it covers the page', async ({
    page,
  }) => {
    await gotoConnected(page, '/');
    await page.getByTestId('workspace-toggle').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('workspace-layer')).toBeVisible();
    await expect(page.getByTestId('workspace-collapse')).toBeVisible({ timeout: 250 });
  });
});

test('a11y: logo home link has its visible text in its accessible name (WCAG 2.5.3)', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  const home = page.getByTestId('home-link');
  await expect(home).toHaveAccessibleName(/^JARQA\s*Studio/);
  await expect(home).toHaveAttribute('href', '/');
  const summary = await scan(page, 'logo-link');
  expect(summary.filter((violation) => violation.id === 'label-content-name-mismatch')).toEqual([]);
  // Collapsed sidebar hides the wordmark; the link keeps its name.
  await page.getByTestId('sidebar-toggle').click();
  await expect(page.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true');
  await expect(home).toHaveAccessibleName(/^JARQA\s*Studio/);
});

for (const route of ['/', '/connections', '/settings'] as const) {
  test(`a11y (axe) ${route}: no serious or critical violations`, async ({ page }) => {
    await gotoConnected(page, route);
    if (route === '/connections')
      await expect(page.getByTestId('server-panel').locator('dd').first()).not.toBeEmpty();
    const summary = await scan(page, route === '/' ? 'skill-mode' : route.slice(1));
    expect(blocking(summary)).toEqual([]);
  });
}

test('a11y (axe) / with content: draft, refused-send notice and open workspace', async ({
  page,
}) => {
  await gotoConnected(page, '/');
  await page.getByTestId('quick-action-jira').click();
  await page.keyboard.press('Enter');
  // The send is refused because the template's placeholder is still there, and says so. (The
  // notice for an unusable provider is scanned in 13-connections.spec.ts.)
  await expect(page.getByTestId('composer-notice')).toHaveAttribute('data-kind', 'placeholder');
  await expect(page.getByTestId('message')).toHaveCount(0);
  await page.getByTestId('workspace-toggle').click();
  await expect(page.getByTestId('workspace')).toBeVisible();
  expect(blocking(await scan(page, 'skill-mode-workspace'))).toEqual([]);
});

// The placeholder pages scanned here were delivered one by one; the last one, /reports, became
// the reports index in FAZ 7.1 (B71-01). Here every list is the empty one of a fresh install;
// the filled ones are scanned in 14-skills, 15-agents, 19-runs and 37-faz71-ux.
test('a11y (axe) the empty /reports, /runs and /environments, and the 404 page', async ({
  page,
}) => {
  await gotoConnected(page, '/reports');
  await expect(page.getByTestId('reports-empty')).toBeVisible();
  expect(blocking(await scan(page, 'reports'))).toEqual([]);
  await gotoConnected(page, '/runs');
  await expect(page.getByText('Henüz koşu yok')).toBeVisible();
  expect(blocking(await scan(page, 'runs-empty'))).toEqual([]);
  await gotoConnected(page, '/environments');
  await expect(page.getByText('Henüz ortam yok')).toBeVisible();
  expect(blocking(await scan(page, 'environments-empty'))).toEqual([]);
  await gotoConnected(page, '/boyle-bir-sayfa-yok');
  await expect(page.getByTestId('not-found')).toBeVisible();
  expect(blocking(await scan(page, 'not-found'))).toEqual([]);
});

const PANELS_LAYOUT = {
  version: 1,
  mode: 'split',
  chatSize: 42,
  workspaceCollapsed: false,
  fullscreenPanelId: null,
  activePanelId: 'test-plan',
  panels: [
    { id: 'test-plan', kind: 'test_plan' },
    { id: 'api-inspector', kind: 'api_inspector' },
    { id: 'evidence-viewer', kind: 'evidence_viewer' },
  ],
};

/**
 * A11Y-2 (fixed): the per-tab close buttons (`workspace-tab-close-*`) are 24x24px targets, so
 * the scan has no exclusion and axe `target-size` (WCAG 2.2 AA 2.5.8) is asserted outright.
 */
test('a11y (axe) / with workspace panels: tab strip with close buttons', async ({
  page,
  studio,
}) => {
  expect(
    await putJson(`${studio.url}/api/preferences/workspace/layout`, { value: PANELS_LAYOUT }),
  ).toBe(200);
  await gotoConnected(page, '/');
  await expect(page.getByTestId('workspace')).toHaveAttribute('data-panel-count', '3');
  const summary = await scan(page, 'skill-mode-workspace-panels');
  expect(blocking(summary)).toEqual([]);
  expect(summary.filter((violation) => violation.id === 'target-size')).toEqual([]);
  for (const id of PANELS_LAYOUT.panels.map((panel) => panel.id)) {
    const box = (await page.getByTestId(`workspace-tab-close-${id}`).boundingBox())!;
    expect(Math.min(box.width, box.height), `${id} close target`).toBeGreaterThanOrEqual(24);
  }
});

test('a11y (axe) collapsed sidebar and settings dialog', async ({ page }) => {
  await gotoConnected(page, '/');
  await page.getByTestId('composer-input').fill('silinecek taslak');
  await expect(page.getByTestId('draft-status')).toHaveAttribute('data-state', 'synced');
  await page.getByTestId('sidebar-toggle').click();
  await page.getByTestId('nav-settings').click();
  expect(blocking(await scan(page, 'settings-collapsed-sidebar'))).toEqual([]);
  await page.getByTestId('setting-clear-draft').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.waitForTimeout(300); // open transition (opacity) must finish before contrast checks
  expect(blocking(await scan(page, 'settings-dialog'))).toEqual([]);
});

test.describe('a11y mobile 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test('a11y (axe) mobile / and open drawer', async ({ page }) => {
    await gotoConnected(page, '/');
    expect(blocking(await scan(page, 'mobile-skill-mode'))).toEqual([]);
    await page.getByTestId('mobile-menu-button').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.waitForTimeout(400);
    expect(blocking(await scan(page, 'mobile-drawer'))).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByTestId('workspace-toggle').click();
    await expect(page.getByTestId('workspace-layer')).toBeVisible();
    expect(blocking(await scan(page, 'mobile-workspace-layer'))).toEqual([]);
  });
});
