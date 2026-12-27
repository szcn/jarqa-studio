import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { conversationId, exchange, userMessages } from './helpers/chat.ts';
import { expectNoSidewaysScroll, workspace } from './helpers/faz3.ts';
import { createEnvironment, startTarget, stopTarget } from './helpers/faz4.ts';
import { openReport } from './helpers/faz6.ts';
import {
  addConnection,
  linkedRun,
  mockOf,
  readFromMention,
  typeInComposer,
} from './helpers/faz7.ts';
import { expect, gotoConnected, SCREENSHOT_DIR, test } from './helpers/fixtures.ts';

/**
 * FAZ 7 interface review, the six medium findings, each checked at 1440 and at 390 px against
 * the mock Jira (no real Jira, no real Claude):
 *  1. the first message of a new conversation keeps the issue it named: readable once it opens;
 *  2. Jira cards stand among the messages where they happened, also after a reload;
 *  3. "Panelde aç" on a narrow screen switches to the panel view;
 *  4. the defect draft names its Jira issue (a link only to the registered site);
 *  5. the focus goes to what a control did (the new card, the notice, the opened tab), never
 *     to the page body;
 *  6. "Kaydı oku" has an accessible name that contains what it shows.
 * Pictures (`fix-…`) go to SCREENSHOT_DIR (docs/screenshots/phase-07 with
 * `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=07`).
 */
test.use({ studioJira: true });
test.describe.configure({ timeout: 120_000 });

const SIZES = [
  { name: '1440x900', width: 1440, height: 900, narrow: false },
  { name: '390x844', width: 390, height: 844, narrow: true },
] as const;

const shot = (name: string, size: string) => path.join(SCREENSHOT_DIR, `fix-${name}-${size}.png`);

const card = (page: Page, key: string): Locator =>
  page.locator(`[data-testid="jira-card"][data-key="${key}"]`);
const mention = (page: Page, key: string): Locator =>
  page.getByTestId('jira-mention').filter({ hasText: key });

/** Nothing has the focus: it fell to the page body. */
const focusLost = (page: Page) => page.evaluate(() => document.activeElement === document.body);

/** `a` comes before `b` in the document. */
async function precedes(a: Locator, b: Locator): Promise<boolean> {
  const other = await b.elementHandle();
  return a.evaluate(
    (node, next) =>
      Boolean(next && node.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING),
    other,
  );
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}

async function openConversation(page: Page): Promise<string> {
  await gotoConnected(page, '/');
  await exchange(page, 'Jira kaydına bakacağım', 1);
  return conversationId(page);
}

async function readInChat(page: Page, key: string): Promise<void> {
  await typeInComposer(page, `${key} kaydını oku`);
  await readFromMention(page, key);
  await typeInComposer(page, '');
}

for (const size of SIZES) {
  test.describe(`at ${size.name}`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test(`UI-1/6 the issue named in the first message of a new conversation can be read once the conversation opens; the read button's name contains its text (${size.name})`, async ({
      page,
      studio,
    }) => {
      const mock = mockOf(studio);
      await addConnection(studio);
      await gotoConnected(page, '/');
      await typeInComposer(page, 'DEMO-1 kaydını test et');
      await expect(mention(page, 'DEMO-1')).toHaveAttribute('data-status', 'resolved');
      await expect(page.getByTestId('jira-mention-needs-conversation')).toBeVisible();
      await page.getByTestId('composer-input').press('Enter');
      await conversationId(page);
      await expect(userMessages(page)).toHaveCount(1);

      // The bar stays, now for the sent message, and the issue can be read here.
      const bar = page.getByTestId('jira-mentions');
      await expect(bar).toHaveAttribute('data-sent', 'true');
      await expect(page.getByTestId('jira-mention-needs-conversation')).toHaveCount(0);
      const read = page.getByRole('button', { name: 'Kaydı oku: DEMO-1' });
      await expect(read).toBeVisible();
      await expect(read).toHaveText('Kaydı oku');
      expect(mock.requests.filter((request) => request.path.includes('DEMO-1'))).toEqual([]);
      await settle(page);
      await page.screenshot({ path: shot('new-conversation-mention', size.name) });
      const summary = await scan(page, `fix-mention-${size.name}`);
      expect(summary.filter((violation) => violation.id === 'label-content-name-mismatch')).toEqual(
        [],
      );
      expect(blocking(summary)).toEqual([]);

      // By keyboard: the focus follows the read to its card.
      await read.focus();
      await page.keyboard.press('Enter');
      await expect(card(page, 'DEMO-1')).toHaveCount(1);
      await expect(card(page, 'DEMO-1')).toBeFocused();
      await expect(card(page, 'DEMO-1')).toHaveAttribute('data-focus', 'true');
      await settle(page);
      await page.screenshot({ path: shot('focus-read-card', size.name) });
    });

    test(`UI-2 a Jira card stays where it was read: later messages and replies come after it, also after a reload (${size.name})`, async ({
      page,
      studio,
    }) => {
      await addConnection(studio);
      await openConversation(page);
      await readInChat(page, 'DEMO-1');
      const read = card(page, 'DEMO-1');
      await expect(read).toHaveCount(1);
      await exchange(page, 'Kriterleri sırayla değerlendirelim', 2);
      const later = userMessages(page).nth(1);
      await expect(later).toContainText('Kriterleri sırayla');
      expect(await precedes(read, later), 'the card comes before the later message').toBe(true);
      expect(await precedes(userMessages(page).first(), read)).toBe(true);

      // After a reload the card is the stored focus read: still in its place.
      await page.reload();
      await expect(card(page, 'DEMO-1')).toHaveCount(1);
      await expect(userMessages(page)).toHaveCount(2);
      expect(await precedes(card(page, 'DEMO-1'), userMessages(page).nth(1))).toBe(true);
      expect(await precedes(userMessages(page).first(), card(page, 'DEMO-1'))).toBe(true);
      await card(page, 'DEMO-1').evaluate((node) => node.scrollIntoView({ block: 'start' }));
      await settle(page);
      await page.screenshot({ path: shot('chronological-card', size.name) });
    });

    test(`UI-3/5 "Panelde aç" shows the panel (the panel view on a narrow screen); removing the focus moves the focus to the notice (${size.name})`, async ({
      page,
      studio,
    }) => {
      await addConnection(studio);
      await openConversation(page);
      await readInChat(page, 'DEMO-1');
      await expect(card(page, 'DEMO-1')).toHaveCount(1);

      await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
      const panel = workspace(page).locator('[data-testid="jira-panel"][data-issue-key="DEMO-1"]');
      await expect(panel).toBeVisible();
      if (size.narrow) {
        await expect(page.getByTestId('view-panel')).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByTestId('workspace-layer')).toBeVisible();
      }
      await expectNoSidewaysScroll(page);
      await settle(page);
      await page.screenshot({ path: shot('open-panel', size.name) });

      // Back to the conversation; remove the focus issue.
      if (size.narrow) await page.getByTestId('view-chat').click();
      const clear = card(page, 'DEMO-1').getByTestId('jira-focus-clear');
      await clear.focus();
      await page.keyboard.press('Enter');
      const cleared = page.getByTestId('jira-focus-cleared');
      await expect(cleared).toContainText('DEMO-1');
      await expect(cleared).toBeFocused();
      expect(await focusLost(page)).toBe(false);
      await settle(page);
      await page.screenshot({ path: shot('focus-cleared-notice', size.name) });
    });

    test.describe('with a run', () => {
      let target: TargetApp | undefined;
      test.beforeAll(async () => {
        target = await startTarget();
      });
      test.afterAll(async () => {
        await stopTarget(target);
        target = undefined;
      });

      test(`UI-4 the defect draft names its Jira issue and links it only to the registered site (${size.name})`, async ({
        page,
        studio,
      }) => {
        const mock = mockOf(studio);
        await createEnvironment(studio.url);
        await addConnection(studio, 'cloud', { accountLabel: 'Sahte Jira' });
        const { run } = await linkedRun(studio);
        await gotoConnected(page, '/');
        await openReport(page, run.id);
        await page
          .getByTestId('report-failure-defect')
          .first()
          .getByTestId('defect-create')
          .click();
        const draft = page.getByTestId('defect-draft');
        await expect(draft).toHaveAttribute('data-status', 'draft');
        const issue = draft.getByTestId('defect-draft-issue');
        await expect(issue).toContainText('İlgili Jira kaydı');
        await expect(issue.getByTestId('defect-draft-issue-key')).toHaveText('DEMO-1');
        await expect(issue.getByTestId('defect-draft-issue-site')).toHaveText(
          `Sahte Jira · ${new URL(mock.url).host}`,
        );
        const link = issue.getByTestId('defect-draft-issue-link');
        await expect(link).toHaveAttribute('href', `${mock.url}/browse/DEMO-1`);
        await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        await expectNoSidewaysScroll(page);
        await issue.evaluate((node) => node.scrollIntoView({ block: 'center' }));
        await settle(page);
        await page.screenshot({ path: shot('defect-draft-issue', size.name) });
      });

      test(`UI-5 a trace link of the Jira panel puts the focus on the tab it opened, not on the page body (${size.name})`, async ({
        page,
        studio,
      }) => {
        await createEnvironment(studio.url);
        await addConnection(studio);
        const { conversationId: id, link } = await linkedRun(studio);
        const traced = link.traceability.find((item) => item.caseIds.length > 0)!;
        await gotoConnected(page, `/c/${id}`);
        await card(page, 'DEMO-1').getByTestId('jira-card-open').click();
        const panel = workspace(page).locator(
          '[data-testid="jira-panel"][data-issue-key="DEMO-1"]',
        );
        await expect(panel).toBeVisible();
        const trace = panel.getByTestId(`jira-trace-${traced.criterionId}`);

        for (const control of ['jira-trace-case', 'jira-trace-step', 'jira-trace-evidence']) {
          if (!(await panel.isVisible())) {
            // Back to the Jira panel's tab for the next link.
            await workspace(page).getByRole('tab', { name: 'DEMO-1' }).click();
            await expect(panel).toBeVisible();
          }
          const button = trace.getByTestId(control).first();
          if ((await button.count()) === 0) continue;
          await button.focus();
          await page.keyboard.press('Enter');
          const selected = workspace(page).locator('[role="tab"][aria-selected="true"]');
          await expect(selected).toBeFocused();
          expect(await focusLost(page), control).toBe(false);
          if (control === 'jira-trace-case') {
            await settle(page);
            await page.screenshot({ path: shot('trace-focus-tab', size.name) });
          }
        }
      });
    });
  });
}
