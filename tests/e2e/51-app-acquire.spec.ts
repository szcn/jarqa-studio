import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import {
  APP_PHONE_REASON_TEXT,
  AppBuildDefinitionFile,
  AppBuildsOverview,
  RunReport,
} from '../../packages/contracts/src/index.ts';
import { createAdbMock, MOCK_LOGCAT, type AdbMock } from '../fixtures/adb-mock/index.ts';
import { mockApk, sha256Of } from '../fixtures/adb-mock/apk.ts';
import {
  MOCK_BITRISE_TOKEN,
  MOCK_COMMIT_MESSAGE,
  MOCK_INSTALL_PAGE,
  MOCK_PERSON,
  MOCK_SIGNATURE,
  mockArtifactSlug,
  mockBuildSlug,
  startBitriseMock,
  type BitriseMock,
} from '../fixtures/bitrise-mock/server.ts';
import type { Adf, MockComment, MockIssue } from '../fixtures/jira-mock/data.ts';
import { conversationId, expectReply, send, serverConversation } from './helpers/chat.ts';
import { postJson } from './helpers/faz3.ts';
import {
  createEnvironment,
  isTerminal,
  marker,
  serverRun,
  startTarget,
  stopTarget,
  waitForRun,
} from './helpers/faz4.ts';
import { openRecord } from './helpers/faz6.ts';
import { addConnection, mockOf, pageKeeps, wiretap } from './helpers/faz7.ts';
import { MOBILE_AGENT_ID } from './helpers/fixture-library.ts';
import { expect, getJson, gotoConnected, putJson, test as base } from './helpers/fixtures.ts';
import type { Backend } from './helpers/server.ts';

/**
 * Mobile Bitrise, end to end (`docs/APP-BUILDS.md`): `app.acquire` finds the test
 * build of a Jira issue, installs it on an emulator or a phone, and the conversation, the run and its report
 * say which build it was; the Connections page keeps the Bitrise token.
 *
 * Real: the server, its reading of Jira and Bitrise, the download, the APK check, the `adb`
 * processes, the page. Made up: Jira (`studio.jira`), Bitrise (a server of this test on a port the
 * system gives), and `adb` (an executable over made-up devices). The token is kept in memory, never
 * in the OS keychain, and `STUDIO_ADB_PATH` always names the mock: the real `adb` is never found.
 */

const ANDROID = 'aaaa1111bbbb2222';
const IOS = 'cccc3333dddd4444';
const PACKAGE = 'com.ornek.test';
const PRODUCTION = 'com.ornek.app';
const AVD = 'Ornek_Pixel_API_31';
const SERIAL = 'emulator-5554';
/** A phone on a cable: `adb` lists it by its serial number, Studio writes down only its end. */
const PHONE = 'R58ORNEKTEL1';
const PHONE_LABEL = 'Ornek Telefon 8 · …TEL1';
/** The account that writes Bitrise's automatic comments, and a person's. */
const SHARED_ACCOUNT = 'uydurma:ortak-hesap';
const PERSON_ACCOUNT = 'uydurma:kisi-hesabi';
/** Refused by the mock Bitrise, as an expired token is. */
const WRONG_TOKEN = ['uydurma', 'suresi', 'dolmus', 'belirtec'].join('_');

const DEFINITIONS: AppBuildDefinitionFile = AppBuildDefinitionFile.parse({
  apps: [
    {
      slug: ANDROID,
      title: 'ornek-android',
      platform: 'android',
      packages: [PACKAGE],
      workflows: ['test-build'],
      branchTemplates: ['feature/{KEY}', 'fix/{KEY}'],
    },
    {
      slug: IOS,
      title: 'ornek-ios',
      platform: 'ios',
      packages: ['com.ornek.ios.dev'],
      workflows: [],
      branchTemplates: ['feature/{KEY}'],
    },
  ],
  automaticCommentAuthors: [SHARED_ACCOUNT],
});

interface Mobile {
  dir: string;
  bitrise: BitriseMock;
  adb: AdbMock;
  /** The sha256 of the file of build #1937. */
  sha256: string;
}

const test = base.extend<{ mobile: Mobile }>({
  // eslint-disable-next-line no-empty-pattern
  mobile: async ({}, use) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'studio-e2e-mobile-'));
    const adb = createAdbMock(mkdtempSync(path.join(dir, 'adb-')));
    adb.setDevices({ serials: [SERIAL], avd: AVD });
    writeFileSync(path.join(dir, 'mobile-builds.json'), JSON.stringify(DEFINITIONS));
    const bitrise = await startBitriseMock();
    /** One build with its file, known to Bitrise, to its file server and to `adb`. */
    const build = (number: number, branch: string, packageName = PACKAGE) => {
      const apk = mockApk({ packageName, content: `#${number}` });
      bitrise.setFile(mockArtifactSlug(number), apk);
      adb.addApk(sha256Of(apk), { packageName });
      return {
        sha256: sha256Of(apk),
        entry: {
          number,
          branch,
          workflow: packageName === PACKAGE ? 'test-build' : 'store-build',
          artifacts: [{ slug: mockArtifactSlug(number), packageName }],
        },
      };
    };
    const tested = build(1937, 'feature/ORN-42');
    bitrise.setBuilds(ANDROID, [
      tested.entry,
      build(1409, 'feature/ORN-41').entry,
      build(1410, 'feature/ORN-41', PRODUCTION).entry,
      build(1612, 'feature/ORN-41').entry,
    ]);
    await use({ dir, bitrise, adb, sha256: tested.sha256 });
    // The server is gone by now, and every `adb` it started must be too.
    const left = adb.pids().filter((pid) => commandOf(pid).includes(adb.path));
    for (const pid of left) process.kill(pid, 'SIGKILL');
    await bitrise.close();
    rmSync(dir, { recursive: true, force: true });
    expect(left, 'mock adb processes the server left behind').toEqual([]);
  },
  studioJira: true,
  studioEnv: async ({ mobile }, use) => {
    await use({
      STUDIO_ADB_PATH: mobile.adb.path,
      STUDIO_MOBILE_BUILDS_FILE: path.join(mobile.dir, 'mobile-builds.json'),
      STUDIO_BITRISE_TEST_MODE: '1',
      STUDIO_BITRISE_API_BASE: mobile.bitrise.url,
      STUDIO_E2E_MEMORY_SECRETS: '1',
      STUDIO_E2E_MOBILE_AGENT: '1',
      STUDIO_LOG_LEVEL: 'debug',
    });
  },
});

/** The command line of a process; empty when there is none. */
function commandOf(pid: number): string {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  } catch {
    return '';
  }
}

/* ---- Jira: the issues whose comments lead to a build ---- */

const text = (value: string, href?: string): Adf => ({
  type: 'text',
  text: value,
  ...(href === undefined ? {} : { marks: [{ type: 'link', attrs: { href } }] }),
});
const para = (...content: Adf[]): Adf => ({ type: 'paragraph', content });
const cell = (type: 'tableHeader' | 'tableCell', content: Adf): Adf => ({
  type,
  attrs: {},
  content: [para(content)],
});
const row = (label: string, value: Adf): Adf => ({
  type: 'tableRow',
  content: [cell('tableHeader', text(label)), cell('tableCell', value)],
});
const installUrl = (number: number): string =>
  `https://app.bitrise.io/app/${ANDROID}/installable-artifacts/${mockArtifactSlug(number)}/public-install-page/${MOCK_INSTALL_PAGE}`;

/** Bitrise's own comment: a table with the install link and the branch, then the build link. */
const automaticComment = (number: number, branch: string): Adf => ({
  type: 'doc',
  version: 1,
  content: [
    {
      type: 'table',
      attrs: {},
      content: [
        row('Download URL', text('Install page', installUrl(number))),
        row('Message', text(MOCK_COMMIT_MESSAGE)),
        row('Author', text(MOCK_PERSON)),
        row('Branch', text(branch)),
      ],
    },
    para(
      text(
        'Show build details',
        `https://app.bitrise.io/app/${ANDROID}/build/${mockBuildSlug(number)}`,
      ),
    ),
  ],
});
/** A person who pastes an install link. */
const personsComment = (number: number): Adf => ({
  type: 'doc',
  version: 1,
  content: [para(text('Bununla dener misin? '), text(installUrl(number), installUrl(number)))],
});

function issue(key: string, summary: string, bodies: Array<[account: string, body: Adf]>) {
  const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T09:00:00.000+0000`;
  const comments: MockComment[] = bodies.map(([accountId, body], index) => ({
    id: `${key}-${index}`,
    author: 'Uydurma Hesap',
    accountId,
    created: at(10 + index),
    body,
    wiki: '',
  }));
  return {
    ...{ key, summary, description: null, comments, created: at(1), updated: at(20) },
    ...{ status: 'In Progress', issueType: 'Story', priority: 'Medium' },
    ...{ labels: [], components: [], fixVersions: [], subtasks: [], links: [], attachments: [] },
  } satisfies MockIssue;
}

/** Registers the mock Jira with its issues, and the Bitrise token unless told otherwise. */
async function setUp(studio: Backend, { token = true } = {}): Promise<void> {
  const jira = mockOf(studio);
  // One automatic comment: one build, no question.
  jira.addIssue(
    issue('ORN-42', 'Favori listesi', [[SHARED_ACCOUNT, automaticComment(1937, 'feature/ORN-42')]]),
  );
  // A person points to another build than the automatic comment does: the user has to choose.
  jira.addIssue(
    issue('ORN-43', 'Favori sıralaması', [
      [SHARED_ACCOUNT, automaticComment(1409, 'feature/ORN-41')],
      [PERSON_ACCOUNT, personsComment(1410)],
    ]),
  );
  await addConnection(studio);
  if (token) expect(await saveToken(studio)).toBe(200);
}
const saveToken = (studio: Backend) =>
  putJson(`${studio.url}/api/app-builds/token`, { token: MOCK_BITRISE_TOKEN });
const overview = async (studio: Backend) =>
  AppBuildsOverview.parse((await getJson(`${studio.url}/api/app-builds`)).body);

/** Opens the composer with the agent that lists `app.acquire`. */
async function withMobileAgent(page: Page): Promise<void> {
  await gotoConnected(page, '/');
  await page.getByTestId('agent-picker').click();
  await page.getByRole('option', { name: /Mobile Tester/ }).click();
  await expect(page.getByTestId('agent-picker')).toHaveAttribute('data-agent', MOBILE_AGENT_ID);
}

const card = (reply: Locator): Locator => reply.getByTestId('app-acquire-outcome');
const shot = (page: Page, name: string, target: Page | Locator = page) =>
  target.screenshot({ path: test.info().outputPath(`${name}.png`) });

/** What Bitrise, Jira and `adb` say that Studio must never repeat. */
const SECRETS = [
  MOCK_BITRISE_TOKEN,
  MOCK_SIGNATURE,
  MOCK_INSTALL_PAGE,
  MOCK_COMMIT_MESSAGE,
  MOCK_PERSON,
  MOCK_LOGCAT,
  SERIAL,
  '/data/app/',
];

/** Everything in the data directory but the downloaded APKs: database, its journal, logs, files. */
function writtenBy(studio: Backend): string {
  return readdirSync(studio.dataDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.apk'))
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

test('a build is installed from the issue’s Bitrise link: the card, the run and its report name it, and nothing secret gets out', async ({
  page,
  studio,
  mobile,
}) => {
  test.setTimeout(90_000);
  const wire = wiretap(page);
  const target = await startTarget();
  try {
    await setUp(studio);
    await createEnvironment(studio.url);
    await withMobileAgent(page);
    await send(
      page,
      `ORN-42 işini mobilde test et [[app-acquire:ORN-42:${AVD}]] ${marker('run-login')}`,
    );
    const reply = await expectReply(page, 1, 'completed', 60_000);

    await expect(card(reply)).toHaveAttribute('data-code', 'kuruldu');
    const facts = [
      'ornek-android #1937',
      '6.1.8 (579)',
      'feature/ORN-42',
      PACKAGE,
      'İşin kendi linki',
    ];
    for (const fact of facts) await expect(card(reply)).toContainText(fact);
    await expect(card(reply).getByTestId('app-build-warnings')).toHaveCount(0);
    await shot(page, 'sohbet-kuruldu');

    // The mock did the work, on the emulator, and its shell was given nothing to act on.
    expect(mobile.adb.callsWith('-s', SERIAL, 'install')).toHaveLength(1);
    expect(mobile.adb.device(SERIAL).packages?.[PACKAGE]?.sha256).toBe(mobile.sha256);
    expect(mobile.adb.shellAttempts()).toEqual([]);

    // The run of the same turn carries the build, and its page says so.
    const conversation = await conversationId(page);
    const run = await waitForRun(studio.url, conversation, isTerminal);
    expect((await serverRun(studio.url, run.id)).run.appBuilds).toMatchObject([
      { issueKey: 'ORN-42', device: AVD, build: { buildNumber: 1937, sha256: mobile.sha256 } },
    ]);
    await gotoConnected(page, `/runs/${run.id}`);
    const onRun = page.getByTestId('run-app-builds');
    await expect(onRun).toContainText('Test edilen uygulama');
    for (const fact of [...facts, 'ORN-42', AVD]) await expect(onRun).toContainText(fact);
    await onRun.scrollIntoViewIfNeeded();
    await shot(page, 'kosu-sayfasi');

    // The report reads it from its own record.
    const report = RunReport.parse(
      (await getJson(`${studio.url}/api/test-runs/${run.id}/report`)).body,
    );
    expect(report.run.appBuilds).toHaveLength(1);
    await gotoConnected(page, `/runs/${run.id}/report`);
    // The tested build is part of the complete record, which starts closed.
    await openRecord(page);
    const onReport = page.getByTestId('report-app-builds');
    await expect(onReport.getByTestId('run-app-build')).toHaveCount(1);
    for (const fact of [...facts, 'ORN-42', AVD]) await expect(onReport).toContainText(fact);
    await shot(page, 'rapor-sayfasi');

    // The card comes from the record, not from what the page still knew.
    await gotoConnected(page, `/c/${conversation}`);
    await expect(card(page.locator('body'))).toHaveAttribute('data-code', 'kuruldu');

    await wire.settled();
    expect(await pageKeeps(page, SECRETS)).toEqual([]);
    expect(wire.received(SECRETS)).toEqual([]);
    const events = await getJson(
      `${studio.url}/api/event-log?scope=conversation&id=${conversation}`,
    );
    expect(events.status).toBe(200);
    const kept = [writtenBy(studio), studio.output(), JSON.stringify(events.body)].join('\n');
    for (const secret of [...SECRETS, `${mobile.bitrise.url}/`, path.dirname(mobile.adb.path)])
      expect(kept.includes(secret), `leaked: ${secret}`).toBe(false);
    // The scan reads what it should: the build is in there.
    expect(kept).toContain(mobile.sha256);
  } finally {
    await stopTarget(target);
  }
});

test('a phone refuses the installation: the card says what to do on it, nothing is removed; then it is installed', async ({
  page,
  studio,
  mobile,
}) => {
  test.setTimeout(90_000);
  const target = await startTarget();
  try {
    const older = { sha256: 'a'.repeat(64), versionCode: 1, signer: 'test' };
    mobile.adb.setDevices(
      { serials: [SERIAL], avd: AVD },
      {
        serials: [PHONE],
        avd: null,
        props: { 'ro.serialno': PHONE, 'ro.product.model': 'Ornek Telefon 8' },
        packages: { [PACKAGE]: older },
      },
    );
    mobile.adb.fail({
      match: 'install -r',
      stderr: 'Failure [INSTALL_FAILED_USER_RESTRICTED: Install canceled by user]',
    });
    await setUp(studio);
    await createEnvironment(studio.url);
    await withMobileAgent(page);
    await send(page, `ORN-42 işini telefonda aç [[app-acquire:ORN-42:${PHONE}]]`);
    const refused = card(await expectReply(page, 1, 'completed', 30_000));
    await expect(refused).toHaveAttribute('data-code', 'telefonda_islem_gerekli');
    await expect(refused.getByTestId('app-acquire-phone-reason')).toHaveText(
      APP_PHONE_REASON_TEXT.kurulum_engellendi,
    );
    await shot(page, 'telefon-reddetti');
    await page.setViewportSize({ width: 390, height: 844 });
    await refused.scrollIntoViewIfNeeded();
    await shot(page, 'telefon-reddetti-dar');
    await page.setViewportSize({ width: 1440, height: 900 });
    expect(mobile.adb.device(PHONE).packages).toEqual({ [PACKAGE]: older });

    mobile.adb.clearFaults();
    await send(page, `İzni açtım [[app-acquire:ORN-42:${PHONE}]] ${marker('run-login')}`);
    const installed = card(await expectReply(page, 2, 'completed', 60_000));
    await expect(installed).toHaveAttribute('data-code', 'kuruldu');
    await expect(installed.getByTestId('app-build-warnings')).toContainText('eski verisi korundu');
    expect(mobile.adb.device(PHONE).packages?.[PACKAGE]?.sha256).toBe(mobile.sha256);
    expect(mobile.adb.callsWith('uninstall')).toEqual([]);
    expect(mobile.adb.callsWith('clear')).toEqual([]);
    expect(mobile.adb.device(SERIAL).packages ?? {}).toEqual({});

    const conversation = await conversationId(page);
    const run = await waitForRun(studio.url, conversation, isTerminal);
    for (const [address, section] of [
      [`/runs/${run.id}`, 'run-app-builds'],
      [`/runs/${run.id}/report`, 'report-app-builds'],
    ] as const) {
      await gotoConnected(page, address);
      // The report keeps it in its complete record, which starts closed.
      if (section === 'report-app-builds') await openRecord(page);
      const shown = page.getByTestId(section);
      await expect(shown).toContainText(PHONE_LABEL);
      await expect(shown).not.toContainText(PHONE);
      await shown.scrollIntoViewIfNeeded();
      await shot(page, `telefon-${section}`);
    }
  } finally {
    await stopTarget(target);
  }
});

test('two builds are possible: the user types a number in the conversation, a production build is refused, the test build is installed', async ({
  page,
  studio,
  mobile,
}) => {
  test.setTimeout(60_000);
  await setUp(studio);
  await withMobileAgent(page);
  await send(page, `ORN-43 işini mobilde test et [[app-acquire:ORN-43:${AVD}]]`);

  // The question: why, and which builds there are. The card asks nothing by itself.
  const asked = card(await expectReply(page, 1, 'completed', 30_000));
  await expect(asked).toHaveAttribute('data-code', 'secim_gerekli');
  await expect(asked.getByTestId('app-acquire-question')).toBeVisible();
  const candidate = (number: number) =>
    asked.getByTestId('app-build-candidate').filter({ hasText: `#${number}` });
  await expect(candidate(1410)).toHaveAttribute('data-installable', 'false');
  await expect(candidate(1410)).toContainText(PRODUCTION);
  await expect(candidate(1612)).toHaveAttribute('data-installable', 'true');
  await expect(asked.getByRole('button')).toHaveCount(0);
  await shot(page, 'soru-adaylar', asked);
  expect(mobile.bitrise.requests.filter(({ url }) => url.startsWith('/indir/'))).toEqual([]);

  // The production build is refused although the user asked for it; nothing touched the device.
  await send(page, '1410');
  const refused = card(await expectReply(page, 2, 'completed', 30_000));
  await expect(refused).toHaveAttribute('data-code', 'uretim_paketi');
  expect(mobile.bitrise.requests.filter(({ url }) => url.startsWith('/indir/'))).toEqual([]);
  expect(mobile.adb.callsWith('install')).toEqual([]);

  await send(page, '1612');
  const installed = card(await expectReply(page, 3, 'completed', 30_000));
  await expect(installed).toHaveAttribute('data-code', 'kuruldu');
  await expect(installed).toContainText('ornek-android #1612');
  await expect(installed).toContainText('Kullanıcının seçtiği numara');
  // It is another issue's branch, and the card says so.
  await expect(installed.getByTestId('app-build-warnings')).toBeVisible();
  await installed.scrollIntoViewIfNeeded();
  await shot(page, 'secilen-build-kuruldu');
  expect(Object.keys(mobile.adb.device(SERIAL).packages ?? {})).toEqual([PACKAGE]);

  // The choice stays in the conversation's own record.
  const { messages } = await serverConversation(studio.url, await conversationId(page));
  expect(messages.filter(({ role }) => role === 'user')).toHaveLength(3);
});

test('the Bitrise token is entered, tried, replaced and removed, and is never shown again', async ({
  page,
  studio,
  mobile,
}) => {
  const wire = wiretap(page);
  await gotoConnected(page, '/connections');
  const panel = page.getByTestId('bitrise-panel');
  const status = panel.getByTestId('bitrise-token-status');
  const field = panel.getByTestId('bitrise-token');
  const access = (slug: string) => panel.getByTestId(`bitrise-access-${slug}`);
  await expect(status).toContainText('Belirteç yok');
  await expect(panel.getByTestId('bitrise-test')).toBeDisabled();
  await shot(page, 'belirtec-yok', panel);

  // A token Bitrise does not take is stored all the same; trying it is what tells.
  await field.fill(WRONG_TOKEN);
  await panel.getByTestId('bitrise-save').click();
  await expect(status).toContainText('Belirteç kayıtlı');
  await expect(field).toHaveCount(0);
  await panel.getByTestId('bitrise-test').click();
  await expect(access(ANDROID)).toHaveAttribute('data-code', 'yetki_yok');
  await expect(access(IOS)).toHaveAttribute('data-code', 'denenmedi');
  await shot(page, 'belirtec-yetkisiz', panel);
  expect(mobile.bitrise.requests.map(({ auth }) => auth)).not.toContain('valid');

  // Another one: the old result goes with the old token.
  await panel.getByTestId('bitrise-replace').click();
  await field.fill(MOCK_BITRISE_TOKEN);
  await panel.getByTestId('bitrise-save').click();
  await expect(panel.getByTestId('bitrise-notice')).toContainText('Belirteç kaydedildi');
  await expect(access(ANDROID)).toHaveCount(0);
  await panel.getByTestId('bitrise-test').click();
  await expect(access(ANDROID)).toHaveAttribute('data-code', 'tamam');
  await expect(panel.getByTestId('bitrise-tested-at')).toBeVisible();
  await shot(page, 'belirtec-erisim-var', panel);
  expect(mobile.bitrise.requests.at(-1)!.auth).toBe('valid');

  await panel.getByTestId('bitrise-remove').click();
  await panel.getByTestId('bitrise-remove-confirm-accept').click();
  await expect(status).toContainText('Belirteç yok');
  await expect(access(ANDROID)).toHaveCount(0);
  await expect(field).toHaveValue('');
  await shot(page, 'belirtec-kaldirildi', panel);
  expect((await overview(studio)).tokenStored).toBe(false);

  // Each token was sent once, in the body of its own write, and nothing gave it back.
  await wire.settled();
  const tokens = [WRONG_TOKEN, MOCK_BITRISE_TOKEN];
  for (const token of tokens) expect(wire.carrying(token)).toEqual(['PUT /api/app-builds/token']);
  expect(wire.requests.filter(({ url }) => tokens.some((token) => url.includes(token)))).toEqual(
    [],
  );
  expect(wire.received(tokens)).toEqual([]);
  expect(await pageKeeps(page, tokens)).toEqual([]);
  const kept = `${writtenBy(studio)}\n${studio.output()}`;
  for (const token of tokens) expect(kept.includes(token)).toBe(false);
});

test('a token removed in one tab is seen in another that stays open', async ({
  page,
  context,
  studio,
}) => {
  await setUp(studio);
  const other = await context.newPage();
  const statusOf = (tab: Page) => tab.getByTestId('bitrise-token-status');
  for (const tab of [page, other]) {
    await gotoConnected(tab, '/connections');
    await expect(statusOf(tab)).toContainText('Belirteç kayıtlı');
  }

  await page.getByTestId('bitrise-remove').click();
  await page.getByTestId('bitrise-remove-confirm-accept').click();
  await expect(statusOf(page)).toContainText('Belirteç yok');

  // The server tells of no token change by itself (#P6-1): the next `app.acquire` does, here one of
  // a conversation neither tab shows. The other tab is not touched: it reads again on that event.
  const started = await postJson<{ conversation: { id: string } }>(
    `${studio.url}/api/conversations`,
    {
      text: `ORN-42 build'ini kur [[app-acquire:ORN-42:${AVD}]]`,
      clientRequestId: crypto.randomUUID(),
      agentId: MOBILE_AGENT_ID,
    },
  );
  expect(started.status).toBeLessThan(300);
  await expect(statusOf(other)).toContainText('Belirteç yok');
  await expect(other.getByTestId('bitrise-token')).toBeVisible();

  // Without the token the build is not found, and the conversation says where to enter one.
  await gotoConnected(page, `/c/${started.body.conversation.id}`);
  await expect(card(page.locator('body'))).toHaveAttribute('data-code', 'yetki_yok');
  await shot(page, 'belirtecsiz-kart');
});
