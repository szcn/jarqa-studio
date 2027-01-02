/**
 * K-457: an application with a key may name a person only while that person still signs in
 * themselves. Studio is not told when somebody leaves the company: after 90 days without a
 * sign-in of their own nobody works in their name. Synthetic data only.
 */
import { cpSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection.ts';
import { IdentityStore } from '../src/identity/store.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';
import { AYSE, BORA, FIXES, fixWorld, web } from './fix-helpers.ts';
import { onCleanup, startApp, tempDir } from './helpers.ts';

const DAY = 86_400_000;
const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const ADMIN = 'sahip@example.test';
const TEXT =
  "Bu kişi Studio'ya hiç girmemiş ya da 90 gündür kendisi girmemiş; önce kendi hesabıyla giriş yapmalı.";

const signedInAt = (sqlite: BetterSqlite3.Database, who: string): string | null | undefined =>
  sqlite.prepare('SELECT signed_in_at FROM users WHERE identity = ?').pluck().get(who) as
    string | null | undefined;

describe('K-457: who may be named', () => {
  function store() {
    const handle = openDatabase(tempDir());
    onCleanup(() => handle.close());
    const clock = { at: Date.parse('2027-01-01T09:00:00.000Z') };
    const identity = new IdentityStore(handle.sqlite, () => new Date(clock.at));
    return { sqlite: handle.sqlite, clock, identity };
  }

  it('a person who signed in within 90 days; being named does not make it last longer', () => {
    const { clock, identity, sqlite } = store();
    expect(identity.named(AYSE)).toBeNull();
    const person = identity.signIn(AYSE)!;
    expect(identity.named(` ${AYSE.toUpperCase()} `)).toEqual(person);
    for (let day = 0; day < 89; day += 1) {
      clock.at += DAY;
      expect(identity.named(AYSE), `day ${day}`).toEqual(person);
      // Their MCP client and their computer's bridge work in their name all the while.
      identity.resolve(AYSE);
    }
    expect(signedInAt(sqlite, AYSE)).toBe('2027-01-01T09:00:00.000Z');
    clock.at += DAY;
    expect(identity.named(AYSE)).toBeNull();
    // They are still known; their own sign-in opens it again at once.
    expect(identity.find(AYSE)).toEqual(person);
    identity.signIn(AYSE);
    expect(identity.named(AYSE)).toEqual(person);
  });

  it('nobody who was only ever named, and none that cannot be a person', () => {
    const { identity } = store();
    identity.resolve(BORA);
    expect(identity.find(BORA)).not.toBeNull();
    expect(identity.named(BORA)).toBeNull();
    expect(identity.signIn('iki kelime')).toBeNull();
    expect(identity.named('iki kelime')).toBeNull();
  });

  it('nobody known before counts as signed in; signing in once is enough', () => {
    const migrations = path.join(tempDir(), 'migrations');
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    for (const name of readdirSync(migrations))
      if (Number(name.slice(0, 4)) >= 37) rmSync(path.join(migrations, name));
    const dataDir = tempDir();
    const old = openDatabase(dataDir, migrations);
    // Seen yesterday, but `last_seen_at` does not say whether by themselves or by an MCP client
    // or a device that works for them.
    old.sqlite
      .prepare(
        `INSERT INTO users (id, identity, display_name, created_at, last_seen_at)
         VALUES ('u1', ?, 'ayse', '2026-10-01T00:00:00.000Z', '2026-12-31T08:00:00.000Z')`,
      )
      .run(AYSE);
    old.close();
    const now = openDatabase(dataDir);
    onCleanup(() => now.close());
    expect(signedInAt(now.sqlite, AYSE)).toBeNull();
    const identity = new IdentityStore(now.sqlite, () => new Date('2027-01-04T09:00:00.000Z'));
    expect(identity.named(AYSE)).toBeNull();
    // The data is as it was otherwise: nobody is gone, and signing in once is enough.
    expect(identity.find(AYSE)).not.toBeNull();
    identity.signIn(AYSE);
    expect(identity.named(AYSE)).not.toBeNull();
  });
});

describe('K-457: at the doors', () => {
  it('the web sign-in counts, the MCP server naming a person does not', async () => {
    const { app } = await startApp({
      config: {
        deployment: 'pod',
        identityHeader: 'x-forwarded-email',
        admins: [ADMIN],
        delegateSecret: SECRET,
      },
    });
    const { sqlite } = app.studio.database;
    const delegated = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { 'x-studio-delegate-user': AYSE, 'x-studio-delegate-secret': SECRET },
      remoteAddress: '127.0.0.1',
    });
    expect(delegated.statusCode, delegated.body).toBe(200);
    expect(signedInAt(sqlite, AYSE)).toBeNull();
    await app.inject({ method: 'GET', url: '/api/me', headers: web(AYSE) });
    expect(signedInAt(sqlite, AYSE)).toEqual(expect.any(String));
  });

  it('a key names nobody who has been away; both doors say so in one sentence', async () => {
    const dataDir = tempDir();
    const config = { delegateSecret: SECRET };
    const w = await fixWorld({ dataDir, config });
    const run = await w.run(await w.conversation(AYSE));
    const key = await w.issue();
    const person = (world: typeof w) =>
      world.app.inject({
        method: 'GET',
        url: '/api/external/person',
        headers: {
          'x-studio-delegate-service': SECRET,
          'x-studio-external-key': key,
          'x-studio-person': AYSE,
        },
        remoteAddress: '127.0.0.1',
      });
    // The development agent's key starts tests as well.
    expect((await person(w)).json()).toEqual({ identity: AYSE, name: 'ayse' });
    w.sqlite
      .prepare('UPDATE users SET signed_in_at = ? WHERE identity = ?')
      .run(new Date(Date.now() - 91 * DAY).toISOString(), AYSE);
    for (const answer of [await person(w), await w.agentOf(key).open({ runId: run.id }, AYSE)]) {
      expect(answer.statusCode).toBe(403);
      expect(answer.json().error).toMatchObject({ code: 'person_unknown', message: TEXT });
    }
    expect((await w.call('GET', FIXES, { authorization: `Bearer ${key}` })).json().items).toEqual(
      [],
    );
    await w.app.close();
    // They open Studio themselves: named again.
    const later = await fixWorld({ dataDir, environment: false, config });
    expect((await person(later)).statusCode).toBe(403);
    await later.call('GET', '/api/me', web(AYSE));
    expect((await person(later)).statusCode).toBe(200);
    expect((await later.agentOf(key).open({ runId: run.id }, AYSE)).statusCode).toBe(201);
  });
});
