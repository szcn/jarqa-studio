import { expect, type Locator, type Page } from '@playwright/test';
import {
  JiraConnection,
  JiraConnectionListResponse,
  JiraDefectDraft,
  JiraIssueRead,
  JiraRunLink,
  JiraWriteApprovalListResponse,
  type TestRun,
} from '../../../packages/contracts/src/index.ts';
import {
  CANARY,
  MOCK_EMAIL,
  MOCK_PAT,
  MOCK_SCOPED_TOKEN,
  MOCK_TOKEN,
  type JiraMock,
} from '../../fixtures/jira-mock/server.ts';
import { serverConversation } from './chat.ts';
import { postJson } from './faz3.ts';
import {
  isTerminal,
  marker,
  RUN_AGENT,
  startConversation,
  waitForRun,
  type RunMarkerName,
} from './faz4.ts';
import { getJson } from './fixtures.ts';
import type { Backend } from './server.ts';

/**
 * Helpers of the FAZ 7 specs (Jira connection, reading an issue in the conversation, the Jira
 * panel, the report's Jira source, the local defect draft and its guarded write). The server
 * is the scripted one in Jira test mode; Jira is the mock of `tests/fixtures/jira-mock`
 * (`studio.jira`), started by `test.use({ studioJira: true })`. No real Jira and no real
 * Claude is ever reached. What a test compares the page with is the server's own answer, and
 * what it says about Jira is what the mock recorded.
 */

export {
  CANARY,
  MOCK_CLOUD_ID,
  MOCK_EMAIL,
  MOCK_EXPIRED_TOKEN,
  MOCK_FORBIDDEN_TOKEN,
  MOCK_PAT,
  MOCK_SCOPED_NOSCOPE_TOKEN,
  MOCK_SCOPED_TOKEN,
  MOCK_TOKEN,
} from '../../fixtures/jira-mock/server.ts';

/** Every planted secret of DEMO-3; none may reach the page, an export or a log. */
export const CANARIES: readonly string[] = Object.values(CANARY);
/** The mock tokens: a token typed into the page must be nowhere afterwards. */
export const MOCK_TOKENS: readonly string[] = [MOCK_TOKEN, MOCK_PAT, MOCK_SCOPED_TOKEN];

/** The mock of this test's server (`studioJira: true`). */
export function mockOf(studio: Backend): JiraMock {
  if (studio.jira === undefined)
    throw new Error('This test needs `test.use({ studioJira: true })`');
  return studio.jira;
}

/* ---- What the server holds ---- */

async function read<T>(url: string, schema: { parse(value: unknown): T }): Promise<T> {
  const { status, body } = await getJson(url);
  expect(status, `GET ${new URL(url).pathname}`).toBe(200);
  return schema.parse(body);
}

export const serverJiraConnections = async (baseUrl: string) =>
  (await read(`${baseUrl}/api/jira/connections`, JiraConnectionListResponse)).items;
export const serverRunLink = (baseUrl: string, runId: string) =>
  read(`${baseUrl}/api/test-runs/${encodeURIComponent(runId)}/jira`, JiraRunLink);
export const serverDraft = (baseUrl: string, draftId: string) =>
  read(`${baseUrl}/api/jira/defect-drafts/${encodeURIComponent(draftId)}`, JiraDefectDraft);
export const serverApprovals = async (baseUrl: string, draftId: string) =>
  (
    await read(
      `${baseUrl}/api/jira/defect-drafts/${encodeURIComponent(draftId)}/approvals`,
      JiraWriteApprovalListResponse,
    )
  ).items;

export type ConnectionKind = 'cloud' | 'scoped' | 'data_center';

/** Adds a connection to the mock over the API (test setup; the page's own form is in spec 30). */
export async function addConnection(
  studio: Backend,
  kind: ConnectionKind = 'cloud',
  over: { accountLabel?: string; token?: string; writes?: boolean; baseUrl?: string } = {},
): Promise<JiraConnection> {
  const baseUrl = over.baseUrl ?? mockOf(studio).url;
  const body =
    kind === 'data_center'
      ? { deployment: 'data_center', authMethod: 'pat', token: over.token ?? MOCK_PAT }
      : {
          deployment: 'cloud',
          authMethod: kind === 'scoped' ? 'scoped_api_token' : 'api_token',
          email: MOCK_EMAIL,
          token: over.token ?? (kind === 'scoped' ? MOCK_SCOPED_TOKEN : MOCK_TOKEN),
        };
  const answer = await postJson(`${studio.url}/api/jira/connections`, {
    baseUrl,
    accountLabel: over.accountLabel ?? 'Sahte Jira',
    ...body,
  });
  expect(answer.status, `POST /api/jira/connections ${JSON.stringify(answer.body)}`).toBe(201);
  let connection = JiraConnection.parse(answer.body);
  if (over.writes) {
    const response = await fetch(`${studio.url}/api/jira/connections/${connection.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ writesEnabled: true }),
    });
    expect(response.status, 'PATCH writesEnabled').toBe(200);
    connection = JiraConnection.parse(await response.json());
  }
  return connection;
}

/** Reads an issue over the API, into a conversation when one is given (it becomes its focus). */
export async function readIssue(
  baseUrl: string,
  ref: string,
  options: { conversationId?: string; connectionId?: string } = {},
): Promise<JiraIssueRead> {
  const answer = await postJson(`${baseUrl}/api/jira/issues/read`, { ref, ...options });
  expect(answer.status, `POST /api/jira/issues/read ${JSON.stringify(answer.body)}`).toBe(201);
  return JiraIssueRead.parse(answer.body);
}

/** Waits until the conversation's last message is a finished reply (the next one can be sent). */
export async function replySettled(baseUrl: string, conversationId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const last = (await serverConversation(baseUrl, conversationId)).messages.at(-1);
        return last?.role === 'assistant' ? last.status : 'waiting';
      },
      { timeout: 20_000, intervals: [100, 200, 300] },
    )
    .toBe('completed');
}

export async function sendMessage(
  baseUrl: string,
  conversationId: string,
  text: string,
): Promise<void> {
  const answer = await postJson(
    `${baseUrl}/api/conversations/${encodeURIComponent(conversationId)}/messages`,
    { text, clientRequestId: crypto.randomUUID() },
  );
  expect(answer.status, `POST messages ${JSON.stringify(answer.body)}`).toBeLessThan(300);
}

export interface LinkedRun {
  run: TestRun;
  conversationId: string;
  read: JiraIssueRead;
  link: JiraRunLink;
}

/**
 * A finished run that is linked to a Jira issue, made the way a user makes one: a conversation
 * whose focus is the issue (read from the mock), then a scripted run in that conversation. The
 * run's tests name the issue's first explicit criterion (`[[req:…]]`), so the criterion → test →
 * assertion → evidence trace is the engine's own record.
 */
export async function linkedRun(
  studio: Backend,
  options: { key?: string; name?: RunMarkerName; connectionId?: string; trace?: boolean } = {},
): Promise<LinkedRun> {
  const { key = 'DEMO-1', name = 'run-public-fail', trace = true } = options;
  const conversationId = await startConversation(studio.url, `${key} kaydını test edelim`);
  await replySettled(studio.url, conversationId);
  const read = await readIssue(studio.url, key, {
    conversationId,
    ...(options.connectionId ? { connectionId: options.connectionId } : {}),
  });
  const criterion = read.criteria.find((item) => item.kind === 'explicit');
  const req = trace && criterion ? ` [[req:${criterion.id}]]` : '';
  await sendMessage(studio.url, conversationId, `${marker(name)}${req}`);
  const run = await waitForRun(studio.url, conversationId, isTerminal);
  const link = await serverRunLink(studio.url, run.id);
  expect(link.issueKey, 'the run is linked to the focus issue').toBe(key);
  return { run, conversationId, read, link };
}

export { RUN_AGENT };

/* ---- The page ---- */

/** The Jira card of the Connections page. */
export const jiraCard = (page: Page): Locator => page.getByTestId('jira-panel');
export const connectionRow = (page: Page, id: string): Locator =>
  page.getByTestId(`jira-connection-${id}`);

/** Picks a credential kind in the add form by its visible label. */
export async function pickKind(page: Page, label: RegExp): Promise<void> {
  await page.getByTestId('jira-add-kind').click();
  await page.getByRole('option', { name: label }).click();
}

export const KIND = {
  cloud: /Jira Cloud: e-posta \+ API belirteci$/,
  scoped: /kapsamlı API belirteci/,
  data_center: /Data Center/,
} as const;

/** Fills and submits the add form of the Jira card; the card must be open on /connections. */
export async function addInPage(
  page: Page,
  options: { kind: ConnectionKind; baseUrl: string; label: string; token: string; email?: string },
): Promise<void> {
  await page.getByTestId('jira-add-open').click();
  if (options.kind !== 'cloud') await pickKind(page, KIND[options.kind]);
  await page.getByTestId('jira-add-url').fill(options.baseUrl);
  await page.getByTestId('jira-add-label').fill(options.label);
  if (options.kind !== 'data_center')
    await page.getByTestId('jira-add-email').fill(options.email ?? MOCK_EMAIL);
  await page.getByTestId('jira-add-token').fill(options.token);
  await page.getByTestId('jira-add-submit').click();
}

/** Types a text into the composer without sending it (the mention bar reads it). */
export async function typeInComposer(page: Page, text: string): Promise<void> {
  await page.getByTestId('composer-input').fill(text);
}

/** Reads the one issue the mention bar offers, from the page. */
export async function readFromMention(page: Page, key: string): Promise<void> {
  const mention = page.getByTestId('jira-mention').filter({ hasText: key });
  await expect(mention).toHaveAttribute('data-status', /resolved|ambiguous/);
  await mention.getByTestId('jira-mention-read').click();
}

export const jiraCards = (page: Page): Locator => page.getByTestId('jira-card');
export const jiraAttempts = (page: Page): Locator => page.getByTestId('jira-attempt');

/**
 * Every clickable address on the page that is not the app's own: an `a[href]` that leaves the
 * Studio origin. Jira text never produces one; the only allowed ones are the links Studio
 * itself builds to the registered site (`allowed` origins).
 */
export function foreignLinks(page: Page, allowed: readonly string[] = []): Promise<string[]> {
  return page.evaluate(
    (ok) =>
      [...document.querySelectorAll<HTMLAnchorElement>('a[href]')]
        .map((link) => link.href)
        .filter((href) => {
          try {
            const url = new URL(href);
            return url.origin !== location.origin && !ok.includes(url.origin);
          } catch {
            return true;
          }
        }),
    [...allowed],
  );
}

/** Which of `values` the page shows or keeps anywhere (DOM, fields, storage, history). */
export function pageKeeps(page: Page, values: readonly string[]): Promise<string[]> {
  return page.evaluate(
    (needles) => {
      const dump = (storage: Storage) =>
        Object.entries({ ...storage })
          .map(([name, text]) => `${name}=${String(text)}`)
          .join('\n');
      const fields = [...document.querySelectorAll('input, textarea')]
        .map((el) => (el as HTMLInputElement).value)
        .join('\n');
      const all = [
        document.documentElement.outerHTML,
        fields,
        dump(localStorage),
        dump(sessionStorage),
        document.cookie,
        JSON.stringify(history.state ?? null),
      ].join('\n');
      return needles.filter((needle) => all.includes(needle));
    },
    [...values],
  );
}

/** Collects what the browser receives and sends for a later scan (responses, frames, console). */
export function wiretap(page: Page) {
  const responses: string[] = [];
  const frames: string[] = [];
  const sentFrames: string[] = [];
  const consoleText: string[] = [];
  const requests: { method: string; path: string; body: string; url: string }[] = [];
  const pending: Promise<unknown>[] = [];
  page.on('response', (response) => {
    if (!new URL(response.url()).pathname.startsWith('/api/')) return;
    pending.push(
      response.text().then(
        (text) => responses.push(`${response.url()} ${text}`),
        () => undefined,
      ),
    );
  });
  page.on('websocket', (socket) => {
    socket.on('framereceived', (frame) => frames.push(String(frame.payload)));
    socket.on('framesent', (frame) => sentFrames.push(String(frame.payload)));
  });
  page.on('console', (message) => consoleText.push(message.text()));
  page.on('request', (request) =>
    requests.push({
      method: request.method(),
      path: new URL(request.url()).pathname,
      body: request.postData() ?? '',
      url: request.url(),
    }),
  );
  return {
    responses,
    frames,
    sentFrames,
    consoleText,
    requests,
    async settled() {
      await Promise.all(pending);
    },
    /** Requests whose address or body carried `value`. */
    carrying(value: string): string[] {
      return requests
        .filter((request) => request.body.includes(value) || request.url.includes(value))
        .map((request) => `${request.method} ${request.path}`);
    },
    /** Where any of `values` was received or logged (never: where it was sent). */
    received(values: readonly string[]): string[] {
      const hit = (text: string) => values.some((value) => text.includes(value));
      return [
        ...responses.filter(hit).map((text) => `response ${text.slice(0, 160)}`),
        ...frames.filter(hit).map((text) => `frame ${text.slice(0, 160)}`),
        ...sentFrames.filter(hit).map((text) => `sent frame ${text.slice(0, 160)}`),
        ...consoleText.filter(hit).map((text) => `console ${text.slice(0, 160)}`),
      ];
    },
  };
}
