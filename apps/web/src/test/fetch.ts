import { vi } from 'vitest';

/** Test helpers only: a fake `fetch` for API module tests. Nothing reaches the network. */

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const apiError = (
  status: number,
  code: string,
  details?: { path: string; message: string }[],
) =>
  json(
    { error: { code, message: code, requestId: 'r-1', ...(details ? { details } : {}) } },
    status,
  );

/** 409 `conflict` as the definition routes answer it: the reason is in `details`. */
export const conflict = (kind: string) =>
  apiError(409, 'conflict', [{ path: 'kind', message: kind }]);

export type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

export function fakeFetch(handler: Handler) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
}

/** A fetch that never answers, and rejects when its request is aborted (as the real one does). */
export function hangingFetch() {
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      }),
  );
}

/** A fetch that answers after `delayMs`, unless aborted first. */
export function slowFetch(delayMs: number, respond: () => Response) {
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(respond()), delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
  );
}

/** URL, method and parsed JSON body of the n-th call. */
export function call(fetch: ReturnType<typeof fakeFetch>, index = 0) {
  const [url, init] = fetch.mock.calls[index] ?? [];
  const body = init?.body;
  return {
    url: url === undefined ? undefined : String(url),
    method: init?.method ?? 'GET',
    body: typeof body === 'string' ? (JSON.parse(body) as unknown) : undefined,
  };
}

/** Wraps a factory so each test gets an API over its own fake fetch. */
export function withFetch<T>(create: (options: { fetch: typeof fetch }) => T) {
  return (handler: Handler) => {
    const fetch = fakeFetch(handler);
    return { api: create({ fetch: fetch as typeof globalThis.fetch }), fetch };
  };
}
