import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import type { Fix, FixBrief, TestRun } from '../../packages/contracts/src/index.ts';
import type { TargetApp } from '../fixtures/target-app/server.ts';
import { blocking, scan } from './helpers/axe.ts';
import { expectNoSidewaysScroll, overlaySettled } from './helpers/faz3.ts';
import { isTerminal, marker, startTarget, stopTarget, TARGET_URL } from './helpers/faz4.ts';
import { expect, test, waitConnected } from './helpers/fixtures.ts';

/**
 * K-446 – K-448: a Test mühendisi sends a finished run's findings from its report to the
 * company's development agent, the agent (this test, with an external system's key and nothing
 * else) reads them and says how far it is, and when the fix is deployed Studio tests again in the
 * same conversation. The report follows all of it without a reload. The run and the retest are
 * real (the scripted model drives the real engine against "Pazar"); no Jira, no agent and no
 * code host is reached. Names and addresses are made up.
 */
const ADMIN = 'sahip@example.test';
const TESTER = 'ayse@example.test';
const KEY = 'DEMO-7';
const PULL = 'https://git.example.test/ornek/pazar/pulls/7';

test.use({
  studioEnv: {
    STUDIO_DEPLOYMENT: 'pod',
    STUDIO_ADMINS: ADMIN,
    STUDIO_DEFAULT_ROLE: 'tester',
    STUDIO_ALLOWED_HOSTS: '127.0.0.1',
    STUDIO_SECRET_KEY: randomBytes(32).toString('base64'),
    STUDIO_E2E_MEMORY_SECRETS: '1',
  },
});

let target: TargetApp | undefined;
test.beforeAll(async () => {
  target = await startTarget();
});
test.afterAll(async () => {
  await stopTarget(target);
  target = undefined;
});

type Who = { person: string } | { key: string };
async function call(base: string, who: Who, method: string, url: string, body?: unknown) {
  const response = await fetch(base + url, {
    method,
    headers: {
      ...('person' in who
        ? { 'x-forwarded-email': who.person, origin: base }
        : { authorization: `Bearer ${who.key}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  expect(response.status, `${method} ${url} ${text.slice(0, 300)}`).toBeLessThan(300);
  return JSON.parse(text === '' ? 'null' : text) as unknown;
}

const strip = (page: Page) => page.getByTestId('report-fix');

test('K-446 the findings go to the development agent and the fix is tested again', async ({
  browser,
  studio,
}) => {
  test.setTimeout(180_000);
  const base = studio.url;
  const tester = { person: TESTER };
  await call(base, { person: ADMIN }, 'POST', '/api/environments', {
    name: 'Pazar (yerel)',
    baseUrl: TARGET_URL,
    extraOrigins: [],
    kind: 'local',
    allowWrites: true,
  });
  await call(base, tester, 'PUT', '/api/me/claude-account', {
    token: `sk-ant-oat01-${'SenteticJeton_'.repeat(4)}abc`,
  });
  const started = (await call(base, tester, 'POST', '/api/conversations', {
    text: marker('run-public-fail'),
    clientRequestId: crypto.randomUUID(),
    agentId: 'ui-test-expert',
  })) as { conversation: { id: string } };
  const conversationId = started.conversation.id;
  let run: TestRun | undefined;
  await expect
    .poll(
      async () => {
        const list = (await call(
          base,
          tester,
          'GET',
          `/api/test-runs?conversationId=${conversationId}`,
        )) as { items: TestRun[] };
        run = list.items.find(isTerminal);
        return run !== undefined;
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  // What reading a Jira issue in the conversation writes on its runs (helpers/faz7.ts); here
  // without a Jira.
  const db = new DatabaseSync(path.join(studio.dataDir, 'studio.db'));
  db.prepare('UPDATE test_runs SET jira_key = ? WHERE id = ?').run(KEY, run!.id);
  db.close();

  const context = await browser.newContext({
    baseURL: base,
    viewport: { width: 1440, height: 900 },
    locale: 'tr-TR',
    extraHTTPHeaders: { 'x-forwarded-email': TESTER },
  });
  try {
    const page = await context.newPage();
    const open = async () => {
      await page.goto(`/runs/${run!.id}/report`);
      await waitConnected(page);
      await expect(page.getByTestId('report-download')).toBeVisible();
    };
    // Nobody to send to yet.
    await open();
    await expect(page.getByTestId('report-fix-send')).toHaveCount(0);

    // The agent shows itself by asking.
    const issued = (await call(base, { person: ADMIN }, 'POST', '/api/me/admin-keys', {
      scope: 'fixes:write',
      days: 7,
    })) as { key: string };
    const agent = { key: issued.key };
    const waiting = async () =>
      ((await call(base, agent, 'GET', '/api/external/fixes')) as { items: Fix[] }).items;
    expect(await waiting()).toEqual([]);
    await open();
    await page.getByTestId('report-fix-send').click();
    const dialog = page.getByRole('dialog', { name: 'Bulguları geliştirme ajanına gönder' });
    await expect(dialog).toContainText(KEY);
    await expect(dialog.getByTestId('report-fix-tests').getByRole('listitem')).toHaveText([
      'Herkese açık ilan başlığı',
    ]);
    await overlaySettled(page);
    expect(blocking(await scan(page, 'fix-dialog-1440'))).toEqual([]);
    await dialog.getByTestId('report-fix-note').fill('Başlık "Vitrin" olmalı');
    await dialog.getByTestId('report-fix-confirm').click();
    await expect(strip(page)).toHaveAttribute('data-state', 'waiting');
    await expect(strip(page)).toBeFocused();
    await expect(page.getByTestId('report-fix-send')).toHaveCount(0);
    expect(blocking(await scan(page, 'fix-waiting-1440'))).toEqual([]);

    // The agent takes it, reads the findings and one of their pictures.
    const [fix] = await waiting();
    expect(fix).toMatchObject({
      state: 'waiting',
      jiraKey: KEY,
      person: { identity: TESTER },
      note: 'Başlık "Vitrin" olmalı',
    });
    const url = `/api/external/fixes/${fix!.id}`;
    const say = (body: object) => call(base, agent, 'POST', url, body);
    await say({ state: 'taken', message: 'Sırada: 1. iş' });
    const brief = (await call(base, agent, 'GET', `${url}/brief`)) as FixBrief;
    expect(brief.markdown).toContain('## Kalan testler (1)');
    expect(brief.markdown).toContain('Başlık "Vitrin" olmalı');
    expect(brief.evidence.length).toBeGreaterThan(0);
    const picture = await fetch(`${base}${url}/evidence/${brief.evidence[0]!.id}`, {
      headers: { authorization: `Bearer ${agent.key}` },
    });
    expect(picture.headers.get('content-type')).toBe('image/png');
    expect((await picture.arrayBuffer()).byteLength).toBe(brief.evidence[0]!.sizeBytes);

    // The page follows by itself (every ten seconds).
    await page.evaluate(() => ((window as unknown as { mark: number }).mark = 1));
    await expect(strip(page)).toHaveAttribute('data-state', 'taken', { timeout: 15_000 });
    await expect(strip(page)).toContainText('Sırada: 1. iş');
    await say({ state: 'ready', message: null, pullRequests: [PULL] });
    await expect(strip(page).getByRole('link', { name: /pulls\/7$/ })).toHaveAttribute(
      'href',
      PULL,
      { timeout: 15_000 },
    );
    await expect(strip(page)).toContainText('Test ortamına alınması bekleniyor.');

    // Deployed: Studio tests again by itself, in the same conversation, and it passes.
    await say({ state: 'deployed' });
    await expect(strip(page)).toHaveAttribute('data-state', 'passed', { timeout: 60_000 });
    expect(await page.evaluate(() => (window as unknown as { mark?: number }).mark)).toBe(1);
    expect(blocking(await scan(page, 'fix-passed-1440'))).toEqual([]);
    const done = (await call(base, agent, 'GET', url)) as Fix;
    expect(done).toMatchObject({ state: 'passed', retest: { verdict: 'passed' } });
    expect(await waiting()).toEqual([]);

    // On a phone: the same strip, and the way to the retest's report.
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoSidewaysScroll(page);
    expect(blocking(await scan(page, 'fix-passed-390'))).toEqual([]);
    await page.getByTestId('report-fix-retest').click();
    await expect(page).toHaveURL(`/runs/${done.retest!.runId}/report`);
    await page.goto(`/c/${conversationId}`);
    await expect(
      page.getByText(`${KEY} için bir düzeltme test ortamına çıktı.`).first(),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});
