import type { Page } from '@playwright/test';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { activePanel } from './helpers/faz3.ts';
import {
  createEnvironment,
  finishedRun,
  runPage,
  serverRun,
  startRun,
  startTarget,
  statusBar,
  stopRun,
  stopTarget,
  TARGET_URL,
  waitForRunState,
} from './helpers/faz4.ts';
import { expect, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';

/**
 * FAZ 4 — the live browser panel against the real browser the engine drives. "Canlı" is only
 * said while the connection is open and the run works; in every other case the picture is
 * shown as the LAST frame, with its time. A frame of a session that used a secret is not
 * requested or drawn until the user asks for it.
 */
let target: TargetApp | undefined;

test.describe.configure({ timeout: 90_000 });
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
test.beforeEach(() => target?.reset());

const live = (page: Page) => activePanel(page).getByTestId('live-browser');
const CLOCK = /\d{2}:\d{2}:\d{2}/;

/** Requests of the run's frame IMAGE (not the run detail that carries the frame's facts). */
function trackFrameReads(page: Page, runId: string): string[] {
  const reads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === `/api/test-runs/${runId}/frame`) {
      reads.push(request.method());
    }
  });
  return reads;
}

async function openRun(page: Page, runId: string): Promise<void> {
  await gotoConnected(page, `/runs/${runId}`);
  await expect(runPage(page)).toHaveAttribute('data-run-id', runId);
}

test('F4 live frame: the picture is the real browser of the run, with its address, title and time, and it follows the run', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');
  const frames: { status: number; type: string | undefined }[] = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === `/api/test-runs/${run.id}/frame`) {
      frames.push({ status: response.status(), type: response.headers()['content-type'] });
    }
  });
  await openRun(page, run.id);

  const panel = live(page);
  await expect(panel).toHaveAttribute('data-live', 'true');
  await expect(panel.getByTestId('live-state')).toHaveText('canlı');
  await expect(panel).not.toHaveAttribute('data-stale-reason');
  // What the browser really shows: the fixture application's listing page.
  await expect(panel.getByTestId('live-url')).toHaveText(`${TARGET_URL}/listings`);
  await expect(panel.getByTestId('live-title')).toContainText('Pazar');
  const image = panel.getByTestId('live-frame');
  await expect(image).toBeVisible();
  // A decoded picture of a real viewport, served by the run's own frame endpoint.
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(300);
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.every((frame) => frame.status === 200 && frame.type === 'image/jpeg')).toBe(true);
  // The time of the frame is visible and is the server's capture time, inside this run.
  const time = panel.getByTestId('live-frame-time');
  await expect(time).toContainText('Görüntü zamanı:');
  await expect(time).toContainText(CLOCK);
  const captured = await time.locator('time').getAttribute('datetime');
  const stored = await serverRun(studio.url, run.id);
  expect(Date.parse(captured!)).toBeGreaterThanOrEqual(Date.parse(stored.run.startedAt!) - 1000);
  expect(Date.parse(captured!)).toBeLessThanOrEqual(Date.now() + 1000);
  expect(stored.frame).not.toBeNull();
  // The frame shown is never ahead of the server's and catches up with it.
  const shown = Number(await panel.getAttribute('data-sequence'));
  expect(shown).toBeLessThanOrEqual((await serverRun(studio.url, run.id)).frame!.sequence);
  // No "last frame" label and no dimming while it is live.
  await expect(panel.getByTestId('live-last-frame')).toHaveCount(0);
  await expect(panel.getByTestId('live-sensitive')).toHaveCount(0);

  // The run ends: the same panel says so; the picture stays as the last frame, with its time.
  await stopRun(studio.url, run.id);
  await expect(statusBar(page)).toHaveAttribute('data-state', 'cancelled');
  await expect(panel).toHaveAttribute('data-live', 'false');
  await expect(panel).toHaveAttribute('data-stale-reason', 'ended');
  await expect(panel.getByTestId('live-state')).toHaveText('canlı değil');
  await expect(panel.getByTestId('live-stale')).toContainText('Koşu bitti');
  await expect(panel.getByTestId('live-last-frame')).toHaveText(/Son kare, \d{2}:\d{2}:\d{2}/);
  await expect(image).toBeVisible();
  const last = (await serverRun(studio.url, run.id)).frame!;
  await expect(panel).toHaveAttribute('data-sequence', String(last.sequence));
  await expect(time.locator('time')).toHaveAttribute('datetime', last.capturedAt);
});

test('F4 live frame, server gone: when the backend goes away mid-run the picture is no longer called live', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');
  await openRun(page, run.id);
  const panel = live(page);
  await expect(panel).toHaveAttribute('data-live', 'true');
  await expect(panel.getByTestId('live-frame')).toBeVisible();
  const sequence = Number(await panel.getAttribute('data-sequence'));

  await studio.stop();

  await expect(page.getByTestId('connection-status')).not.toHaveAttribute(
    'data-state',
    'connected',
    { timeout: 20_000 },
  );
  await expect(panel).toHaveAttribute('data-live', 'false');
  await expect(panel).toHaveAttribute('data-stale-reason', 'disconnected');
  await expect(panel.getByTestId('live-state')).toHaveText('canlı değil');
  await expect(panel.getByTestId('live-stale')).toContainText('Bağlantı kesildi');
  // The last picture stays, labelled with the time it was taken; nothing newer is invented.
  await expect(panel.getByTestId('live-frame')).toBeVisible();
  await expect(panel.getByTestId('live-last-frame')).toHaveText(/Son kare, \d{2}:\d{2}:\d{2}/);
  await expect(panel.getByTestId('live-frame-time')).not.toContainText('sn önce');
  await page.waitForTimeout(1500);
  expect(Number(await panel.getAttribute('data-sequence'))).toBeGreaterThanOrEqual(sequence);
  await expect(panel).toHaveAttribute('data-live', 'false');
  // The run is not controllable without a server, and is not shown as finished or passed.
  await expect(page.getByTestId('run-pause')).toBeDisabled();
  await expect(page.getByTestId('run-stop')).toBeDisabled();
  await expect(statusBar(page).getByTestId('run-result')).toHaveAttribute('data-result', 'none');
});

test('F4 sensitive frame: a frame that may show a secret is neither requested nor drawn until asked for, and is hidden again on reload', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const run = await finishedRun(studio.url, 'run-login');
  const stored = await serverRun(studio.url, run.id);
  expect(stored.frame).toMatchObject({ sensitive: true });
  const reads = trackFrameReads(page, run.id);
  await openRun(page, run.id);

  const panel = live(page);
  await expect(panel).toHaveAttribute('data-live', 'false');
  await expect(panel).toHaveAttribute('data-stale-reason', 'ended');
  const gate = panel.getByTestId('live-sensitive');
  await expect(gate).toContainText('Görüntü gizli bir değer içerebilir');
  await expect(panel).toContainText('gizli değer içerebilir');
  // The facts of the frame are shown; the picture is not.
  await expect(panel.getByTestId('live-url')).toHaveText(stored.frame!.url!);
  await expect(panel.getByTestId('live-frame-time')).toContainText(/Son kare, \d{2}:\d{2}:\d{2}/);
  await expect(panel.locator('img')).toHaveCount(0);
  await page.waitForTimeout(800);
  expect(reads).toEqual([]);

  // Focus and Enter elsewhere do not open it; only its own button does.
  await page.getByTestId('run-title').click();
  await page.keyboard.press('Enter');
  await expect(panel.locator('img')).toHaveCount(0);
  expect(reads).toEqual([]);

  await gate.getByTestId('live-reveal').click();
  const image = panel.getByTestId('live-frame');
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(300);
  expect(reads).toEqual(['GET']);
  // It can be hidden again, and the choice does not outlive the page.
  await panel.getByTestId('live-hide').click();
  await expect(panel.locator('img')).toHaveCount(0);
  await expect(panel.getByTestId('live-sensitive')).toBeVisible();
  await panel.getByTestId('live-reveal').click();
  await expect(image).toBeVisible();

  await page.reload();
  await waitConnected(page);
  await expect(live(page).getByTestId('live-sensitive')).toBeVisible();
  await expect(live(page).locator('img')).toHaveCount(0);
  const stores = await page.evaluate(() =>
    JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
  );
  expect(stores).not.toMatch(/reveal|sensitive/i);
});

test('F4 live frame, waiting and paused: a run that waits for the user or is paused shows its last frame, not a live one', async ({
  page,
  studio,
}) => {
  await createEnvironment(studio.url);
  const ask = await startRun(studio.url, 'run-ask', (r) => r.state === 'waiting_for_input');
  await openRun(page, ask.id);
  const panel = live(page);
  await expect(panel).toHaveAttribute('data-live', 'false');
  await expect(panel).toHaveAttribute('data-stale-reason', 'waiting');
  await expect(panel.getByTestId('live-state')).toHaveText('canlı değil');
  await expect(panel.getByTestId('live-stale')).toContainText('Koşu yanıtını bekliyor');
  await expect(panel.getByTestId('live-url')).toHaveText(`${TARGET_URL}/login`);
  await expect(panel.getByTestId('live-frame-time')).toContainText(CLOCK);

  const slow = await startRun(studio.url, 'run-slow', (r) => r.state === 'running');
  await openRun(page, slow.id);
  await expect(live(page)).toHaveAttribute('data-live', 'true');
  await page.getByTestId('run-pause').click();
  await waitForRunState(studio.url, slow.id, (r) => r.state === 'paused');
  await expect(live(page)).toHaveAttribute('data-stale-reason', 'paused');
  await expect(live(page).getByTestId('live-stale')).toContainText('Koşu duraklatıldı');
  await page.getByTestId('run-resume').click();
  await expect(live(page)).toHaveAttribute('data-live', 'true');
  await expect(live(page).getByTestId('live-state')).toHaveText('canlı');
  await stopRun(studio.url, slow.id);
  await stopRun(studio.url, ask.id);
});
