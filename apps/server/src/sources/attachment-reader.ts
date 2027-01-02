/**
 * K-442: attachments are read off the server's own thread. A reader works on a file somebody
 * attached to a Jira issue, in one synchronous pass (inflate, tokenize, render); a file built to
 * make that pass slow must cost its own source, not the server. So each file is read in a worker
 * thread of its own with a time limit and a memory ceiling, at most `maxWorkers` at a time. On the
 * time limit the thread is terminated and the source is `damaged`.
 *
 * Only the bytes and the file name go to the thread; only the outcome (or a reason code) comes
 * back. Nothing of either is logged here.
 */
import { Worker } from 'node:worker_threads';
import type { ResourceLimits } from 'node:worker_threads';
import type { RunSourceReason } from '@studio/contracts';
import { SourceError } from './types.ts';
import type { ReadOutcome } from './types.ts';
import type { ReaderAnswer } from './attachment-worker.ts';

/** One file, from the thread's start to its answer. */
export const READER_TIMEOUT_MS = 20_000;
export const READER_WORKERS_MAX = 2;
/**
 * The thread's heap (buffers are outside it). The largest part a reader opens is 64 MB inflated,
 * which is at most twice that as a string; the rest is the text built from it.
 */
export const READER_RESOURCE_LIMITS: ResourceLimits = {
  maxOldGenerationSizeMb: 512,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4,
};

/**
 * The thread's entry, beside this file. The server is not compiled: Node runs the `.ts` file
 * itself, on the main thread and in a worker alike (`node apps/server/src/main.ts`).
 */
const WORKER_ENTRY = new URL('./attachment-worker.ts', import.meta.url);

/**
 * A reader ended without a reason code (a bug in it, or its thread died). `thrown` is the class
 * name of what it threw, nothing else: an error's message can quote the file.
 */
export class ReaderFailure extends Error {
  readonly thrown: string;

  constructor(thrown: string) {
    super('reader_failed');
    this.name = 'ReaderFailure';
    this.thrown = /^[A-Za-z]{1,40}$/.test(thrown) ? thrown : 'unknown';
  }
}

export interface AttachmentReaderOptions {
  timeoutMs?: number | undefined;
  maxWorkers?: number | undefined;
  resourceLimits?: ResourceLimits | undefined;
  /** Another entry than the real reader's: a test's. */
  entry?: URL | undefined;
}

export type ReadAttachment = (
  data: Buffer,
  filename: string,
  signal?: AbortSignal,
) => Promise<ReadOutcome>;

interface Waiter {
  start: () => void;
  signal: AbortSignal | undefined;
  onAbort: () => void;
}

export class AttachmentReader {
  readonly #timeoutMs: number;
  readonly #maxWorkers: number;
  readonly #resourceLimits: ResourceLimits;
  readonly #entry: URL;
  #active = 0;
  readonly #waiting: Waiter[] = [];

  constructor(options: AttachmentReaderOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? READER_TIMEOUT_MS;
    this.#maxWorkers = Math.max(1, options.maxWorkers ?? READER_WORKERS_MAX);
    this.#resourceLimits = options.resourceLimits ?? READER_RESOURCE_LIMITS;
    this.#entry = options.entry ?? WORKER_ENTRY;
  }

  /** Threads at work now. */
  get active(): number {
    return this.#active;
  }

  /** Files waiting for a thread. */
  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * Reads one attachment, as `readAttachment` does. Throws `SourceError` with the reader's reason
   * (`damaged` when the time limit ended it, `expands_too_much` when the memory ceiling did),
   * `ReaderFailure` when the reader broke, and the signal's reason when `signal` is aborted.
   */
  readonly read: ReadAttachment = async (data, filename, signal) => {
    await this.#slot(signal);
    try {
      return await this.#run(data, filename, signal);
    } finally {
      const next = this.#waiting.shift();
      // The slot goes straight to the file that waited longest.
      if (next) next.start();
      else this.#active -= 1;
    }
  };

  #slot(signal: AbortSignal | undefined): Promise<void> {
    signal?.throwIfAborted();
    if (this.#active < this.#maxWorkers) {
      this.#active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        start: () => {
          signal?.removeEventListener('abort', waiter.onAbort);
          resolve();
        },
        onAbort: () => {
          const at = this.#waiting.indexOf(waiter);
          if (at >= 0) this.#waiting.splice(at, 1);
          reject(signal?.reason as Error);
        },
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  async #run(
    data: Buffer,
    filename: string,
    signal: AbortSignal | undefined,
  ): Promise<ReadOutcome> {
    // A copy with a buffer of its own, handed over to the thread (the caller's may be shared).
    const bytes = new Uint8Array(data);
    const worker = new Worker(this.#entry, {
      workerData: { data: bytes, filename },
      transferList: [bytes.buffer],
      resourceLimits: this.#resourceLimits,
      // Whatever the reader prints by mistake does not reach the server's output.
      stdout: true,
      stderr: true,
      env: {},
    });
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<ReadOutcome>((resolve, reject) => {
        timer = setTimeout(() => reject(new SourceError('damaged')), this.#timeoutMs);
        onAbort = () => reject(signal?.reason as Error);
        signal?.addEventListener('abort', onAbort, { once: true });
        worker.once('message', (answer: ReaderAnswer) => {
          if (answer.ok) resolve(revived(answer.outcome));
          else if (answer.reason !== null)
            reject(new SourceError(answer.reason as RunSourceReason, answer.format));
          else reject(new ReaderFailure(answer.error));
        });
        worker.once('error', (err: NodeJS.ErrnoException) => {
          reject(
            err.code === 'ERR_WORKER_OUT_OF_MEMORY'
              ? new SourceError('expands_too_much')
              : new ReaderFailure(err instanceof Error ? err.name : 'unknown'),
          );
        });
        worker.once('exit', () => reject(new ReaderFailure('exit')));
      });
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      // Ends a thread that is still at work; the slot is free only once it is gone.
      await worker.terminate().catch(() => undefined);
    }
  }
}

/** A buffer arrives from the thread as a plain byte array. */
function revived(outcome: ReadOutcome): ReadOutcome {
  return {
    ...outcome,
    files: outcome.files.map((file) => ({
      name: file.name,
      data:
        typeof file.data === 'string'
          ? file.data
          : Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength),
    })),
  };
}

let shared: AttachmentReader | null = null;

/** The server's one reader: its two threads are the ceiling for every run together. */
export function sharedAttachmentReader(): AttachmentReader {
  shared ??= new AttachmentReader();
  return shared;
}
