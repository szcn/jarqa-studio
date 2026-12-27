/**
 * Build step (I-04, K-140): writes `file.br` and `file.gz` next to every compressible file of
 * the built web app, so the server sends them without compressing at request time
 * (`@fastify/static` `preCompressed`). Run by `pnpm build`:
 *
 *   node apps/server/src/http/precompress.ts apps/web/dist
 *
 * A compressed copy that is not smaller than the file is not written (the plain file is sent).
 */
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const EXTENSIONS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.map']);
/** Files smaller than this are sent plain. */
export const PRECOMPRESS_MIN_BYTES = 1024;

export interface PrecompressResult {
  files: number;
  bytes: number;
  brotliBytes: number;
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

export function precompressDir(root: string): PrecompressResult {
  const result: PrecompressResult = { files: 0, bytes: 0, brotliBytes: 0 };
  for (const file of walk(root)) {
    if (!EXTENSIONS.has(path.extname(file))) continue;
    const size = statSync(file).size;
    for (const ext of ['.br', '.gz']) rmSync(`${file}${ext}`, { force: true });
    if (size < PRECOMPRESS_MIN_BYTES) continue;
    const data = readFileSync(file);
    const br = brotliCompressSync(data, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    });
    const gz = gzipSync(data, { level: 9 });
    if (br.length < data.length) writeFileSync(`${file}.br`, br);
    if (gz.length < data.length) writeFileSync(`${file}.gz`, gz);
    result.files += 1;
    result.bytes += data.length;
    result.brotliBytes += Math.min(br.length, data.length);
  }
  return result;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) {
    console.error('usage: node apps/server/src/http/precompress.ts <web dist directory>');
    process.exit(2);
  }
  const result = precompressDir(path.resolve(dir));
  process.stdout.write(
    `precompressed ${result.files} files: ${result.bytes} B -> ${result.brotliBytes} B (brotli)\n`,
  );
}
