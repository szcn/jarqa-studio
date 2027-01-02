import { expect, type Locator, type Page } from '@playwright/test';
import {
  AssertionListResponse,
  Environment,
  EnvironmentListResponse,
  EvidenceListResponse,
  RunStepListResponse,
  TestRunDetailResponse,
  TestRunListResponse,
  type TestRun,
} from '../../../packages/contracts/src/index.ts';
import { startTargetApp, type TargetApp } from '../../fixtures/target-app/server.ts';
import { getJson } from './fixtures.ts';
import { postJson } from './faz3.ts';
import { HOST } from './ports.ts';
import { isListening, waitUntilFree } from './server.ts';

/**
 * Helpers of the FAZ 4 specs (runs, live browser, evidence, API inspector, environments,
 * questions). The server is the scripted one with the REAL execution engine: a run marker
 * (`[[run-login:<baseUrl>]]`, see test-server.ts) makes the agent `ui-test-expert` drive the
 * real browser and real HTTP against the fixture application "Pazar", which each spec starts on
 * TARGET_PORT. Only the model is scripted; every run, step, assertion, frame and piece of
 * evidence a test reads is what the server really produced.
 */

/**
 * The fixture application's port (the only one these specs use) and the spare port. Two
 * sessions run E2E side by side, so both can be moved: `STUDIO_E2E_TARGET_PORT` and
 * `STUDIO_E2E_SPARE_PORT` (defaults 8899 and 8898; the main session uses 8894 and 8892).
 */
export const TARGET_PORT = Number(process.env.STUDIO_E2E_TARGET_PORT ?? 8899);
export const SPARE_PORT = Number(process.env.STUDIO_E2E_SPARE_PORT ?? 8898);
export const TARGET_URL = `http://${HOST}:${TARGET_PORT}`;
/** The address `[[run-env-ask]]` asks approval for (the spare port; nothing listens there). */
export const SPARE_URL = `http://${HOST}:${SPARE_PORT}`;
export const RUN_AGENT = 'ui-test-expert';
/** The seeded account of the fixture application (tests/fixtures/target-app/README.md). */
export const TARGET_EMAIL = 'ayse@example.test';
export const TARGET_PASSWORD = 'Pazar123!';

export type RunMarkerName =
  | 'run-login'
  | 'run-login-fail'
  | 'run-login-fail-verified'
  | 'run-public-fail'
  | 'run-two'
  | 'run-mixed'
  | 'run-long'
  | 'run-planned'
  | 'run-reader'
  | 'run-no-browser'
  | 'run-api'
  | 'run-api-auth'
  | 'run-ask'
  | 'run-env-ask'
  | 'run-slow'
  | 'run-hold'
  | 'run-unknown-env';
export const marker = (name: RunMarkerName, baseUrl = TARGET_URL) => `[[${name}:${baseUrl}]]`;

const TERMINAL = ['completed', 'cancelled', 'failed', 'error'];
export const isTerminal = (run: Pick<TestRun, 'state'>) => TERMINAL.includes(run.state);

/** Starts "Pazar" on TARGET_PORT; refuses when something else already listens there. */
export async function startTarget(): Promise<TargetApp> {
  if (await isListening(TARGET_PORT)) {
    throw new Error(`Port ${TARGET_PORT} is already in use; refusing to start the target app`);
  }
  return startTargetApp({ port: TARGET_PORT });
}

export async function stopTarget(target: TargetApp | undefined): Promise<void> {
  await target?.close();
  await waitUntilFree(TARGET_PORT);
}

/* ---- What the server holds ---- */

async function read<T>(url: string, schema: { parse(value: unknown): T }): Promise<T> {
  const { status, body } = await getJson(url);
  expect(status, `GET ${new URL(url).pathname}`).toBe(200);
  return schema.parse(body);
}

export const serverRuns = async (baseUrl: string, conversationId?: string) =>
  (
    await read(
      `${baseUrl}/api/test-runs${conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''}`,
      TestRunListResponse,
    )
  ).items;
export const serverRun = (baseUrl: string, runId: string) =>
  read(`${baseUrl}/api/test-runs/${encodeURIComponent(runId)}`, TestRunDetailResponse);
export const serverSteps = async (baseUrl: string, runId: string) =>
  (
    await read(
      `${baseUrl}/api/test-runs/${encodeURIComponent(runId)}/steps?limit=200`,
      RunStepListResponse,
    )
  ).items;
export const serverAssertions = async (baseUrl: string, runId: string) =>
  (
    await read(
      `${baseUrl}/api/test-runs/${encodeURIComponent(runId)}/assertions?limit=200`,
      AssertionListResponse,
    )
  ).items;
export const serverEvidence = async (baseUrl: string, runId: string) =>
  (
    await read(
      `${baseUrl}/api/test-runs/${encodeURIComponent(runId)}/evidence`,
      EvidenceListResponse,
    )
  ).items;
export const serverEnvironments = async (baseUrl: string) =>
  (await read(`${baseUrl}/api/environments`, EnvironmentListResponse)).items;

/** Registers the fixture application as an environment the agent may run against. */
export async function createEnvironment(
  baseUrl: string,
  over: Partial<{
    name: string;
    baseUrl: string;
    kind: Environment['kind'];
    allowWrites: boolean;
    extraOrigins: string[];
  }> = {},
): Promise<Environment> {
  const { status, body } = await postJson(`${baseUrl}/api/environments`, {
    name: 'Pazar (yerel)',
    baseUrl: TARGET_URL,
    extraOrigins: [],
    kind: 'local',
    allowWrites: true,
    ...over,
  });
  expect(status, `POST /api/environments ${JSON.stringify(body)}`).toBe(201);
  return Environment.parse(body);
}

/**
 * Starts a conversation with `ui-test-expert` whose first message is `text` (a run marker), the
 * way the composer does, and returns the conversation id. Test setup: the test that starts a
 * run from the page itself uses the composer.
 */
export async function startConversation(baseUrl: string, text: string): Promise<string> {
  const { status, body } = await postJson<{ conversation: { id: string } }>(
    `${baseUrl}/api/conversations`,
    { text, clientRequestId: crypto.randomUUID(), agentId: RUN_AGENT },
  );
  expect(status, `POST /api/conversations ${JSON.stringify(body)}`).toBeLessThan(300);
  return body.conversation.id;
}

/**
 * One read of a poll. `expect.poll` fails AT ONCE when its callback throws, so a transient
 * connection error (Node's `fetch failed`: e.g. a keep-alive socket the server closed as the
 * request went out) would end the test although the next poll would have read fine. Such an
 * error is one more poll (`undefined`); a server that is really gone still fails the poll at its
 * deadline, and every other error (a non-200, a schema mismatch) still fails at once.
 */
async function polled<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof TypeError && err.message === 'fetch failed') return undefined;
    throw err;
  }
}

/** Waits until the conversation has a run that satisfies `until`, and returns it. */
export async function waitForRun(
  baseUrl: string,
  conversationId: string,
  until: (run: TestRun) => boolean = () => true,
  timeout = 45_000,
): Promise<TestRun> {
  let found: TestRun | undefined;
  await expect
    .poll(
      async () => {
        found = (await polled(() => serverRuns(baseUrl, conversationId)))?.find(until);
        return found !== undefined;
      },
      { timeout, intervals: [100, 200, 300] },
    )
    .toBe(true);
  return found!;
}

/** Starts a scripted run and returns it as soon as the server has created it. */
export async function startRun(
  baseUrl: string,
  name: RunMarkerName,
  until: (run: TestRun) => boolean = () => true,
): Promise<TestRun & { conversationId: string }> {
  const conversationId = await startConversation(baseUrl, marker(name));
  const run = await waitForRun(baseUrl, conversationId, until);
  return { ...run, conversationId };
}

/** Starts a scripted run and waits until it has ended. */
export const finishedRun = (baseUrl: string, name: RunMarkerName) =>
  startRun(baseUrl, name, isTerminal);

/** Waits (on the server) until the run satisfies `until`. */
export async function waitForRunState(
  baseUrl: string,
  runId: string,
  until: (run: TestRun) => boolean,
  timeout = 45_000,
): Promise<TestRun> {
  let run: TestRun | undefined;
  await expect
    .poll(
      async () => {
        const detail = await polled(() => serverRun(baseUrl, runId));
        if (detail === undefined) return false;
        run = detail.run;
        return until(run);
      },
      { timeout, intervals: [100, 200, 300] },
    )
    .toBe(true);
  return run!;
}

/** Stops a run over the API (test cleanup, or "someone else stopped it"); returns the status. */
export async function stopRun(baseUrl: string, runId: string): Promise<number> {
  const response = await fetch(`${baseUrl}/api/test-runs/${encodeURIComponent(runId)}/stop`, {
    method: 'POST',
  });
  await response.arrayBuffer();
  return response.status;
}

/* ---- The run screen ---- */

export const runPage = (page: Page): Locator => page.getByTestId('run-page');
export const statusBar = (page: Page): Locator => page.getByTestId('run-status-bar');
export const barState = (page: Page): Locator => statusBar(page).getByTestId('run-state');
export const barResult = (page: Page): Locator => statusBar(page).getByTestId('run-result');

/** Brings the run's panel of `kind` to the front with the run screen's own button. */
export async function openRunPanel(
  page: Page,
  kind: 'live_browser' | 'execution_timeline' | 'test_matrix' | 'evidence_viewer' | 'api_inspector',
): Promise<void> {
  await page.getByTestId(`run-open-${kind}`).click();
}

/**
 * Waits until every toast on screen has finished fading in (or none is left): a contrast check
 * must not measure a half-transparent notice.
 */
export async function toastsSettled(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page
        .getByTestId('toast')
        .evaluateAll((nodes) =>
          nodes.every(
            (node) =>
              getComputedStyle(node).opacity === '1' &&
              node.getAnimations({ subtree: true }).length === 0,
          ),
        ),
    )
    .toBe(true);
}

/** Everything the page keeps or shows that could hold `secret`. */
export function pageHolds(page: Page, secret: string) {
  return page.evaluate((value) => {
    const dump = (storage: Storage) =>
      Object.entries({ ...storage })
        .map(([name, text]) => `${name}=${String(text)}`)
        .join('\n');
    const fields = [...document.querySelectorAll('input, textarea')]
      .map((el) => (el as HTMLInputElement).value)
      .join('\n');
    return {
      dom: document.documentElement.outerHTML.includes(value),
      fields: fields.includes(value),
      local: dump(localStorage).includes(value),
      session: dump(sessionStorage).includes(value),
      cookie: document.cookie.includes(value),
      history: JSON.stringify(history.state ?? null).includes(value),
    };
  }, secret);
}
export const HOLDS_NOTHING = {
  dom: false,
  fields: false,
  local: false,
  session: false,
  cookie: false,
  history: false,
};
