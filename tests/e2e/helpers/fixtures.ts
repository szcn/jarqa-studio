import { test as base, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { SINGLE_PORT } from './ports.ts';
import { makeDataDir, removeDataDir, REPO_ROOT, startBackend, type Backend } from './server.ts';

/**
 * Where screenshots go. By default under test-results/ (outside git), so an ordinary run never
 * dirties the working tree. STUDIO_UPDATE_SCREENSHOTS=1 writes the deliverable set to
 * docs/screenshots/phase-NN instead, NN from STUDIO_SCREENSHOT_PHASE (default 01).
 */
function screenshotDir(): string {
  if (process.env.STUDIO_UPDATE_SCREENSHOTS !== '1') {
    return path.join(REPO_ROOT, 'test-results/screenshots');
  }
  const phase = process.env.STUDIO_SCREENSHOT_PHASE ?? '01';
  if (!/^\d{2}$/.test(phase)) {
    throw new Error(`STUDIO_SCREENSHOT_PHASE must be two digits (e.g. 02), got "${phase}"`);
  }
  return path.join(REPO_ROOT, `docs/screenshots/phase-${phase}`);
}
export const SCREENSHOT_DIR = screenshotDir();

/** Everything a healthy page must not produce. */
export interface PageIssues {
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  badResponses: string[];
  all(): string[];
}

export function trackIssues(page: Page): PageIssues {
  const issues: PageIssues = {
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
    badResponses: [],
    all() {
      return [
        ...this.consoleErrors.map((m) => `console.error: ${m}`),
        ...this.pageErrors.map((m) => `pageerror: ${m}`),
        ...this.failedRequests.map((m) => `requestfailed: ${m}`),
        ...this.badResponses.map((m) => `response: ${m}`),
      ];
    },
  };
  page.on('console', (message) => {
    if (message.type() === 'error') issues.consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => issues.pageErrors.push(error.message));
  page.on('requestfailed', (request) =>
    issues.failedRequests.push(
      `${request.method()} ${new URL(request.url()).pathname} ${request.failure()?.errorText ?? ''}`,
    ),
  );
  page.on('response', (response) => {
    if (response.status() >= 400) {
      issues.badResponses.push(
        `${response.request().method()} ${new URL(response.url()).pathname} -> ${response.status()}`,
      );
    }
  });
  return issues;
}

interface Fixtures {
  /**
   * Extra environment for the test's server, set with `test.use({ studioEnv: {...} })`: e.g.
   * STUDIO_TEST_PROVIDER_STATE (see test-server.ts) or STUDIO_LOG_LEVEL.
   */
  studioEnv: Record<string, string>;
  /**
   * FAZ 7: `test.use({ studioJira: true })` also starts the mock Jira (`studio.jira`) and runs
   * the server in Jira test mode with an in-memory secret store. Off by default.
   */
  studioJira: boolean;
  /** Real server on the single production port with a fresh temp data dir, one per test. */
  studio: Backend;
  /** Console errors, page errors and failed/4xx/5xx requests seen by `page`. */
  issues: PageIssues;
}

export const test = base.extend<Fixtures>({
  studioEnv: [{}, { option: true }],
  studioJira: [false, { option: true }],
  studio: async ({ studioEnv, studioJira }, use, testInfo) => {
    const dataDir = await makeDataDir();
    let backend: Backend | undefined;
    try {
      backend = await startBackend({
        port: SINGLE_PORT,
        dataDir,
        env: studioEnv,
        ...(studioJira ? { jira: true } : {}),
      });
      await use(backend);
    } finally {
      if (backend && testInfo.status !== testInfo.expectedStatus) {
        await testInfo.attach('server-output', {
          body: backend.output(),
          contentType: 'text/plain',
        });
      }
      await backend?.stop();
      await removeDataDir(dataDir);
    }
  },
  // Any test that opens a page gets its own server: `page` depends on it.
  page: async ({ page, studio: _studio }, use) => {
    await use(page);
  },
  issues: async ({ page }, use) => {
    await use(trackIssues(page));
  },
});

export { expect };

/** The app is "up" for a user once the status pill says connected (health ok + event channel). */
export async function waitConnected(page: Page): Promise<void> {
  await expect(page.getByTestId('connection-status')).toHaveAttribute('data-state', 'connected');
}

export async function gotoConnected(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await waitConnected(page);
}

export async function getJson<T = unknown>(url: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
}

export async function putJson(url: string, body: unknown): Promise<number> {
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.status;
}
