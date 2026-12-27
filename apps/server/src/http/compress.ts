/**
 * Response compression (I-04, K-140). Two paths, no new dependency:
 *
 * - **Built web app:** compressed once at build time (`precompress.ts`, run by `pnpm build`);
 *   `@fastify/static` serves `file.br` / `file.gz` by `Accept-Encoding` (`preCompressed`).
 * - **API and other in-memory bodies:** a string or Buffer body of a compressible type at least
 *   `threshold` bytes long is compressed here (`onSend`), brotli at a low quality or gzip.
 *   Streams (evidence files, static files) are left alone.
 */
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

/** Bodies shorter than this go out as they are: compressing them saves little. */
export const COMPRESS_THRESHOLD_BYTES = 2048;

const COMPRESSIBLE =
  /^(?:application\/(?:json|javascript|xml|problem\+json)|text\/(?!event-stream)|image\/svg\+xml)/i;

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export type ContentCoding = 'br' | 'gzip';

/**
 * The coding to use for an `Accept-Encoding` header: brotli, then gzip, among those with a
 * non-zero q-value (`*` counts for both). Null: send as is.
 */
export function negotiateEncoding(header: string | string[] | undefined): ContentCoding | null {
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  const quality = new Map<string, number>();
  for (const part of raw.split(',')) {
    const [name = '', ...params] = part.trim().toLowerCase().split(';');
    if (name === '') continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (match) q = Number(match[1]);
    }
    quality.set(name, Number.isFinite(q) ? q : 0);
  }
  const accepts = (coding: ContentCoding): boolean =>
    (quality.get(coding) ?? quality.get('*') ?? 0) > 0;
  if (accepts('br')) return 'br';
  if (accepts('gzip')) return 'gzip';
  return null;
}

function addVary(existing: unknown): string {
  const values = String(existing ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');
  if (values.some((v) => v === '*' || v.toLowerCase() === 'accept-encoding'))
    return values.join(', ');
  return [...values, 'Accept-Encoding'].join(', ');
}

export function registerCompression(
  app: FastifyInstance,
  options: { threshold?: number } = {},
): void {
  const threshold = options.threshold ?? COMPRESS_THRESHOLD_BYTES;
  app.addHook('onSend', async (request, reply, payload) => {
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    const status = reply.statusCode;
    if (status < 200 || status === 204 || status === 206 || status === 304) return payload;
    if (reply.hasHeader('content-encoding')) return payload;
    if (!COMPRESSIBLE.test(String(reply.getHeader('content-type') ?? ''))) return payload;
    if (Buffer.byteLength(payload) < threshold) return payload;
    // The body now depends on the request's Accept-Encoding, whatever this one asked for.
    reply.header('vary', addVary(reply.getHeader('vary')));
    if (request.method === 'HEAD') return payload;
    const coding = negotiateEncoding(request.headers['accept-encoding']);
    if (coding === null) return payload;
    const input = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    const body =
      coding === 'br'
        ? await brotli(input, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: 4,
              [constants.BROTLI_PARAM_SIZE_HINT]: input.length,
            },
          })
        : await gzipAsync(input, { level: 6 });
    reply.header('content-encoding', coding);
    reply.removeHeader('content-length');
    return body;
  });
}
