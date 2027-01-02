/**
 * K-442: the thread that reads ONE attachment (`attachment-reader.ts` starts it and ends it). It
 * is given the file's bytes and its name, and answers once: the outcome, or the reason code of a
 * `SourceError`, or the bare class name of anything else. No message of an error and nothing of
 * the file's content leaves it any other way; it writes no log line.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { readAttachment } from './attachment.ts';
import { SourceError } from './types.ts';
import type { ReadOutcome } from './types.ts';

export type ReaderAnswer =
  | { ok: true; outcome: ReadOutcome }
  | { ok: false; reason: string; format: string | undefined }
  | { ok: false; reason: null; error: string };

const { data, filename } = workerData as { data: Uint8Array; filename: string };

let answer: ReaderAnswer;
try {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  answer = { ok: true, outcome: readAttachment(bytes, filename) };
} catch (err) {
  answer =
    err instanceof SourceError
      ? { ok: false, reason: err.reason, format: err.format }
      : { ok: false, reason: null, error: err instanceof Error ? err.name : 'unknown' };
}
parentPort?.postMessage(answer);
