import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AccountAcquireResult,
  AccountAcquisitionListResponse,
} from '../../packages/contracts/src/index.ts';
import { send, expectReply } from './helpers/chat.ts';
import { postJson } from './helpers/faz3.ts';
import { createEnvironment } from './helpers/faz4.ts';
import { expect, getJson, gotoConnected, test } from './helpers/fixtures.ts';

/**
 * K-333: test-site account acquisition, end to end, with a FAKE test site and a FAKE sqlreader.
 *
 * - The test site is a tiny HTTP server of this test process on port 0 (the reset form, the
 *   reset mail request and the set-password request; it remembers the passwords it was given).
 * - sqlreader is a registered MCP connection (`STUDIO_MCP_CONNECTIONS_FILE`, never started here)
 *   whose workspace holds a fake `query.sh`: the server's REAL reader runs it with the fake
 *   nonprod env file (`STUDIO_ACCOUNT_SQLREADER_ENV`, the owner's approval
 *   `STUDIO_ACCOUNT_RAW_READ=1`), and it answers candidates or a token by the SQL it is given.
 * - The definition file names `127.0.0.1` as the test host and `www.shop.example` as live.
 * Nothing here reaches a real site or database. Every value is synthetic.
 */

const TOKEN = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const WORK = mkdtempSync(path.join(tmpdir(), 'studio-e2e-account-'));
const SQL_LOG = path.join(WORK, 'sql.log');
const QUERY_SH = path.join(WORK, 'query.sh');
const CANDIDATES = [
  { user_id: 101, username: 'kisi@yahoo.com' },
  ...Array.from({ length: 5 }, (_, i) => ({
    user_id: 201 + i,
    username: `e2e-uye${i}@example.com`,
  })),
];
writeFileSync(
  QUERY_SH,
  [
    '#!/bin/bash',
    'sql="${@: -1}"',
    `printf '%s\\n' "$SQLREADER_ENV|$sql" >> '${SQL_LOG}'`,
    'case "$sql" in',
    `  *PasswordRecovery*) echo '[{"token":"${TOKEN}"}]' ;;`,
    `  *) echo '${JSON.stringify(CANDIDATES)}' ;;`,
    'esac',
    'echo',
    "echo '(rows affected)'",
    '',
  ].join('\n'),
);
chmodSync(QUERY_SH, 0o700);
const NONPROD_ENV = path.join(WORK, 'nonprod.env');
writeFileSync(NONPROD_ENV, 'SYNTHETIC=1\n');
const DEFINITIONS = path.join(WORK, 'definitions.json');
writeFileSync(
  DEFINITIONS,
  JSON.stringify([
    {
      id: 'e2e-shop',
      title: 'E2E mağaza',
      testHost: '127.0.0.1',
      liveHosts: ['www.shop.example'],
      database: { connection: 'sqlreader', database: 'shopdb' },
      roles: {
        source: 'dbo.[User] u',
        userId: 'u.Id',
        username: 'u.Email',
        defined: { bireysel: { label: 'Bireysel', where: 'u.Kind = 1' } },
      },
      token: {
        sql: 'SELECT TOP (1) Token AS token FROM dbo.PasswordRecovery WHERE UserId = {user_id} AND Active = 1',
      },
      requestReset: {
        primePath: '/sifremi-unuttum',
        path: '/authentication/sendforgetpasswordmail/',
        json: { email: '{username}' },
        successKey: 'Success',
      },
      finishReset: {
        primePath: '/authentication/forgottenpassword/{token}',
        path: '/authentication/forgottenpassword/',
        json: { newPassword: '{password}', newPasswordConfirm: '{password}', token: '{token}' },
        successKey: 'Success',
      },
    },
  ]),
);
const CONNECTIONS = path.join(WORK, 'mcp.json');
writeFileSync(
  CONNECTIONS,
  JSON.stringify([
    {
      transport: 'stdio',
      name: 'sqlreader',
      title: 'sqlreader (sahte)',
      description: 'E2E: sahte salt okunur sorgu sunucusu',
      command: 'bash',
      args: [],
      cwd: WORK,
    },
  ]),
);

/** The fake test site: what it was asked and the passwords it was given. */
const site = {
  url: '',
  requests: [] as Array<{ method: string; url: string }>,
  passwords: [] as string[],
};
let server: Server | undefined;

test.beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      site.requests.push({ method: request.method ?? '', url: request.url ?? '' });
      if (request.method === 'GET') {
        response.setHeader('set-cookie', 'sid=e2e; Path=/');
        response.end('<form></form>');
        return;
      }
      const json = JSON.parse(body || '{}') as Record<string, string>;
      let ok = request.headers.cookie === 'sid=e2e';
      if (request.url === '/authentication/forgottenpassword/') {
        ok = ok && json.token === TOKEN && json.newPassword === json.newPasswordConfirm;
        if (ok && json.newPassword) site.passwords.push(json.newPassword);
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ Success: ok }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  site.url = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

test.use({
  studioEnv: {
    STUDIO_E2E_ACCOUNT_AGENT: '1',
    STUDIO_E2E_MEMORY_SECRETS: '1',
    STUDIO_MCP_CONNECTIONS_FILE: CONNECTIONS,
    STUDIO_ACCOUNT_ACQUISITION_FILE: DEFINITIONS,
    STUDIO_ACCOUNT_SQLREADER_ENV: NONPROD_ENV,
    STUDIO_ACCOUNT_RAW_READ: '1',
    STUDIO_ACCOUNT_LOCK_DIR: path.join(WORK, 'locks'),
  },
});

/** Every text the server would hand out about this, for the leak scan. */
async function serverTexts(base: string, environmentId: string, conversationId?: string) {
  const urls = [
    `${base}/api/account-acquisitions`,
    `${base}/api/environments/${environmentId}/secrets`,
    ...(conversationId
      ? [
          `${base}/api/conversations/${conversationId}`,
          `${base}/api/event-log?scope=conversation&id=${conversationId}`,
        ]
      : []),
  ];
  const texts: string[] = [];
  for (const url of urls) texts.push(JSON.stringify((await getJson(url)).body));
  return texts.join('\n');
}

test('F-K333-1 an agent acquires a test account: the call shows the code, user name and vault entry; the password is nowhere', async ({
  page,
  studio,
}) => {
  test.setTimeout(60_000);
  const before = site.passwords.length;
  const environment = await createEnvironment(studio.url, {
    name: 'Mağaza test',
    baseUrl: site.url,
    kind: 'test',
    allowWrites: false,
  });
  await gotoConnected(page, '/');
  await page.getByTestId('agent-picker').click();
  await page.getByRole('option', { name: /Account Tester/ }).click();
  await expect(page.getByTestId('agent-picker')).toHaveAttribute('data-agent', 'account-tester');
  await send(page, `Bireysel hesapla dene [[account-acquire:${environment.id}:bireysel]]`);
  const reply = await expectReply(page, 1, 'completed', 30_000);

  const shown = reply.getByTestId('account-outcome');
  await expect(shown).toHaveAttribute('data-code', 'edinildi');
  // The yahoo candidate is never taken: the first allowed one is.
  await expect(shown.getByTestId('account-outcome-user')).toHaveText(
    'Kullanıcı adı: e2e-uye0@example.com',
  );
  await expect(shown.getByTestId('account-outcome-vault')).toContainText(
    /Kasa girdisi: edinilen_bireysel_[0-9a-f]{8} \(parola\) · edinilen_bireysel_[0-9a-f]{8}_user/,
  );
  await expect(shown.getByTestId('account-outcome-resets')).toContainText('1/3');

  // The site was asked twice (form + mail, page + new password) and got one new password.
  expect(site.passwords.length).toBe(before + 1);
  const password = site.passwords.at(-1)!;
  expect(password).toMatch(/^[A-Za-z0-9]{16}$/);
  // The vault holds the entries (names only leave the server).
  const names = (
    await getJson<{ names: string[] }>(`${studio.url}/api/environments/${environment.id}/secrets`)
  ).body.names;
  expect(names.filter((name) => name.startsWith('edinilen_bireysel_'))).toHaveLength(2);
  // The token query got the candidate's number only; the reader used the nonprod env file.
  const sql = readFileSync(SQL_LOG, 'utf8');
  expect(sql).toContain(
    `${NONPROD_ENV}|SELECT TOP (1) Token AS token FROM dbo.PasswordRecovery WHERE UserId = 201 AND Active = 1 FOR JSON PATH`,
  );
  const list = AccountAcquisitionListResponse.parse(
    (await getJson(`${studio.url}/api/account-acquisitions?environmentId=${environment.id}`)).body,
  );
  expect(list.items[0]).toMatchObject({
    code: 'edinildi',
    username: 'e2e-uye0@example.com',
    resetStarted: true,
  });
  expect(list.items[0]!.useKey).toMatch(/^conversation:/);

  // Never the password or the token: the page, the API answers, the event log.
  const conversation = new URL(page.url()).pathname.split('/').pop();
  const html = await page.content();
  const texts = await serverTexts(studio.url, environment.id, conversation);
  for (const haystack of [html, texts]) {
    expect(haystack).not.toContain(password);
    expect(haystack).not.toContain(TOKEN);
  }
  await page.screenshot({ path: test.info().outputPath('k333-account-acquire.png') });
});

test('F-K333-2 the API: a live host is refused before any request; a use stops at 3 started resets', async ({
  studio,
}) => {
  const live = await createEnvironment(studio.url, {
    name: 'Canlı',
    baseUrl: 'https://www.shop.example',
    kind: 'test',
    allowWrites: false,
  });
  const asked = site.requests.length;
  const refused = await postJson(`${studio.url}/api/account-acquisitions`, {
    environmentId: live.id,
    role: 'bireysel',
  });
  expect(refused.status).toBe(200);
  expect(AccountAcquireResult.parse(refused.body)).toMatchObject({
    code: 'test_sitesi_degil',
    resetsUsed: 0,
  });
  expect(site.requests.length).toBe(asked);

  const environment = await createEnvironment(studio.url, {
    name: 'Mağaza test 2',
    baseUrl: site.url,
    kind: 'test',
    allowWrites: false,
  });
  const codes: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await postJson(`${studio.url}/api/account-acquisitions`, {
      environmentId: environment.id,
      role: 'bireysel',
    });
    codes.push(AccountAcquireResult.parse(res.body).code);
  }
  expect(codes).toEqual(['edinildi', 'edinildi', 'edinildi', 'sinir_doldu']);
  const undefinedRole = await postJson(`${studio.url}/api/account-acquisitions`, {
    environmentId: environment.id,
    role: 'kurumsal',
  });
  expect(AccountAcquireResult.parse(undefinedRole.body).code).toBe('tanimsiz');
  const texts = await serverTexts(studio.url, environment.id);
  for (const password of site.passwords) expect(texts).not.toContain(password);
});
