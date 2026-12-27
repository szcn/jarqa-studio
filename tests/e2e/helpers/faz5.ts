import { expect, type Locator, type Page } from '@playwright/test';
import {
  ExecutionEvent,
  RunSummary,
  WorkspaceDraftRevisionsResponse,
} from '../../../packages/contracts/src/index.ts';
import { send } from './chat.ts';
import { workspace } from './faz3.ts';
import { getJson, gotoConnected } from './fixtures.ts';

/**
 * Helpers of the FAZ 5 specs (the workspace next to a conversation that follows a real run).
 * What a test compares the page with is always the server's own answer: the event log, the
 * run's steps / assertions / evidence, the summary, the stored preference.
 */

/** Starts a task the way a user does in Skill Mode: picks the agent, sends the text. */
export async function startInChat(
  page: Page,
  text: string,
  options: { agent?: RegExp; url?: string; recordTabs?: boolean } = {},
): Promise<void> {
  await gotoConnected(page, options.url ?? '/');
  await pickAgent(page, options.agent ?? /UI Test Expert/);
  // The tab recorder goes in before the message: under load the run can pass its first panel
  // before the workspace is even visible to the test.
  if (options.recordTabs === true) await recordTabs(page);
  await send(page, text);
}

export async function pickAgent(page: Page, name: RegExp): Promise<void> {
  await page.getByTestId('agent-picker').click();
  await page.getByRole('option', { name }).click();
}

/* ---- The workspace ---- */

export const selectedTab = (page: Page): Locator =>
  workspace(page).locator('[role="tab"][aria-selected="true"]');
export const followBar = (page: Page): Locator => workspace(page).getByTestId('follow-bar');
export const activeStep = (page: Page): Locator => workspace(page).getByTestId('active-step');

/**
 * Records every panel the workspace brings to the front, in order, from now on (also across
 * panels that are on screen for less than a poll interval).
 */
export async function recordTabs(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: string[] = [];
    const read = () => {
      const id = document
        .querySelector('[data-testid="workspace"] [role="tab"][aria-selected="true"]')
        ?.getAttribute('data-tab-id');
      if (id !== null && id !== undefined && seen.at(-1) !== id) seen.push(id);
    };
    new MutationObserver(read).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-selected'],
    });
    read();
    (window as unknown as { studioTabs: string[] }).studioTabs = seen;
  });
}
export const tabsSeen = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { studioTabs: string[] }).studioTabs);

/* ---- What the server holds ---- */

export type LogScope = 'conversation' | 'run' | 'agentRun';

/** Every durable event of a scope, read the way the page reads it (GET, paged). */
export async function eventLog(
  baseUrl: string,
  scope: LogScope,
  id: string,
): Promise<ExecutionEvent[]> {
  const events: ExecutionEvent[] = [];
  let after = 0;
  for (let page = 0; page < 40; page += 1) {
    const { status, body } = await getJson<{
      items: unknown[];
      lastSequence: number;
      hasMore: boolean;
    }>(
      `${baseUrl}/api/event-log?scope=${scope}&id=${encodeURIComponent(id)}&after=${after}&limit=500`,
    );
    expect(status, `GET /api/event-log ${scope} ${id}`).toBe(200);
    for (const item of body.items) events.push(ExecutionEvent.parse(item));
    if (!body.hasMore) return events;
    after = events.at(-1)?.sequence ?? body.lastSequence;
  }
  throw new Error('event log did not end within 40 pages');
}

export async function serverSummary(baseUrl: string, runId: string): Promise<RunSummary> {
  const { status, body } = await getJson(`${baseUrl}/api/test-runs/${runId}/summary`);
  expect(status, 'GET run summary').toBe(200);
  return RunSummary.parse(body);
}

export async function serverRevisions(baseUrl: string, draftId: string) {
  const { status, body } = await getJson(`${baseUrl}/api/workspace-drafts/${draftId}/revisions`);
  expect(status, 'GET draft revisions').toBe(200);
  return WorkspaceDraftRevisionsResponse.parse(body).items;
}

/** A preference of the conversation's own scope (`workspace:<conversation>`), or null. */
export async function conversationPreference(
  baseUrl: string,
  conversationId: string,
  key: 'followMode' | 'pinnedPanel' | 'layout',
): Promise<unknown> {
  const scope = encodeURIComponent(`workspace:${conversationId}`);
  const { status, body } = await getJson<{ values: Record<string, unknown> }>(
    `${baseUrl}/api/preferences/${scope}`,
  );
  return status === 200 ? (body?.values?.[key] ?? null) : null;
}

/** Ids that occur more than once. */
export function repeated(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const id of ids) (seen.has(id) ? twice : seen).add(id);
  return [...twice];
}
