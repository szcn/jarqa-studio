import type { Locator, Page } from '@playwright/test';
import path from 'node:path';
import { TaskSelection, WorkspaceDraft } from '../../packages/contracts/src/index.ts';
import { conversationId, exchange } from './helpers/chat.ts';
import { activePanel, serverWorkspace } from './helpers/faz3.ts';
import { unexpectedIssues } from './helpers/faz8.ts';
import { DRAFT_AGENT, DRAFT_AGENT_NAME } from './helpers/fixture-library.ts';
import {
  expect,
  getJson,
  gotoConnected,
  SCREENSHOT_DIR,
  test,
  type PageIssues,
} from './helpers/fixtures.ts';

/**
 * FAZ 8 §6 (paket B, real selection service): the selection says why each agent was chosen
 * (`rationale`, numbers only; no data yet is said so), and in single-agent mode the user puts
 * another agent in its place (`PUT /api/selections/:id/agents/:agentId`). The server checks the
 * new agent: one that cannot run is refused (409 `agent_unusable`); going back to the suggested
 * agent clears the override. The selection itself is the scripted structured answer
 * (helpers/test-server.ts). Screenshots: `STUDIO_UPDATE_SCREENSHOTS=1 STUDIO_SCREENSHOT_PHASE=08`.
 */

test.use({ studioEnv: { STUDIO_E2E_FAZ8: '1' } });
test.describe.configure({ timeout: 90_000 });

const shot = (name: string) => path.join(SCREENSHOT_DIR, `faz8-${name}-1440x900.png`);

async function picture(page: Page, name: string, target: Locator): Promise<void> {
  await target.evaluate((node) => node.scrollIntoView({ block: 'nearest' }));
  await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: shot(name) });
}

const EXPECTED = [
  // The refusal the spec provokes on purpose.
  /^response: PUT \/api\/selections\/[^/]+\/agents\/[^/]+ -> 409$/,
  /^requestfailed: GET \/api\/.* net::ERR_ABORTED$/,
];
const unexpected = (issues: PageIssues) => unexpectedIssues(issues, EXPECTED);

async function selectFor(page: Page, task: string): Promise<void> {
  await page.getByTestId('composer-input').fill(task);
  await page.getByTestId('composer-more').click();
  await page.getByRole('menuitem', { name: /ajan ve skill seç/i }).click();
}

async function serverSelection(baseUrl: string, conversation: string): Promise<TaskSelection> {
  const [draft] = (await serverWorkspace(baseUrl, conversation)).drafts.filter(
    (item) => item.kind === 'selection',
  );
  expect(draft).toBeDefined();
  const { body } = await getJson(`${baseUrl}/api/workspace-drafts/${draft!.id}`);
  return TaskSelection.parse(JSON.parse(WorkspaceDraft.parse(body).content));
}

test('selection: the rationale of the single agent, its change by the user, 409 agent_unusable, and back to the suggestion', async ({
  page,
  studio,
  issues,
}) => {
  // A user agent (a built-in one cannot be switched off), used below for agent_unusable.
  const created = await fetch(`${studio.url}/api/agents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ markdown: DRAFT_AGENT }),
  });
  expect(created.status).toBe(201);
  await created.arrayBuffer();
  await gotoConnected(page, '/');
  await exchange(page, 'Giriş formunu test etmek istiyorum', 1);
  const conversation = await conversationId(page);
  await selectFor(page, 'Giriş formunun doğrulamasını test et');

  const panel = activePanel(page).getByTestId('task-selection');
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await expect(panel).toContainText('Tek ajan');
  const selection = await serverSelection(studio.url, conversation);
  expect(selection.mode).toBe('single_agent');
  const suggested = selection.agents[0]!;
  expect(suggested.agentId).toBe('ui-test-expert');
  expect(suggested.rationale).toBeDefined();

  // Why: the short summary, the facts on demand, and no performance yet said as such.
  const agents = panel.getByTestId('selection-agents');
  await expect(agents.getByTestId('agent-rationale-summary')).toContainText(
    suggested.rationale!.summary,
  );
  await expect(agents.getByTestId('agent-performance')).toHaveAttribute('data-state', 'none');
  await expect(agents.getByTestId('agent-performance')).toContainText('henüz veri yok');
  await agents.getByTestId('agent-rationale-toggle').click();
  const details = agents.getByTestId('agent-rationale-details');
  await expect(details).toBeVisible();
  await expect(details.getByTestId('agent-rationale-model')).toHaveAttribute(
    'data-fit',
    suggested.rationale!.model.fit,
  );
  await expect(details).toContainText('browser.open');
  await picture(page, 'task-selection', panel);

  // The user puts another agent in its place: the server's selection says who and why.
  const change = panel.getByTestId('selection-agent-change');
  await change.getByRole('combobox').click();
  await page.getByRole('option', { name: /Skill Architect/ }).click();
  await change.getByTestId('selection-agent-submit').click();
  await expect(panel.getByTestId('selection-agent-change')).toHaveAttribute(
    'data-agent',
    'skill-architect',
  );
  await expect(agents.getByTestId('agent-rationale-override')).toContainText('ui-test-expert');
  await expect(agents.getByTestId('agent-rationale-summary')).toContainText('Kullanıcı seçti');
  const changed = await serverSelection(studio.url, conversation);
  expect(changed.agents[0]).toMatchObject({
    agentId: 'skill-architect',
    override: { previousAgentId: 'ui-test-expert' },
  });

  // An agent that stops being usable while the user picks it: 409 agent_unusable, in words.
  await panel.getByTestId('selection-agent-change').getByRole('combobox').click();
  await page.getByRole('option', { name: /Login Expert/ }).click();
  await expect(panel.getByTestId('selection-agent-change').getByRole('combobox')).toContainText(
    'Login Expert',
  );
  let disabledStatus = 0;
  await page.route('**/api/selections/*/agents/*', async (route) => {
    const disabled = await fetch(`${studio.url}/api/agents/${DRAFT_AGENT_NAME}/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    disabledStatus = disabled.status;
    await disabled.arrayBuffer();
    await route.continue();
  });
  await panel.getByTestId('selection-agent-submit').click();
  await expect.poll(() => disabledStatus).toBe(200);
  await expect(panel.getByTestId('selection-agent-error')).toContainText(
    'Bu ajan şu an çalıştırılamıyor; seçim değişmedi.',
  );
  await page.unroute('**/api/selections/*/agents/*');
  expect((await serverSelection(studio.url, conversation)).agents[0]!.agentId).toBe(
    'skill-architect',
  );

  // Back to the suggested agent: the override is cleared.
  await panel.getByTestId('selection-agent-change').getByRole('combobox').click();
  await page.getByRole('option', { name: /UI Test Expert/ }).click();
  await panel.getByTestId('selection-agent-submit').click();
  await expect(panel.getByTestId('selection-agent-change')).toHaveAttribute(
    'data-agent',
    'ui-test-expert',
  );
  await expect(agents.getByTestId('agent-rationale-override')).toHaveCount(0);
  const back = await serverSelection(studio.url, conversation);
  expect(back.agents[0]!.agentId).toBe('ui-test-expert');
  expect(back.agents[0]!.override ?? null).toBeNull();

  expect(unexpected(issues)).toEqual([]);
});
