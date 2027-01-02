/**
 * K-436: another system of the company starts tests for the people who use it. It holds one key
 * (`tests:run`) and names the person per request; Studio's MCP server asks here whose key it is
 * and whether the person is known. Synthetic data only.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isClassifiedRoute } from '../src/identity/ownership.ts';
import { startApp, tempDir } from './helpers.ts';

const ADMIN = 'sahip@example.test';
const AYSE = 'ayse@example.test';
const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const DOOR = '/api/external/person';
const web = (who: string) => ({ 'x-forwarded-email': who });
const service = { 'x-studio-delegate-service': SECRET };

async function world(options: { admins?: string[]; dataDir?: string } = {}) {
  const { app, dataDir } = await startApp({
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      admins: options.admins ?? [ADMIN],
      delegateSecret: SECRET,
    },
  });
  const call = (
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown,
    remoteAddress = '10.42.0.17',
  ) =>
    app.inject({
      method,
      url,
      headers,
      remoteAddress,
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const issue = async (scope = 'tests:run') => {
    const made = await call('POST', '/api/me/admin-keys', web(ADMIN), { scope, days: 90 });
    expect(made.statusCode, made.body).toBe(201);
    return made.json() as { id: string; key: string };
  };
  /** What the MCP server asks, from the pod's own loopback. */
  const ask = (key: string, person?: string, from = '127.0.0.1') =>
    call(
      'GET',
      DOOR,
      {
        ...service,
        'x-studio-external-key': key,
        ...(person !== undefined ? { 'x-studio-person': person } : {}),
      },
      undefined,
      from,
    );
  const people = () =>
    (
      app.studio.database.sqlite.prepare('SELECT identity FROM users ORDER BY identity').all() as {
        identity: string;
      }[]
    ).map((row) => row.identity);
  return { app, dataDir, call, issue, ask, people };
}

describe('K-436: an external system acts for a person', () => {
  it('a working key and a person who signed in before: that person', async () => {
    const w = await world();
    await w.call('GET', '/api/me', web(AYSE));
    const { key } = await w.issue();
    const answer = await w.ask(key, ' Ayse@Example.Test ');
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.json()).toEqual({ identity: AYSE, name: 'ayse' });
    expect(answer.body).not.toContain(key);
  });

  it('nobody is created by being named', async () => {
    const w = await world();
    const { key } = await w.issue();
    const before = w.people();
    const answer = await w.ask(key, 'yeni@example.test');
    expect(answer.statusCode).toBe(403);
    expect(answer.json().error.code).toBe('person_unknown');
    expect(w.people()).toEqual(before);
    // After one sign-in of their own the same request works.
    await w.call('GET', '/api/me', web('yeni@example.test'));
    expect((await w.ask(key, 'yeni@example.test')).statusCode).toBe(200);
  });

  it('says what is missing: the person, or a value no sign-in would send', async () => {
    const w = await world();
    const { key } = await w.issue();
    for (const person of [undefined, '', '   ', 'iki kelime', 'x'.repeat(255)]) {
      const answer = await w.ask(key, person);
      expect(answer.statusCode, String(person)).toBe(400);
      expect(answer.json().error.details[0].path).toBe('headers.x-studio-person');
    }
  });

  it('any other key is no key here: made up, of another kind, revoked, no administrator', async () => {
    const dataDir = tempDir();
    const w = await world({ dataDir });
    await w.call('GET', '/api/me', web(AYSE));
    const { key, id } = await w.issue();
    const writer = await w.issue('vault:write');
    const reader = await w.issue('runs:read');
    for (const wrong of ['', 'jsa_' + 'A'.repeat(43), key + 'x', writer.key, reader.key]) {
      const answer = await w.ask(wrong, AYSE);
      expect(answer.statusCode, wrong.slice(0, 8)).toBe(401);
      expect(answer.json().error.code).toBe('identity_required');
    }
    // A wrong key learns nothing about who exists.
    expect((await w.ask('jsa_x', 'yeni@example.test')).statusCode).toBe(401);
    expect((await w.ask(key, AYSE)).statusCode).toBe(200);
    expect((await w.call('DELETE', '/api/me/admin-keys/' + id, web(ADMIN))).statusCode).toBe(204);
    expect((await w.ask(key, AYSE)).statusCode).toBe(401);

    const second = await w.issue();
    expect((await w.ask(second.key, AYSE)).statusCode).toBe(200);
    await w.app.close();
    const later = await world({ dataDir, admins: ['baskasi@example.test'] });
    expect((await later.ask(second.key, AYSE)).statusCode).toBe(401);
  });

  it('only the MCP server asks, from inside the pod', async () => {
    const w = await world();
    await w.call('GET', '/api/me', web(AYSE));
    const { key } = await w.issue();
    const named = { 'x-studio-external-key': key, 'x-studio-person': AYSE };
    expect((await w.ask(key, AYSE, '10.42.0.17')).statusCode).toBe(401);
    expect((await w.call('GET', DOOR, named, undefined, '127.0.0.1')).statusCode).toBe(401);
    for (const who of [AYSE, ADMIN]) {
      const answer = await w.call('GET', DOOR, { ...web(who), ...named });
      expect(answer.statusCode, who).toBe(403);
    }
    expect(isClassifiedRoute('GET ' + DOOR)).toBe(true);
  });

  it('the key by itself opens nothing', async () => {
    const w = await world();
    const { key } = await w.issue();
    const bearer = { authorization: 'Bearer ' + key };
    for (const url of [
      '/api/admin/read/test-runs',
      '/api/admin/read/system/capacity',
      '/api/admin/vault/environments',
    ])
      expect((await w.call('GET', url, bearer)).statusCode, url).toBe(403);
    for (const url of ['/api/me', '/api/conversations', '/api/test-runs', DOOR])
      expect((await w.call('GET', url, bearer)).statusCode, url).toBe(401);
  });

  it("the key's own trail: one line per person, with the last time; the key is never written", async () => {
    const w = await world();
    for (const who of [AYSE, 'bora@example.test']) await w.call('GET', '/api/me', web(who));
    const { key } = await w.issue();
    for (const who of [AYSE, 'bora@example.test', AYSE, AYSE]) await w.ask(key, who);
    await w.ask(key, 'yeni@example.test');
    const [entry] = (await w.call('GET', '/api/me/admin-keys', web(ADMIN))).json().items;
    expect(entry.scope).toBe('tests:run');
    expect(entry.lastUsedAt).not.toBeNull();
    expect(
      entry.recent.map((line: { action: string; name: string }) => [line.action, line.name]),
    ).toEqual([
      ['act', 'bora@example.test'],
      ['act', AYSE],
    ]);
    expect(readFileSync(path.join(w.dataDir, 'admin-keys.json'), 'utf8')).not.toContain(key);
  });
});

describe('K-436: where there is no such door', () => {
  it('a local installation', async () => {
    const { app } = await startApp({ config: { delegateSecret: SECRET } });
    const answer = await app.inject({ method: 'GET', url: DOOR, headers: service });
    expect(answer.statusCode).toBe(404);
  });
});
