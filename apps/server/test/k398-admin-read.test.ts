/**
 * K-398: an administrator's key that READS test runs from outside the sign-in: the runs, reports,
 * evidence and agent steps an administrator sees on the web, under its own prefix, and nothing
 * else; and the script that saves one run into a folder with it. Synthetic data only.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AdminKeys } from '../src/identity/admin-keys.ts';
import { listRuns, pullRun, runIdIn, RunPullError } from '../src/reports/run-pull.ts';
import { startApp, tempDir } from './helpers.ts';

const ADMIN = 'sahip@example.test';
const AYSE = 'ayse@example.test';
const READ = '/api/admin/read';
const web = (who: string) => ({ 'x-forwarded-email': who });
const bearer = (key: string) => ({ authorization: 'Bearer ' + key });
const PNG = Buffer.from('iVBORw0KGgo=', 'base64');

async function world(options: { pod?: boolean } = {}) {
  const pod = options.pod ?? true;
  const { app, dataDir } = await startApp({
    config: pod ? { deployment: 'pod', identityHeader: 'x-forwarded-email', admins: [ADMIN] } : {},
  });
  const sqlite = app.studio.database.sqlite;
  const call = (method: string, url: string, headers: Record<string, string>, body?: object) =>
    app.inject({
      method: method as 'GET',
      url,
      headers,
      remoteAddress: '10.42.0.17',
      ...(body ? { payload: body } : {}),
    });
  const key = async (scope: string): Promise<string> => {
    const made = await call('POST', '/api/me/admin-keys', web(ADMIN), { scope, days: 7 });
    expect(made.statusCode, made.body).toBe(201);
    return made.json().key as string;
  };
  const now = '2026-12-31T08:40:00.000Z';
  const evidence = (runId: string, over: Partial<Record<string, string | number>> = {}): string => {
    const id = randomUUID();
    const relative = `runs/${runId}/${id}.png`;
    mkdirSync(path.join(dataDir, 'runs', runId), { recursive: true });
    writeFileSync(path.join(dataDir, relative), PNG);
    sqlite
      .prepare(
        `INSERT INTO evidence (id, run_id, case_id, step_id, agent_id, type, title, media_type,
           size_bytes, sha256, relative_path, missing, sensitive, metadata_json, created_at)
         VALUES (?, ?, NULL, NULL, NULL, ?, ?, 'image/png', ?, ?, ?, 0, ?, '{}', ?)`,
      )
      .run(
        id,
        runId,
        over.type ?? 'screenshot',
        over.title ?? 'Giriş ekranı',
        PNG.length,
        createHash('sha256').update(PNG).digest('hex'),
        relative,
        over.sensitive ?? 0,
        now,
      );
    return id;
  };
  /** A person's run with its conversation, its agent run and one picture. */
  const run = async (who: string | null) => {
    if (who !== null) await call('GET', '/api/me', web(who));
    const owner =
      who === null
        ? null
        : ((await call('GET', '/api/me', web(who))).json().identity.user.id as string);
    const ids = { conversation: randomUUID(), agentRun: randomUUID(), run: randomUUID() };
    sqlite
      .prepare(
        `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at, created_by)
         VALUES (?, 'Panel testi', 'user', 'claude-local', ?, ?, ?)`,
      )
      .run(ids.conversation, now, now, owner);
    sqlite
      .prepare(
        `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, conversation_id, task_type,
           input, status, provider_kind, output, started_at, created_by)
         VALUES (?, 'ui-test-expert', 'UI uzmanı', 1, ?, 'chat', 'Paneli aç', 'completed', 'claude-local',
           'Tarayıcı başlatılamadı', ?, ?)`,
      )
      .run(ids.agentRun, ids.conversation, now, owner);
    sqlite
      .prepare(
        `INSERT INTO test_runs (id, conversation_id, agent_run_id, title, task, mode, state,
           environment_json, browser_json, limits_json, created_at)
         VALUES (?, ?, ?, 'Yönetim paneli', 'Paneli aç', 'agent', 'completed', ?, '{}', '{}', ?)`,
      )
      .run(
        ids.run,
        ids.conversation,
        ids.agentRun,
        JSON.stringify({
          id: randomUUID(),
          name: 'Test sitesi',
          baseUrl: 'https://test.example.com',
          extraOrigins: [],
          kind: 'test',
          allowWrites: false,
          proxy: null,
          authOrigins: [],
        }),
        now,
      );
    return ids;
  };
  return { app, call, key, run, evidence, sqlite };
}

describe('K-398: what a reading key opens', () => {
  it('reads everybody’s runs, reports, pictures and agent steps, and says whose they are', async () => {
    const w = await world();
    const ayse = await w.run(AYSE);
    const picture = w.evidence(ayse.run);
    const key = await w.key('runs:read');
    const get = (where: string) => w.call('GET', READ + where, bearer(key));

    const list = await get('/test-runs');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect(list.json().items[0]).toMatchObject({
      id: ayse.run,
      title: 'Yönetim paneli',
      owner: { name: expect.any(String) },
    });
    for (const where of [
      `/test-runs/${ayse.run}`,
      `/test-runs/${ayse.run}/steps`,
      `/test-runs/${ayse.run}/assertions`,
      `/test-runs/${ayse.run}/evidence`,
      `/test-runs/${ayse.run}/summary`,
      `/test-runs/${ayse.run}/report`,
      `/test-runs/${ayse.run}/report.json`,
      `/evidence/${picture}`,
      `/agent-runs/${ayse.agentRun}`,
      `/agent-runs?conversationId=${ayse.conversation}`,
      `/event-log?scope=run&id=${ayse.run}`,
      `/event-log?scope=agentRun&id=${ayse.agentRun}`,
    ]) {
      const answer = await get(where);
      expect(answer.statusCode, `${where} ${answer.body}`).toBe(200);
    }
    const html = await get(`/test-runs/${ayse.run}/report.html`);
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.body).toContain('Yönetim paneli');
    const bytes = await get(`/evidence/${picture}/content`);
    expect(bytes.statusCode).toBe(200);
    expect(bytes.rawPayload.equals(PNG)).toBe(true);
  });

  it('nobody’s run, a sensitive picture, a trace and a conversation’s events stay closed', async () => {
    const w = await world();
    const old = await w.run(null);
    const ayse = await w.run(AYSE);
    const key = await w.key('runs:read');
    const get = async (where: string) =>
      (await w.call('GET', READ + where, bearer(key))).statusCode;
    expect(await get(`/test-runs/${old.run}`)).toBe(404);
    expect(await get(`/agent-runs/${old.agentRun}`)).toBe(404);
    expect(await get(`/test-runs/${randomUUID()}`)).toBe(404);
    for (const over of [{ sensitive: 1 }, { type: 'trace' }]) {
      const id = w.evidence(ayse.run, over);
      expect(await get(`/evidence/${id}`)).toBe(200);
      expect(await get(`/evidence/${id}/content`)).toBe(403);
    }
    expect(await get(`/event-log?scope=conversation&id=${ayse.conversation}`)).toBe(403);
    expect(await get(`/event-log?scope=run&scope=conversation&id=${ayse.conversation}`)).toBe(404);
  });

  it('opens nothing else: no conversation, no vault, no setting, no change, no other address', async () => {
    const w = await world();
    const ayse = await w.run(AYSE);
    const key = await w.key('runs:read');
    const status = async (method: string, url: string) =>
      (await w.call(method, url, bearer(key), method === 'GET' ? undefined : {})).statusCode;
    // Its own prefix has no such thing.
    for (const where of [
      `/conversations/${ayse.conversation}`,
      `/conversations/${ayse.conversation}/messages`,
      '/environments',
      '/jira/connections',
      '/mcp-connections',
      `/test-runs/${ayse.run}/frame`,
    ])
      expect(await status('GET', READ + where), where).toBe(404);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect(await status(method, `${READ}/test-runs/${ayse.run}`), method).toBe(404);
    // The ordinary addresses do not know the key, and the other door refuses it.
    for (const url of [
      '/api/test-runs',
      `/api/test-runs/${ayse.run}`,
      '/api/conversations',
      '/api/me/admin-keys',
    ])
      expect(await status('GET', url), url).toBe(401);
    expect(await status('GET', '/api/admin/vault/environments')).toBe(403);
  });

  it('nobody passes without the key: not a signed-in person, not a vault key', async () => {
    const w = await world();
    const ayse = await w.run(AYSE);
    const where = `${READ}/test-runs/${ayse.run}`;
    expect((await w.call('GET', where, {})).statusCode).toBe(401);
    expect((await w.call('GET', where, web(ADMIN))).statusCode).toBe(401);
    expect((await w.call('GET', where, bearer('jsa_' + 'A'.repeat(43)))).statusCode).toBe(401);
    const vault = await w.key('vault:write');
    expect((await w.call('GET', where, bearer(vault))).statusCode).toBe(403);
  });

  it('stops working when it is revoked', async () => {
    const w = await world();
    const ayse = await w.run(AYSE);
    const key = await w.key('runs:read');
    const where = `${READ}/test-runs/${ayse.run}`;
    expect((await w.call('GET', where, bearer(key))).statusCode).toBe(200);
    const [{ id }] = (await w.call('GET', '/api/me/admin-keys', web(ADMIN))).json().items;
    await w.call('DELETE', `/api/me/admin-keys/${id}`, web(ADMIN));
    expect((await w.call('GET', where, bearer(key))).statusCode).toBe(401);
  });

  it('locally there is no such door', async () => {
    const w = await world({ pod: false });
    expect((await w.call('GET', `${READ}/test-runs`, {})).statusCode).toBe(404);
    expect(w.app.routePatterns.filter((route) => route.includes('/admin/read'))).toEqual([]);
  });
});

describe('K-398: the key’s trail', () => {
  it('one line per run, with the last time; written at most once a minute', () => {
    let now = new Date('2026-12-31T09:00:00.000Z');
    const keys = new AdminKeys({ file: path.join(tempDir(), 'admin-keys.json'), now: () => now });
    const { id } = keys.issue(ADMIN, 'runs:read', 7);
    const [a, b] = [randomUUID(), randomUUID()];
    const recent = () => keys.list(ADMIN)[0]!.recent.map((x) => [x.action, x.name, x.at]);
    keys.recordRead(id, { runId: a, name: 'Panel' });
    now = new Date('2026-12-31T09:00:30.000Z');
    keys.recordRead(id, { runId: a, name: 'Panel' });
    keys.recordRead(id, { runId: b, name: 'İlan' });
    keys.recordRead(id);
    expect(recent()).toEqual([
      ['read', 'İlan', '2026-12-31T09:00:30.000Z'],
      ['read', 'Panel', '2026-12-31T09:00:00.000Z'],
    ]);
    now = new Date('2026-12-31T09:02:00.000Z');
    keys.recordRead(id, { runId: a, name: 'Panel' });
    expect(recent().map((x) => x[1])).toEqual(['Panel', 'İlan']);
    expect(keys.list(ADMIN)[0]!.lastUsedAt).toBe('2026-12-31T09:02:00.000Z');
  });

  it('the administrator sees on the web which runs were read', async () => {
    const w = await world();
    const ayse = await w.run(AYSE);
    const picture = w.evidence(ayse.run);
    const key = await w.key('runs:read');
    await w.call('GET', `${READ}/evidence/${picture}/content`, bearer(key));
    await w.call('GET', `${READ}/test-runs/${ayse.run}/report.html`, bearer(key));
    const [shown] = (await w.call('GET', '/api/me/admin-keys', web(ADMIN))).json().items;
    expect(shown.scope).toBe('runs:read');
    expect(shown.recent).toEqual([
      { at: expect.any(String), action: 'read', runId: ayse.run, name: 'Yönetim paneli' },
    ]);
  });
});

describe('K-398: saving a run into a folder', () => {
  async function script() {
    const w = await world();
    const ayse = await w.run(AYSE);
    const picture = w.evidence(ayse.run);
    w.evidence(ayse.run, { sensitive: 1, title: 'Parola ekranı' });
    const key = await w.key('runs:read');
    const lines: string[] = [];
    const options = {
      url: new URL('https://studio.example.test'),
      key,
      out: (line: string) => lines.push(line),
      fetcher: async (address: string, init: RequestInit) => {
        const url = new URL(address);
        const answer = await w.call(
          'GET',
          url.pathname + url.search,
          init.headers as Record<string, string>,
        );
        return new Response(new Uint8Array(answer.rawPayload), { status: answer.statusCode });
      },
    };
    return { w, ayse, picture, key, lines, options };
  }

  it('the report as a page, the records, the agents’ steps and the pictures', async () => {
    const s = await script();
    const folder = tempDir();
    const pulled = await pullRun(s.options, { runId: s.ayse.run, folder, evidence: true });
    expect(readdirSync(pulled.folder).sort()).toEqual([
      'ajan-adimlari.md',
      'ajanlar.json',
      'kanit',
      'kosu.json',
      'olaylar.json',
      'rapor.html',
      'rapor.json',
    ]);
    const read = (name: string) => readFileSync(path.join(pulled.folder, name), 'utf8');
    expect(read('rapor.html')).toContain('Yönetim paneli');
    expect(read('ajan-adimlari.md')).toContain('Tarayıcı başlatılamadı');
    expect(JSON.parse(read('kosu.json')).evidence).toHaveLength(2);
    const [picture] = readdirSync(path.join(pulled.folder, 'kanit'));
    expect(picture).toBe(`001-screenshot-${s.picture.slice(0, 8)}.png`);
    expect(readFileSync(path.join(pulled.folder, 'kanit', picture!)).equals(PNG)).toBe(true);
    // Only its owner reads it; what was left out is said; the key is nowhere.
    expect(statSync(path.join(pulled.folder, 'rapor.html')).mode & 0o777).toBe(0o600);
    expect(pulled.skipped).toEqual([expect.stringContaining('Parola ekranı: hassas işaretli')]);
    expect(s.lines.join('\n')).toContain('Kaydedilmedi: Parola ekranı');
    for (const name of ['rapor.html', 'rapor.json', 'kosu.json', 'ajanlar.json', 'olaylar.json'])
      expect(read(name)).not.toContain(s.key);
    expect(s.lines.join('\n')).not.toContain(s.key);
  });

  it('lists the latest runs; a refusal is one sentence without the key', async () => {
    const s = await script();
    await listRuns(s.options, 5);
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toContain(s.ayse.run);
    expect(s.lines[0]).not.toMatch(/·\s*·/);
    const wrong = { ...s.options, key: 'jsa_' + 'B'.repeat(43) };
    const refused = await listRuns(wrong, 5).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RunPullError);
    expect((refused as Error).message).toBe(
      '/test-runs okunamadı (401: Geçerli bir yönetici anahtarı gerekiyor)',
    );
    const missing = pullRun(s.options, {
      runId: randomUUID(),
      folder: tempDir(),
      evidence: false,
    });
    await expect(missing).rejects.toThrow('404');
  });

  it('takes the run from its id or from an address', () => {
    const id = '24b3eba6-e890-44cb-b32b-e4641758ba09';
    expect(runIdIn(id)).toBe(id);
    expect(runIdIn(`https://studio.example.test/runs/${id}/report?x=1`)).toBe(id);
    expect(runIdIn('son koşu')).toBeNull();
  });
});

describe('K-419: the reading key reads the capacity numbers', () => {
  it('opens /system/capacity under its own door, and only with a key', async () => {
    const w = await world();
    const key = await w.key('runs:read');
    const read = await w.call('GET', READ + '/system/capacity', bearer(key));
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      runs: { live: 0, queued: 0 },
      limits: { maxTestRuns: expect.any(Number), memoryAdmitPercent: 85 },
    });
    expect((await w.call('GET', READ + '/system/capacity', {})).statusCode).toBe(401);
    // The key still opens nothing under the people's own address.
    expect((await w.call('GET', '/api/system/capacity', bearer(key))).statusCode).toBe(401);
  });
});
