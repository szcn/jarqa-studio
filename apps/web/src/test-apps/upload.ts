import {
  CreateTestAppUploadResponse,
  TEST_APP_MAX_BYTES,
  TEST_APP_NOTICE,
  TestApp,
  type CreateTestAppUploadRequest,
} from '@studio/contracts';
import type { z } from 'zod';
import { ApiClientError, type RequestOptions } from '../api/client';

/**
 * K-391: a test app goes up in chunks. This module is the whole upload, without React: the file
 * is read slice by slice (`Blob.slice`, never the whole file in memory) and the chunks are sent
 * strictly in order, one at a time.
 */

export const TEST_APPS_PATH = '/api/test-apps';
/** How often a failed chunk is sent again before the upload gives up. */
export const CHUNK_RETRIES = 3;
/** The pause before a chunk is sent again; it grows with each attempt. */
export const CHUNK_RETRY_PAUSE_MS = 1000;
/** One chunk is up to 900 kB: a slow line needs more than the short read deadline. */
const CHUNK_TIMEOUT_MS = 120_000;
/** Completing makes Studio read the whole file (hash, package, version). */
const COMPLETE_TIMEOUT_MS = 300_000;

/**
 * Sends one request, like `fetch` with a path: resolves with the `Response` of a 2xx answer and
 * rejects with an `ApiClientError` otherwise (the API client's `requestRaw` does exactly this).
 */
export type UploadSender = (path: string, init: RequestOptions) => Promise<Response>;

export type UploadOutcome =
  /** 201: the file is new. */
  | { outcome: 'uploaded'; app: TestApp }
  /** 200: the same file was already there; this is its record. */
  | { outcome: 'existing'; app: TestApp }
  /** Given up through the signal. Studio removes the half-finished upload itself. */
  | { outcome: 'cancelled' };

export interface UploadOptions {
  /** A `File`; anything with a name, a size and `slice` will do. */
  file: Blob & { name: string };
  send: UploadSender;
  /** Aborting stops the upload: no further chunk and no `complete` is sent. */
  signal?: AbortSignal;
  /** After the upload is opened (0 bytes) and after every chunk Studio has accepted. */
  onProgress?: (sentBytes: number, totalBytes: number) => void;
  /** The pause before the first retry of a chunk; the n-th retry waits n times as long. */
  retryPauseMs?: number;
}

/**
 * What Studio would refuse, said before anything is sent, in Studio's own sentences
 * (`TEST_APP_NOTICE`). Null when the file may be sent.
 */
export function testAppRefusal(file: { name: string; size: number }): string | null {
  const name = file.name.toLowerCase();
  if (name.endsWith('.aab')) return TEST_APP_NOTICE.aab;
  if (name.endsWith('.ipa')) return TEST_APP_NOTICE.ipa;
  if (!name.endsWith('.apk') && !name.endsWith('.zip')) return TEST_APP_NOTICE.unsupported;
  if (file.size > TEST_APP_MAX_BYTES) return TEST_APP_NOTICE.too_large;
  if (file.size === 0) return TEST_APP_NOTICE.invalid;
  return null;
}

/** Whole per cent of the file that Studio has accepted. */
export function uploadPercent(sentBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((sentBytes / totalBytes) * 100)));
}

/**
 * A refusal (4xx with Studio's sentence) will be refused again, so it ends the upload at once.
 * Everything else (no answer, a timeout, a 5xx) may pass, and the same chunk may be sent again.
 */
function mayRetry(error: unknown): boolean {
  if (!(error instanceof ApiClientError)) return true;
  if (error.isUnreachable) return true;
  return (error.status ?? 0) >= 500;
}

/** Waits `ms`, or until the signal aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function read<T>(schema: z.ZodType<T>, response: Response, path: string): Promise<T> {
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ApiClientError('invalid_response', `Response does not match the contract: ${path}`, {
      status: response.status,
      cause: parsed.error,
    });
  }
  return parsed.data;
}

/**
 * Opens an upload, sends the chunks in order and completes it. Rejects with what the sender
 * rejected with (an `ApiClientError`: Studio's refusal sentence is its `message`); a chunk is
 * sent again up to `CHUNK_RETRIES` times before that.
 */
export async function uploadTestApp(options: UploadOptions): Promise<UploadOutcome> {
  const { file, send, signal, onProgress, retryPauseMs = CHUNK_RETRY_PAUSE_MS } = options;
  const cancelled = () => signal?.aborted === true;
  const total = file.size;
  if (cancelled()) return { outcome: 'cancelled' };

  try {
    const uploads = `${TEST_APPS_PATH}/uploads`;
    const request: CreateTestAppUploadRequest = { fileName: file.name, sizeBytes: total };
    const { uploadId, chunkBytes } = await read(
      CreateTestAppUploadResponse,
      await send(uploads, { method: 'POST', body: JSON.stringify(request), signal }),
      uploads,
    );
    const base = `${uploads}/${encodeURIComponent(uploadId)}`;
    onProgress?.(0, total);

    const count = Math.ceil(total / chunkBytes);
    for (let n = 0; n < count; n += 1) {
      if (cancelled()) return { outcome: 'cancelled' };
      const end = Math.min(total, (n + 1) * chunkBytes);
      // Only this slice is read; the rest of the file stays on disk.
      const body = file.slice(n * chunkBytes, end);
      for (let attempt = 0; ; attempt += 1) {
        try {
          await send(`${base}/${n}`, {
            method: 'PUT',
            body,
            headers: { 'content-type': 'application/octet-stream' },
            timeoutMs: CHUNK_TIMEOUT_MS,
            signal,
          });
          break;
        } catch (error) {
          if (cancelled()) return { outcome: 'cancelled' };
          if (attempt >= CHUNK_RETRIES || !mayRetry(error)) throw error;
          await pause(retryPauseMs * (attempt + 1), signal);
          if (cancelled()) return { outcome: 'cancelled' };
        }
      }
      onProgress?.(end, total);
    }

    if (cancelled()) return { outcome: 'cancelled' };
    const complete = `${base}/complete`;
    const response = await send(complete, {
      method: 'POST',
      timeoutMs: COMPLETE_TIMEOUT_MS,
      signal,
    });
    const app = await read(TestApp, response, complete);
    return { outcome: response.status === 200 ? 'existing' : 'uploaded', app };
  } catch (error) {
    if (cancelled()) return { outcome: 'cancelled' };
    throw error;
  }
}
