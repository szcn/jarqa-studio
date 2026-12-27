import { expect, type Locator, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AgentDetail,
  AgentListResponse,
  ConversationWorkspace,
  SkillDetail,
  SkillListResponse,
  WorkspaceLayout,
} from '../../../packages/contracts/src/index.ts';
import { getJson } from './fixtures.ts';
import type { Backend } from './server.ts';

/**
 * Helpers of the FAZ 3 specs (skills, agents, agent conversations, workspace drafts). The
 * server behind them is the scripted one with its temporary library (see test-server.ts):
 * agents `qa-orchestrator`, `skill-architect`, `ui-test-expert`; skills `form-validation`,
 * `api-contract`. What a test reads back is always the server's own answer, validated against
 * the contract, or the real file on disk.
 */

/* ---- What the server holds ---- */

async function read<T>(url: string, schema: { parse(value: unknown): T }): Promise<T> {
  const { status, body } = await getJson(url);
  expect(status, `GET ${new URL(url).pathname}`).toBe(200);
  return schema.parse(body);
}

export const serverSkills = (baseUrl: string) => read(`${baseUrl}/api/skills`, SkillListResponse);
export const serverSkill = (baseUrl: string, name: string) =>
  read(`${baseUrl}/api/skills/${encodeURIComponent(name)}`, SkillDetail);
export const serverAgents = (baseUrl: string) => read(`${baseUrl}/api/agents`, AgentListResponse);
export const serverAgent = (baseUrl: string, id: string) =>
  read(`${baseUrl}/api/agents/${encodeURIComponent(id)}`, AgentDetail);
export const serverWorkspace = (baseUrl: string, conversationId: string) =>
  read(
    `${baseUrl}/api/conversations/${encodeURIComponent(conversationId)}/workspace`,
    ConversationWorkspace,
  );

export async function statusOf(url: string): Promise<number> {
  return (await getJson(url)).status;
}

/** The user-wide workspace layout the server stores (the page writes it after a short debounce). */
export async function serverLayout(baseUrl: string): Promise<WorkspaceLayout | null> {
  const { status, body } = await getJson<{ values: Record<string, unknown> }>(
    `${baseUrl}/api/preferences/workspace`,
  );
  const value = status === 200 ? body?.values?.layout : undefined;
  return value === null || value === undefined ? null : WorkspaceLayout.parse(value);
}

/** The real definition file of a USER skill or agent, as it is on disk right now. */
export const skillFile = (studio: Pick<Backend, 'dataDir'>, name: string) =>
  readFile(path.join(studio.dataDir, 'skills', name, 'SKILL.md'), 'utf8');
export const agentFile = (studio: Pick<Backend, 'dataDir'>, id: string) =>
  readFile(path.join(studio.dataDir, 'agents', id, 'AGENT.md'), 'utf8');

export async function postJson<T = unknown>(
  url: string,
  body: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : undefined) as T };
}

/* ---- A small valid SKILL.md (same shape as the fixture library's) ---- */

export function skillMarkdown(options: {
  name: string;
  title: string;
  description?: string;
  version?: string;
  rules?: string[];
}): string {
  const rules = options.rules ?? ['Yürütülmemiş senaryo "tasarlandı" olarak işaretlenir.'];
  return `---
name: ${options.name}
description: ${options.description ?? 'Sepet akışının kurallarını sınar.'}
metadata:
  studio-title: ${options.title}
  studio-version: ${options.version ?? '1.0.0'}
  studio-domain: web-ui
  studio-tags: "sepet, form"
  studio-task-types: "ui_test"
---

# ${options.title}

## Amaç
Sepete ekleme ve çıkarma davranışını sınamak.

## İş akışı
1. **Envanter** (zorunlu) — Sınanacak öğeleri listele.
2. **Senaryolar** — Olumlu ve olumsuz senaryoları yaz.

## Kurallar
${rules.map((rule) => `- ${rule}`).join('\n')}
`;
}

/** Creates a user skill over the API (test setup; the creation dialog has its own test). */
export async function createSkill(
  baseUrl: string,
  options: Parameters<typeof skillMarkdown>[0],
): Promise<SkillDetail> {
  const { status, body } = await postJson(`${baseUrl}/api/skills`, {
    markdown: skillMarkdown(options),
  });
  expect(status, `POST /api/skills ${options.name}`).toBe(201);
  return SkillDetail.parse(body);
}

/* ---- Skill workspace page ---- */

export const skillTab = (page: Page, tab: string): Locator => page.getByTestId(`skill-tab-${tab}`);

export async function openSkill(page: Page, name: string): Promise<void> {
  await expect(page.getByTestId('skill-workspace-page')).toHaveAttribute('data-skill', name);
  await expect(page.getByTestId('skill-workspace')).toBeVisible();
}

/* ---- Agent detail page ---- */

export const agentTab = (page: Page, tab: string): Locator =>
  page.getByTestId(`agent-tab-${tab}-trigger`);

/* ---- Workspace ---- */

export const workspace = (page: Page): Locator => page.getByTestId('workspace');
/** The panel that is shown (the others are mounted but inert). */
export const activePanel = (page: Page): Locator =>
  page.locator('[role="tabpanel"]:not([inert])').first();
export const draftEditor = (page: Page): Locator => activePanel(page).getByTestId('draft-editor');

export async function expectPanels(page: Page, count: number): Promise<void> {
  if (count === 0) {
    // Nothing open: the workspace is empty, or (never used in this conversation) not there.
    await expect(page.locator('[data-testid="workspace"]:not([data-panel-count="0"])')).toHaveCount(
      0,
    );
    return;
  }
  await expect(workspace(page)).toHaveAttribute('data-panel-count', String(count));
}

/* ---- Page checks shared by the FAZ 3 specs ---- */

/**
 * Waits until no message's actions are in the middle of their opacity transition (they fade
 * when the pointer leaves a message): a contrast check must not measure a half-faded label.
 */
export async function settleMessageActions(page: Page): Promise<void> {
  // The pointer leaves the messages first, so no fade can still be about to start.
  await page.mouse.move(0, 0);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
  // Settled means: no fade running, and still none two frames later. One read is not enough: a
  // fade that is about to start (the hover or the focus has just left) still reads opacity 1.
  await expect
    .poll(() =>
      page.getByTestId('message-actions').evaluateAll(async (nodes) => {
        const still = () =>
          nodes.every(
            (node) =>
              ['0', '1'].includes(getComputedStyle(node).opacity) &&
              node.getAnimations().length === 0,
          );
        const frame = () => new Promise((done) => requestAnimationFrame(() => done(null)));
        if (!still()) return false;
        await frame();
        await frame();
        return still();
      }),
    )
    .toBe(true);
}

/**
 * Waits until an opening dialog has finished fading in: a contrast check must not measure it
 * half transparent.
 */
export async function overlaySettled(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page
        .locator('[role="dialog"], [role="alertdialog"]')
        .evaluateAll(
          (nodes) =>
            nodes.length > 0 &&
            nodes.every(
              (node) => getComputedStyle(node).opacity === '1' && node.getAnimations().length === 0,
            ),
        ),
    )
    .toBe(true);
}

/** Nothing is wider than the viewport: the page never scrolls sideways. */
export async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const root = document.scrollingElement!;
    return root.scrollWidth - root.clientWidth;
  });
  expect(overflow, 'no sideways page scroll').toBeLessThanOrEqual(0);
}

/** Marks the document, so a later check can tell an in-app move from a full page load. */
export async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __studioMark?: boolean }).__studioMark = true;
  });
}
export async function expectSameDocument(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => (window as unknown as { __studioMark?: boolean }).__studioMark),
    'the app moved without loading the page again',
  ).toBe(true);
}

/** No number that poses as a score: percentages, "puan", "skor", confidence, "x/10". */
export const SCORE_PATTERN =
  /%|\bpuan|\bskor|\bscore|güven (düzeyi|oranı)|confidence|\b\d+\s*\/\s*\d+\b/i;
