import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { API_PREFIX } from '@studio/contracts';
import { NotFoundError } from '../errors.ts';

function isApiPath(url: string): boolean {
  const pathname = url.split('?', 1)[0] ?? '';
  return pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);
}

/**
 * Serves the built web app (single-port mode) with SPA fallback, and installs the one
 * notFound handler. Without a build, every unknown path is a JSON 404; nothing crashes.
 * Returns whether a web build was found.
 */
export async function registerStatic(app: FastifyInstance, webDist: string): Promise<boolean> {
  const indexFile = path.join(webDist, 'index.html');
  const enabled = existsSync(indexFile);

  if (enabled) {
    await app.register(fastifyStatic, {
      root: webDist,
      prefix: '/',
      index: 'index.html',
      dotfiles: 'ignore',
      cacheControl: false,
      // `file.br` / `file.gz` written by the build (`precompress.ts`, I-04), by Accept-Encoding.
      preCompressed: true,
      setHeaders: (reply, filePath) => {
        const relative = path.relative(webDist, filePath);
        // Vite emits content-hashed files under assets/.
        const immutable = relative.startsWith(`assets${path.sep}`);
        void reply.header(
          'cache-control',
          immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    });
  }

  app.setNotFoundHandler(async (request: FastifyRequest, reply: FastifyReply) => {
    const pathname = request.url.split('?', 1)[0] ?? '';
    if (isApiPath(request.url))
      throw new NotFoundError(`Route ${request.method} ${pathname} not found`);
    if (!enabled) {
      throw new NotFoundError(
        'Web app is not built. Run `pnpm build`, or use the dev server during development.',
      );
    }
    const isNavigation =
      (request.method === 'GET' || request.method === 'HEAD') && path.extname(pathname) === '';
    if (!isNavigation) throw new NotFoundError('Not found');

    let html: Buffer;
    try {
      html = await readFile(indexFile);
    } catch {
      throw new NotFoundError('Web app is not built.');
    }
    return reply
      .code(200)
      .header('cache-control', 'no-cache')
      .type('text/html; charset=utf-8')
      .send(html);
  });

  return enabled;
}
