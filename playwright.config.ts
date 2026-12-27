import { defineConfig, devices } from '@playwright/test';
import { SINGLE_PORT_URL } from './tests/e2e/helpers/ports.ts';

/**
 * Browser E2E against the PRODUCTION build: global setup runs `./pnpm build`, and every test
 * gets a real server process (`node apps/server/src/main.ts`) with a fresh temp data dir.
 * One worker: the suite owns four ports from STUDIO_E2E_PORT_BASE (default 8911-8914) (see tests/e2e/helpers/ports.ts).
 */
export default defineConfig({
  testDir: 'tests/e2e',
  // FAZ 8 §15: the review package's screenshots overwrite the deliverable set; only on request.
  testIgnore:
    process.env.STUDIO_REVIEW_SCREENSHOTS === '1' ? [] : ['**/47-review-screenshots.spec.ts'],
  outputDir: 'test-results',
  globalSetup: './tests/e2e/global-setup.ts',
  globalTeardown: './tests/e2e/global-teardown.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    baseURL: SINGLE_PORT_URL,
    locale: 'tr-TR',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
