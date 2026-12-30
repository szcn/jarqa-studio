import { TEST_APP_MAX_BYTES, TEST_APP_NOTICE, type TestApp } from '@studio/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../api/client';
import { createTestAppsApi } from '../api/testApps';
import {
  CHUNK_RETRIES,
  testAppRefusal,
  uploadPercent,
  uploadTestApp,
  type UploadSender,
} from './upload';

const app: TestApp = {
  id: 'app-1',
  platform: 'android',
  fileName: 'deneme.apk',
  name: 'Deneme',
  package: 'com.example.deneme',
  version: '4.2.1',
  build: '902',
  sizeBytes: 10,
  sha256: 'a'.repeat(64),
  uploadedBy: null,
  uploadedAt: '2026-12-30T09:00:00.000Z',
};

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const file = (bytes = 10, name = 'deneme.apk') => new File([new Uint8Array(bytes)], name);
const unreachable = () => new ApiClientError('network', 'Server unreachable: /api/x');

/** A Studio that accepts everything, unless `chunk` says otherwise for an attempt. */
function studio(
  over: {
    chunkBytes?: number;
    chunk?: (n: number, attempt: number) => void;
    completeStatus?: number;
  } = {},
) {
  const calls: string[] = [];
  const sizes: number[] = [];
  const attempts = new Map<number, number>();
  const send = vi.fn<UploadSender>(async (path, init) => {
    calls.push(`${init.method} ${path}`);
    if (path.endsWith('/uploads'))
      return json({ uploadId: 'up-1', chunkBytes: over.chunkBytes ?? 4 }, 201);
    if (path.endsWith('/complete')) return json(app, over.completeStatus ?? 201);
    const n = Number(path.split('/').at(-1));
    const attempt = attempts.get(n) ?? 0;
    attempts.set(n, attempt + 1);
    over.chunk?.(n, attempt);
    sizes.push((init.body as Blob).size);
    return new Response(null, { status: 204 });
  });
  return { send, calls, sizes };
}

describe('testAppRefusal', () => {
  it('refuses what Studio would refuse, in Studio’s own sentences', () => {
    expect(testAppRefusal({ name: 'uygulama.AAB', size: 10 })).toBe(TEST_APP_NOTICE.aab);
    expect(testAppRefusal({ name: 'uygulama.ipa', size: 10 })).toBe(TEST_APP_NOTICE.ipa);
    expect(testAppRefusal({ name: 'uygulama.txt', size: 10 })).toBe(TEST_APP_NOTICE.unsupported);
    expect(testAppRefusal({ name: 'uygulama', size: 10 })).toBe(TEST_APP_NOTICE.unsupported);
    expect(testAppRefusal({ name: 'uygulama.apk', size: TEST_APP_MAX_BYTES + 1 })).toBe(
      TEST_APP_NOTICE.too_large,
    );
    expect(testAppRefusal({ name: 'uygulama.zip', size: 0 })).toBe(TEST_APP_NOTICE.invalid);
  });

  it('lets an .apk and a .zip up to the limit through', () => {
    expect(testAppRefusal({ name: 'uygulama.apk', size: TEST_APP_MAX_BYTES })).toBeNull();
    expect(testAppRefusal({ name: 'Uygulama.ZIP', size: 1 })).toBeNull();
  });
});

describe('uploadPercent', () => {
  it('is a whole per cent between 0 and 100', () => {
    expect(uploadPercent(0, 10)).toBe(0);
    expect(uploadPercent(4, 10)).toBe(40);
    expect(uploadPercent(1, 3)).toBe(33);
    expect(uploadPercent(10, 10)).toBe(100);
    expect(uploadPercent(0, 0)).toBe(0);
  });
});

describe('uploadTestApp', () => {
  it('opens the upload, sends the slices in order and completes it', async () => {
    const { send, calls, sizes } = studio();
    const progress: number[] = [];
    const result = await uploadTestApp({
      file: file(10),
      send,
      onProgress: (sent, total) => progress.push(sent / total),
    });
    expect(result).toEqual({ outcome: 'uploaded', app });
    expect(calls).toEqual([
      'POST /api/test-apps/uploads',
      'PUT /api/test-apps/uploads/up-1/0',
      'PUT /api/test-apps/uploads/up-1/1',
      'PUT /api/test-apps/uploads/up-1/2',
      'POST /api/test-apps/uploads/up-1/complete',
    ]);
    expect(sizes).toEqual([4, 4, 2]);
    expect(progress).toEqual([0, 0.4, 0.8, 1]);
    expect(JSON.parse(send.mock.calls[0]![1].body as string)).toEqual({
      fileName: 'deneme.apk',
      sizeBytes: 10,
    });
    expect(send.mock.calls[1]![1].headers).toEqual({ 'content-type': 'application/octet-stream' });
  });

  it('answers "existing" when Studio already had the same file (200)', async () => {
    const { send } = studio({ completeStatus: 200 });
    await expect(uploadTestApp({ file: file(), send })).resolves.toEqual({
      outcome: 'existing',
      app,
    });
  });

  it('sends a chunk that did not arrive again, then goes on', async () => {
    const { send, calls } = studio({
      chunk: (n, attempt) => {
        if (n === 1 && attempt < 2) throw unreachable();
      },
    });
    const result = await uploadTestApp({ file: file(), send, retryPauseMs: 0 });
    expect(result.outcome).toBe('uploaded');
    expect(calls.filter((call) => call.endsWith('/1'))).toHaveLength(3);
    expect(calls.at(-1)).toBe('POST /api/test-apps/uploads/up-1/complete');
  });

  it('gives up after the retries: no later chunk, no complete', async () => {
    const failure = unreachable();
    const { send, calls } = studio({
      chunk: (n) => {
        if (n === 1) throw failure;
      },
    });
    await expect(uploadTestApp({ file: file(), send, retryPauseMs: 0 })).rejects.toBe(failure);
    expect(calls.filter((call) => call.endsWith('/1'))).toHaveLength(CHUNK_RETRIES + 1);
    expect(calls.some((call) => call.endsWith('/2') || call.endsWith('/complete'))).toBe(false);
  });

  it('does not send a refused chunk again: Studio’s sentence ends the upload', async () => {
    const refusal = new ApiClientError('api', TEST_APP_NOTICE.upload_not_found, { status: 404 });
    const { send, calls } = studio({
      chunk: () => {
        throw refusal;
      },
    });
    await expect(uploadTestApp({ file: file(), send, retryPauseMs: 0 })).rejects.toBe(refusal);
    expect(calls).toHaveLength(2);
  });

  it('stops when the signal aborts: nothing after the chunk on its way', async () => {
    const abort = new AbortController();
    const { send, calls } = studio({
      chunk: (n) => {
        if (n === 0) abort.abort();
      },
    });
    await expect(uploadTestApp({ file: file(), send, signal: abort.signal })).resolves.toEqual({
      outcome: 'cancelled',
    });
    expect(calls).toEqual(['POST /api/test-apps/uploads', 'PUT /api/test-apps/uploads/up-1/0']);
  });

  it('sends nothing when it was given up before it began', async () => {
    const abort = new AbortController();
    abort.abort();
    const { send } = studio();
    await expect(uploadTestApp({ file: file(), send, signal: abort.signal })).resolves.toEqual({
      outcome: 'cancelled',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects an answer that does not match the contract', async () => {
    const send: UploadSender = async () => json({ uploadId: '' }, 201);
    await expect(uploadTestApp({ file: file(), send })).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });
});

describe('test apps api (K-391)', () => {
  const apiWith = (handler: (url: string, init?: RequestInit) => Response) => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      handler(String(input), init),
    );
    return { api: createTestAppsApi({ fetch: fetch as typeof globalThis.fetch }), fetch };
  };

  it('lists with the contract schema and deletes on the record’s own path', async () => {
    const { api, fetch } = apiWith((_url, init) =>
      init?.method === 'DELETE' ? new Response(null, { status: 204 }) : json({ items: [app] }, 200),
    );
    await expect(api.list()).resolves.toEqual({ items: [app] });
    await expect(api.remove('app/1')).resolves.toBeUndefined();
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/test-apps');
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/test-apps/app%2F1');
  });

  it('sends a chunk as bytes, and turns a refusal into Studio’s sentence', async () => {
    const { api, fetch } = apiWith((url) =>
      url.endsWith('/complete')
        ? json(
            {
              error: { code: 'validation_error', message: TEST_APP_NOTICE.invalid, requestId: 'r' },
            },
            422,
          )
        : new Response(null, { status: 204 }),
    );
    await uploadTestApp({
      file: file(3),
      send: async (path, init) =>
        path.endsWith('/uploads')
          ? json({ uploadId: 'up-1', chunkBytes: 4 }, 201)
          : api.send(path, init),
    }).catch((error: unknown) => {
      expect(error).toMatchObject({ kind: 'api', status: 422, message: TEST_APP_NOTICE.invalid });
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('/api/test-apps/uploads/up-1/0');
    expect((init?.headers as Record<string, string>)['content-type']).toBe(
      'application/octet-stream',
    );
    expect((init?.body as Blob).size).toBe(3);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
