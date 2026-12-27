import type { RequestOptions } from './client';

/** Small builders shared by the FAZ 3 API modules (`skills.ts`, `agents.ts`, …). */

export const seg = encodeURIComponent;

export function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}

/**
 * A write that touches definition files on disk (save, duplicate, rollback, import, …). It is
 * not a model call, but it must not be cut off by the short read deadline either.
 */
export const DEFINITION_WRITE_TIMEOUT_MS = 15_000;

/** Request options of a write. Without a body nothing is sent (and no content type is set). */
export function write(
  method: 'POST' | 'PUT' | 'DELETE',
  body?: unknown,
  timeoutMs: number = DEFINITION_WRITE_TIMEOUT_MS,
): RequestOptions {
  return body === undefined
    ? { method, timeoutMs }
    : { method, body: JSON.stringify(body), timeoutMs };
}
