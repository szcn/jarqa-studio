/**
 * K-332 (FAZ 9 B): external MCP connections. Any MCP server (sqlreader first) can be added to
 * Studio; with guards off its tools reach the agents in scope (`mcp__<name>__*`), its secrets come
 * from the keychain at launch, every call is recorded and masked. Synthetic values only; the
 * keychain is the in-memory store; the MCP server is a tiny stdio fixture.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  McpConnection,
  McpConnectionListResponse,
  McpConnectionTestResponse,
  SaveMcpConnectionRequest,
} from '@studio/contracts';
import type { SaveMcpConnectionInput } from '@studio/contracts';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/connection.ts';
import { inScope } from '../src/mcp/service.ts';
import { serverConfig, toolAllowed } from '../src/mcp/launch.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { agentChat, agentMd, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { createDone } from './chat-helpers.ts';
import { BASE_URL, FakeBrowser, FakeHttp } from './execution-fakes.ts';
import { callTool } from './fake-provider.ts';
import { startApp, tempDir, waitFor } from './helpers.ts';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-fixture-server.ts');
const SECRET = 'Synth-Mcp-Token-4417';

const stdio = (extra: Partial<SaveMcpConnectionInput> = {}): SaveMcpConnectionInput =>
  ({
    transport: 'stdio',
    name: 'fixture',
    title: 'Fixture MCP',
    description: 'Deneme sunucusu (sentetik)',
    command: process.execPath,
    args: [FIXTURE],
    env: { FIXTURE_MODE: 'test' },
    secretEnv: ['FIXTURE_TOKEN'],
    ...extra,
  }) as SaveMcpConnectionInput;

type App = Awaited<ReturnType<typeof startApp>>['app'];

async function create(app: App, body: SaveMcpConnectionInput): Promise<McpConnection> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/mcp-connections',
    payload: body as unknown as Record<string, unknown>,
  });
  expect(res.statusCode, res.body).toBe(201);
  return McpConnection.parse(res.json());
}

async function putSecret(app: App, id: string, name: string, value: string): Promise<number> {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/mcp-connections/${id}/secrets/${name}`,
    payload: { value },
  });
  return res.statusCode;
}

function sqliteText(app: App): string {
  const sqlite = app.studio.database.sqlite;
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return tables
    .map((t) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${t.name}"`).all()))
    .join('\n');
}

describe('K-332: contracts', () => {
  it('parses stdio, http and sse connections with their defaults', () => {
    const parsed = SaveMcpConnectionRequest.parse(stdio());
    expect(parsed).toMatchObject({
      transport: 'stdio',
      enabled: true,
      cwd: null,
      toolsAllow: null,
      scope: { agents: 'executors', orchestrator: false },
    });
    const http = SaveMcpConnectionRequest.parse({
      transport: 'http',
      name: 'sqlreader',
      title: 'sqlreader',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: 'Bearer {{secret:SQ_TOKEN}}' },
      secretEnv: ['SQ_TOKEN'],
      scope: { agents: ['ui-test-expert'], orchestrator: true },
      toolsAllow: ['run_query', 'list_*'],
    });
    expect(http.transport).toBe('http');
    expect(
      SaveMcpConnectionRequest.parse({
        transport: 'sse',
        name: 'olay',
        title: 'Olay',
        url: 'http://127.0.0.1:8890/sse',
      }).transport,
    ).toBe('sse');
  });

  it('refuses reserved names, secret-looking plain values, unknown refs and http fields on stdio', () => {
    for (const name of ['studio', 'playwright', 'playwright-mobil', 'playwright2', 'Büyük', '1x'])
      expect(SaveMcpConnectionRequest.safeParse(stdio({ name })).success, name).toBe(false);
    expect(
      SaveMcpConnectionRequest.safeParse(stdio({ env: { DB_PASSWORD: 'açık-değer' } })).success,
    ).toBe(false);
    expect(
      SaveMcpConnectionRequest.safeParse(
        stdio({ env: { DB_PASSWORD: '{{secret:FIXTURE_TOKEN}}' } }),
      ).success,
    ).toBe(true);
    expect(
      SaveMcpConnectionRequest.safeParse(stdio({ args: ['--key', '{{secret:BILINMEYEN}}'] }))
        .success,
    ).toBe(false);
    expect(SaveMcpConnectionRequest.safeParse(stdio({ env: { FIXTURE_TOKEN: 'x' } })).success).toBe(
      false,
    );
    expect(SaveMcpConnectionRequest.safeParse(stdio({ secretEnv: ['A', 'A'] })).success).toBe(
      false,
    );
    expect(SaveMcpConnectionRequest.safeParse({ ...stdio(), url: 'https://x.test' }).success).toBe(
      false,
    );
    // #528: a credential written inside a value is refused whatever the field is called; the
    // message says where, never the value.
    const PLAIN = 'Synth-Plain-9931';
    const http = (extra: Record<string, unknown>) => ({
      transport: 'http',
      name: 'uzak',
      title: 'Uzak',
      url: 'https://mcp.example.test/mcp',
      secretEnv: ['FIXTURE_TOKEN'],
      ...extra,
    });
    const refused: [string, unknown, string][] = [
      ['flag + value', stdio({ args: ['--password', PLAIN] }), 'args.1'],
      ['flag=value', stdio({ args: [`--db-password=${PLAIN}`] }), 'args.0'],
      ['short flag', stdio({ args: ['-token', PLAIN] }), 'args.1'],
      ['KEY=value arg', stdio({ args: [`API_KEY=${PLAIN}`] }), 'args.0'],
      ['url in an arg', stdio({ args: [`postgres://app:${PLAIN}@db.example.test/x`] }), 'args.0'],
      [
        'DATABASE_URL',
        stdio({ env: { DATABASE_URL: `postgres://app:${PLAIN}@db.example.test:5432/x` } }),
        'env.DATABASE_URL',
      ],
      [
        'connection string',
        stdio({ env: { MSSQL_CONN: `Server=db;User Id=app;Password=${PLAIN};Encrypt=yes` } }),
        'env.MSSQL_CONN',
      ],
      ['url userinfo', http({ url: `https://app:${PLAIN}@mcp.example.test/mcp` }), 'url'],
      ['url query', http({ url: `https://mcp.example.test/mcp?token=${PLAIN}` }), 'url'],
      [
        'bearer in a header',
        http({ headers: { 'X-Upstream': `Bearer ${PLAIN}` } }),
        'headers.X-Upstream',
      ],
    ];
    for (const [label, body, at] of refused) {
      const result = SaveMcpConnectionRequest.safeParse(body);
      expect(result.success, label).toBe(false);
      const issues = result.error!.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      expect(issues, label).toHaveLength(1);
      expect(issues[0]!.path, label).toBe(at);
      expect(issues[0]!.message, label).toMatch(/^düz metin kimlik bilgisi: /);
      expect(JSON.stringify(issues), label).not.toContain(PLAIN);
    }
    // The same places with a vault reference, and look-alikes that carry no credential, pass.
    const accepted: [string, unknown][] = [
      ['flag + ref', stdio({ args: ['--password', '{{secret:FIXTURE_TOKEN}}'] })],
      ['flag=ref', stdio({ args: ['--db-password={{secret:FIXTURE_TOKEN}}'] })],
      ['flag then flag', stdio({ args: ['--password-stdin', '--verbose'] })],
      [
        'DATABASE_URL with a ref',
        stdio({
          env: { DATABASE_URL: 'postgres://app:{{secret:FIXTURE_TOKEN}}@db.example.test/x' },
        }),
      ],
      [
        'user without a password',
        stdio({ env: { DATABASE_URL: 'postgres://app@db.example.test/x' } }),
      ],
      [
        'plain flags',
        stdio({ args: ['run', '--frozen', '-m', 'pkg.server', '--port', '8890', 'mode=fast'] }),
      ],
      ['url with a port', http({ url: 'https://mcp.example.test:8443/mcp?profile=nonprod' })],
      [
        'url query ref',
        http({ url: 'https://mcp.example.test/mcp?token={{secret:FIXTURE_TOKEN}}' }),
      ],
      ['header ref', http({ headers: { 'X-Upstream': 'Bearer {{secret:FIXTURE_TOKEN}}' } })],
    ];
    for (const [label, body] of accepted) {
      const result = SaveMcpConnectionRequest.safeParse(body);
      expect(result.success, `${label}: ${JSON.stringify(result.error?.issues)}`).toBe(true);
    }
    // sqlreader's own non-secret env (a path to its credentials file) is accepted.
    expect(
      SaveMcpConnectionRequest.safeParse(
        stdio({
          name: 'sqlreader',
          cwd: '/opt/sqlreader',
          env: { SQLREADER_ENV: '/opt/sqlreader-data/env', UV_PROJECT_ENVIRONMENT: '/opt/v' },
          secretEnv: [],
        }),
      ).success,
    ).toBe(true);
  });

  it('launch config: secrets by name or by template, cwd through a shell wrapper; tool filter', () => {
    const values = new Map([['FIXTURE_TOKEN', SECRET]]);
    const direct = serverConfig(SaveMcpConnectionRequest.parse(stdio()), values);
    expect(direct).toEqual({
      type: 'stdio',
      command: process.execPath,
      args: [FIXTURE],
      env: { FIXTURE_MODE: 'test', FIXTURE_TOKEN: SECRET },
    });
    const templated = serverConfig(
      SaveMcpConnectionRequest.parse(
        stdio({ cwd: '/srv/a b', args: ['--t', '{{secret:FIXTURE_TOKEN}}'] }),
      ),
      values,
    );
    expect(templated).toEqual({
      type: 'stdio',
      command: '/bin/sh',
      args: [
        '-c',
        'cd "$1" || exit 1; shift; exec "$@"',
        'mcp-cwd',
        '/srv/a b',
        process.execPath,
        '--t',
        SECRET,
      ],
      env: { FIXTURE_MODE: 'test' },
    });
    const http = serverConfig(
      SaveMcpConnectionRequest.parse({
        transport: 'http',
        name: 'h',
        title: 'H',
        url: 'https://mcp.example.test/mcp',
        headers: { Authorization: 'Bearer {{secret:T}}' },
        secretEnv: ['T', 'X-Extra'],
      }),
      new Map([
        ['T', 'tok'],
        ['X-Extra', 'ek'],
      ]),
    );
    expect(http).toEqual({
      type: 'http',
      url: 'https://mcp.example.test/mcp',
      headers: { Authorization: 'Bearer tok', 'X-Extra': 'ek' },
    });
    expect(toolAllowed(null, 'run_query')).toBe(true);
    expect(toolAllowed(['run_query', 'list_*'], 'list_tables')).toBe(true);
    expect(toolAllowed(['run_query', 'list_*'], 'reset_password')).toBe(false);
  });

  it('scope: executors by default, listed agents, the orchestrator only when asked', () => {
    const scope = { agents: 'executors' as const, orchestrator: false };
    expect(inScope(scope, 'ui-test-expert', 'executor')).toBe(true);
    expect(inScope(scope, 'qa-orchestrator', 'orchestrator')).toBe(false);
    expect(inScope(scope, 'analyst', 'other')).toBe(false);
    expect(inScope({ ...scope, orchestrator: true }, 'qa-orchestrator', 'orchestrator')).toBe(true);
    const listed = { agents: ['api-test-expert'], orchestrator: false };
    expect(inScope(listed, 'api-test-expert', 'executor')).toBe(true);
    expect(inScope(listed, 'ui-test-expert', 'executor')).toBe(false);
    expect(inScope({ agents: ['analyst'], orchestrator: false }, 'analyst', 'other')).toBe(true);
  });
});

describe('K-332: API, store and secrets', () => {
  it('migration 0023 creates the table', async () => {
    const dir = tempDir();
    const db = openDatabase(dir);
    expect(db.migration.applied.map((m) => m.name)).toContain('mcp_connections');
    expect(() => db.sqlite.prepare('SELECT * FROM mcp_connections').all()).not.toThrow();
    await db.close();
  });

  it('CRUD: create, list, get, replace, name conflict, delete', async () => {
    const { app } = await startApp();
    const created = await create(app, stdio());
    expect(created).toMatchObject({ name: 'fixture', origin: 'api', secretsSet: [] });

    const list = McpConnectionListResponse.parse(
      (await app.inject({ method: 'GET', url: '/api/mcp-connections' })).json(),
    );
    expect(list.items.map((c) => c.name)).toEqual(['fixture']);
    // Hand-built test config = guards on, no STUDIO_MCP_WITH_GUARDS: not attached.
    expect(list.policy).toEqual({ attached: false, guards: 'on', withGuards: false });

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/mcp-connections',
      payload: stdio(),
    });
    expect(conflict.statusCode).toBe(409);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/mcp-connections',
      payload: stdio({ env: { API_KEY: 'açık' } }),
    });
    expect(bad.statusCode).toBe(400);

    const put = await app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: stdio({ title: 'Yeni ad', enabled: false }),
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(McpConnection.parse(put.json())).toMatchObject({ title: 'Yeni ad', enabled: false });

    const del = await app.inject({ method: 'DELETE', url: `/api/mcp-connections/${created.id}` });
    expect(del.statusCode).toBe(204);
    const gone = await app.inject({ method: 'GET', url: `/api/mcp-connections/${created.id}` });
    expect(gone.statusCode).toBe(404);
  });

  it('secrets: write-only, in the keychain, never in a response, SQLite or an event', async () => {
    const keychain = new MemoryJiraSecrets();
    const { app } = await startApp({ environmentSecrets: keychain });
    const created = await create(app, stdio({ secretEnv: ['FIXTURE_TOKEN', 'OTHER'] }));
    expect(await putSecret(app, created.id, 'FIXTURE_TOKEN', SECRET)).toBe(204);
    expect(await putSecret(app, created.id, 'NOT_LISTED', SECRET)).toBe(400);
    expect(keychain.values.get(`mcp-${created.id}-s-FIXTURE_TOKEN`)).toBe(SECRET);

    const got = await app.inject({ method: 'GET', url: `/api/mcp-connections/${created.id}` });
    expect(got.body).not.toContain(SECRET);
    expect(McpConnection.parse(got.json()).secretsSet).toEqual(['FIXTURE_TOKEN']);
    const list = await app.inject({ method: 'GET', url: '/api/mcp-connections' });
    expect(list.body).not.toContain(SECRET);
    expect(sqliteText(app)).not.toContain(SECRET);
    expect(sqliteText(app)).toContain('mcp.connection.changed');

    const delMissing = await app.inject({
      method: 'DELETE',
      url: `/api/mcp-connections/${created.id}/secrets/OTHER`,
    });
    expect(delMissing.statusCode).toBe(404);

    // A name the record drops loses its value; deleting the connection removes the rest.
    expect(await putSecret(app, created.id, 'OTHER', 'ikinci-değer')).toBe(204);
    await app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: stdio({ secretEnv: ['FIXTURE_TOKEN'] }),
    });
    expect(keychain.values.has(`mcp-${created.id}-s-OTHER`)).toBe(false);
    await app.inject({ method: 'DELETE', url: `/api/mcp-connections/${created.id}` });
    expect([...keychain.values.keys()].filter((k) => k.startsWith('mcp-'))).toEqual([]);
  });

  it('a keychain failure keeps the record: delete and a dropped name can be retried, nothing is orphaned', async () => {
    class FailingKeychain extends MemoryJiraSecrets {
      failDeletes = false;
      override async delete(account: string): Promise<void> {
        if (this.failDeletes) throw new Error('keychain locked');
        await super.delete(account);
      }
    }
    const keychain = new FailingKeychain();
    const { app } = await startApp({ environmentSecrets: keychain });
    const created = await create(app, stdio({ secretEnv: ['FIXTURE_TOKEN', 'OTHER'] }));
    expect(await putSecret(app, created.id, 'FIXTURE_TOKEN', SECRET)).toBe(204);
    expect(await putSecret(app, created.id, 'OTHER', 'ikinci-değer')).toBe(204);
    const url = `/api/mcp-connections/${created.id}`;

    keychain.failDeletes = true;
    // Dropping a name: the keychain fails, so the record still lists it (the value is not lost
    // track of).
    const put = await app.inject({
      method: 'PUT',
      url,
      payload: stdio({ secretEnv: ['FIXTURE_TOKEN'], title: 'Değişmemeli' }),
    });
    expect(put.statusCode).toBe(500);
    expect(put.body).not.toContain(SECRET);
    const kept = McpConnection.parse((await app.inject({ method: 'GET', url })).json());
    expect(kept.title).toBe('Fixture MCP');
    expect(kept.secretEnv).toEqual(['FIXTURE_TOKEN', 'OTHER']);
    // Deleting: the row stays while its values are still in the keychain.
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(500);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
    expect(keychain.values.has(`mcp-${created.id}-s-FIXTURE_TOKEN`)).toBe(true);

    keychain.failDeletes = false;
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
    expect([...keychain.values.keys()].filter((k) => k.startsWith('mcp-'))).toEqual([]);
  });

  it('an unreadable row: not listed, its name is free, a save or the bootstrap file replaces it', async () => {
    const keychain = new MemoryJiraSecrets();
    const dataDir = tempDir();
    const first = await startApp({ dataDir, environmentSecrets: keychain });
    const sqlite = first.app.studio.database.sqlite;
    const insert = sqlite.prepare(
      `INSERT INTO mcp_connections (id, name, definition_json, origin, created_at, updated_at)
       VALUES (?, ?, ?, 'api', ?, ?)`,
    );
    const now = new Date().toISOString();
    // Broken JSON, and JSON of the wrong shape that still names a secret.
    insert.run('broken-1', 'fixture', '{not json', now, now);
    insert.run(
      'broken-2',
      'ikinci',
      JSON.stringify({ transport: 'stdio', name: 'ikinci', secretEnv: ['OLD_TOKEN'], args: 7 }),
      now,
      now,
    );
    keychain.values.set('mcp-broken-2-s-OLD_TOKEN', SECRET);
    // A row older save rules accepted (a secret-looking plain value) is still a connection.
    insert.run(
      'legacy-1',
      'eski',
      JSON.stringify(
        SaveMcpConnectionRequest.parse(stdio({ name: 'eski', secretEnv: [] })),
      ).replace('"FIXTURE_MODE":"test"', '"API_KEY":"duz-metin"'),
      now,
      now,
    );

    expect((await mcpList(first.app)).map((c) => c.name)).toEqual(['eski']);
    expect(
      (await first.app.inject({ method: 'GET', url: '/api/mcp-connections/broken-1' })).statusCode,
    ).toBe(404);
    // The name is free: 201, not a 409 for a record nobody can see.
    const created = await create(first.app, stdio());
    expect(created.id).not.toBe('broken-1');
    // Renaming onto the other broken row's name works too; its keychain value goes with it.
    const renamed = await first.app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: stdio({ name: 'ikinci' }),
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(keychain.values.has('mcp-broken-2-s-OLD_TOKEN')).toBe(false);
    expect((await mcpList(first.app)).map((c) => c.name)).toEqual(['eski', 'ikinci']);
    const rows = sqlite.prepare('SELECT id FROM mcp_connections ORDER BY id').all() as {
      id: string;
    }[];
    expect(rows.map((r) => r.id).sort()).toEqual([created.id, 'legacy-1'].sort());
    // The legacy row keeps working until its next save, which applies today's rules.
    const legacy = await first.app.inject({
      method: 'PUT',
      url: '/api/mcp-connections/legacy-1',
      payload: stdio({ name: 'eski', secretEnv: [], env: { API_KEY: 'duz-metin' } }),
    });
    expect(legacy.statusCode).toBe(400);
    insert.run('broken-3', 'dosyadan', '[]', now, now);
    await first.app.close();

    // The bootstrap file names the unreadable row: the startup replaces it instead of failing.
    const file = path.join(tempDir(), 'mcp.json');
    writeFileSync(file, JSON.stringify([stdio({ name: 'dosyadan' })]));
    const second = await startApp({
      dataDir,
      environmentSecrets: keychain,
      config: { mcpConnectionsFile: file },
    });
    const after = await mcpList(second.app);
    expect(after.map((c) => c.name)).toEqual(['dosyadan', 'eski', 'ikinci']);
    expect(after.find((c) => c.name === 'dosyadan')).toMatchObject({ origin: 'file' });
    await second.app.close();
  });

  it('bootstrap file: upsert by name at startup; secrets in the file are refused', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'mcp.json');
    writeFileSync(file, JSON.stringify({ connections: [stdio()] }));
    expect(loadConfig({ STUDIO_MCP_CONNECTIONS_FILE: file }).mcpConnectionsFile).toBe(file);
    expect(loadConfig({ STUDIO_MCP_WITH_GUARDS: '1' }).mcpWithGuards).toBe(true);
    const dataDir = tempDir();
    const first = await startApp({ dataDir, config: { mcpConnectionsFile: file } });
    const [loaded] = await mcpList(first.app);
    expect(loaded).toMatchObject({ name: 'fixture', origin: 'file', title: 'Fixture MCP' });
    await first.app.close();
    writeFileSync(file, JSON.stringify([stdio({ title: 'Güncel' })]));
    const second = await startApp({ dataDir, config: { mcpConnectionsFile: file } });
    const again = await mcpList(second.app);
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ id: loaded!.id, title: 'Güncel' });
    await second.app.close();

    for (const bad of [
      [{ ...stdio(), secrets: { FIXTURE_TOKEN: SECRET } }],
      [stdio({ env: { DB_PASSWORD: SECRET } })],
    ]) {
      writeFileSync(file, JSON.stringify(bad));
      const err = await startApp({ config: { mcpConnectionsFile: file } }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toMatch(/STUDIO_MCP_CONNECTIONS_FILE/);
      expect(err!.message).not.toContain(SECRET);
    }
  });
});

async function mcpList(app: App): Promise<McpConnection[]> {
  return McpConnectionListResponse.parse(
    (await app.inject({ method: 'GET', url: '/api/mcp-connections' })).json(),
  ).items;
}

describe('K-332: the test endpoint (real stdio MCP fixture)', () => {
  it('starts the server, lists its tools with the filter, stops it', async () => {
    const { app } = await startApp();
    const created = await create(app, stdio({ toolsAllow: ['echo', 'show_*'] }));
    expect(await putSecret(app, created.id, 'FIXTURE_TOKEN', SECRET)).toBe(204);
    const res = await app.inject({
      method: 'POST',
      url: `/api/mcp-connections/${created.id}/test`,
    });
    expect(res.statusCode).toBe(200);
    const result = McpConnectionTestResponse.parse(res.json());
    expect(result).toMatchObject({
      ok: true,
      serverName: 'studio-fixture',
      toolCount: 3,
      missingSecrets: [],
      error: null,
    });
    expect(result.tools.map((t) => [t.name, t.allowed])).toEqual([
      ['echo', true],
      ['show_env', true],
      ['cwd', false],
    ]);
  }, 30_000);

  it('a failing server: the error says why, the secret is masked; missing secrets are named', async () => {
    const { app } = await startApp();
    const created = await create(app, stdio({ env: { FIXTURE_FAIL: '1' } }));
    expect(await putSecret(app, created.id, 'FIXTURE_TOKEN', SECRET)).toBe(204);
    const failed = McpConnectionTestResponse.parse(
      (await app.inject({ method: 'POST', url: `/api/mcp-connections/${created.id}/test` })).json(),
    );
    expect(failed.ok).toBe(false);
    expect(failed.errorCode).not.toBeNull();
    expect(failed.error).toContain('açılış hatası');
    expect(failed.error).not.toContain(SECRET);

    const other = await create(app, stdio({ name: 'eksik' }));
    const missing = McpConnectionTestResponse.parse(
      (await app.inject({ method: 'POST', url: `/api/mcp-connections/${other.id}/test` })).json(),
    );
    expect(missing).toMatchObject({ ok: true, missingSecrets: ['FIXTURE_TOKEN'] });

    const spawn = await create(app, stdio({ name: 'yok', command: '/yok/boyle-bir-komut' }));
    const notFound = McpConnectionTestResponse.parse(
      (await app.inject({ method: 'POST', url: `/api/mcp-connections/${spawn.id}/test` })).json(),
    );
    expect(notFound.ok).toBe(false);
  }, 30_000);
});

/* ------------------------------------------------------------------ runtime */

const ORCHESTRATOR = agentMd('qa-orchestrator', {
  title: 'QA Orchestrator',
  tools: ['agent.run', 'run.start', 'run.finish', 'user.ask'],
  capabilities: ['orchestration'],
  tasks: ['general'],
  body: '# qa-orchestrator\n\nORKESTRATÖR',
});
const EXECUTOR = agentMd('ui-test-expert', {
  title: 'UI Test Expert',
  tools: ['skill.read', 'user.ask', 'run.start', 'run.case', 'run.finish', 'browser.open'],
  skills: ['form-validation'],
  capabilities: ['ui_testing'],
  tasks: ['ui_test'],
  body: '# ui-test-expert\n\nYÜRÜTÜCÜ',
});

const done = (): RuntimeEvent => ({
  type: 'done',
  stopReason: 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1 },
});

async function setup(config: { guards: 'off' | 'on'; mcpWithGuards?: boolean }) {
  const keychain = new MemoryJiraSecrets();
  const built = await agentChat({
    libraryDir: writeLibrary(
      { 'qa-orchestrator': ORCHESTRATOR, 'ui-test-expert': EXECUTOR },
      FIXTURE_SKILLS,
    ),
    config,
    environmentSecrets: keychain,
    skillModePlaywright: () => null,
    execution: {
      browser: new FakeBrowser(),
      http: new FakeHttp(),
      probe: () => Promise.resolve(true),
    },
  });
  await built.app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: BASE_URL,
    extraOrigins: [],
    kind: 'test',
    allowWrites: true,
  });
  return { ...built, keychain };
}

async function profileOf(
  built: Awaited<ReturnType<typeof setup>>,
  agentId: string,
): Promise<TurnInput> {
  let seen: TurnInput | undefined;
  built.provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
    seen = input;
    yield { type: 'session', sessionId: null, mode: 'new' };
    yield { type: 'text', text: 'tamam' };
    yield done();
  };
  await createDone(built.app, 'Mağazayı denetle', { agentId });
  return seen!;
}

describe('K-332: runtime', () => {
  it('guards off: the executor gets the server with its secret resolved at launch, named in its prompt', async () => {
    const built = await setup({ guards: 'off' });
    const created = await create(built.app, stdio());
    expect(await putSecret(built.app, created.id, 'FIXTURE_TOKEN', SECRET)).toBe(204);
    const input = await profileOf(built, 'ui-test-expert');
    const external = input.profile!.externalMcp!;
    expect(input.profile!.skillMode).toBeDefined();
    expect(external.names).toEqual(['fixture']);
    expect(await external.launch()).toEqual({
      fixture: {
        type: 'stdio',
        command: process.execPath,
        args: [FIXTURE],
        env: { FIXTURE_MODE: 'test', FIXTURE_TOKEN: SECRET },
      },
    });
    expect(input.profile!.systemPrompt).toContain('`fixture` (Fixture MCP): Deneme sunucusu');
    expect(input.profile!.systemPrompt).not.toContain(SECRET);
    // #534: the agent is told the vault reference is not resolved in an external tool's input.
    expect(input.profile!.systemPrompt).toMatch(/girdisine `\{\{secret:AD\}\}` YAZMA/);
    expect(external.mask(`değer ${SECRET}`)).not.toContain(SECRET);
  });

  it('scope: the orchestrator only when the connection says so; disabled connections never', async () => {
    const built = await setup({ guards: 'off' });
    const created = await create(built.app, stdio({ secretEnv: [] }));
    expect((await profileOf(built, 'qa-orchestrator')).profile!.externalMcp).toBeUndefined();
    await built.app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: stdio({ secretEnv: [], scope: { agents: 'executors', orchestrator: true } }),
    });
    const orchestrator = await profileOf(built, 'qa-orchestrator');
    expect(orchestrator.profile!.externalMcp!.names).toEqual(['fixture']);
    expect(orchestrator.profile!.skillMode).toBeUndefined();

    await built.app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: stdio({
        secretEnv: [],
        scope: { agents: ['api-test-expert'], orchestrator: false },
      }),
    });
    expect((await profileOf(built, 'ui-test-expert')).profile!.externalMcp).toBeUndefined();
    await built.app.inject({
      method: 'PUT',
      url: `/api/mcp-connections/${created.id}`,
      payload: stdio({ secretEnv: [], enabled: false }),
    });
    expect((await profileOf(built, 'ui-test-expert')).profile!.externalMcp).toBeUndefined();
  });

  it('guards on: off unless STUDIO_MCP_WITH_GUARDS', async () => {
    const off = await setup({ guards: 'on' });
    await create(off.app, stdio({ secretEnv: [] }));
    expect((await profileOf(off, 'ui-test-expert')).profile!.externalMcp).toBeUndefined();

    const on = await setup({ guards: 'on', mcpWithGuards: true });
    await create(on.app, stdio({ secretEnv: [] }));
    const input = await profileOf(on, 'ui-test-expert');
    expect(input.profile!.skillMode).toBeUndefined();
    expect(input.profile!.externalMcp!.names).toEqual(['fixture']);
    expect(
      McpConnectionListResponse.parse(
        (await on.app.inject({ method: 'GET', url: '/api/mcp-connections' })).json(),
      ).policy,
    ).toEqual({ attached: true, guards: 'on', withGuards: true });
  });

  it('a call is a run step; output echoing the secret is masked in the step, evidence and run record', async () => {
    const built = await setup({ guards: 'off' });
    const created = await create(built.app, stdio());
    expect(await putSecret(built.app, created.id, 'FIXTURE_TOKEN', SECRET)).toBe(204);
    built.provider.script = async function* (input): AsyncGenerator<RuntimeEvent> {
      yield { type: 'session', sessionId: null, mode: 'new' };
      await input.profile!.externalMcp!.launch();
      yield* callTool(input, 'run.start', { title: 'MCP koşusu', baseUrl: BASE_URL });
      const call = {
        type: 'tool' as const,
        toolUseId: 'mcp-1',
        tool: 'fixture:show_env',
        // The Claude Code provider masks the summary with the profile's masker (as here); the
        // raw output below is left to the runtime's own masking.
        summary: input.profile!.externalMcp!.mask(`show_env: FIXTURE_TOKEN ${SECRET}`),
        external: true,
      };
      yield { ...call, phase: 'started' };
      yield { ...call, phase: 'completed', output: `FIXTURE_TOKEN=${SECRET}\nbitti` };
      yield* callTool(input, 'run.finish', { summary: 'Tamam.', verdict: 'passed' });
      yield done();
    };
    const accepted = await createDone(built.app, 'Mağazayı denetle', { agentId: 'ui-test-expert' });
    const execution = built.app.studio.execution;
    const run = execution.store.listRuns({ limit: 5 })[0]!;
    const step = execution.store
      .listSteps(run.id, { limit: 50 })
      .find((s) => s.tool === 'fixture:show_env');
    expect(step).toMatchObject({ kind: 'observation', status: 'succeeded' });
    expect(step!.title).not.toContain(SECRET);
    await waitFor(() => execution.store.listEvidence(run.id).some((e) => e.stepId === step!.id));
    const log = execution.store.listEvidence(run.id).find((e) => e.stepId === step!.id)!;
    const content = execution.evidence.open(execution.evidence.get(log.id));
    if (content.status !== 'ok') throw new Error(content.status);
    const chunks: Buffer[] = [];
    for await (const chunk of content.stream) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    expect(text).toContain('FIXTURE_TOKEN=••••••');
    expect(text).toContain('bitti');
    // The agent run's tool call record and every table: no secret.
    expect(accepted.conversation.id).toBeTruthy();
    expect(sqliteText(built.app)).toContain('fixture:show_env');
    expect(sqliteText(built.app)).not.toContain(SECRET);
  });
});
