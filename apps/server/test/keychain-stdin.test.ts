/**
 * `security` may exit before it has read its stdin (a locked or missing keychain). The write then
 * fails with EPIPE on the child's stdin stream; without a listener that error ended the whole
 * Studio process. A stand-in child is used: the real keychain is never touched, and a real early
 * exit is not reliable (a short secret fits the pipe's buffer).
 */
import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MacKeychainStore } from '../src/providers/keychain.ts';

const spawned = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[] }>,
  /** No file handle left: Node then gives a child without streams and reports the error later. */
  noHandles: false,
}));

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: (command: string, args: string[]) => {
    spawned.calls.push({ command, args });
    if (spawned.noHandles) {
      const child = new EventEmitter();
      process.nextTick(() =>
        child.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })),
      );
      return child;
    }
    const child = Object.assign(new EventEmitter(), {
      pid: 1,
      stdout: new PassThrough(),
      stdin: new Writable({
        write(_chunk, _encoding, callback) {
          callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        },
      }),
    });
    setTimeout(() => child.emit('close', 1), 10);
    return child;
  },
}));

const SECRET = 'Sentetik-Deger-000000001';

describe('keychain: security girdisini okumadan kapanırsa', () => {
  const uncaught: unknown[] = [];
  const record = (err: unknown): void => void uncaught.push(err);
  let others: NodeJS.UncaughtExceptionListener[] = [];

  beforeEach(() => {
    uncaught.length = 0;
    spawned.calls.length = 0;
    spawned.noHandles = false;
    // Only this listener, so the failure is this test's and not a stray error of the whole run.
    others = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', record);
  });
  afterEach(() => {
    process.removeAllListeners('uncaughtException');
    for (const listener of others) process.on('uncaughtException', listener);
  });

  it('yazma hatası yakalanır: çağrı "yazılamadı" der, süreç ayakta kalır', async () => {
    const store = new MacKeychainStore('jarqa-studio-test', 'epipe');
    Object.defineProperty(store, 'available', { value: true });
    await expect(store.set(SECRET)).rejects.toThrow('keychain write failed');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uncaught).toEqual([]);
    // The secret went to stdin only.
    expect(spawned.calls).toHaveLength(1);
    expect(JSON.stringify(spawned.calls)).not.toContain(SECRET);
  });

  it('açık dosya sınırı dolduysa (EMFILE) da süreç ayakta kalır; silme hata verir (B13)', async () => {
    spawned.noHandles = true;
    const store = new MacKeychainStore('jarqa-studio-test', 'emfile');
    Object.defineProperty(store, 'available', { value: true });
    await expect(store.delete()).rejects.toThrow('keychain delete failed');
    expect(await store.has()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uncaught).toEqual([]);
  });
});
