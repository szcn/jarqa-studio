import { ConsoleContent, HttpExchangeContent, NetworkContent } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import { apiError, call, json, withFetch } from '../test/fetch';
import { consoleContent, evidence, httpExchangeContent, networkContent } from '../test/runs';
import { createEvidenceApi, EVIDENCE_GONE, evidenceContentUrl } from './evidence';

const apiWith = withFetch(createEvidenceApi);
/** 410 as the server answers it: the code is `not_found`, only the status says "gone". */
const gone = () => apiError(410, 'not_found');
const file = (body: string, type: string) =>
  new Response(body, { status: 200, headers: { 'content-type': type } });

describe('evidence api', () => {
  it('reads the metadata of one piece of evidence', async () => {
    const item = evidence('ev 1', 'trace', { sensitive: true });
    const { api, fetch } = apiWith(() => json(item));
    await expect(api.get('ev 1')).resolves.toEqual(item);
    expect(call(fetch).url).toBe('/api/evidence/ev%201');
  });

  it('builds the content address, with and without download', () => {
    expect(evidenceContentUrl('ev 1')).toBe('/api/evidence/ev%201/content');
    expect(evidenceContentUrl('ev1', { download: true })).toBe(
      '/api/evidence/ev1/content?download=1',
    );
    expect(evidenceContentUrl('ev1', { download: false })).toBe('/api/evidence/ev1/content');
  });

  it('reads a file as a blob with its media type', async () => {
    const { api, fetch } = apiWith(() => file('png-bytes', 'image/png'));
    const result = await api.content('ev1');
    expect(result).toMatchObject({ kind: 'file', mediaType: 'image/png' });
    if (result.kind !== 'file') throw new Error('expected a file');
    expect(result.blob.size).toBe(9);
    expect(call(fetch).url).toBe('/api/evidence/ev1/content');
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get('accept')).toBe('*/*');
  });

  it('reads a text file as text', async () => {
    const yaml = '- heading "Giriş" [level=1]\n- button "Giriş yap"';
    const { api } = apiWith(() => file(yaml, 'text/plain; charset=utf-8'));
    await expect(api.text('ev1')).resolves.toEqual({
      kind: 'text',
      text: yaml,
      mediaType: 'text/plain',
    });
  });

  it('reads JSON evidence through its content schema', async () => {
    const exchange = apiWith(() => json(httpExchangeContent()));
    await expect(exchange.api.json('ev1', HttpExchangeContent)).resolves.toEqual({
      kind: 'json',
      data: httpExchangeContent(),
    });
    const logs = apiWith(() => json(consoleContent()));
    await expect(logs.api.json('ev1', ConsoleContent)).resolves.toMatchObject({ kind: 'json' });
    const network = apiWith(() => json(networkContent()));
    await expect(network.api.json('ev1', NetworkContent)).resolves.toMatchObject({ kind: 'json' });
  });

  it('rejects JSON evidence that is not what its type promises', async () => {
    const wrong = apiWith(() => json(consoleContent()));
    await expect(wrong.api.json('ev1', HttpExchangeContent)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    const notJson = apiWith(() => file('<html>', 'application/json'));
    await expect(notJson.api.json('ev1', ConsoleContent)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('tells a deleted file (410) from an unknown id (404) by the HTTP status alone', async () => {
    for (const read of ['content', 'text'] as const) {
      const deleted = apiWith(gone);
      await expect(deleted.api[read]('ev1')).resolves.toBe(EVIDENCE_GONE);
      const unknown = apiWith(() => apiError(404, 'not_found'));
      await expect(unknown.api[read]('ev1')).rejects.toMatchObject({
        status: 404,
        code: 'not_found',
      });
    }
    const deleted = apiWith(gone);
    await expect(deleted.api.json('ev1', ConsoleContent)).resolves.toEqual({ kind: 'gone' });
    const bare = apiWith(() => new Response('', { status: 410 }));
    await expect(bare.api.content('ev1')).resolves.toEqual({ kind: 'gone' });
  });

  it('throws a file the server will not read, and an unreachable server', async () => {
    const unsafe = apiWith(() => apiError(403, 'forbidden'));
    await expect(unsafe.api.content('ev1')).rejects.toMatchObject({ code: 'forbidden' });
    const down = apiWith(() => {
      throw new TypeError('fetch failed');
    });
    await expect(down.api.text('ev1')).rejects.toMatchObject({ kind: 'network' });
  });

  it('reads a text file a slice at a time, by byte offset', async () => {
    const slice = {
      evidenceId: 'ev1',
      mediaType: 'text/plain',
      offset: 200_000,
      length: 1024,
      totalBytes: 500_000,
      nextOffset: 201_024,
      hasMore: true,
      text: 'günlük',
    };
    const { api, fetch } = apiWith(() => json(slice));
    await expect(api.slice('ev 1', 200_000)).resolves.toEqual({ kind: 'slice', ...slice });
    expect(call(fetch).url).toBe('/api/evidence/ev%201/content?offset=200000&limit=200000');
    expect(call(fetch).method).toBe('GET');
  });

  it('reads a file the server will not slice whole, as one slice without a next one', async () => {
    const { api, fetch } = apiWith((url) =>
      url.includes('offset=')
        ? apiError(415, 'unsupported_media_type')
        : file('gizli günlük', 'text/plain'),
    );
    const result = await api.slice('ev1');
    expect(result).toMatchObject({
      kind: 'slice',
      text: 'gizli günlük',
      offset: 0,
      hasMore: false,
      nextOffset: null,
      totalBytes: new TextEncoder().encode('gizli günlük').length,
    });
    expect(fetch).toHaveBeenCalledTimes(2);

    // Known to be sensitive: the slice is not even asked for.
    const known = apiWith(() => file('gizli', 'text/plain'));
    await known.api.slice('ev1', 0, undefined, { sensitive: true });
    expect(known.fetch).toHaveBeenCalledTimes(1);
    expect(call(known.fetch).url).toBe('/api/evidence/ev1/content');
  });

  it('tells a deleted file from a failed slice read', async () => {
    await expect(apiWith(gone).api.slice('ev1')).resolves.toEqual(EVIDENCE_GONE);
    await expect(
      apiWith(() => apiError(400, 'validation_failed')).api.slice('ev1', 9_999_999),
    ).rejects.toMatchObject({ status: 400 });
  });
});
