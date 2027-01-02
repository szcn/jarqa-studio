import type { Page } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import {
  AppBuildsOverview,
  ConversationJiraContext,
  JiraConnectionListResponse,
  TestRunListResponse,
} from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import { conversationId, exchange, expectReply, send, userMessages } from './helpers/chat.ts';
import { workspace } from './helpers/faz3.ts';
import {
  createEnvironment,
  isTerminal,
  marker,
  startTarget,
  stopTarget,
  TARGET_PASSWORD,
  waitForRun,
  waitForRunState,
} from './helpers/faz4.ts';
import { pickAgent, selectedTab, startInChat } from './helpers/faz5.ts';
import { addConnection, linkedRun } from './helpers/faz7.ts';
import { expect, getJson, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';

/**
 * K-451 / K-452: the shell without a top bar, the conversation's heading and docked question,
 * and the new-chat screen. Real server, scripted model; what the page says about Jira, Bitrise,
 * the environment and the Jira key is compared with what the server answers for the same
 * question. Every name and address is made up.
 */
const ROUTES = [
  { path: '/', heading: 'Bugün neyi test etmek istiyorsun?' },
  { path: '/chats', heading: 'Sohbetler' },
  { path: '/agents', heading: 'Ajanlar' },
  { path: '/skills', heading: "Skill'ler" },
  { path: '/runs', heading: 'Koşular' },
  { path: '/reports', heading: 'Raporlar' },
  { path: '/environments', heading: 'Ortamlar' },
  { path: '/knowledge', heading: 'Bilgi kaynakları' },
  { path: '/connections', heading: 'Bağlantılar' },
  { path: '/settings', heading: 'Ayarlar' },
  { path: '/boyle-bir-sayfa-yok', heading: 'Sayfa bulunamadı' },
] as const;

const DESKTOP = { width: 1440, height: 900 } as const;
const PHONE = { width: 390, height: 844 } as const;

/** Headings of level 1 that are drawn (not `sr-only`: a clipped 1 px box does not count). */
const drawnH1 = (page: Page) =>
  page.locator('h1').evaluateAll((nodes) =>
    nodes
      .filter((node) => {
        const box = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return (
          box.width > 2 &&
          box.height > 2 &&
          style.visibility !== 'hidden' &&
          style.clipPath === 'none'
        );
      })
      .map((node) => (node.textContent ?? '').trim()),
  );

/** `a` comes before `b` in the document (so also in the Tab order: no positive tabindex). */
const before = (page: Page, a: string, b: string) =>
  page.evaluate(
    ([first, second]) => {
      const one = document.querySelector(`[data-testid="${first}"]`);
      const two = document.querySelector(`[data-testid="${second}"]`);
      if (!one || !two) return null;
      return (one.compareDocumentPosition(two) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    },
    [a, b] as const,
  );

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

test.describe('desktop 1440', () => {
  test.use({ viewport: DESKTOP });

  test('K-451 no top bar: logo and collapse in the sidebar head, connection at its foot, ⌘B and ⌘J work, also collapsed', async ({
    page,
    issues,
  }) => {
    await gotoConnected(page, '/');
    // No top bar: no banner landmark, none of its former places.
    await expect(page.getByRole('banner')).toHaveCount(0);
    await expect(page.getByTestId('mobile-strip')).toHaveCount(0);
    await expect(page.getByTestId('topbar-title')).toHaveCount(0);
    await expect(page.getByTestId('topbar-settings')).toHaveCount(0);
    await expect(page.getByTestId('mobile-menu-button')).toHaveCount(0);

    const sidebar = page.getByTestId('sidebar');
    // The navigation landmark is the middle of the rail; its head and foot stand around it.
    const head = page.getByTestId('sidebar-head');
    const status = page.getByTestId('connection-status');
    await expect(head.getByTestId('home-link')).toHaveAttribute('href', '/');
    await expect(head.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(status).toBeVisible();
    await expect(status).toHaveCount(1);
    // Settings has one way in: under "Sistem".
    await expect(sidebar.getByTestId('nav-settings')).toBeVisible();
    // The sidebar's head is at the top of the window, its foot at the bottom.
    const headBox = (await head.boundingBox())!;
    const footBox = (await status.boundingBox())!;
    const railBox = (await sidebar.boundingBox())!;
    // Both are in the sidebar's column: above and below the navigation, not beside it.
    expect(headBox.x + headBox.width).toBeLessThanOrEqual(railBox.x + railBox.width + 1);
    expect(footBox.x + footBox.width).toBeLessThanOrEqual(railBox.x + railBox.width + 1);
    expect(headBox.y + headBox.height).toBeLessThanOrEqual(railBox.y + 1);
    expect(footBox.y).toBeGreaterThanOrEqual(railBox.y + railBox.height - 1);
    expect(headBox.y).toBeLessThan(8);
    expect(footBox.y + footBox.height).toBeGreaterThan(DESKTOP.height - 60);

    // The workspace button is in the page, at the right of the heading.
    const toggle = page.getByTestId('workspace-toggle');
    await expect(toggle).toHaveCount(1);
    await expect(page.locator('main').getByTestId('workspace-toggle')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');

    // ⌘J opens and closes the workspace.
    await page.keyboard.press(`${mod}+j`);
    await expect(page.getByTestId('workspace')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press(`${mod}+j`);
    await expect(page.getByTestId('workspace')).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');

    // ⌘B collapses the sidebar; its button stays reachable, the logo keeps its name.
    await page.keyboard.press(`${mod}+b`);
    await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    const collapsedToggle = page.getByTestId('sidebar-toggle');
    await expect(collapsedToggle).toBeVisible();
    await expect(collapsedToggle).toBeInViewport();
    await expect(collapsedToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('home-link')).toHaveAccessibleName(/^JARQA\s*Studio/);
    await expect(page.getByTestId('connection-status')).toBeVisible();
    await expect(page.getByTestId('connection-status')).toHaveAccessibleName(/Bağlı/);
    // ⌘J still works with the sidebar collapsed.
    await page.keyboard.press(`${mod}+j`);
    await expect(page.getByTestId('workspace')).toBeVisible();
    await page.keyboard.press(`${mod}+j`);
    await expect(page.getByTestId('workspace')).toHaveCount(0);
    await page.mouse.move(700, 500);
    expect(blocking(await scan(page, 'sidebar-collapsed-1440'))).toEqual([]);
    // The button opens it again; so does ⌘B.
    await collapsedToggle.click();
    await expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    await page.keyboard.press(`${mod}+b`);
    await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    await page.keyboard.press(`${mod}+b`);
    await expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    expect(issues.all()).toEqual([]);
  });

  test('K-451 every main route has exactly one visible h1', async ({ page }) => {
    await gotoConnected(page, '/');
    for (const route of ROUTES) {
      // Leave a page only when its reads have answered (a read cut off by leaving is an issue).
      await page.waitForLoadState('networkidle');
      await page.goto(route.path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(route.heading);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      expect(await drawnH1(page), 'drawn h1 of ' + route.path).toEqual([route.heading]);
      await expect(page.getByRole('banner')).toHaveCount(0);
    }
  });

  test('K-452 the new-chat screen: the line, the heading, the composer card, three described starts, the five earlier ones, pills that say what the server says', async ({
    page,
    studio,
    issues,
  }) => {
    await gotoConnected(page, '/');
    await expect(page.getByTestId('new-chat-kicker')).toHaveText('Skill Mode · yeni sohbet');
    // Upper-cased as English on a Turkish page: "SKILL MODE", and the Turkish words as Turkish.
    await expect(page.getByTestId('new-chat-kicker').locator('[lang="en"]')).toHaveText(
      'Skill Mode',
    );
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'Bugün neyi test etmek istiyorsun?',
    );
    const input = page.getByTestId('composer-input');
    const selection = () =>
      input.evaluate((el: HTMLTextAreaElement) =>
        el.value.slice(el.selectionStart, el.selectionEnd),
      );

    // The three described cards, in order; each writes its template and selects the placeholder.
    const cards = page.getByTestId('quick-starts').getByRole('button');
    await expect(cards.getByTestId('quick-start-label')).toHaveText([
      'Jira kaydından test',
      'Senaryoyu koştur',
      'Bilgi bankasında ara',
    ]);
    for (const [id, token] of [
      ['jira', '<JIRA-KAYDI>'],
      ['scenario', '<senaryonun adımlarını yaz>'],
      ['knowledge', '<aranacak konuyu yaz>'],
    ] as const) {
      await page.getByTestId('quick-action-' + id).click();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(new RegExp(token.replace(/[<>]/g, '\\$&')));
      expect(await selection()).toBe(token);
    }
    await expect(input).toHaveValue(/^Bilgi kaynaklarında şunu ara: /);

    // Nothing was lost: the five earlier starts, quieter, still write their templates.
    const others = page.getByTestId('other-starts').getByRole('button');
    await expect(others).toHaveText([
      'Uygulamayı test et',
      "API'yi test et",
      'Skill oluştur',
      'Ajan oluştur',
      "Mevcut skill'i çalıştır",
    ]);
    await page.getByTestId('quick-action-run-skill').click();
    expect(await selection()).toBe('<skill adı>');
    await expect(page.locator('[data-testid^="quick-action-"]')).toHaveCount(8);

    // "Jira kaydı ekle" is in the composer's card and writes the Jira template.
    await input.fill('');
    const add = page.getByTestId('composer').getByTestId('composer-add-jira');
    await expect(add).toHaveText('Jira kaydı ekle');
    await add.click();
    expect(await selection()).toBe('<JIRA-KAYDI>');
    await input.fill('');
    // No environment selector here; the menu still says the input does not exist yet.
    await expect(page.getByTestId('composer-footer')).not.toContainText('Ortam');

    // The pills say what the server answers.
    const jira = JiraConnectionListResponse.parse(
      (await getJson(studio.url + '/api/jira/connections')).body,
    );
    expect(jira.items).toEqual([]);
    await expect(page.getByTestId('connection-pill-jira')).toHaveText('Jira bağlantısı yok');
    await expect(page.getByTestId('connection-pill-link-jira')).toHaveAttribute(
      'href',
      '/connections',
    );
    const builds = AppBuildsOverview.parse((await getJson(studio.url + '/api/app-builds')).body);
    const bitrise = !builds.enabled
      ? 'Bitrise ayarlı değil'
      : builds.tokenStored
        ? 'Bitrise belirteci kayıtlı'
        : 'Bitrise belirteci yok';
    await expect(page.getByTestId('connection-pill-bitrise')).toHaveText(bitrise);
    await expect(page.getByTestId('connection-pill-bitrise')).not.toContainText('bağlı');
    // No device bridge on a local installation: nothing is said about it.
    const bridge = (await getJson<{ available: boolean }>(studio.url + '/api/device-bridge')).body;
    await expect(page.getByTestId('connection-pill-bridge')).toHaveCount(bridge.available ? 1 : 0);
    // No ⌘N anywhere.
    await expect(page.locator('body')).not.toContainText('⌘N');

    await page.mouse.move(700, 880);
    expect(blocking(await scan(page, 'new-chat-1440'))).toEqual([]);
    expect(issues.all()).toEqual([]);
  });

  test('K-451 an open question stands above the composer; the flow keeps one line; answered, it is back where it was asked', async ({
    page,
    issues,
  }) => {
    await gotoConnected(page, '/');
    await exchange(page, 'Önce bana sor [[ask]]', 1);
    await conversationId(page);
    // The title is the page's heading; nothing is known about Jira, environment or device.
    await expect(page.getByTestId('chat-heading')).toHaveText('Önce bana sor [[ask]]');
    await expect(page.getByTestId('chat-kicker')).toHaveText('Skill Mode');

    const dock = page.getByTestId('question-dock');
    const flow = page.getByTestId('message-list');
    const card = dock.getByTestId('question');
    await expect(card).toHaveAttribute('data-status', 'open');
    await expect(card).toContainText('QA Orchestrator soruyor');
    await expect(card).toContainText('Hangi ortamda sınanacak?');
    // One card on the page; where it was asked, a single line that does not repeat the question.
    await expect(page.getByTestId('chat-pane').getByTestId('question')).toHaveCount(1);
    const line = flow.getByTestId('question-line');
    await expect(line).toBeVisible();
    await expect(line).toContainText('QA Orchestrator bir soru sordu');
    await expect(line).not.toContainText('Hangi ortamda sınanacak?');
    await expect(flow.getByTestId('question-answer')).toHaveCount(0);
    // The card is right above the composer and before it in the focus order.
    expect(await before(page, 'question-dock', 'composer-input')).toBe(true);
    expect(await before(page, 'question-line', 'question-dock')).toBe(true);
    // The card is not drawn twice: the workspace does not open the question's panel by itself.
    await expect(page.getByTestId('question-panel')).toHaveCount(0);
    await expect(page.getByTestId('question-free')).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const box = (testId: string) =>
            document.querySelector(`[data-testid="${testId}"]`)!.getBoundingClientRect();
          const gap = box('composer').top - box('question-dock').bottom;
          return gap >= 0 && gap < 24;
        }),
      )
      .toBe(true);
    expect(
      await page.evaluate(() => {
        const card = document.querySelector(
          '[data-testid="question-dock"] [data-testid="question"]',
        )!;
        const dock = document.querySelector('[data-testid="question-dock"]')!;
        return card.getBoundingClientRect().bottom <= dock.getBoundingClientRect().bottom + 1;
      }),
    ).toBe(true);
    await expect(page.getByTestId('composer')).toBeInViewport();
    // The line leads to the card with the keyboard.
    await line.getByTestId('question-line-go').focus();
    await page.keyboard.press('Enter');
    expect(
      await page.evaluate(
        () => document.activeElement?.closest('[data-testid="question-dock"]') !== null,
      ),
    ).toBe(true);
    await page.keyboard.press('Tab');
    await page.mouse.move(700, 20);
    expect(blocking(await scan(page, 'open-question-1440'))).toEqual([]);

    await card.getByRole('radio', { name: 'Hazırlık' }).check();
    await card.getByRole('textbox').fill('Kayıt akışı kapsam dışı');
    await card.getByTestId('question-answer').click();
    await expectReply(page, 2);
    // Back in the flow, answered; the dock is empty and the line is gone.
    const answered = flow.getByTestId('question');
    await expect(answered).toHaveCount(1);
    await expect(answered.getByTestId('question-status')).toHaveText('yanıtlandı');
    await expect(dock.getByTestId('question')).toHaveCount(0);
    await expect(page.getByTestId('question-line')).toHaveCount(0);
    await expect(userMessages(page).nth(1)).toContainText('Hazırlık');
    // The keyboard is not left on nothing: it is in the composer.
    await expect(page.getByTestId('composer-input')).toBeFocused();

    await page.reload();
    await waitConnected(page);
    await expect(flow.getByTestId('question').getByTestId('question-status')).toHaveText(
      'yanıtlandı',
    );
    await expect(page.getByTestId('question-line')).toHaveCount(0);
    expect(issues.all()).toEqual([]);
  });
});

test.describe('the heading of a conversation with a run', () => {
  test.use({ viewport: DESKTOP, studioJira: true });
  test.describe.configure({ timeout: 180_000 });
  let target: TargetApp | undefined;
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });

  test('K-451 the line above the title says the Jira key and the environment the server holds, and nothing else', async ({
    page,
    studio,
  }) => {
    const base = studio.url;
    await addConnection(studio);
    await createEnvironment(base);
    const run = await linkedRun(studio, { key: 'DEMO-1', name: 'run-public-fail' });
    const jira = ConversationJiraContext.parse(
      (await getJson(base + '/api/conversations/' + run.conversationId + '/jira')).body,
    );
    const runs = TestRunListResponse.parse(
      (await getJson(base + '/api/test-runs?conversationId=' + run.conversationId + '&limit=1'))
        .body,
    );
    const last = runs.items[0]!;
    expect(jira.focus?.issueKey).toBe('DEMO-1');
    expect(last.environment.name).toBe('Pazar (yerel)');
    expect(last.devices ?? []).toEqual([]);

    await gotoConnected(page, '/c/' + run.conversationId);
    const line = page.getByTestId('chat-kicker');
    await expect(line.locator(':scope > span')).toHaveText([
      'Skill Mode',
      '· ' + jira.focus!.issueKey,
      '· ' + last.environment.name,
    ]);
    // A web run has no device; none is written. No run number, no duration.
    await expect(page.getByTestId('chat-kicker-device')).toHaveCount(0);
    await expect(line).not.toContainText('#');
    await expect(page.getByTestId('chat-kicker-jira')).toHaveAttribute('lang', 'en');
    expect(await drawnH1(page)).toHaveLength(1);
    // With a saved connection the pill on the new-chat screen says what its last check said.
    const connections = JiraConnectionListResponse.parse(
      (await getJson(base + '/api/jira/connections')).body,
    );
    const connected = connections.items.some((item) => item.status.state === 'connected');
    await page.goto(base + '/');
    await waitConnected(page);
    await expect(page.getByTestId('connection-pill-jira')).toHaveText(
      connected ? 'Jira bağlı' : 'Jira bağlı değil',
    );
  });
});

/**
 * A control of the docked card as the person meets it, nothing scrolled: wholly inside the
 * window, and what is drawn at its middle is the control itself (not something that covers a
 * part the dock cut off).
 */
const dockedControl = (page: Page, testId: string) =>
  page.evaluate((id) => {
    const dock = document.querySelector('[data-testid="question-dock"]')!;
    const control = dock.querySelector('[data-testid="' + id + '"]');
    if (control === null) return { found: false, inWindow: false, hit: false, scrolled: 0 };
    const box = control.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      found: true,
      inWindow: box.top >= 0 && box.bottom <= window.innerHeight && box.height > 0,
      hit: hit !== null && control.contains(hit),
      scrolled: dock.scrollTop + window.scrollY,
    };
  }, testId);
const ON_SCREEN = { found: true, inWindow: true, hit: true, scrolled: 0 };

test.describe('a pinned secret question of a run', () => {
  test.describe.configure({ timeout: 180_000 });
  let target: TargetApp | undefined;
  test.beforeAll(async () => {
    target = await startTarget();
  });
  test.afterAll(async () => {
    await stopTarget(target);
    target = undefined;
  });
  test.beforeEach(() => target?.reset());

  for (const size of [
    { name: '1280', viewport: { width: 1280, height: 800 }, hasTouch: false },
    { name: '390', viewport: { width: 390, height: 844 }, hasTouch: true },
  ] as const) {
    test.describe(size.name, () => {
      test.use({ viewport: size.viewport, hasTouch: size.hasTouch });

      test(`K-451 ${size.name}: "Gönder" and "Yanıtlamadan kapat" are on screen without scrolling, the workspace keeps the live screen, and the field is drawn once`, async ({
        page,
        studio,
      }) => {
        await createEnvironment(studio.url);
        await startInChat(page, `Gizli parolayla gir ${marker('run-ask')}`);
        const conversation = await conversationId(page);
        const run = await waitForRun(
          studio.url,
          conversation,
          (item) => item.state === 'waiting_for_input',
        );
        const dock = page.getByTestId('question-dock');
        const card = dock.getByTestId('question');
        await expect(card.getByTestId('secret-question')).toBeVisible();
        await expect(card.getByTestId('secret-destination')).toHaveAttribute(
          'data-destination',
          'run',
        );

        // The action row is there to be pressed: nothing scrolled, neither the page nor the card.
        const send = card.getByTestId('question-answer');
        await expect(send).toHaveText('Gönder');
        await expect(send).toBeInViewport({ ratio: 1 });
        await expect(card.getByTestId('question-dismiss')).toBeInViewport({ ratio: 1 });
        expect(await dockedControl(page, 'question-answer')).toEqual(ON_SCREEN);
        expect(await dockedControl(page, 'question-dismiss')).toEqual(ON_SCREEN);
        // So is the field the answer is typed into, and the composer below the card.
        expect(await dockedControl(page, 'secret-input')).toEqual(ON_SCREEN);
        await expect(page.getByTestId('composer')).toBeInViewport({ ratio: 1 });
        expect(await before(page, 'question-dock', 'composer-input')).toBe(true);

        // One form for one question: the workspace keeps the live screen, and says nothing
        // about the question on the "Panel" button of a narrow screen.
        await expect(page.getByTestId('secret-input')).toHaveCount(1);
        await expect(page.getByTestId('question-panel')).toHaveCount(0);
        if (size.name === '1280') {
          await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser');
          await expect(workspace(page).getByTestId('live-url')).toBeVisible();
          await expect(workspace(page).getByTestId('secret-question')).toHaveCount(0);
        } else {
          await expect(page.getByTestId('view-panel')).not.toContainText('Ajan yanıtını bekliyor');
          await page.getByTestId('view-panel').click();
          await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser');
          await expect(workspace(page).getByTestId('live-url')).toBeVisible();
          await expect(page.getByTestId('question-panel')).toHaveCount(0);
          await expect(page.getByTestId('secret-input')).toHaveCount(1);
          await page.getByTestId('view-chat').click();
          await expect(send).toBeInViewport({ ratio: 1 });
        }
        await page.mouse.move(10, 10);
        expect(blocking(await scan(page, 'pinned-secret-' + size.name))).toEqual([]);

        // Pressed where it stands, it answers.
        await card.getByTestId('secret-input').fill(TARGET_PASSWORD);
        expect(await dockedControl(page, 'question-answer')).toEqual(ON_SCREEN);
        await send.click();
        await expect(page.getByTestId('chat-pane').getByTestId('secret-given')).toBeVisible();
        expect(await waitForRunState(studio.url, run.id, isTerminal)).toMatchObject({
          state: 'completed',
          result: 'passed',
        });
      });
    });
  }

  test.describe('two open questions', () => {
    test.use({ viewport: DESKTOP });

    test('G1/G3 a question of text and a hidden input, both open: "Soruya git" of each line puts the keyboard into its own card; the hidden input answered, the keyboard stays on its card and the next keys land nowhere', async ({
      page,
      studio,
    }) => {
      await createEnvironment(studio.url);
      // The orchestrator's question (text and choices) stays open; then a run asks for a secret.
      await gotoConnected(page, '/');
      await exchange(page, 'Önce bana sor [[ask]]', 1);
      const conversation = await conversationId(page);
      await pickAgent(page, /UI Test Expert/);
      await send(page, `Gizli parolayla gir ${marker('run-ask')}`);
      const run = await waitForRun(
        studio.url,
        conversation,
        (item) => item.state === 'waiting_for_input',
      );

      const dock = page.getByTestId('question-dock');
      await expect(dock.getByTestId('question')).toHaveCount(2);
      const secretCard = dock
        .getByTestId('question')
        .filter({ has: page.getByTestId('secret-question') });
      const textCard = dock
        .getByTestId('question')
        .filter({ has: page.getByTestId('question-free') });
      await expect(secretCard).toHaveCount(1);
      await expect(textCard).toHaveCount(1);
      const lineGo = async (card: typeof secretCard) => {
        const id = await card.getAttribute('data-question-id');
        return page
          .locator(`[data-testid="question-line"][data-question-id="${id}"]`)
          .getByTestId('question-line-go');
      };
      const holdsKeyboard = (card: typeof secretCard) =>
        card.evaluate((node) => node.contains(document.activeElement));

      // The line of the hidden input: the password field, and what is typed stays in it.
      await (await lineGo(secretCard)).click();
      await expect(secretCard.getByTestId('secret-input')).toBeFocused();
      await page.keyboard.type(TARGET_PASSWORD);
      await expect(secretCard.getByTestId('secret-input')).toHaveValue(TARGET_PASSWORD);
      await expect(textCard.getByTestId('question-free')).toHaveValue('');
      await expect(page.getByTestId('composer-input')).toHaveValue('');
      // The line of the text question: its own card, not the password field.
      await (await lineGo(textCard)).click();
      await expect.poll(() => holdsKeyboard(textCard)).toBe(true);
      expect(await holdsKeyboard(secretCard)).toBe(false);

      // The hidden input is answered while the question of text waits (K5): the keyboard stays
      // on the answered card. Keys typed now (the rest of a password) land nowhere: not in the
      // other question's plain field, not in the composer.
      await secretCard.getByTestId('question-answer').click();
      const answered = page
        .getByTestId('chat-pane')
        .locator('[data-testid="question"]', { has: page.getByTestId('secret-given') });
      await expect(answered).toBeVisible();
      await expect(dock.getByTestId('question')).toHaveCount(1);
      await expect(answered).toBeFocused();
      expect(await holdsKeyboard(textCard)).toBe(false);
      await page.keyboard.type('kalan-tuslar');
      await expect(textCard.getByTestId('question-free')).toHaveValue('');
      await expect(page.getByTestId('composer-input')).not.toBeFocused();
      await expect(page.getByTestId('composer-input')).toHaveValue('');
      await expect(page.locator('body')).not.toContainText('kalan-tuslar');
      expect(await waitForRunState(studio.url, run.id, isTerminal)).toMatchObject({
        state: 'completed',
        result: 'passed',
      });
    });
  });
});

test.describe('phone 390', () => {
  test.use({ viewport: PHONE, hasTouch: true });

  test('K-451 a thin strip: menu button, title and connection; the drawer opens from it; one visible h1 on every route', async ({
    page,
    issues,
  }) => {
    await gotoConnected(page, '/chats');
    const strip = page.getByTestId('mobile-strip');
    await expect(page.getByRole('banner')).toHaveCount(1);
    await expect(strip).toBeVisible();
    const box = (await strip.boundingBox())!;
    expect(box.y).toBe(0);
    expect(box.height).toBeLessThanOrEqual(48);
    await expect(strip.getByTestId('topbar-title')).toHaveText('Sohbetler');
    await expect(strip.getByTestId('connection-status')).toBeVisible();
    await expect(page.getByTestId('sidebar')).toHaveCount(0);
    await expect(page.getByTestId('sidebar-toggle')).toHaveCount(0);
    // The right end of the strip is one row of actions with room to spare: the title gives way.
    const actions = (await strip.getByTestId('mobile-strip-actions').boundingBox())!;
    expect(actions.x + actions.width).toBeLessThanOrEqual(PHONE.width);
    const title = (await strip.getByTestId('topbar-title').boundingBox())!;
    expect(title.x + title.width).toBeLessThanOrEqual(actions.x);
    expect(title.width, 'room for one more 40 px button beside the title').toBeGreaterThan(40 + 80);

    const button = strip.getByTestId('mobile-menu-button');
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await button.click();
    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId('nav-settings')).toBeVisible();
    await expect(drawer.getByTestId('nav-chats')).toHaveAttribute('aria-current', 'page');
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(button).toBeFocused();

    for (const route of ROUTES) {
      // Leave a page only when its reads have answered (a read cut off by leaving is an issue).
      await page.waitForLoadState('networkidle');
      await page.goto(route.path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(route.heading);
      expect(await drawnH1(page), 'drawn h1 of ' + route.path).toEqual([route.heading]);
      await expect(page.getByTestId('mobile-strip')).toBeVisible();
    }
    expect(issues.all()).toEqual([]);
  });

  test('K-451/K-452 axe at 390: the new-chat screen, a conversation with an open question, the strip with its drawer', async ({
    page,
  }) => {
    await gotoConnected(page, '/');
    await expect(page.getByTestId('connection-pill-jira')).toBeVisible();
    await expect(page.getByTestId('quick-starts').getByRole('button')).toHaveCount(3);
    await expect(page.getByTestId('other-starts').getByRole('button')).toHaveCount(5);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    expect(blocking(await scan(page, 'new-chat-390'))).toEqual([]);

    await exchange(page, 'Önce bana sor [[ask]]', 1);
    const card = page.getByTestId('question-dock').getByTestId('question');
    await expect(card).toHaveAttribute('data-status', 'open');
    await expect(page.getByTestId('message-list').getByTestId('question-line')).toBeVisible();
    expect(await before(page, 'question-dock', 'composer-input')).toBe(true);
    await expect(page.getByTestId('chat-heading')).toBeVisible();
    expect(blocking(await scan(page, 'open-question-390'))).toEqual([]);

    await page.goto('/chats');
    await waitConnected(page);
    await page.getByTestId('mobile-menu-button').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    expect(blocking(await scan(page, 'drawer-390'))).toEqual([]);
  });
});
