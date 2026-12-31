/**
 * K-333: test-site account acquisition. Every refusal path, the e-mail domain filter, the
 * per-use limit (a STARTED reset counts), the cross-process account lock, the token check, the
 * live-host refusal, and that the password and the token never appear in a result, event,
 * record, log line or tool text. The test database is a fake reader (and, for the real reader,
 * a fake `query.sh`); the test site is a fake poster or a tiny local HTTP server on port 0.
 * Nothing here reaches a real site or database. All values are synthetic.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AccountAcquireResult,
  AccountAcquisitionDefinition,
  AccountAcquisitionListResponse,
  AgentRun,
} from '@studio/contracts';
import type {
  AccountAcquisitionDefinitionInput,
  Environment,
  ExecutionEventInput,
} from '@studio/contracts';
import {
  allowedDomains,
  DEFAULT_EMAIL_DOMAINS,
  domainAllowed,
  sqlDomains,
} from '../src/accounts/domains.ts';
import {
  hostOf,
  liveHost,
  matchEnvironment,
  parseDefinitions,
} from '../src/accounts/definitions.ts';
import { AccountLocks, accountKey } from '../src/accounts/lock.ts';
import { QueryShReader, resolveReader, rowsFromJson } from '../src/accounts/reader.ts';
import type { TestDbReader } from '../src/accounts/reader.ts';
import { httpResetPoster } from '../src/accounts/reset-http.ts';
import type { ResetOutcome, ResetPoster } from '../src/accounts/reset-http.ts';
import {
  AccountAcquisitionService,
  newPassword,
  PASSWORD_CHARS,
  resultText,
  TOKEN_PATTERN,
} from '../src/accounts/service.ts';
import { AccountAcquisitionStore } from '../src/accounts/store.ts';
import { candidateQuery, readOnlyProblem, tokenQuery } from '../src/accounts/sql.ts';
import { useKeyOf } from '../src/accounts/tool.ts';
import { openDatabase } from '../src/db/connection.ts';
import { EnvironmentSecrets } from '../src/execution/environment-secrets.ts';
import type { RuntimeEvent } from '../src/providers/types.ts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { createDone } from './chat-helpers.ts';
import { FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { callTool } from './fake-provider.ts';
import { captureLogger, onCleanup, tempDir } from './helpers.ts';

const TOKEN = '1f0e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const BASE = 'http://shop.test';

const DEFINITION: AccountAcquisitionDefinitionInput = {
  id: 'shop-test',
  title: 'Mağaza test sitesi',
  testHost: 'shop.test',
  liveHosts: ['shop.example', 'www.shop.example'],
  database: { connection: 'sqlreader', database: 'shopdb' },
  emailDomains: ['magaza.test'],
  roles: {
    source: 'dbo.[User] u',
    userId: 'u.Id',
    username: 'u.Email',
    base: 'u.Active = 1',
    defined: {
      bireysel: { label: 'Bireysel', where: 'u.Kind = 1' },
      kurumsal: { label: 'Kurumsal', where: 'u.Kind = 2' },
    },
    conditions: { paket_aktif: { label: 'Paket geçerli', where: 'u.Package = 1' } },
  },
  token: {
    sql: 'SELECT TOP (1) Token AS token FROM dbo.PasswordRecovery WHERE UserId = {user_id} AND Active = 1 ORDER BY Id DESC',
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
};
const PARSED = AccountAcquisitionDefinition.parse(DEFINITION);

function environment(over: Partial<Environment> = {}): Environment {
  return {
    id: 'env-1',
    name: 'Mağaza test',
    baseUrl: BASE,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
    proxy: null,
    createdAt: '2026-12-22T10:00:00.000Z',
    updatedAt: '2026-12-22T10:00:00.000Z',
    ...over,
  };
}

class FakeReader implements TestDbReader {
  candidates: Array<Record<string, unknown>> | null = [
    { user_id: 101, username: 'ayse@example.com' },
    { user_id: 102, username: 'mehmet@example.com' },
  ];
  token: unknown = TOKEN;
  readonly sqls: string[] = [];
  async read(sql: string): Promise<Array<Record<string, unknown>> | null> {
    this.sqls.push(sql);
    if (sql.includes('PasswordRecovery'))
      return this.token === undefined ? null : this.token === null ? [] : [{ token: this.token }];
    return this.candidates;
  }
}

class FakePoster {
  readonly calls: Array<{
    path: string;
    baseUrl: string;
    fields: Record<string, string | undefined>;
    proxy: unknown;
  }> = [];
  answer: (path: string) => ResetOutcome = () => 'ok';
  gate: Promise<void> | null = null;
  readonly post: ResetPoster = async ({ baseUrl, request, fields, proxy }) => {
    this.calls.push({ path: request.path, baseUrl, fields: { ...fields }, proxy });
    if (this.gate) await this.gate;
    return this.answer(request.path);
  };
  passwords(): string[] {
    return this.calls.flatMap((call) => (call.fields.password ? [call.fields.password] : []));
  }
}

async function make(
  over: {
    definitions?: AccountAcquisitionDefinitionInput[];
    environments?: Environment[];
    vault?: 'none' | 'off' | 'failing';
    readerProblem?: boolean;
    lockDir?: string;
    dataDir?: string;
    requireEnvMatch?: boolean;
  } = {},
) {
  const handle = openDatabase(over.dataDir ?? tempDir());
  onCleanup(() => handle.close());
  const { logger, lines } = await captureLogger('debug');
  const events: ExecutionEventInput[] = [];
  const keychain = new MemoryJiraSecrets();
  if (over.vault === 'off') keychain.available = false;
  if (over.vault === 'failing') keychain.failWrites = true;
  const vault = new EnvironmentSecrets(keychain);
  const reader = new FakeReader();
  const poster = new FakePoster();
  const sealed: Array<{ environmentId: string; names: string[] }> = [];
  const envs = new Map((over.environments ?? [environment()]).map((e) => [e.id, e]));
  const store = new AccountAcquisitionStore(handle.sqlite);
  const service = new AccountAcquisitionService({
    definitions: (over.definitions ?? [DEFINITION]).map((d) =>
      AccountAcquisitionDefinition.parse(d),
    ),
    requireEnvMatch: over.requireEnvMatch === true,
    environment: (id) => envs.get(id) ?? null,
    vault: over.vault === 'none' ? null : vault,
    reader: async () => (over.readerProblem ? { problem: 'query_sh_missing' } : { reader }),
    poster: poster.post,
    locks: new AccountLocks(over.lockDir ?? tempDir('studio-locks-')),
    store,
    publish: (event) => events.push(event),
    logger,
    onSealed: (environmentId, values) => sealed.push({ environmentId, names: [...values.keys()] }),
  });
  const caller = (useKey = 'conversation:c-1') => ({
    useKey,
    agentRunId: 'run-1',
    conversationId: 'c-1',
  });
  const acquire = (role = 'bireysel', extra: Record<string, unknown> = {}, useKey?: string) =>
    service.acquire({ environmentId: 'env-1', role, ...extra }, caller(useKey));
  const dump = (): string =>
    [
      JSON.stringify(lines),
      JSON.stringify(events),
      (
        handle.sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{
          name: string;
        }>
      )
        .map((t) => JSON.stringify(handle.sqlite.prepare(`SELECT * FROM "${t.name}"`).all()))
        .join('\n'),
    ].join('\n');
  return {
    service,
    store,
    events,
    lines,
    keychain,
    vault,
    reader,
    poster,
    sealed,
    acquire,
    dump,
    sqlite: handle.sqlite,
  };
}

describe('K-333: contract and definition file', () => {
  it('accepts the shipped example definition and builds the read queries', async () => {
    const { loadDefinitionFile } = await import('../src/accounts/definitions.ts');
    const file = path.resolve(
      import.meta.dirname,
      '../../../config/account-acquisition/example-shop.json',
    );
    const [acme] = loadDefinitionFile(file);
    expect(acme).toMatchObject({
      id: 'example-shop',
      testHost: 'test.acme.example',
      liveHosts: ['acme.example', 'www.acme.example'],
      maxPerUse: 3,
      database: { connection: 'sqlreader', database: 'shopdb' },
    });
    expect(Object.keys(acme!.roles.defined)).toEqual([
      'bireysel',
      'kurumsal',
      'kurumsal_ana',
      'kurumsal_alt',
    ]);
    const built = candidateQuery(
      acme!,
      'kurumsal_alt',
      ['paket_aktif'],
      [...DEFAULT_EMAIL_DOMAINS],
    );
    expect(built?.sql).toMatch(/^SELECT TOP \(10\) u\.Id AS user_id, u\.Email AS username FROM /);
    expect(built?.sql).toContain("IN ('acme.example', 'test.acme.example', 'example.com'");
    expect(tokenQuery(acme!, '4242')?.sql).toBe(
      'SELECT TOP (1) Token AS token FROM shopdb.dbo.PasswordResets WHERE UserId = 4242 AND Active = 1 ORDER BY Id DESC',
    );
    expect(acme!.finishReset.json).toEqual({
      newPassword: '{password}',
      newPasswordConfirm: '{password}',
      token: '{token}',
    });
  });

  it('refuses a write, a second statement, a comment, a duplicate id, a live test host and a limit above 3', () => {
    const roles = DEFINITION.roles;
    const bad = (over: Partial<AccountAcquisitionDefinitionInput>) => () =>
      parseDefinitions([{ ...DEFINITION, ...over }]);
    expect(bad({ roles: { ...roles, base: 'u.Active = 1; DROP TABLE x' } })).toThrow(/;/);
    expect(bad({ roles: { ...roles, base: 'u.Active = 1 -- x' } })).toThrow();
    expect(
      bad({
        roles: {
          ...roles,
          defined: { x: { label: 'x', where: '1 = 1) UPDATE u SET a = 1 WHERE (1 = 1' } },
        },
      }),
    ).toThrow(/SELECT/);
    expect(
      bad({ token: { sql: 'DELETE FROM dbo.PasswordRecovery WHERE UserId = {user_id}' } }),
    ).toThrow(/SELECT/);
    expect(bad({ token: { sql: 'SELECT Token AS token FROM t' } })).toThrow();
    expect(bad({ liveHosts: ['shop.test'] })).toThrow(/canlı/);
    expect(bad({ maxPerUse: 4 })).toThrow();
    expect(() => parseDefinitions([DEFINITION, DEFINITION])).toThrow(/iki kez/);
    expect(
      bad({ requestReset: { path: 'https://evil.test/x', json: { email: '{username}' } } }),
    ).toThrow();
    expect(bad({ requestReset: { path: '/a/../b', json: { email: '{username}' } } })).toThrow();
    expect(bad({ requestReset: { path: '/x/{username}', json: { email: '{username}' } } })).toThrow(
      /token/,
    );
    expect(
      bad({ requestReset: { path: '/x', json: { email: 'sabit {username}' as '{username}' } } }),
    ).toThrow();
    expect(parseDefinitions([DEFINITION])[0]!.maxPerUse).toBe(3);
  });

  it('read-only check: one SELECT, no write keyword outside string literals', () => {
    expect(readOnlyProblem('SELECT 1')).toBe('');
    expect(readOnlyProblem("SELECT 1 WHERE a > '2026-01-01' AND b = 'update'")).toBe('');
    expect(readOnlyProblem('SELECT UpdatedAt, CreatedAt FROM t')).toBe('');
    expect(readOnlyProblem('WITH s AS (SELECT 1 AS a) SELECT a FROM s')).toBe('');
    expect(readOnlyProblem('UPDATE t SET a = 1')).toBe('not_select');
    expect(readOnlyProblem('SELECT 1; DELETE FROM t')).toBe('second_statement');
    expect(readOnlyProblem('SELECT * INTO x FROM t')).toBe('write_keyword');
    expect(readOnlyProblem('SELECT 1 /* x */')).toBe('comment');
    expect(readOnlyProblem('SELECT 1 EXEC sp_who')).toBe('write_keyword');
  });

  it('only digits reach the token query', () => {
    expect(tokenQuery(PARSED, '12')?.sql).toContain('UserId = 12 AND');
    for (const bad of ['1 OR 1=1', "1'", '-1', '', '12a', '1'.repeat(19)])
      expect(tokenQuery(PARSED, bad)).toBeNull();
  });
});

describe('K-333: e-mail domain filter (JARQA list)', () => {
  it('the default list is JARQA’s, exact and case-insensitive; personal services never', () => {
    expect(DEFAULT_EMAIL_DOMAINS).toEqual([
      'acme.example',
      'test.acme.example',
      'example.com',
      'example.org',
      'example.net',
      'test.com',
      'test.org',
      'deneme.com',
      'testtest.org',
      'qatest.com',
      'testt.comm',
      'q.com',
    ]);
    const allowed = allowedDomains(DEFAULT_EMAIL_DOMAINS, [
      'magaza.test',
      'yahoo.com',
      'bad domain',
    ]);
    expect(allowed).toContain('magaza.test');
    expect(allowed).not.toContain('yahoo.com');
    expect(allowed).not.toContain('bad domain');
    expect(domainAllowed('Ayse@Example.COM', allowed)).toBe(true);
    expect(domainAllowed('ayse@sub.example.com', allowed)).toBe(false);
    expect(domainAllowed('ayse@yahoo.com', [...allowed, 'yahoo.com'])).toBe(false);
    expect(domainAllowed('ayse', allowed)).toBe(false);
    expect(domainAllowed('@example.com', allowed)).toBe(false);
    expect(sqlDomains(['a.com', "x'); DROP--"])).toBe("('a.com')");
    expect(sqlDomains([])).toBe("('')");
  });

  it('a candidate outside the allow list, excluded, already in the vault or with a bad id is never reset', async () => {
    const rig = await make();
    rig.reader.candidates = [
      { user_id: 1, username: 'kisi@yahoo.com' },
      { user_id: 2, username: 'alt@sub.example.com' },
      { user_id: 'x3', username: 'ayse@example.com' },
      { user_id: '4; DROP TABLE x', username: 'ali@example.com' },
      { user_id: 5, username: 'kasada@example.com' },
      { user_id: 6, username: 'Haric@Example.com' },
      { user_id: 7, username: '' },
    ];
    await rig.vault.set('env-1', 'eski_user', 'KASADA@example.com');
    const result = await rig.acquire('bireysel', { exclude: ['haric@example.com'] });
    expect(result.code).toBe('aday_yok');
    expect(rig.poster.calls).toHaveLength(0);
    expect(result.resetsUsed).toBe(0);
    // The query itself is filtered to the allow list (the definition's own domain added).
    expect(rig.reader.sqls[0]).toContain("'magaza.test')");
    expect(rig.reader.sqls[0]).not.toContain('yahoo');
  });

  it('the definition’s own domain is allowed', async () => {
    const rig = await make();
    rig.reader.candidates = [{ user_id: 9, username: 'uye@magaza.test' }];
    expect((await rig.acquire()).code).toBe('edinildi');
  });
});

describe('K-333: acquisition', () => {
  it('acquires: reset, token by the numeric id, new password, vault; the password and token are nowhere else', async () => {
    const rig = await make();
    const result = AccountAcquireResult.parse(
      await rig.acquire('bireysel', { conditions: ['paket_aktif'] }),
    );
    expect(result).toMatchObject({
      code: 'edinildi',
      username: 'ayse@example.com',
      resetsUsed: 1,
      resetsMax: 3,
      useKey: 'conversation:c-1',
    });
    expect(result.vaultEntry).toMatch(/^edinilen_bireysel_[0-9a-f]{8}$/);
    expect(result.userEntry).toBe(`${result.vaultEntry}_user`);
    // Two requests: the reset mail (user name only), then the new password with the token.
    expect(rig.poster.calls.map((c) => c.path)).toEqual([
      '/authentication/sendforgetpasswordmail/',
      '/authentication/forgottenpassword/',
    ]);
    expect(rig.poster.calls[0]!.fields).toEqual({ username: 'ayse@example.com' });
    const [password] = rig.poster.passwords();
    expect(password).toHaveLength(PASSWORD_CHARS);
    expect(rig.poster.calls[1]!.fields).toEqual({
      username: 'ayse@example.com',
      password,
      token: TOKEN,
    });
    // The token query took the candidate's number, nothing else.
    expect(rig.reader.sqls[1]).toContain('WHERE UserId = 101 AND Active = 1');
    expect(rig.reader.sqls[0]).toContain('(u.Package = 1)');
    // The vault: password under the entry, the user name under `_user` (K-327).
    const values = await rig.vault.values('env-1');
    expect(values.get(result.vaultEntry!)).toBe(password);
    expect(values.get(result.userEntry!)).toBe('ayse@example.com');
    expect(rig.sealed).toEqual([
      { environmentId: 'env-1', names: [result.vaultEntry, result.userEntry] },
    ]);
    // Record and events: ids and codes; the record keeps the user name and entry name.
    expect(rig.store.get(result.acquisitionId!)).toMatchObject({
      state: 'finished',
      code: 'edinildi',
      resetStarted: true,
      username: 'ayse@example.com',
      vaultEntry: result.vaultEntry,
    });
    expect(rig.events.map((e) => (e.payload as { state: string }).state)).toEqual([
      'running',
      'finished',
    ]);
    expect(JSON.stringify(rig.events)).not.toContain('ayse@');
    // Never the password or the token: result, tool text, events, every table, every log line.
    const text = resultText(result);
    expect(text).toContain(`{{secret:${result.vaultEntry}}}`);
    for (const haystack of [JSON.stringify(result), text, rig.dump()]) {
      expect(haystack).not.toContain(password);
      expect(haystack).not.toContain(TOKEN);
    }
    // The second call takes the next candidate (the first is in the vault now).
    const second = await rig.acquire();
    expect(second).toMatchObject({
      code: 'edinildi',
      username: 'mehmet@example.com',
      resetsUsed: 2,
    });
  });

  it('new passwords: 16 letters and digits, both cases and a digit, each different', () => {
    const made = new Set(Array.from({ length: 50 }, () => newPassword()));
    expect(made.size).toBe(50);
    for (const password of made) {
      expect(password).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/\d/);
    }
  });

  it('token validation: a GUID with or without dashes; anything else is belirtec_yok and no password is set', async () => {
    expect(TOKEN_PATTERN.test(TOKEN)).toBe(true);
    expect(TOKEN_PATTERN.test(TOKEN.replace(/-/g, ''))).toBe(true);
    for (const bad of ['', 'abc', `${TOKEN}x`, "1' OR '1'='1", null, undefined, 42]) {
      const rig = await make();
      rig.reader.token = bad;
      const result = await rig.acquire();
      expect(result.code, String(bad)).toBe('belirtec_yok');
      expect(rig.poster.calls).toHaveLength(1);
      expect(result.resetsUsed).toBe(1);
      expect(await rig.vault.names('env-1')).toEqual([]);
    }
  });

  it('use key: the conversation, else the root run', () => {
    expect(useKeyOf({ conversationId: 'c-9', rootRunId: 'r-1' })).toBe('conversation:c-9');
    expect(useKeyOf({ conversationId: null, rootRunId: 'r-1' })).toBe('run:r-1');
  });
});

describe('K-333: refusals', () => {
  it('tanimsiz: unknown environment, no definition for the host, an undefined role or condition', async () => {
    const rig = await make({
      requireEnvMatch: true,
      environments: [environment(), environment({ id: 'env-2', baseUrl: 'http://other.test' })],
    });
    const unknown = await rig.service.acquire(
      { environmentId: 'nope', role: 'bireysel' },
      { useKey: 'conversation:c-1', agentRunId: null, conversationId: null },
    );
    expect(unknown).toMatchObject({ code: 'tanimsiz', acquisitionId: null });
    expect(
      (
        await rig.service.acquire(
          { environmentId: 'env-2', role: 'bireysel' },
          { useKey: 'u', agentRunId: null, conversationId: null },
        )
      ).code,
    ).toBe('tanimsiz');
    expect((await rig.acquire('yonetici')).code).toBe('tanimsiz');
    expect((await rig.acquire('bireysel', { conditions: ['yok'] })).code).toBe('tanimsiz');
    expect(rig.reader.sqls).toHaveLength(0);
    expect(rig.poster.calls).toHaveLength(0);
  });

  it('test_sitesi_degil: a live host, a server under the live domain, a production environment; nothing read, nothing sent', async () => {
    for (const env of [
      environment({ baseUrl: 'https://www.shop.example' }),
      environment({ baseUrl: 'https://shop.example' }),
      environment({ baseUrl: 'https://m.shop.example' }),
      environment({ kind: 'production' }),
    ]) {
      const rig = await make({ environments: [env] });
      const result = await rig.acquire();
      expect(result.code, env.baseUrl).toBe('test_sitesi_degil');
      expect(rig.reader.sqls).toHaveLength(0);
      expect(rig.poster.calls).toHaveLength(0);
    }
    expect(liveHost(PARSED, 'shop.test')).toBe(false);
    expect(liveHost(PARSED, 'SHOP.EXAMPLE.')).toBe(true);
    expect(liveHost(PARSED, 'test.shop.example')).toBe(true);
    expect(liveHost({ ...PARSED, testHost: 'test.shop.example' }, 'test.shop.example')).toBe(false);
    expect(hostOf('https://Test.Acme.Example:443/')).toBe('test.acme.example');
    expect(matchEnvironment([PARSED], environment()).kind).toBe('match');
    expect(
      matchEnvironment([PARSED], environment({ baseUrl: 'http://shop.test.evil.com' })).kind,
    ).toBe('none');
  });

  const SECOND: AccountAcquisitionDefinitionInput = {
    ...DEFINITION,
    id: 'other-test',
    title: 'Diğer test sitesi',
    testHost: 'other.test',
    liveHosts: ['other.example', 'www.other.example'],
  };

  it('tek tanım: ortam host’u testHost’a eşit olmasa da çözülür; istek tanımın testHost’una gider', async () => {
    const rig = await make({ environments: [environment({ baseUrl: 'http://localhost:3000' })] });
    const result = await rig.acquire();
    expect(result.code).toBe('edinildi');
    // Hedef ortamın baseUrl’ü değil, tanımın testHost’undan türetilir.
    expect(rig.poster.calls.map((c) => c.baseUrl)).toEqual([
      'https://shop.test',
      'https://shop.test',
    ]);
  });

  it('ortam host’u testHost’a eşitse baseUrl (şema/port) korunur', async () => {
    const rig = await make({ environments: [environment({ baseUrl: 'http://shop.test:8080' })] });
    const result = await rig.acquire();
    expect(result.code).toBe('edinildi');
    expect(rig.poster.calls[0]!.baseUrl).toBe('http://shop.test:8080');
  });

  it('birden çok tanım + eşleşmeyen host + definitionId yok → tanimsiz; okuma/istek yok', async () => {
    const rig = await make({
      definitions: [DEFINITION, SECOND],
      environments: [environment({ baseUrl: 'http://nomatch.local' })],
    });
    expect((await rig.acquire()).code).toBe('tanimsiz');
    expect(rig.reader.sqls).toHaveLength(0);
    expect(rig.poster.calls).toHaveLength(0);
  });

  it('birden çok tanım: definitionId tanımı seçer; istek o tanımın testHost’una gider', async () => {
    const rig = await make({
      definitions: [DEFINITION, SECOND],
      environments: [environment({ baseUrl: 'http://nomatch.local' })],
    });
    const result = await rig.acquire('bireysel', { definitionId: 'other-test' });
    expect(result.code).toBe('edinildi');
    expect(rig.poster.calls[0]!.baseUrl).toBe('https://other.test');
  });

  it('canlı host gevşek kipte de reddedilir (çekirdek “canlı yok” kapısı)', async () => {
    const rig = await make({ environments: [environment({ baseUrl: 'https://shop.example' })] });
    expect((await rig.acquire()).code).toBe('test_sitesi_degil');
    expect(rig.reader.sqls).toHaveLength(0);
    expect(rig.poster.calls).toHaveLength(0);
  });

  it('sıkı kip (requireEnvMatch): tek tanımda bile eşleşmeyen host → tanimsiz', async () => {
    const rig = await make({
      requireEnvMatch: true,
      environments: [environment({ baseUrl: 'http://localhost:3000' })],
    });
    expect((await rig.acquire()).code).toBe('tanimsiz');
    expect(rig.poster.calls).toHaveLength(0);
  });

  it('mcp_yok: the test database reader cannot be built', async () => {
    const rig = await make({ readerProblem: true });
    expect((await rig.acquire()).code).toBe('mcp_yok');
    expect(rig.poster.calls).toHaveLength(0);
    expect(rig.dump()).toContain('query_sh_missing');
  });

  it('sorgu_basarisiz: the candidates’ query did not run', async () => {
    const rig = await make();
    rig.reader.candidates = null;
    expect((await rig.acquire()).code).toBe('sorgu_basarisiz');
    expect(rig.poster.calls).toHaveLength(0);
  });

  it('aday_yok: no row', async () => {
    const rig = await make();
    rig.reader.candidates = [];
    expect((await rig.acquire()).code).toBe('aday_yok');
  });

  it('sifre_yenileme_basarisiz: the reset request or the new password refused; the reset still counts', async () => {
    const asked = await make();
    asked.poster.answer = () => 'refused';
    expect(await asked.acquire()).toMatchObject({
      code: 'sifre_yenileme_basarisiz',
      resetsUsed: 1,
    });
    expect(asked.poster.calls).toHaveLength(1);
    expect(asked.reader.sqls).toHaveLength(1);
    const finished = await make();
    finished.poster.answer = (p) => (p === '/authentication/forgottenpassword/' ? 'status' : 'ok');
    expect(await finished.acquire()).toMatchObject({
      code: 'sifre_yenileme_basarisiz',
      resetsUsed: 1,
    });
    expect(await finished.vault.names('env-1')).toEqual([]);
    const [password] = finished.poster.passwords();
    expect(finished.dump()).not.toContain(password);
  });

  it('kasa_yazilamadi: no vault, an unavailable or full vault is refused BEFORE any reset; a failing write after it', async () => {
    for (const vault of ['none', 'off'] as const) {
      const rig = await make({ vault });
      expect((await rig.acquire()).code).toBe('kasa_yazilamadi');
      expect(rig.poster.calls).toHaveLength(0);
    }
    const full = await make();
    for (let i = 0; i < 49; i += 1) await full.vault.set('env-1', `K${i}`, 'x');
    expect(await full.acquire()).toMatchObject({ code: 'kasa_yazilamadi', resetsUsed: 0 });
    expect(full.poster.calls).toHaveLength(0);
    const failing = await make({ vault: 'failing' });
    expect(await failing.acquire()).toMatchObject({ code: 'kasa_yazilamadi', resetsUsed: 1 });
    const [password] = failing.poster.passwords();
    expect(failing.dump()).not.toContain(password);
  });

  it('baska_islem_ediniyor: every candidate is locked by another operation (another process’s lock dir entry)', async () => {
    const lockDir = tempDir('studio-locks-');
    const rig = await make({ lockDir });
    const other = new AccountLocks(lockDir);
    const held = ['ayse@example.com', 'mehmet@example.com'].map((name) =>
      other.tryAcquire(accountKey('shop-test', 'shop.test', name)),
    );
    expect(held.every((lock) => lock !== null)).toBe(true);
    expect(await rig.acquire()).toMatchObject({ code: 'baska_islem_ediniyor', resetsUsed: 0 });
    expect(rig.poster.calls).toHaveLength(0);
    held[0]!.release();
    expect(await rig.acquire()).toMatchObject({ code: 'edinildi', username: 'ayse@example.com' });
    held[1]!.release();
  });
});

describe('K-333: per-use limit (3; a STARTED reset counts)', () => {
  it('failed resets count, refusals before a reset do not, another use has its own 3', async () => {
    const rig = await make();
    rig.reader.candidates = [];
    expect((await rig.acquire()).resetsUsed).toBe(0);
    rig.reader.candidates = Array.from({ length: 6 }, (_, i) => ({
      user_id: i + 1,
      username: `u${i}@example.com`,
    }));
    rig.poster.answer = () => 'refused';
    for (let i = 1; i <= 3; i += 1) expect((await rig.acquire()).resetsUsed).toBe(i);
    const fourth = await rig.acquire();
    expect(fourth).toMatchObject({ code: 'sinir_doldu', resetsUsed: 3, resetsMax: 3 });
    expect(rig.poster.calls).toHaveLength(3);
    rig.poster.answer = () => 'ok';
    expect(await rig.acquire('bireysel', {}, 'conversation:c-2')).toMatchObject({
      code: 'edinildi',
      resetsUsed: 1,
    });
    expect((await rig.acquire()).code).toBe('sinir_doldu');
  });

  it('parallel calls of one use never start more than 3 resets', async () => {
    const rig = await make();
    rig.reader.candidates = Array.from({ length: 10 }, (_, i) => ({
      user_id: i + 1,
      username: `p${i}@example.com`,
    }));
    let open!: () => void;
    rig.poster.gate = new Promise((resolve) => (open = resolve));
    const calls = Array.from({ length: 6 }, () => rig.acquire());
    await new Promise((resolve) => setTimeout(resolve, 50));
    open();
    const results = await Promise.all(calls);
    expect(results.filter((r) => r.code === 'edinildi')).toHaveLength(3);
    expect(results.filter((r) => r.code === 'sinir_doldu')).toHaveLength(3);
    expect(new Set(results.flatMap((r) => (r.username ? [r.username] : []))).size).toBe(3);
    expect(rig.store.resetsOf('conversation:c-1')).toBe(3);
  });

  it('a lower limit of the definition holds', async () => {
    const rig = await make({ definitions: [{ ...DEFINITION, maxPerUse: 1 }] });
    expect((await rig.acquire()).code).toBe('edinildi');
    expect(await rig.acquire()).toMatchObject({ code: 'sinir_doldu', resetsMax: 1 });
  });
});

describe('K-333: account lock', () => {
  it('two operations on one account never overlap, across two services (data dirs) sharing the lock dir', async () => {
    const lockDir = tempDir('studio-locks-');
    const a = await make({ lockDir });
    const b = await make({ lockDir });
    for (const rig of [a, b]) rig.reader.candidates = [{ user_id: 5, username: 'tek@example.com' }];
    let open!: () => void;
    a.poster.gate = new Promise((resolve) => (open = resolve));
    const first = a.acquire();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await b.acquire()).toMatchObject({ code: 'baska_islem_ediniyor', resetsUsed: 0 });
    expect(b.poster.calls).toHaveLength(0);
    open();
    expect((await first).code).toBe('edinildi');
    // Released at the end: the other service may now take it (its vault does not hold it).
    expect((await b.acquire()).code).toBe('edinildi');
  });

  it('a lock whose process is gone (or too old) is taken over; the file names no user', () => {
    const lockDir = tempDir('studio-locks-');
    const key = accountKey('shop-test', 'shop.test', 'Ayse@Example.com');
    expect(key).toBe(accountKey('shop-test', 'SHOP.TEST', 'ayse@example.com'));
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      path.join(lockDir, `${key}.lock`),
      JSON.stringify({ pid: 999_999_999, at: Date.now() }),
    );
    const locks = new AccountLocks(lockDir);
    const taken = locks.tryAcquire(key);
    expect(taken).not.toBeNull();
    expect(locks.tryAcquire(key)).toBeNull();
    taken!.release();
    writeFileSync(path.join(lockDir, `${key}.lock`), JSON.stringify({ pid: process.pid, at: 0 }));
    expect(locks.tryAcquire(key)).not.toBeNull();
    expect(() => locks.tryAcquire('../x')).toThrow();
  });

  it('a row left running by a stopped process becomes interrupted at the next start', async () => {
    const dataDir = tempDir();
    const handle = openDatabase(dataDir);
    new AccountAcquisitionStore(handle.sqlite).insert({
      id: 'left-1',
      useKey: 'conversation:c',
      environmentId: 'env-1',
      definitionId: 'shop-test',
      role: 'bireysel',
      agentRunId: null,
      conversationId: null,
      startedAt: '2026-12-22T10:00:00.000Z',
    });
    await handle.close();
    const rig = await make({ dataDir });
    expect(rig.store.get('left-1')).toMatchObject({ state: 'interrupted' });
  });
});

/* ------------------------------------------------------------- real reader and poster */

function fakeQuerySh(dir: string, body: string): string {
  const file = path.join(dir, 'query.sh');
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o700);
  return file;
}

describe('K-333: query.sh reader (fake wrapper)', () => {
  it('passes the nonprod env file, the database and FOR JSON; reads the rows', async () => {
    const dir = tempDir('studio-sq-');
    const log = path.join(dir, 'args.txt');
    const querySh = fakeQuerySh(
      dir,
      `printf '%s\\n' "$SQLREADER_ENV" "$@" > "${log}"\necho '[{"user_id":7,"username":"a@example.com"}]'\necho\necho '(1 rows affected)'`,
    );
    const reader = new QueryShReader({
      querySh,
      envFile: '/nonprod.env',
      env: { PATH: process.env.PATH ?? '' },
      cwd: dir,
    });
    expect(await reader.read('SELECT 1 AS a', 'shopdb')).toEqual([
      { user_id: 7, username: 'a@example.com' },
    ]);
    const { readFileSync } = await import('node:fs');
    const args = readFileSync(log, 'utf8').split('\n');
    expect(args[0]).toBe('/nonprod.env');
    expect(args).toContain('shopdb');
    expect(args).toContain('SELECT 1 AS a FOR JSON PATH, INCLUDE_NULL_VALUES');
    // Never a write, never a bad database name, a failing wrapper is null.
    expect(await reader.read('DELETE FROM t', 'shopdb')).toBeNull();
    expect(await reader.read('SELECT 1', 'db; x')).toBeNull();
    const failing = new QueryShReader({
      querySh: fakeQuerySh(tempDir('studio-sq-'), 'exit 3'),
      envFile: '/e',
      env: { PATH: process.env.PATH ?? '' },
      cwd: dir,
    });
    expect(await failing.read('SELECT 1', 'shopdb')).toBeNull();
  });

  it('rowsFromJson: split lines, NULL and empty output', () => {
    expect(rowsFromJson('[{"a":\n1}]\n\n(1 rows)')).toEqual([{ a: 1 }]);
    expect(rowsFromJson('NULL\n')).toEqual([]);
    expect(rowsFromJson('')).toEqual([]);
  });

  it('resolveReader: the connection, its workspace’s query.sh and an explicit nonprod env file are required', async () => {
    const dir = tempDir('studio-sq-');
    fakeQuerySh(dir, 'echo []');
    const envFile = path.join(dir, 'nonprod.env');
    writeFileSync(envFile, 'X=1');
    const connection = {
      enabled: true,
      transport: 'stdio',
      cwd: dir,
      args: [],
      env: {},
      server: null,
    };
    const source = (over: Record<string, unknown> = {}, conn: unknown = connection) => ({
      connection: async () => conn as never,
      processEnv: () => ({}),
      rawReadApproved: true,
      ...over,
    });
    // #538: without the owner's approval no reader is built, whatever is configured.
    expect(
      await resolveReader(source({ rawReadApproved: false, sqlReaderEnv: envFile }), 'sqlreader'),
    ).toEqual({
      problem: 'raw_read_not_approved',
    });
    expect(await resolveReader(source({}, null), 'sqlreader')).toEqual({
      problem: 'connection_missing',
    });
    expect(await resolveReader(source({}, { ...connection, enabled: false }), 'sqlreader')).toEqual(
      { problem: 'connection_disabled' },
    );
    expect(
      await resolveReader(source({}, { ...connection, transport: 'http' }), 'sqlreader'),
    ).toEqual({ problem: 'connection_not_stdio' });
    expect(await resolveReader(source({}, { ...connection, cwd: tempDir() }), 'sqlreader')).toEqual(
      { problem: 'query_sh_missing' },
    );
    expect(await resolveReader(source(), 'sqlreader')).toEqual({ problem: 'nonprod_env_missing' });
    expect('reader' in (await resolveReader(source({ sqlReaderEnv: envFile }), 'sqlreader'))).toBe(
      true,
    );
    expect(
      'reader' in
        (await resolveReader(
          source({}, { ...connection, env: { SQLREADER_ENV: envFile } }),
          'sqlreader',
        )),
    ).toBe(true);
    // An explicit wrapper path needs no registered connection.
    expect(
      'reader' in
        (await resolveReader(
          source({ querySh: path.join(dir, 'query.sh'), sqlReaderEnv: envFile }, null),
          'sqlreader',
        )),
    ).toBe(true);
    expect(
      await resolveReader(source({ querySh: path.join(dir, 'query.sh') }, null), 'sqlreader'),
    ).toEqual({ problem: 'nonprod_env_missing' });
    const uv = { ...connection, cwd: null, args: ['run', '--directory', dir, 'sqlreader'] };
    expect(
      'reader' in (await resolveReader(source({ sqlReaderEnv: envFile }, uv), 'sqlreader')),
    ).toBe(true);
  });
});

/** A fake test site on port 0: the reset form, the mail request, the set-password page. */
async function fakeSite(options: { refuse?: boolean; status?: number } = {}) {
  const seen: Array<{ method: string; url: string; cookie: string; body: string; ajax: string }> =
    [];
  const server = createServer((request: IncomingMessage, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      seen.push({
        method: request.method ?? '',
        url: request.url ?? '',
        cookie: request.headers.cookie ?? '',
        body,
        ajax: String(request.headers['x-requested-with'] ?? ''),
      });
      if (request.method === 'GET') {
        response.setHeader('set-cookie', ['sid=abc; Path=/; HttpOnly', 'csrf=def; Path=/']);
        response.end('<form></form>');
        return;
      }
      if (request.url === '/redirect/') {
        response.writeHead(302, { location: 'http://elsewhere.invalid/' }).end();
        return;
      }
      response.writeHead(options.status ?? 200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(options.refuse ? { Success: false } : { Data: { Success: true } }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onCleanup(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  return { url: `http://127.0.0.1:${address.port}`, seen };
}

describe('K-333: test-site poster (local fake site)', () => {
  it('opens the page first, sends its cookies, a JSON body, and reads Success (also under Data)', async () => {
    const site = await fakeSite();
    const post = httpResetPoster();
    const outcome = await post({
      baseUrl: site.url,
      proxy: null,
      request: PARSED.finishReset,
      fields: { username: 'a@example.com', password: 'Synth3ticPassw0rd', token: TOKEN },
    });
    expect(outcome).toBe('ok');
    expect(site.seen[0]).toMatchObject({
      method: 'GET',
      url: `/authentication/forgottenpassword/${TOKEN}`,
    });
    expect(site.seen[1]).toMatchObject({
      method: 'POST',
      url: '/authentication/forgottenpassword/',
      cookie: 'sid=abc; csrf=def',
      ajax: 'XMLHttpRequest',
    });
    expect(JSON.parse(site.seen[1]!.body)).toEqual({
      newPassword: 'Synth3ticPassw0rd',
      newPasswordConfirm: 'Synth3ticPassw0rd',
      token: TOKEN,
    });
  });

  it('a false Success, a non-2xx status, a redirect and an unreachable site are failures; never followed', async () => {
    const refusing = await fakeSite({ refuse: true });
    const post = httpResetPoster({ timeoutMs: 3000 });
    const fields = { username: 'a@example.com' };
    expect(
      await post({ baseUrl: refusing.url, proxy: null, request: PARSED.requestReset, fields }),
    ).toBe('refused');
    const failing = await fakeSite({ status: 500 });
    expect(
      await post({ baseUrl: failing.url, proxy: null, request: PARSED.requestReset, fields }),
    ).toBe('status');
    const redirect = await fakeSite();
    expect(
      await post({
        baseUrl: redirect.url,
        proxy: null,
        request: { path: '/redirect/', json: { email: '{username}' }, successKey: 'Success' },
        fields,
      }),
    ).toBe('status');
    expect(redirect.seen.map((s) => s.url)).toEqual(['/redirect/']);
    expect(
      await post({
        baseUrl: 'http://127.0.0.1:1',
        proxy: null,
        request: PARSED.requestReset,
        fields,
      }),
    ).toBe('network');
  });
});

/* ------------------------------------------------------------------ through the agent */

const EXECUTOR = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: [
    'skill.read',
    'user.ask',
    'run.start',
    'run.case',
    'run.finish',
    'browser.open',
    'account.acquire',
  ],
  skills: ['form-validation'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
});

const done = (): RuntimeEvent => ({
  type: 'done',
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
});

async function agentSetup(withDefinition = true) {
  const reader = new FakeReader();
  const poster = new FakePoster();
  const keychain = new MemoryJiraSecrets();
  const { logger, lines } = await captureLogger('debug');
  const built = await agentChat({
    libraryDir: writeLibrary({ 'ui-test-expert': EXECUTOR }, FIXTURE_SKILLS),
    config: { guards: 'on' },
    logger,
    environmentSecrets: keychain,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
    accountAcquisition: {
      definitions: withDefinition ? [PARSED] : [],
      reader: async () => ({ reader }),
      poster: poster.post,
      lockDir: tempDir('studio-locks-'),
    },
  });
  const env = await built.app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: BASE,
    extraOrigins: [],
    kind: 'test',
    allowWrites: false,
  });
  return { ...built, reader, poster, keychain, env, lines };
}

describe('K-333: the agent tool and the API', () => {
  it('without a definition the tool is off on this server and never offered', async () => {
    const rig = await agentSetup(false);
    const tools = (
      (await rig.app.inject({ method: 'GET', url: '/api/tools' })).json() as {
        items: Array<{ id: string; available: boolean; turnedOff?: boolean }>;
      }
    ).items;
    expect(tools.find((tool) => tool.id === 'account.acquire')).toMatchObject({
      available: false,
      turnedOff: true,
    });
  });

  it('the tool finds the environment by name, by address, or alone; never guesses between two', async () => {
    const rig = await agentSetup();
    const texts: string[] = [];
    rig.provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      const call = async function* (args: Record<string, unknown>) {
        const result = yield* callTool(input, 'account.acquire', { role: 'bireysel', ...args });
        texts.push(result?.text ?? '');
      };
      // The name as a person writes it (case, spaces), the address, nothing at all.
      yield* call({ environment: '  mağaza ' });
      yield* call({ environment: BASE });
      yield* call({});
      yield* call({ environment: 'Böyle bir ortam yok' });
      // A second test environment: nothing named is now a question, not a guess.
      await rig.app.studio.execution.environments.create({
        name: 'İkinci',
        baseUrl: 'http://127.0.0.1:8891',
        extraOrigins: [],
        kind: 'test',
        allowWrites: false,
      });
      yield* call({});
      yield* call({ environment: 'ikinci', definitionId: PARSED.id });
      yield done();
    };
    const accepted = await createDone(rig.app, 'Bireysel hesapla dene', {
      agentId: 'ui-test-expert',
    });
    const run = AgentRun.parse(
      rig.app.studio.agents.runs.listByConversation(accepted.conversation.id)[0],
    );
    const calls = run.toolCalls.filter((item) => item.tool === 'account.acquire');
    expect(calls).toHaveLength(6);
    expect(calls[0]).toMatchObject({ status: 'completed', outcome: { code: 'edinildi' } });
    // By address and alone: the environment was found (whatever the acquisition then said).
    for (const found of [calls[1]!, calls[2]!, calls[5]!])
      expect(found.code).not.toBe('environment_unresolved');
    expect(calls[3]).toMatchObject({ status: 'failed', code: 'environment_unresolved' });
    expect(texts[3]).toContain('"Mağaza"');
    expect(texts[3]).toContain('sayaç değişmedi');
    expect(calls[4]).toMatchObject({ status: 'failed', code: 'environment_unresolved' });
    expect(texts[4]).toContain('Hangi ortam olduğu belli değil');
    expect(texts[4]).toContain('"İkinci"');
    // An unresolved call wrote no acquisition record.
    const list = AccountAcquisitionListResponse.parse(
      (
        await rig.app.inject({
          method: 'GET',
          url: `/api/account-acquisitions?conversationId=${accepted.conversation.id}`,
        })
      ).json(),
    );
    expect(list.items).toHaveLength(4);
    const [password] = rig.poster.passwords();
    for (const text of texts) expect(text).not.toContain(password!);
  });

  it('an agent acquires; the call record carries code, user name and vault entries; the run vault gets them; no password anywhere', async () => {
    const rig = await agentSetup();
    let text = '';
    let liveNames: string[] = [];
    rig.provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      yield* callTool(input, 'run.start', { title: 'Hesap koşusu', baseUrl: BASE });
      const ok = yield* callTool(input, 'account.acquire', {
        environmentId: rig.env.id,
        role: 'bireysel',
      });
      text = ok?.text ?? '';
      const live = rig.app.studio.execution.store.listRuns({ limit: 1 })[0]!;
      liveNames = rig.app.studio.execution.runs.skillSecrets(live.id).map(([name]) => name);
      yield* callTool(input, 'account.acquire', { environmentId: rig.env.id, role: 'yonetici' });
      yield done();
    };
    const accepted = await createDone(rig.app, 'Bireysel hesapla dene', {
      agentId: 'ui-test-expert',
    });
    const run = AgentRun.parse(
      rig.app.studio.agents.runs.listByConversation(accepted.conversation.id)[0],
    );
    const calls = run.toolCalls.filter((call) => call.tool === 'account.acquire');
    expect(calls[0]).toMatchObject({
      status: 'completed',
      outcome: {
        kind: 'account_acquisition',
        code: 'edinildi',
        username: 'ayse@example.com',
        resetsUsed: 1,
        resetsMax: 3,
      },
    });
    expect(calls[1]).toMatchObject({
      status: 'failed',
      code: 'tanimsiz',
      outcome: { code: 'tanimsiz', username: null },
    });
    expect(calls[1]!.detail).toContain('[tanimsiz]');
    expect(text).toContain('ayse@example.com');
    const [password] = rig.poster.passwords();
    expect(password).toBeDefined();
    // The live test run of the conversation got the entries (its vault masks them).
    const acquired = calls[0]!.outcome!;
    if (acquired.kind !== 'account_acquisition') throw new Error('beklenmeyen sonuç türü');
    expect(liveNames).toContain(acquired.vaultEntry);
    expect(liveNames).toContain(acquired.userEntry);
    // The record: GET by environment and conversation.
    const list = AccountAcquisitionListResponse.parse(
      (
        await rig.app.inject({
          method: 'GET',
          url: `/api/account-acquisitions?conversationId=${accepted.conversation.id}`,
        })
      ).json(),
    );
    expect(list.items.map((item) => item.code).sort()).toEqual(['edinildi', 'tanimsiz']);
    expect(list.definitions[0]).toMatchObject({
      id: 'shop-test',
      testHost: 'shop.test',
      maxPerUse: 3,
    });
    expect(JSON.stringify(list)).not.toContain('SELECT');
    // Nowhere: every table, every log line, the agent run, the events (the keychain holds it).
    const sqlite = rig.app.studio.database.sqlite;
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const everything = [
      ...tables.map((t) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${t.name}"`).all())),
      JSON.stringify(rig.lines),
      JSON.stringify(run),
      text,
    ].join('\n');
    expect(everything).not.toContain(password);
    expect(everything).not.toContain(TOKEN);
    expect([...rig.keychain.values.values()]).toContain(password);
  });

  it('POST /api/account-acquisitions: one manual use per server process; 404 for an unknown environment', async () => {
    const rig = await agentSetup();
    rig.reader.candidates = Array.from({ length: 5 }, (_, i) => ({
      user_id: i + 1,
      username: `m${i}@example.com`,
    }));
    const post = (environmentId: string) =>
      rig.app.inject({
        method: 'POST',
        url: '/api/account-acquisitions',
        payload: { environmentId, role: 'kurumsal' },
      });
    expect((await post('nope')).statusCode).toBe(404);
    const codes: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await post(rig.env.id);
      expect(res.statusCode).toBe(200);
      const body = AccountAcquireResult.parse(res.json());
      expect(body.useKey).toMatch(/^manual:/);
      codes.push(body.code);
    }
    expect(codes).toEqual(['edinildi', 'edinildi', 'edinildi', 'sinir_doldu']);
    const [password] = rig.poster.passwords();
    const res = await rig.app.inject({ method: 'GET', url: '/api/account-acquisitions' });
    expect(res.body).not.toContain(password);
    expect(
      (
        await rig.app.inject({
          method: 'POST',
          url: '/api/account-acquisitions',
          payload: { environmentId: rig.env.id, role: 'Bad Role' },
        })
      ).statusCode,
    ).toBe(400);
  });
});
