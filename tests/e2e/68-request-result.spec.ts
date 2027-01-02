import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { chatRow, openChats } from './helpers/chat.ts';
import { expectNoSidewaysScroll } from './helpers/faz3.ts';
import {
  createEnvironment,
  isTerminal,
  marker,
  serverRuns,
  startConversation,
  startTarget,
  stopTarget,
} from './helpers/faz4.ts';
import { reportPage } from './helpers/faz6.ts';
import { expect, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * K-462: one answer opens two runs; the first fails, the second passes. The chat list says
 * "Başarısız" for the request. The card of the run that passed and its report say so too, with
 * the way to the run that decided it, and the open page gets it without a reload. The runs are
 * real: the scripted model drives the real engine against "Pazar".
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 120_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

test('K-462: a run that passed says what its request came to, in the chat and in its report', async ({
  page,
  studio,
}) => {
  const base = studio.url;
  await createEnvironment(base);
  const conversationId = await startConversation(base, marker('run-two'));
  await gotoConnected(page, `/c/${conversationId}`);

  const passed = page.locator('[data-testid="test-run"][data-result="passed"]');
  const failed = page.locator('[data-testid="test-run"][data-result="failed"]');
  await expect(passed).toHaveCount(1, { timeout: 60_000 });
  await expect(failed).toHaveCount(1);
  const line = passed.getByTestId('request-result');
  await expect(line).toHaveText(
    /^İsteğin bütünü: Başarısız 1 testten 1 tanesi başarısız oldu\. Kararı veren koşu: Pazar herkese açık sayfa testi$/,
  );
  // The one that failed says it itself.
  await expect(failed.getByTestId('request-result')).toHaveCount(0);
  const runs = await serverRuns(base, conversationId);
  expect(runs.every(isTerminal)).toBe(true);
  const [second, first] = runs;

  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(line).toBeVisible();
    await expectNoSidewaysScroll(page);
    expect(await scan(page, `chat ${width}`)).toEqual([]);
  }
  await page.setViewportSize({ width: 1280, height: 844 });

  // The list says the same of the whole request.
  await openChats(page);
  await expect(chatRow(page, conversationId)).toContainText('Başarısız');

  // The report of the run that passed: its own result first, then the request's.
  await gotoConnected(page, `/runs/${second!.id}/report`);
  await expect(reportPage(page).getByTestId('report-outcome')).toContainText('Geçti');
  const whole = reportPage(page).getByTestId('request-result');
  await expect(whole).toContainText('İsteğin bütünü: Başarısız');
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoSidewaysScroll(page);
  expect(blocking(await scan(page, 'report 390'))).toEqual([]);
  await whole.getByTestId('request-result-run').click();
  await expect(page).toHaveURL(`/runs/${first!.id}/report`);
  await expect(reportPage(page).getByTestId('report-outcome')).toContainText('Başarısız');
  await expect(reportPage(page).getByTestId('request-result')).toHaveCount(0);
});
