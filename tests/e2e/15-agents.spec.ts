import type { Page } from '@playwright/test';
import { AgentRunListResponse } from '../../packages/contracts/src/index.ts';
import { blocking, scan } from './helpers/axe.ts';
import {
  agentFile,
  agentTab,
  expectNoSidewaysScroll,
  expectSameDocument,
  markDocument,
  serverAgent,
  serverAgents,
  serverSkill,
  skillTab,
  statusOf,
} from './helpers/faz3.ts';
import { expect, getJson, gotoConnected, test, waitConnected } from './helpers/fixtures.ts';
import { SINGLE_PORT } from './helpers/ports.ts';
import { startBackend } from './helpers/server.ts';

/**
 * FAZ 3 — the agent library, the agent editor and trial runs, in a real browser against the
 * real server (scripted model, temporary library: built-in `qa-orchestrator`, `skill-architect`,
 * `ui-test-expert`). Test names start with the acceptance number of faz3.md §14 (`F3-n`).
 *
 * An agent is a real `AGENT.md` the server renders from the structured definition: the tests
 * read the file on disk and the server's answer, not only the page.
 */

const AGENT = {
  id: 'sepet-uzmani',
  name: 'Sepet Uzmanı',
  role: 'Sepet akışı test uzmanı',
  description: 'Sepet akışlarının testlerini tasarlar.',
  instructions: 'Sepet akışını adım adım çıkar; her kuralı ayrı senaryoda sına.',
};

/** Creates an agent through the "new agent" form and lands on its page. */
async function createAgent(page: Page, agent: typeof AGENT = AGENT): Promise<void> {
  await page.getByTestId('agent-create-open').click();
  await expect(page.getByTestId('agent-create-form')).toBeVisible();
  await page.getByTestId('agent-create-name').fill(agent.name);
  await page.getByTestId('agent-create-id').fill(agent.id);
  await page.getByTestId('agent-create-role').fill(agent.role);
  await page.getByTestId('agent-create-description').fill(agent.description);
  await page.getByTestId('agent-create-instructions').fill(agent.instructions);
  await page.getByTestId('agent-create-submit').click();
  await expect(page).toHaveURL(new RegExp(`/agents/${agent.id}$`));
  await expect(page.getByTestId('agent-detail-page')).toBeVisible();
  await expect(page.getByTestId('agent-name')).toHaveText(agent.name);
}

/** Saves the editor's pending changes and waits until the page is clean again. */
async function saveAgent(page: Page): Promise<void> {
  await expect(page.getByTestId('agent-save')).toBeEnabled();
  await page.getByTestId('agent-save').click();
  await expect(page.getByTestId('agent-dirty-state')).toHaveText('Kaydedilmemiş değişiklik yok');
}

async function assignSkill(page: Page, skill: string): Promise<void> {
  await agentTab(page, 'skills').click();
  await page.getByTestId(`agent-skill-${skill}`).check();
  await page.getByTestId('agent-skills-save').click();
  await expect(page.getByTestId('agent-skills-save')).toBeDisabled();
  await expect(page.getByTestId(`agent-skill-${skill}`)).toBeChecked();
}

async function runTrial(page: Page, task: string): Promise<void> {
  await agentTab(page, 'trial').click();
  await page.getByTestId('agent-trial-input').fill(task);
  await page.getByTestId('agent-trial-start').click();
  await page.getByTestId('agent-trial-confirm-accept').click();
  await expect(page.getByTestId('run-view')).toBeVisible();
  await expect(page.getByTestId('run-status')).toHaveText('Tamamlandı', { timeout: 15_000 });
}

const serverRuns = async (baseUrl: string, agentId: string) =>
  AgentRunListResponse.parse((await getJson(`${baseUrl}/api/agents/${agentId}/runs`)).body);

test('F3-2 an agent is created, saved as a real AGENT.md, edited into a new revision and is there again after a reload', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/agents');
  await expect(page.getByTestId('agent-list').locator('> li')).toHaveCount(3);
  // The form creates nothing until it is complete.
  await page.getByTestId('agent-create-open').click();
  await expect(page.getByTestId('agent-create-submit')).toBeDisabled();
  await page.getByTestId('agent-create-cancel').click();
  await createAgent(page);

  // The file exists and is what the server reads.
  const created = await serverAgent(studio.url, AGENT.id);
  expect(created.agent).toMatchObject({ source: 'user', revision: 1, valid: true });
  const file = await agentFile(studio, AGENT.id);
  expect(file).toBe(created.markdown);
  expect(file).toContain(`name: ${AGENT.id}`);
  expect(file).toContain(`title: ${AGENT.name}`);
  expect(file).toContain(AGENT.instructions);
  // No tool was granted by creating it.
  expect(created.definition.allowedTools).toEqual([]);

  // Editing: the definition file is previewed by the server before anything is saved.
  await page.getByTestId('agent-field-role').fill('Sepet ve ödeme akışı test uzmanı');
  await expect(page.getByTestId('agent-dirty-state')).toHaveText('Kaydedilmemiş değişiklikler var');
  expect(await agentFile(studio, AGENT.id)).toBe(file);
  await agentTab(page, 'tools').click();
  await page.getByTestId('agent-tool-skill.read').check();
  await expect(page.getByTestId('agent-tools-summary')).toContainText('1 izinli');
  await agentTab(page, 'markdown').click();
  await expect(page.getByTestId('agent-markdown')).toContainText(
    'Sepet ve ödeme akışı test uzmanı',
  );
  await expect(page.getByTestId('agent-markdown')).toContainText('skill.read');
  await saveAgent(page);

  const saved = await serverAgent(studio.url, AGENT.id);
  expect(saved.agent.revision).toBe(2);
  expect(saved.agent.version).toBe('1.0.1');
  expect(saved.definition.role).toBe('Sepet ve ödeme akışı test uzmanı');
  expect(saved.definition.allowedTools).toEqual(['skill.read']);
  expect(await agentFile(studio, AGENT.id)).toBe(saved.markdown);
  // What the user wrote was kept as written.
  expect(saved.markdown).toContain(AGENT.instructions);

  // Reopened after a full reload: the saved values, nothing pending.
  await page.reload();
  await waitConnected(page);
  await expect(page.getByTestId('agent-name')).toHaveText(AGENT.name);
  await expect(page.getByTestId('agent-field-role')).toHaveValue(
    'Sepet ve ödeme akışı test uzmanı',
  );
  await expect(page.getByTestId('agent-revision')).toContainText('Revizyon 2');
  await expect(page.getByTestId('agent-dirty-state')).toHaveText('Kaydedilmemiş değişiklik yok');
  await agentTab(page, 'tools').click();
  await expect(page.getByTestId('agent-tool-skill.read')).toBeChecked();

  // And it is in the list, and offered to conversations.
  await page.getByTestId('agent-back').click();
  await expect(page.getByTestId(`agent-row-${AGENT.id}`)).toContainText(AGENT.name);
  await expect(page.getByTestId('agent-list').locator('> li')).toHaveCount(4);
  await page.goto('/');
  await waitConnected(page);
  await page.getByTestId('agent-picker').click();
  await expect(page.getByRole('option', { name: new RegExp(AGENT.name) })).toBeVisible();
  expect(issues.all()).toEqual([]);
});

test('F3-2b a built-in agent is read only; its copy can be edited, and the built-in is untouched', async ({
  page,
  studio,
}) => {
  const builtin = await serverAgent(studio.url, 'ui-test-expert');
  await gotoConnected(page, '/agents/ui-test-expert');
  await expect(page.getByTestId('agent-readonly')).toBeVisible();
  await expect(page.getByTestId('agent-save')).toHaveCount(0);
  await expect(page.getByTestId('agent-field-role')).toBeDisabled();
  // The server refuses the write too.
  const refused = await fetch(`${studio.url}/api/agents/ui-test-expert`, { method: 'DELETE' });
  expect(refused.status).toBe(409);

  await page.getByTestId('agent-duplicate-edit').click();
  await expect(page.getByTestId('agent-duplicate-form')).toBeVisible();
  // A taken id is refused, in words.
  await page.getByTestId('agent-duplicate-id').fill('skill-architect');
  await page.getByTestId('agent-duplicate-submit').click();
  await expect(page.getByTestId('agent-duplicate-error')).toContainText('zaten var');
  await page.getByTestId('agent-duplicate-id').fill('ui-test-expert-kopya');
  await page.getByTestId('agent-duplicate-submit').click();
  await expect(page).toHaveURL(/\/agents\/ui-test-expert-kopya$/);
  await expect(page.getByTestId('agent-readonly')).toHaveCount(0);
  await expect(page.getByTestId('agent-field-role')).toBeEnabled();

  const copy = await serverAgent(studio.url, 'ui-test-expert-kopya');
  expect(copy.agent.source).toBe('user');
  expect(copy.definition.skills).toEqual(builtin.definition.skills);
  expect((await serverAgent(studio.url, 'ui-test-expert')).markdown).toBe(builtin.markdown);
});

test('F3-8 a skill is assigned to an agent: the assignment is saved in the definition and the skill names the agent', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/agents');
  await createAgent(page);
  await agentTab(page, 'skills').click();
  // Exactly the skills of the library are offered.
  await expect(page.getByTestId('agent-skill-list').getByRole('checkbox')).toHaveCount(2);
  await expect(page.getByTestId('agent-skill-form-validation')).not.toBeChecked();
  await page.getByTestId('agent-skill-form-validation').check();
  // Not saved until the assignment itself is saved.
  expect((await serverAgent(studio.url, AGENT.id)).definition.skills).toEqual([]);
  await page.getByTestId('agent-skills-save').click();
  await expect(page.getByTestId('agent-skills-save')).toBeDisabled();
  await expect(agentTab(page, 'skills')).toContainText('1');

  const assigned = await serverAgent(studio.url, AGENT.id);
  expect(assigned.definition.skills).toEqual(['form-validation']);
  expect(assigned.agent.revision).toBe(2);
  expect(await agentFile(studio, AGENT.id)).toContain('skills: [form-validation]');
  // The other direction is derived by the server: the skill lists this agent.
  expect((await serverSkill(studio.url, 'form-validation')).skill.assignedAgents).toContain(
    AGENT.id,
  );

  // From the agent to the skill without loading the page again; the skill names the agent.
  await markDocument(page);
  await page.getByTestId('agent-skill-list').getByRole('link', { name: 'form-validation' }).click();
  await expect(page.getByTestId('skill-workspace-page')).toHaveAttribute(
    'data-skill',
    'form-validation',
  );
  await skillTab(page, 'agents').click();
  const using = page.getByTestId('agents-using');
  await expect(using).toContainText(AGENT.name);
  await expect(using).toContainText('UI Test Expert');
  await using.getByRole('link', { name: AGENT.name }).click();
  await expect(page).toHaveURL(new RegExp(`/agents/${AGENT.id}$`));
  await expectSameDocument(page);

  // The assignment is its own revision and can be taken back.
  await agentTab(page, 'history').click();
  await expect(page.getByTestId('agent-revision-2')).toContainText('Skill ataması');
  await agentTab(page, 'skills').click();
  await page.getByTestId('agent-skill-form-validation').uncheck();
  await page.getByTestId('agent-skills-save').click();
  await expect(page.getByTestId('agent-skills-save')).toBeDisabled();
  expect((await serverAgent(studio.url, AGENT.id)).definition.skills).toEqual([]);
  expect((await serverSkill(studio.url, 'form-validation')).skill.assignedAgents).not.toContain(
    AGENT.id,
  );
});

test('F3-9 F3-10 a trial task really runs the saved agent: its own run record, the assigned skill given to it, the result and the history', async ({
  page,
  studio,
  issues,
}) => {
  await gotoConnected(page, '/agents');
  await createAgent(page);
  // Never run: nothing is shown as a run.
  await agentTab(page, 'runs').click();
  await expect(page.getByTestId('agent-runs-empty')).toBeVisible();
  expect((await serverRuns(studio.url, AGENT.id)).items).toEqual([]);

  await assignSkill(page, 'form-validation');
  await agentTab(page, 'trial').click();
  // Nothing starts without a task.
  await expect(page.getByTestId('agent-trial-start')).toBeDisabled();
  const task = 'Sepete ürün ekleme akışının olumsuz senaryolarını yaz.';
  const started = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/agents/${AGENT.id}/runs`) &&
      response.request().method() === 'POST',
  );
  await runTrial(page, task);
  expect((await started).status()).toBe(202);

  // The run view is the stored run, value for value.
  const { items } = await serverRuns(studio.url, AGENT.id);
  expect(items).toHaveLength(1);
  const run = items[0]!;
  expect(run).toMatchObject({ agentId: AGENT.id, status: 'completed', conversationId: null });
  const view = page.getByTestId('run-view');
  await expect(view).toContainText(run.id);
  await expect(page.getByTestId('run-input')).toHaveText(task);
  // The scripted model answers with the task it was given: the output is the run's, not a stub.
  await expect(page.getByTestId('run-output')).toHaveText(`yanıt: ${task}`);
  expect(run.output).toBe(`yanıt: ${task}`);
  // F3-10: the content of the assigned skill was given to the run, at its saved revision.
  expect(run.skills.map((skill) => skill.name)).toEqual(['form-validation']);
  await expect(page.getByTestId('run-skills')).toContainText('form-validation · revizyon 1');
  // The run used the saved definition (revision 2: the skill assignment).
  expect(run.agentRevision).toBe(2);
  await expect(view).toContainText('Ajan revizyonu');
  // No tool was granted, none was called, nothing was denied.
  await expect(page.getByTestId('run-denied')).toHaveCount(0);

  // History: one real run, openable.
  await agentTab(page, 'runs').click();
  const rows = page.getByTestId('agent-run-row');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Tamamlandı');
  await expect(rows.first()).toContainText(task);
  await rows.first().getByTestId('agent-run-toggle').click();
  await expect(page.getByTestId('agent-tab-runs').getByTestId('run-output')).toHaveText(
    `yanıt: ${task}`,
  );
  // The list shows that it ran.
  await page.getByTestId('agent-back').click();
  await expect(
    page.getByTestId(`agent-row-${AGENT.id}`).getByTestId('agent-last-run'),
  ).toContainText('Tamamlandı');
  expect(issues.all()).toEqual([]);
});

test('F3-9b unsaved changes are not what a trial runs, and tools are called missing only when they are: with the execution engine the browser tools exist', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/agents');
  await createAgent(page);
  await page.getByTestId('agent-field-role').fill('Kaydedilmemiş rol');
  await expect(page.getByTestId('agent-dirty-state')).toHaveText('Kaydedilmemiş değişiklikler var');
  await agentTab(page, 'trial').click();
  // The trial runs the SAVED definition; the page says so while changes are pending.
  await expect(page.getByTestId('agent-trial-unsaved')).toBeVisible();

  // Until FAZ 4 ui-test-expert listed browser tools that did not exist, and the page said so
  // ("bu sürümde yok"). The execution engine is here now: the same page must not keep saying
  // it. What the page says about a tool is the server's catalog, both ways. (The notice itself,
  // for a server without the engine, is covered by AgentDetailPage.test.)
  const stored = (await serverAgent(studio.url, 'ui-test-expert')).agent;
  expect(stored.allowedTools).toContain('browser.act');
  expect(stored.unavailableTools).toEqual([]);
  await page.goto('/agents/ui-test-expert');
  await waitConnected(page);
  await agentTab(page, 'trial').click();
  await expect(page.getByTestId('agent-trial-input')).toBeVisible();
  await expect(page.getByTestId('agent-trial-unavailable-tools')).toHaveCount(0);
  await agentTab(page, 'tools').click();
  await expect(page.getByTestId('agent-tool-browser.act')).toBeChecked();
  await expect(page.getByTestId('agent-tools-unavailable')).toHaveCount(0);
  await expect(page.getByTestId('agent-tab-tools')).not.toContainText('bu sürümde yok');
  // Looking at the trial tab started nothing.
  expect((await serverRuns(studio.url, 'ui-test-expert')).items).toEqual([]);
});

test('F3-18 a tool the agent has no permission for is denied in a trial run, and the denial is shown and stored', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/agents');
  await createAgent(page);
  // One tool is granted, so the run has tools at all; `Bash` is not among them.
  await agentTab(page, 'tools').click();
  await page.getByTestId('agent-tool-skill.read').check();
  await saveAgent(page);

  // The scripted model asks for `Bash` when the task carries this marker.
  await runTrial(page, 'Dizini listele [[tool-denied]]');
  const denied = page.getByTestId('run-denied');
  await expect(denied).toContainText('Bash');
  await expect(denied).toContainText('reddedildi');
  const call = page.getByTestId('run-tool-call');
  await expect(call).toHaveCount(1);
  await expect(call).toContainText('Bash');
  await expect(call).toContainText('reddedildi');
  await expect(call).toContainText('çağrı çalıştırılmadı');
  // What was offered to the run is exactly what the agent is allowed.
  await expect(page.getByTestId('run-tools')).toContainText('skill.read');
  await expect(page.getByTestId('run-tools')).not.toContainText('Bash');

  const run = (await serverRuns(studio.url, AGENT.id)).items[0]!;
  expect(run.toolCalls.map((entry) => [entry.tool, entry.status])).toEqual([['Bash', 'denied']]);
  // The denial stays visible in the history.
  await agentTab(page, 'runs').click();
  await expect(page.getByTestId('agent-run-row').first()).toContainText('1 ret');
});

test('F3-7b agent history: two revisions are compared and an old one is restored as a newer revision', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/agents');
  await createAgent(page);
  const first = await agentFile(studio, AGENT.id);
  await page.getByTestId('agent-field-role').fill('Değişmiş rol');
  await saveAgent(page);

  await agentTab(page, 'history').click();
  await expect(page.getByTestId('agent-revisions').locator('> li')).toHaveCount(2);
  await expect(page.getByTestId('agent-revision-2')).toContainText('güncel');
  // The diff of the two definition files is the server's.
  const diff = page.getByTestId('agent-diff');
  await expect(diff).toContainText('role: Değişmiş rol');
  await expect(diff).toContainText(`role: ${AGENT.role}`);

  await page.getByTestId('agent-revision-1').getByTestId('agent-rollback').click();
  await page.getByTestId('agent-rollback-confirm-accept').click();
  await expect(page.getByTestId('agent-revision-3')).toContainText('güncel');
  await expect(page.getByTestId('agent-revisions').locator('> li')).toHaveCount(3);
  const restored = await serverAgent(studio.url, AGENT.id);
  expect(restored.agent.revision).toBe(3);
  expect(restored.definition.role).toBe(AGENT.role);
  // Only the version line may differ from the first file: the content is the old one.
  const strip = (text: string) => text.replace(/^\s*version: .*$/m, '');
  expect(strip(await agentFile(studio, AGENT.id))).toBe(strip(first));
});

test('F3-16 an agent id that is taken is refused; a disabled agent cannot run a conversation; a deleted one is gone', async ({
  page,
  studio,
}) => {
  await gotoConnected(page, '/agents');
  await page.getByTestId('agent-create-open').click();
  await page.getByTestId('agent-create-name').fill('Çakışan');
  await page.getByTestId('agent-create-id').fill('ui-test-expert');
  await page.getByTestId('agent-create-role').fill('Rol');
  await page.getByTestId('agent-create-description').fill('Açıklama');
  await page.getByTestId('agent-create-instructions').fill('Yönerge');
  await page.getByTestId('agent-create-submit').click();
  await expect(page.getByTestId('agent-create-error')).toContainText(
    'Bu kimlikle bir ajan zaten var',
  );
  expect((await serverAgents(studio.url)).items).toHaveLength(3);
  // An id that is not a valid directory name is refused before it is sent.
  await page.getByTestId('agent-create-id').fill('Geçersiz Kimlik');
  await expect(page.getByTestId('agent-create-submit')).toBeDisabled();
  await page.getByTestId('agent-create-cancel').click();

  await createAgent(page);
  // Disabled: still in the library, not offered to conversations.
  await page.getByTestId('agent-actions').click();
  await page.getByRole('menuitem', { name: 'Kapat' }).click();
  await expect(page.getByTestId('agent-status')).toContainText('Kapalı');
  expect((await serverAgent(studio.url, AGENT.id)).agent.status).toBe('disabled');
  await page.goto('/');
  await waitConnected(page);
  await page.getByTestId('agent-picker').click();
  await expect(page.getByRole('option', { name: /QA Orchestrator/ })).toBeVisible();
  await expect(page.getByRole('option', { name: new RegExp(AGENT.name) })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Deleted: it asks first, then the file and the row are gone.
  await page.goto(`/agents/${AGENT.id}`);
  await waitConnected(page);
  await page.getByTestId('agent-actions').click();
  await page.getByRole('menuitem', { name: 'Sil' }).click();
  await page.getByTestId('agent-delete-confirm-accept').click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(page.getByTestId(`agent-row-${AGENT.id}`)).toHaveCount(0);
  expect(await statusOf(`${studio.url}/api/agents/${AGENT.id}`)).toBe(404);
  await page.goto(`/agents/${AGENT.id}`);
  await waitConnected(page);
  await expect(page.getByTestId('agent-not-found')).toBeVisible();
});

test('F3-17 an agent, its skill assignment and its run history survive a page reload and a server restart', async ({
  page,
  studio,
  studioEnv,
}) => {
  await gotoConnected(page, '/agents');
  await createAgent(page);
  await assignSkill(page, 'form-validation');
  const task = 'Kalıcılık denemesi';
  await runTrial(page, task);
  const file = await agentFile(studio, AGENT.id);
  const runId = (await serverRuns(studio.url, AGENT.id)).items[0]!.id;

  await page.reload();
  await waitConnected(page);
  await agentTab(page, 'runs').click();
  await expect(page.getByTestId('agent-run-row')).toHaveCount(1);

  await studio.stop();
  const again = await startBackend({ port: SINGLE_PORT, dataDir: studio.dataDir, env: studioEnv });
  try {
    await page.goto('/agents');
    await waitConnected(page);
    const row = page.getByTestId(`agent-row-${AGENT.id}`);
    await expect(row).toContainText(AGENT.name);
    await expect(row.getByTestId('agent-skill-count')).toContainText('1');
    await expect(row.getByTestId('agent-last-run')).toContainText('Tamamlandı');
    await row.getByTestId('agent-link').click();
    await agentTab(page, 'skills').click();
    await expect(page.getByTestId('agent-skill-form-validation')).toBeChecked();
    await agentTab(page, 'runs').click();
    const runs = page.getByTestId('agent-run-row');
    await expect(runs).toHaveCount(1);
    await runs.first().getByTestId('agent-run-toggle').click();
    await expect(page.getByTestId('agent-tab-runs').getByTestId('run-output')).toHaveText(
      `yanıt: ${task}`,
    );
    await agentTab(page, 'history').click();
    await expect(page.getByTestId('agent-revisions').locator('> li')).toHaveCount(2);
    expect(await agentFile(studio, AGENT.id)).toBe(file);
    expect((await serverRuns(again.url, AGENT.id)).items.map((run) => run.id)).toEqual([runId]);
  } finally {
    await again.stop();
  }
});

test.describe('a provider without tool use', () => {
  test.use({ studioEnv: { STUDIO_TEST_PLAIN: '1' } });

  test('F3-18b an agent that needs tools is not run where no tool can be used: the start is refused with the reason, and no run is recorded', async ({
    page,
    studio,
  }) => {
    await gotoConnected(page, '/agents/skill-architect');
    await agentTab(page, 'trial').click();
    await page.getByTestId('agent-trial-input').fill('Bir skill yaz');
    await page.getByTestId('agent-trial-start').click();
    await page.getByTestId('agent-trial-confirm-accept').click();
    const refused = page.getByTestId('agent-trial-refused');
    await expect(refused).toContainText('Çalıştırma başlatılamadı');
    await expect(refused).toContainText('araç kullanımı yok');
    await expect(page.getByTestId('run-view')).toHaveCount(0);
    expect((await serverRuns(studio.url, 'skill-architect')).items).toEqual([]);
    // The server names no default agent here, and the list marks none.
    expect((await serverAgents(studio.url)).defaultAgentId).toBeNull();
    await page.getByTestId('agent-back').click();
    await expect(page.getByTestId('agent-list').locator('> li')).toHaveCount(3);
    await expect(page.getByTestId('agent-default')).toHaveCount(0);
  });
});

test('F3-20 a11y (axe): the agent list, the new-agent form and every section of the editor', async ({
  page,
}) => {
  await gotoConnected(page, '/agents');
  await expect(page.getByTestId('agent-list')).toBeVisible();
  expect(blocking(await scan(page, 'agents-list'))).toEqual([]);
  await page.getByTestId('agent-create-open').click();
  await expect(page.getByTestId('agent-create-form')).toBeVisible();
  expect(blocking(await scan(page, 'agents-create'))).toEqual([]);
  await page.getByTestId('agent-create-cancel').click();

  await createAgent(page);
  await assignSkill(page, 'form-validation');
  await runTrial(page, 'Erişilebilirlik denemesi [[tool-denied]]');
  expect(blocking(await scan(page, 'agent-trial'))).toEqual([]);
  for (const tab of [
    'general',
    'capabilities',
    'tasks',
    'skills',
    'tools',
    'markdown',
    'history',
    'runs',
  ]) {
    await agentTab(page, tab).click();
    await expect(page.getByTestId(`agent-tab-${tab}`)).toBeVisible();
    expect(blocking(await scan(page, `agent-${tab}`)), `agent section ${tab}`).toEqual([]);
  }
  // A read-only built-in, with its notices.
  await page.goto('/agents/ui-test-expert');
  await waitConnected(page);
  await expect(page.getByTestId('agent-readonly')).toBeVisible();
  expect(blocking(await scan(page, 'agent-builtin'))).toEqual([]);

  // The section tabs work from the keyboard.
  await agentTab(page, 'general').focus();
  await page.keyboard.press('ArrowRight');
  await expect(agentTab(page, 'capabilities')).toBeFocused();
});

test.describe('mobile 390x844', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('F3-20 390x844: the agent list, the editor and a trial run fit the phone', async ({
    page,
    issues,
  }) => {
    await gotoConnected(page, '/agents');
    await expect(page.getByTestId('agent-list').locator('> li')).toHaveCount(3);
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'agents-list-mobile'))).toEqual([]);

    await createAgent(page);
    await expectNoSidewaysScroll(page);
    await agentTab(page, 'tools').scrollIntoViewIfNeeded();
    await agentTab(page, 'tools').click();
    await expect(page.getByTestId('agent-tab-tools')).toBeVisible();
    await expectNoSidewaysScroll(page);
    await agentTab(page, 'trial').scrollIntoViewIfNeeded();
    await runTrial(page, 'Telefon denemesi');
    await expect(page.getByTestId('run-output')).toHaveText('yanıt: Telefon denemesi');
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'agent-trial-mobile'))).toEqual([]);
    expect(issues.all()).toEqual([]);
  });
});
