import { test as base, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { conversationId, expectReply, send, trackWrites } from './helpers/chat.ts';
import { workspace } from './helpers/faz3.ts';
import {
  createEnvironment,
  isTerminal,
  marker,
  serverAssertions,
  serverRun,
  serverSteps,
  startTarget,
  stopTarget,
  waitForRun,
  waitForRunState,
} from './helpers/faz4.ts';
import {
  activeStep,
  eventLog,
  pickAgent,
  repeated,
  selectedTab,
  serverSummary,
  startInChat,
} from './helpers/faz5.ts';
import { expect, test as studioTest } from './helpers/fixtures.ts';
import {
  BACKEND_PORT,
  BACKEND_URL,
  PROXY_ORIGINS,
  PROXY_PORT,
  PROXY_URL,
} from './helpers/ports.ts';
import {
  makeDataDir,
  removeDataDir,
  REPO_ROOT,
  startBackend,
  startStaticProxy,
  type Backend,
  type StaticProxy,
} from './helpers/server.ts';

/**
 * FAZ 5 acceptance 4 (a connection lost during a run) and the measured half of acceptance 6
 * (memory and interaction latency under a long event stream).
 *
 * The reconnect test uses the arrangement of 12-chat-resilience: the page comes from a
 * static+proxy server and the real backend runs behind it. Taking the proxy away drops the
 * page's event channel and every request, exactly like a lost network, while the run goes on
 * on the server; putting it back lets the page reconnect.
 */
let target: TargetApp | undefined;
base.beforeAll(async () => {
  target = await startTarget();
});
base.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});
base.beforeEach(() => target?.reset());

interface Stack {
  cutNetwork(): Promise<void>;
  restoreNetwork(): Promise<void>;
}

const proxied = base.extend<{ stack: Stack }>({
  baseURL: PROXY_URL,
  // Playwright requires the destructuring pattern even when no fixture is used.
  // eslint-disable-next-line no-empty-pattern
  stack: async ({}, use, testInfo) => {
    const dataDir = await makeDataDir();
    let proxy: StaticProxy | undefined;
    let backend: Backend | undefined;
    try {
      backend = await startBackend({
        port: BACKEND_PORT,
        dataDir,
        env: { STUDIO_ALLOWED_ORIGINS: PROXY_ORIGINS.join(',') },
      });
      proxy = await startStaticProxy({ port: PROXY_PORT, backendPort: BACKEND_PORT });
      await use({
        async cutNetwork() {
          await proxy?.stop();
          proxy = undefined;
        },
        async restoreNetwork() {
          proxy = await startStaticProxy({ port: PROXY_PORT, backendPort: BACKEND_PORT });
        },
      });
    } finally {
      if (backend && testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach('server-output', {
          body: backend.output(),
          contentType: 'text/plain',
        });
      }
      await backend?.stop();
      await proxy?.stop();
      await removeDataDir(dataDir);
    }
  },
});

const status = (page: Page) => page.getByTestId('connection-status');
const GAP_NOTE = 'bu aradaki bazı işlemler listede olmayabilir';

/** The activity list as drawn: the count the page states and the ids of the lines on screen. */
async function feed(page: Page): Promise<{ count: number; ids: string[] }> {
  const list = workspace(page).getByTestId('activity-feed');
  await expect(list).toBeVisible();
  return {
    count: Number(await list.getAttribute('data-count')),
    ids: await list
      .locator('> li')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-line') ?? '')),
  };
}

async function openTimeline(page: Page): Promise<void> {
  const dock = workspace(page).getByTestId('workspace-timeline');
  if ((await dock.getAttribute('data-open')) !== 'true') {
    await dock.getByTestId('timeline-toggle').click();
  }
  await expect(dock).toHaveAttribute('data-open', 'true');
}

proxied(
  'F5-4 the connection is lost during a run: after a reload and a reconnect no step is repeated and no result is lost',
  async ({ page, stack }) => {
    proxied.setTimeout(150_000);
    await createEnvironment(BACKEND_URL);
    await page.goto('/');
    await expect(status(page)).toHaveAttribute('data-state', 'connected');
    await pickAgent(page, /UI Test Expert/);
    await send(page, `Yavaşça gözle ${marker('run-slow')}`);
    const conversation = await conversationId(page);
    const run = await waitForRun(BACKEND_URL, conversation, (item) => item.state === 'running');
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
      timeout: 20_000,
    });
    await expect(activeStep(page)).toHaveAttribute('data-step-id', /.+/);

    // A reload in the middle of the run: the page comes back on the run, still following.
    await page.reload();
    await expect(status(page)).toHaveAttribute('data-state', 'connected');
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
      timeout: 20_000,
    });
    const afterReload = (await activeStep(page).getAttribute('data-step-id'))!;
    await expect(activeStep(page)).not.toHaveAttribute('data-step-id', afterReload);
    expect((await serverRun(BACKEND_URL, run.id)).run.state).toBe('running');
    await openTimeline(page);
    const seenBefore = await feed(page);
    expect(seenBefore.count).toBeGreaterThan(3);

    // The network goes away while the run works; the run finishes on the server meanwhile.
    const writes = trackWrites(page);
    await stack.cutNetwork();
    await expect(status(page)).toHaveAttribute('data-state', 'unreachable', { timeout: 20_000 });
    const ended = await waitForRunState(BACKEND_URL, run.id, isTerminal, 60_000);
    expect(ended).toMatchObject({ state: 'completed', result: 'passed' });
    // The page could not have heard of it.
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'running');

    await stack.restoreNetwork();
    await expect(status(page)).toHaveAttribute('data-state', 'connected', { timeout: 30_000 });

    // The result that was produced while the page was cut off is on screen.
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-state', 'completed', {
      timeout: 20_000,
    });
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-result', 'passed');
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary', {
      timeout: 20_000,
    });
    await expect(workspace(page).getByTestId('run-result')).toHaveAttribute(
      'data-result',
      'passed',
    );

    // The server: every step once, in order; one final state; every assertion once.
    const steps = await serverSteps(BACKEND_URL, run.id);
    expect(repeated(steps.map((step) => step.id))).toEqual([]);
    expect(steps.map((step) => step.index)).toEqual(steps.map((_, index) => index));
    expect(steps.filter((step) => step.status !== 'succeeded')).toEqual([]);
    const assertions = await serverAssertions(BACKEND_URL, run.id);
    expect(repeated(assertions.map((assertion) => assertion.id))).toEqual([]);
    const log = await eventLog(BACKEND_URL, 'conversation', conversation);
    expect(repeated(log.map((event) => event.id))).toEqual([]);
    expect(log.map((event) => event.sequence)).toEqual(
      [...log.map((event) => event.sequence)].sort((a, b) => a - b),
    );
    const closings = log.filter(
      (event) => event.type === 'run.state' && isTerminal(event.payload as { state: string }),
    );
    expect(closings).toHaveLength(1);
    // Each step was started exactly once: reconnecting re-read, it did not re-run anything.
    const started = log.filter(
      (event) =>
        event.type === 'run.step.updated' &&
        (event.payload as { status: string }).status === 'running',
    );
    expect(repeated(started.map((event) => event.stepId ?? ''))).toEqual([]);
    expect(started).toHaveLength(steps.length);
    expect(writes.filter((write) => !write.startsWith('PUT /api/preferences/'))).toEqual([]);

    // The page: the lost stretch was read back from the event log, so the list has no hole,
    // no line twice, and every line is an event the server holds.
    await openTimeline(page);
    const recovered = await feed(page);
    await expect(workspace(page).getByTestId('activity-feed')).not.toContainText(GAP_NOTE);
    expect(repeated(recovered.ids)).toEqual([]);
    const known = new Set(log.map((event) => event.id));
    expect(recovered.ids.filter((id) => !known.has(id))).toEqual([]);
    expect(recovered.count).toBeGreaterThan(seenBefore.count);
    // The summary panel is the server's summary.
    const summary = await serverSummary(BACKEND_URL, run.id);
    expect(summary.steps.total).toBe(steps.length);
    await workspace(page).getByTestId('workspace-tab-run-summary').click();
    await expect(workspace(page).getByTestId('run-summary-steps')).toHaveAttribute(
      'data-total',
      String(steps.length),
    );

    // A fresh page builds the same list from the server alone.
    await page.reload();
    await expect(status(page)).toHaveAttribute('data-state', 'connected');
    await openTimeline(page);
    await expect
      .poll(async () => (await feed(page)).count, { timeout: 20_000 })
      .toBe(recovered.count);
    const fresh = await feed(page);
    expect(fresh.ids).toEqual(recovered.ids);
    await expect(workspace(page).getByTestId('activity-feed')).not.toContainText(GAP_NOTE);
    await expect(page.getByTestId('test-run')).toHaveAttribute('data-result', 'passed');
  },
);

/* ---- Measurement ---- */

interface Sample {
  heapMb: number;
  nodes: number;
  listeners: number;
}

const round = (value: number, digits = 1) => Number(value.toFixed(digits));
const median = (values: number[]) =>
  values.length === 0 ? 0 : [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

studioTest(
  'F5-6 measured: memory and interaction latency while a long event stream is followed',
  async ({ page, studio }, testInfo) => {
    studioTest.setTimeout(180_000);
    await createEnvironment(studio.url);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const sample = async (): Promise<Sample> => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { metrics } = await cdp.send('Performance.getMetrics');
      const of = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0;
      return {
        heapMb: round(of('JSHeapUsedSize') / 1_048_576, 2),
        nodes: of('Nodes'),
        listeners: of('JSEventListeners'),
      };
    };

    await startInChat(page, `Uzun akışı izle ${marker('run-long')}`);
    // Event Timing of the real clicks and keys below (the browser's own measure, >= 16 ms).
    await page.evaluate(() => {
      const entries: { name: string; duration: number }[] = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries())
          entries.push({ name: entry.name, duration: entry.duration });
      }).observe({
        type: 'event',
        durationThreshold: 16,
        buffered: true,
      } as PerformanceObserverInit);
      (window as unknown as { studioEvents: typeof entries }).studioEvents = entries;
    });
    const conversation = await conversationId(page);
    const run = await waitForRun(studio.url, conversation, (item) => item.state === 'running');
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'live-browser', {
      timeout: 20_000,
    });
    const start = await sample();

    // Click → the frame that shows the answer: the timeline dock opening and closing.
    const toggle = () =>
      page.evaluate(async () => {
        const dock = document.querySelector('[data-testid="workspace-timeline"]')!;
        const button = dock.querySelector<HTMLElement>('[data-testid="timeline-toggle"]')!;
        const before = dock.getAttribute('data-open');
        const from = performance.now();
        const changed = new Promise<void>((resolve) => {
          const observer = new MutationObserver(() => {
            if (dock.getAttribute('data-open') === before) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(dock, { attributes: true, attributeFilter: ['data-open'] });
        });
        button.click();
        await changed;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        return performance.now() - from;
      });
    const during: number[] = [];
    const heapDuring: number[] = [];
    while (!isTerminal((await serverRun(studio.url, run.id)).run)) {
      during.push(await toggle());
      // Real input as well, for the browser's Event Timing entries.
      await workspace(page).getByTestId('timeline-toggle').click();
      await page.getByTestId('composer-input').pressSequentially('ab', { delay: 20 });
      await page.getByTestId('composer-input').fill('');
      const { metrics } = await cdp.send('Performance.getMetrics');
      heapDuring.push(
        (metrics.find((metric) => metric.name === 'JSHeapUsedSize')?.value ?? 0) / 1_048_576,
      );
      await page.waitForTimeout(250);
      expect(during.length, 'the long run did not end').toBeLessThan(400);
    }
    await expectReply(page, 1, 'completed', 60_000);
    await expect(selectedTab(page)).toHaveAttribute('data-tab-id', 'run-summary');
    const after: number[] = [];
    for (let i = 0; i < 10; i += 1) after.push(await toggle());
    const end = await sample();

    const log = await eventLog(studio.url, 'conversation', conversation);
    const steps = (await serverSummary(studio.url, run.id)).steps.total;
    const timing = await page.evaluate(
      () =>
        (window as unknown as { studioEvents: { name: string; duration: number }[] }).studioEvents,
    );
    const inputs = timing.filter((entry) =>
      ['click', 'pointerdown', 'pointerup', 'keydown', 'keyup', 'input'].includes(entry.name),
    );
    const result = {
      measuredAt: new Date().toISOString(),
      viewport: page.viewportSize(),
      stream: {
        durableEvents: log.length,
        steps,
        lastSequence: log.at(-1)?.sequence,
      },
      memory: {
        heapAtRunStartMb: start.heapMb,
        heapAtRunEndMb: end.heapMb,
        heapGrowthMb: round(end.heapMb - start.heapMb, 2),
        heapPeakDuringMb: round(Math.max(...heapDuring), 2),
        domNodesAtStart: start.nodes,
        domNodesAtEnd: end.nodes,
        listenersAtStart: start.listeners,
        listenersAtEnd: end.listeners,
        source: 'CDP Performance.getMetrics after HeapProfiler.collectGarbage (peak: without)',
      },
      clickToFrameMs: {
        what: 'timeline-toggle click → data-open changed → next animation frame',
        duringStream: {
          samples: during.length,
          median: round(median(during)),
          max: round(Math.max(...during)),
        },
        afterStream: {
          samples: after.length,
          median: round(median(after)),
          max: round(Math.max(...after)),
        },
      },
      eventTiming: {
        what: 'PerformanceObserver type "event" (durationThreshold 16 ms) for real clicks and keys',
        entriesOver16Ms: inputs.length,
        maxDurationMs:
          inputs.length === 0 ? null : Math.max(...inputs.map((entry) => entry.duration)),
        over100Ms: inputs.filter((entry) => entry.duration > 100).length,
      },
    };
    const file = path.join(REPO_ROOT, 'test-results/faz5-olcum.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(result, null, 2)}\n`);
    await testInfo.attach('faz5-olcum.json', {
      body: JSON.stringify(result, null, 2),
      contentType: 'application/json',
    });
    console.log(`[faz5-olcum] ${JSON.stringify(result)}`);

    // The stream was long, and the budgets hold.
    expect(steps).toBeGreaterThan(300);
    expect(log.length).toBeGreaterThan(1200);
    expect(result.memory.heapGrowthMb).toBeLessThan(40);
    // Most of the growth is the conversation's own list of tool calls (one card per call).
    expect(result.memory.domNodesAtEnd).toBeLessThan(20_000);
    expect(result.clickToFrameMs.duringStream.median).toBeLessThan(100);
    expect(result.clickToFrameMs.duringStream.max).toBeLessThan(400);
    expect(result.clickToFrameMs.afterStream.max).toBeLessThan(200);
    expect(result.eventTiming.over100Ms).toBeLessThanOrEqual(2);
  },
);
