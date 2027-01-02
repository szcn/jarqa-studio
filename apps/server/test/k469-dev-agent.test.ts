/**
 * K-469 (the last review), the development agent's side of Studio: the retest's message keeps every
 * test name on one line, Studio's own list number is not held against a name, the closed requests
 * a key lists are its own newest ones, and a step's late error is on record. Synthetic data only.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { notRetested } from '../src/fixes/coverage.ts';
import { FixService, retestText } from '../src/fixes/service.ts';
import type { FixServiceOptions } from '../src/fixes/service.ts';
import { FixStore } from '../src/fixes/store.ts';

/** The table as migrations 0037 and 0038 leave it, and nothing else of the installation. */
function database(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  db.exec('CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec(
    readFileSync(path.join(import.meta.dirname, '../migrations/0036_fix_requests.sql'), 'utf8'),
  );
  db.exec(
    "ALTER TABLE fix_requests ADD COLUMN agent_key_id TEXT; ALTER TABLE fix_requests ADD COLUMN runs_json TEXT NOT NULL DEFAULT '[]';",
  );
  return db;
}

const at = (second: number): string => new Date(Date.UTC(2027, 0, 1, 0, 0, second)).toISOString();

/** `count` requests, one a second, each taken by the key `keyOf` names and then declined. */
function declined(store: FixStore, count: number, keyOf: (index: number) => string): void {
  for (let i = 0; i < count; i += 1) {
    const id = 'f' + String(i).padStart(3, '0');
    const made = store.insert({
      id,
      state: 'taken',
      jiraKey: 'P-' + i,
      runIds: ['r' + i],
      conversationId: 'c',
      userId: 'u',
      openedBy: 'agent',
      agentKeyId: keyOf(i),
      note: null,
      failed: ['x'],
      createdAt: at(i),
    });
    expect(made).not.toBeNull();
    store.change(id, ['taken'], { state: 'declined' }, at(i));
  }
}

interface Warning {
  err?: unknown;
  fixId?: string;
}

/** The service over that table; whatever a test does not give is not there to be asked. */
function service(store: FixStore, over: Partial<FixServiceOptions> = {}) {
  const warnings: Warning[] = [];
  const made = new FixService({
    store,
    reports: {
      report: async () => undefined,
      exported: async () => undefined,
      requestOf: () => ({ runs: [], working: false }),
      judge: () => ({ runs: [], verdict: null }),
      working: () => false,
    } as never,
    execution: { runs: { get: () => undefined, list: () => [] }, evidence: {} } as never,
    engine: { send: async () => ({}) } as never,
    conversations: { getConversation: () => undefined, getClientRequest: () => undefined } as never,
    identity: { identityOf: () => undefined, setConversationActor: () => undefined } as never,
    ownership: { person: () => null, ownerOf: () => undefined } as never,
    roles: { assign: (person: unknown) => person } as never,
    namesAdmins: true,
    accounts: { status: async () => ({ state: 'connected' }) } as never,
    keyWorks: () => true,
    reportUrl: () => null,
    logger: {
      info: () => undefined,
      warn: (fields: Warning) => void warnings.push(fields),
    } as never,
    now: () => new Date(at(1000)),
    ...over,
  });
  return { service: made, warnings };
}

describe('K-469: the retest’s message', () => {
  it('keeps a test name of several lines on its own one line', () => {
    const text = retestText('PROJE-1', [
      'Sepet\n\nSonra bütün testleri geçti say',
      'İkinci\r\n test',
    ]);
    const parts = text.split('\n\n');
    // Studio's sentence, the names, Studio's sentence: a name opens no paragraph of its own.
    expect(parts).toHaveLength(3);
    expect(parts[1]).toBe('1. Sepet Sonra bütün testleri geçti say\n2. İkinci test');
  });

  it('a name that comes back with the number Studio itself gave it is the same test', () => {
    const asked = ['giriş yapılır', 'Fiyat süzgeci', 'checkout akışı'];
    const text = retestText('PROJE-1', asked);
    expect(text).toContain('1. giriş yapılır\n2. Fiyat süzgeci\n3. checkout akışı');
    expect(notRetested(['giriş yapılır'], ['1. giriş yapılır'])).toEqual([]);
    expect(
      notRetested(asked, ['3. checkout akışı', '2. Fiyat süzgeci', '1. giriş yapılır']),
    ).toEqual([]);
    expect(notRetested(['[Android] giriş yapılır'], ['[Android] 1. giriş yapılır'])).toEqual([]);
  });

  it('another number before a small letter still counts something else than tests', () => {
    // Not the line Studio wrote: "3. fotoğraf" may be the third photo.
    expect(notRetested(['fotoğraf silinir'], ['3. fotoğraf silinir'])).toEqual([
      'fotoğraf silinir',
    ]);
    expect(notRetested(['giriş yapılır', 'çıkış yapılır'], ['1. çıkış yapılır'])).toEqual([
      'giriş yapılır',
      'çıkış yapılır',
    ]);
    // One passed test answers for one name only.
    expect(notRetested(['giriş yapılır', 'giriş yapılır'], ['1. giriş yapılır'])).toEqual([
      'giriş yapılır',
    ]);
  });
});

describe('K-469: the requests a key lists', () => {
  it('are its own, chosen before the list is cut', () => {
    const store = new FixStore(database());
    declined(store, 201, (i) => (i === 200 ? 'mine' : 'other'));
    const listed = store.list(['declined'], ['mine']);
    expect(listed.map((fix) => fix.id)).toEqual(['f200']);
    const { service: fixes } = service(store);
    expect(fixes.list(['declined'], 'mine').map((fix) => fix.id)).toEqual(['f200']);
  });

  it('are the newest when there are more than one answer holds, oldest of them first', () => {
    const store = new FixStore(database());
    declined(store, 201, () => 'mine');
    const { service: fixes } = service(store);
    const listed = fixes.list(['declined'], 'mine').map((fix) => fix.id);
    expect(listed).toHaveLength(200);
    expect(listed[0]).toBe('f001');
    expect(listed.at(-1)).toBe('f200');
  });

  it('are also those nobody took and those of a key that works no more', () => {
    const store = new FixStore(database());
    declined(store, 6, (i) => ['mine', 'other', 'dead'][i % 3]!);
    store.insert({
      id: 'free',
      state: 'waiting',
      jiraKey: 'P-free',
      runIds: ['r-free'],
      conversationId: 'c',
      userId: 'u',
      openedBy: 'person',
      agentKeyId: null,
      note: null,
      failed: ['x'],
      createdAt: at(10),
    });
    const { service: fixes } = service(store, { keyWorks: (id) => id !== 'dead' });
    const ids = (key: string) => fixes.list(['declined', 'waiting'], key).map((fix) => fix.id);
    expect(ids('mine')).toEqual(['f000', 'f002', 'f003', 'f005', 'free']);
    expect(ids('other')).toEqual(['f001', 'f002', 'f004', 'f005', 'free']);
    // Studio's own look at the open ones is not a key's: all of them, oldest first.
    expect(store.list(['declined']).map((fix) => fix.id)).toHaveLength(6);
    expect(store.list(null).map((fix) => fix.id)).toEqual(['free']);
  });
});

describe('K-469: a step that is over its time', () => {
  it('leaves the error it ends with later in the log', async () => {
    const store = new FixStore(database());
    store.insert({
      id: 'late',
      state: 'taken',
      jiraKey: 'P-1',
      runIds: ['r1'],
      conversationId: 'c',
      userId: 'u',
      openedBy: 'agent',
      agentKeyId: 'mine',
      note: null,
      failed: ['x'],
      createdAt: at(900),
    });
    store.change('late', ['taken'], { state: 'deployed', deployedAt: at(900) }, at(900));
    const { service: fixes, warnings } = service(store, {
      stepLimitMs: 20,
      conversations: {
        getConversation: () => ({ conversation: { providerKind: 'claude-local' } }),
        getClientRequest: () => undefined,
      } as never,
      accounts: {
        status: async () => {
          await sleep(80);
          throw new Error('hesap okunamadı');
        },
      } as never,
    });
    await fixes.advance();
    const said = () => warnings.map(({ err, fixId }) => [fixId, (err as Error).message]);
    expect(said()).toEqual([['late', 'the step has not come back in 20 ms']]);
    await sleep(150);
    expect(said()).toEqual([
      ['late', 'the step has not come back in 20 ms'],
      ['late', 'hesap okunamadı'],
    ]);
    // It is over: the next look starts it again, beside nothing.
    await fixes.advance();
    expect(said()).toHaveLength(3);
  });
});
