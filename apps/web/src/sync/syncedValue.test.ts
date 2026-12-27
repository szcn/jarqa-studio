import { DRAFT_MAX_LENGTH } from '@studio/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import {
  DRAFT_DEBOUNCE_MS,
  draftRemote,
  isRetryableSaveError,
  parseDraftText,
  preferenceRemote,
} from './resources';
import {
  ECHO_WINDOW_MS,
  RETRY_MAX_MS,
  retryDelay,
  SyncedValue,
  type SyncedRemote,
} from './syncedValue';

const KEY = 'test:draft';

interface FakeServer {
  value: string | undefined;
  down: boolean;
  saves: string[];
  remote: SyncedRemote<string>;
}

/** In-memory server double with a switch for "server is down". */
function fakeServer(initial?: string): FakeServer {
  const server: FakeServer = {
    value: initial,
    down: false,
    saves: [],
    remote: {
      async load() {
        if (server.down) throw new Error('unreachable');
        return server.value;
      },
      async save(value: string) {
        if (server.down) throw new Error('unreachable');
        server.saves.push(value);
        server.value = value;
      },
    },
  };
  return server;
}

function draft(server: FakeServer, extra: { isOnline?: () => boolean } = {}) {
  return new SyncedValue<string>({
    storageKey: KEY,
    remote: server.remote,
    parse: parseDraftText,
    fallback: '',
    debounceMs: DRAFT_DEBOUNCE_MS,
    ...extra,
  });
}

const stored = () =>
  JSON.parse(localStorage.getItem(KEY) ?? 'null') as { value: string; dirty: boolean } | null;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('draft persistence', () => {
  it('writes locally at once and to the server only after the debounce', async () => {
    const server = fakeServer();
    const value = draft(server);

    value.set('M');
    value.set('MO');
    value.set('MOB-1245');
    expect(stored()).toEqual({ value: 'MOB-1245', dirty: true });
    expect(value.getSnapshot()).toEqual({ value: 'MOB-1245', status: 'pending' });
    expect(server.saves).toEqual([]);

    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS - 1);
    expect(server.saves).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(server.saves).toEqual(['MOB-1245']);
    expect(value.getSnapshot().status).toBe('synced');
    expect(stored()).toEqual({ value: 'MOB-1245', dirty: false });
  });

  it('restores the draft after a reload, before the server answers', () => {
    const server = fakeServer();
    draft(server).set('taslak');
    const reloaded = draft(server);
    expect(reloaded.value).toBe('taslak');
    expect(reloaded.hasUnsyncedChanges).toBe(true);
    expect(reloaded.getSnapshot().status).toBe('local');
  });

  it('falls back to local-only when the server is down and keeps the text', async () => {
    const server = fakeServer();
    server.down = true;
    const errors: unknown[] = [];
    const value = new SyncedValue<string>({
      storageKey: KEY,
      remote: server.remote,
      parse: parseDraftText,
      fallback: '',
      debounceMs: DRAFT_DEBOUNCE_MS,
      onError: (error) => errors.push(error),
    });

    value.set('çevrimdışı yazıldı');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);

    expect(value.getSnapshot()).toEqual({ value: 'çevrimdışı yazıldı', status: 'local' });
    expect(stored()).toEqual({ value: 'çevrimdışı yazıldı', dirty: true });
    expect(errors).toHaveLength(1);
  });

  it('skips the network entirely while known to be offline', async () => {
    const server = fakeServer();
    const save = vi.spyOn(server.remote, 'save');
    const value = draft(server, { isOnline: () => false });

    value.set('yerel');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS * 2);

    expect(save).not.toHaveBeenCalled();
    expect(value.getSnapshot().status).toBe('local');
  });

  it('pushes offline edits when the server returns (local wins over the stale server value)', async () => {
    const server = fakeServer('eski sunucu metni');
    server.down = true;
    const value = draft(server);
    value.set('çevrimdışı düzenleme');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(value.getSnapshot().status).toBe('local');

    server.down = false;
    await value.reconcile();

    expect(server.value).toBe('çevrimdışı düzenleme');
    expect(value.getSnapshot()).toEqual({ value: 'çevrimdışı düzenleme', status: 'synced' });
    expect(value.hasUnsyncedChanges).toBe(false);
  });

  it('adopts the server value on reconcile when there are no local changes', async () => {
    const server = fakeServer('başka sekmede yazıldı');
    const value = draft(server);
    const seen: string[] = [];
    value.subscribe(() => seen.push(value.value));

    await value.reconcile();

    expect(value.getSnapshot()).toEqual({ value: 'başka sekmede yazıldı', status: 'synced' });
    expect(stored()).toEqual({ value: 'başka sekmede yazıldı', dirty: false });
    expect(seen).toEqual(['başka sekmede yazıldı']);
    expect(server.saves).toEqual([]);
  });

  it('never lets a missing server value erase a local draft', async () => {
    const server = fakeServer('kalıcı');
    const first = draft(server);
    await first.reconcile();
    server.value = undefined; // for example a wiped server database

    const reloaded = draft(server);
    await reloaded.reconcile();

    expect(reloaded.value).toBe('kalıcı');
    expect(server.value).toBe('kalıcı');
    expect(reloaded.getSnapshot().status).toBe('synced');
  });

  it('keeps a change made while a pull is in flight', async () => {
    const server = fakeServer('sunucu');
    const value = draft(server);
    const pulling = value.reconcile();
    value.set('kullanıcı yazdı');
    await pulling;
    expect(value.value).toBe('kullanıcı yazdı');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(server.value).toBe('kullanıcı yazdı');
  });

  it('sends a change made during a write as exactly one follow-up write', async () => {
    const server = fakeServer();
    let release: () => void = () => {};
    const original = server.remote.save;
    server.remote.save = vi.fn(async (text: string) => {
      if (text === 'bir') await new Promise<void>((resolve) => (release = resolve));
      await original(text);
    });
    const value = draft(server);

    value.set('bir');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    value.set('iki');
    value.set('üç');
    release();
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);

    expect(server.saves).toEqual(['bir', 'üç']);
    expect(value.getSnapshot()).toEqual({ value: 'üç', status: 'synced' });
  });

  it('flush() sends a pending change without waiting for the debounce', async () => {
    const server = fakeServer();
    const value = draft(server);
    value.set('hemen');
    await value.flush();
    expect(server.saves).toEqual(['hemen']);
  });

  it('ignores corrupt or oversized local data', () => {
    localStorage.setItem(KEY, '{not json');
    expect(draft(fakeServer()).value).toBe('');
    localStorage.setItem(
      KEY,
      JSON.stringify({ value: 'x'.repeat(DRAFT_MAX_LENGTH + 1), dirty: true }),
    );
    expect(draft(fakeServer()).value).toBe('');
    localStorage.setItem(KEY, JSON.stringify({ value: 42, dirty: false }));
    expect(draft(fakeServer()).value).toBe('');
  });

  it('does not notify or write when the value is unchanged', async () => {
    const server = fakeServer();
    const value = draft(server);
    const listener = vi.fn();
    value.subscribe(listener);
    value.set('');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(listener).not.toHaveBeenCalled();
    expect(server.saves).toEqual([]);
  });
});

describe('remotes', () => {
  it('treats an absent draft as empty text and forwards keepalive to the client', async () => {
    const client = {
      getDraft: vi.fn(async (id: string) => ({ id, text: '', updatedAt: null })),
      putDraft: vi.fn(async (id: string, text: string) => ({
        id,
        text,
        updatedAt: '2026-12-19T00:00:00.000Z',
      })),
    };
    const remote = draftRemote(client, 'new-conversation');

    await remote.save('metin');
    await remote.save('', { keepalive: true });
    expect(client.putDraft.mock.calls).toEqual([
      ['new-conversation', 'metin', undefined],
      ['new-conversation', '', { keepalive: true }],
    ]);
    await expect(remote.load()).resolves.toBe('');
  });

  it('reads one preference out of its scope and reports absence as undefined', async () => {
    const client = {
      getPreferences: vi.fn(async () => ({
        scope: 'app' as const,
        values: { 'sidebar.collapsed': true },
      })),
      putPreference: vi.fn(async () => ({
        scope: 'app' as const,
        key: 'k',
        value: true,
        updatedAt: '2026-12-19T00:00:00.000Z',
      })),
    };
    await expect(
      preferenceRemote(client, { scope: 'app', key: 'sidebar.collapsed' }).load(),
    ).resolves.toBe(true);
    await expect(
      preferenceRemote(client, { scope: 'app', key: 'other.key' }).load(),
    ).resolves.toBeUndefined();
    await preferenceRemote(client, { scope: 'app', key: 'sidebar.collapsed' }).save(false);
    expect(client.putPreference).toHaveBeenCalledWith('app', 'sidebar.collapsed', false, undefined);
  });
});

describe('retry after a failed save', () => {
  it('retries with backoff while the server still looks reachable, until it succeeds', async () => {
    const server = fakeServer();
    const attempts: number[] = [];
    const save = server.remote.save;
    server.remote.save = async (value) => {
      attempts.push(Date.now());
      return save(value);
    };
    server.down = true;
    const value = draft(server, { isOnline: () => true });
    const start = Date.now();

    value.set('kaybolmasın');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(value.getSnapshot().status).toBe('local');
    expect(stored()).toEqual({ value: 'kaybolmasın', dirty: true });

    await vi.advanceTimersByTimeAsync(2000 + 4000 + 8000);
    expect(attempts.map((at) => at - start - DRAFT_DEBOUNCE_MS)).toEqual([0, 2000, 6000, 14_000]);

    server.down = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(server.saves).toEqual(['kaybolmasın']);
    expect(value.getSnapshot().status).toBe('synced');
    expect(stored()).toEqual({ value: 'kaybolmasın', dirty: false });

    // Success ends the retries.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts).toHaveLength(5);
  });

  it('caps the delay and starts over at 2s after a success', () => {
    expect([1, 2, 3, 4, 5, 6, 40].map(retryDelay)).toEqual([
      2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000,
    ]);
    expect(RETRY_MAX_MS).toBe(30_000);
  });

  it('leaves the retry to the reconnect when the server is known to be unreachable', async () => {
    const server = fakeServer();
    server.down = true;
    let online = true;
    const value = draft(server, { isOnline: () => online });
    const save = vi.spyOn(server.remote, 'save');

    value.set('a');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledTimes(1);
    online = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(save).toHaveBeenCalledTimes(1);

    server.down = false;
    online = true;
    await value.reconcile();
    expect(server.saves).toEqual(['a']);
  });

  it('does not retry a value the server rejected', async () => {
    const save = vi.fn(async () => {
      throw new ApiClientError('api', 'too long', { status: 422, code: 'validation_failed' });
    });
    const value = new SyncedValue<string>({
      storageKey: KEY,
      remote: { load: async () => undefined, save },
      parse: parseDraftText,
      fallback: '',
      isRetryable: isRetryableSaveError,
    });
    value.set('x');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(value.getSnapshot().status).toBe('local');

    expect(isRetryableSaveError(new ApiClientError('network', 'down'))).toBe(true);
    expect(isRetryableSaveError(new ApiClientError('api', 'busy', { status: 503 }))).toBe(true);
    expect(isRetryableSaveError(new ApiClientError('api', 'slow down', { status: 429 }))).toBe(
      true,
    );
    expect(isRetryableSaveError(new Error('anything else'))).toBe(true);
  });

  it('a newer edit replaces the pending retry instead of racing it', async () => {
    const server = fakeServer();
    server.down = true;
    const value = draft(server, { isOnline: () => true });
    value.set('eski');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    server.down = false;
    value.set('yeni');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.saves).toEqual(['yeni']);
  });
});

describe('change events from the server', () => {
  function counted(server: FakeServer) {
    const load = vi.spyOn(server.remote, 'load');
    return { value: draft(server), load };
  }

  it('does not re-read after the echo of its own write', async () => {
    const server = fakeServer();
    const { value, load } = counted(server);
    value.set('benim yazdığım');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(server.saves).toEqual(['benim yazdığım']);

    await value.remoteChanged(); // the server announcing our own PUT
    expect(load).not.toHaveBeenCalled();
    expect(value.value).toBe('benim yazdığım');
  });

  it('handles the echo arriving before the write has been acknowledged', async () => {
    const server = fakeServer();
    let release!: () => void;
    server.remote.save = (text) =>
      new Promise<void>((resolve) => {
        release = () => {
          server.value = text;
          resolve();
        };
      });
    const { value, load } = counted(server);
    value.set('yolda');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    await value.remoteChanged(); // event overtakes the HTTP response
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).not.toHaveBeenCalled();
    expect(value.getSnapshot()).toEqual({ value: 'yolda', status: 'synced' });
  });

  it('pulls a change made elsewhere', async () => {
    const server = fakeServer('ilk');
    const { value, load } = counted(server);
    await value.reconcile();
    expect(load).toHaveBeenCalledTimes(1);

    server.value = 'başka sekmeden';
    await value.remoteChanged();
    expect(load).toHaveBeenCalledTimes(2);
    expect(value.value).toBe('başka sekmeden');
  });

  it('counts echoes: one own write swallows one event, the next event is foreign', async () => {
    const server = fakeServer();
    const { value, load } = counted(server);
    value.set('bir');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    await value.remoteChanged();
    server.value = 'iki (başka sekme)';
    await value.remoteChanged();
    expect(load).toHaveBeenCalledTimes(1);
    expect(value.value).toBe('iki (başka sekme)');
  });

  it('stops expecting an echo that never came', async () => {
    const server = fakeServer();
    const { value, load } = counted(server);
    value.set('yankısız');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS + ECHO_WINDOW_MS);
    server.value = 'sonradan değişti';
    await value.remoteChanged();
    expect(load).toHaveBeenCalledTimes(1);
    expect(value.value).toBe('sonradan değişti');
  });

  it('expects no echo for a write that failed', async () => {
    const server = fakeServer('sunucudaki');
    server.down = true;
    const { value, load } = counted(server);
    value.set('gitmedi');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    server.down = false;
    await value.remoteChanged();
    // Local changes are still waiting, so the pull is skipped, but no echo was consumed either.
    expect(load).not.toHaveBeenCalled();
    expect(value.value).toBe('gitmedi');
    expect(value.hasUnsyncedChanges).toBe(true);
  });
});

describe('leaving the page', () => {
  it('flushes a pending change at once with keepalive', async () => {
    const server = fakeServer();
    const save = vi.spyOn(server.remote, 'save');
    const value = draft(server);
    value.set('son tuş vuruşu');
    await value.flush({ keepalive: true });
    expect(save).toHaveBeenCalledWith('son tuş vuruşu', { keepalive: true });
    expect(server.saves).toEqual(['son tuş vuruşu']);

    // An ordinary save afterwards is not keepalive.
    value.set('sonraki');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(save).toHaveBeenLastCalledWith('sonraki', undefined);
  });

  it('does nothing when there is nothing to send', async () => {
    const server = fakeServer();
    const value = draft(server);
    await value.flush({ keepalive: true });
    expect(server.saves).toEqual([]);
  });
});
