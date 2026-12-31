import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, CreateTestAppUploadRequest, TEST_APP_NOTICE } from '@studio/contracts';
import type { CreateTestAppUploadResponse, TestApp, TestAppListResponse } from '@studio/contracts';
import type { DeviceBridge } from '../device-bridge/index.ts';
import {
  AppError,
  parseOrThrow,
  RoleForbiddenError,
  UnsupportedMediaTypeError,
} from '../errors.ts';
import type { Roles } from '../identity/roles.ts';
import type { TestAppService, TestAppUploader } from '../test-apps/service.ts';
import { TEST_APP_ID } from '../test-apps/store.ts';
import { bridgeSessionOf, DEVICE_BRIDGE_PREFIX } from './device-bridge.ts';

const BASE = `${API_PREFIX}/test-apps`;
const OCTET_STREAM = 'application/octet-stream';
// Ids are the generated ones and a chunk number is decimal digits: nothing else gets as far as
// the service, so nothing a client writes in the address can name a file.
const Params = z.object({ id: z.string().regex(TEST_APP_ID) });
const ChunkParams = z.object({
  id: z.string().regex(TEST_APP_ID),
  n: z.string().regex(/^\d{1,6}$/),
});

const notFound = (): AppError =>
  new AppError('not_found', 404, TEST_APP_NOTICE.not_found, [
    { path: 'testApp', message: 'not_found' },
  ]);

/**
 * K-391: test apps. The list is the installation's: anybody signed in uploads and deletes.
 * K-429 (roles on): a Test mühendisi uploads, and deletes only what they uploaded.
 * `GET /api/device-bridge/apps/:id` is the device bridge's (K-379): a bridge session and nothing
 * else opens it. It also gives the mobile build a run of that computer's owner found (K-413), to
 * that computer alone and only while it installs it.
 */
export async function registerTestAppRoutes(
  root: FastifyInstance,
  options: { service: TestAppService; bridge: DeviceBridge | null; roles?: Roles },
): Promise<void> {
  const { service, bridge, roles } = options;
  const uploader = (request: FastifyRequest): TestAppUploader =>
    request.actor === null
      ? { id: null, name: null }
      : { id: request.actor.id, name: request.actor.name };
  /** One line per upload and per delete: who, and which file (never its content). */
  const audit = (
    request: FastifyRequest,
    event: 'test_app.uploaded' | 'test_app.deleted',
    app: TestApp,
    reason?: string,
  ): void => {
    const who = uploader(request);
    request.log.info(
      {
        event,
        userId: who.id,
        user: who.name,
        testAppId: app.id,
        platform: app.platform,
        package: app.package,
        version: app.version,
        build: app.build,
        sizeBytes: app.sizeBytes,
        sha256: app.sha256,
        ...(reason !== undefined ? { reason } : {}),
      },
      event === 'test_app.uploaded' ? 'test app uploaded' : 'test app deleted',
    );
  };

  // A plugin of its own: the chunk parser and its limit belong to these routes only. The global
  // body limit stays as it is.
  await root.register(async (app) => {
    if (app.hasContentTypeParser(OCTET_STREAM)) app.removeContentTypeParser(OCTET_STREAM);
    app.addContentTypeParser(
      OCTET_STREAM,
      { parseAs: 'buffer', bodyLimit: service.chunkBytes },
      (_request, body, done) => done(null, body),
    );

    app.get(BASE, async (request): Promise<TestAppListResponse> => {
      const items = service.list();
      // K-429: a Test mühendisi is told which apps are theirs to delete. Nobody else gets the
      // field (roles off, an administrator): absent means "as before".
      if (roles?.limits(request.actor) !== true) return { items };
      const me = request.actor?.id;
      return {
        items: items.map((item) => ({
          ...item,
          canDelete: me !== undefined && service.uploaderOf(item.id) === me,
        })),
      };
    });

    app.delete(`${BASE}/:id`, async (request, reply) => {
      const { id } = parseOrThrow(Params, request.params, 'params');
      // K-429: a Test mühendisi deletes only what they uploaded themselves. An unknown id is
      // "not found" for everybody, as before.
      if (roles?.limits(request.actor) === true) {
        const uploader = service.uploaderOf(id);
        if (uploader === undefined) throw notFound();
        if (uploader !== request.actor?.id) {
          roles.record(
            'refused',
            { userId: request.actor?.id ?? null, route: `DELETE ${BASE}/:id`, targetId: id },
            request.log,
          );
          throw new RoleForbiddenError('Yalnız kendi yüklediğin test uygulamasını silebilirsin.');
        }
      }
      const removed = await service.remove(id);
      if (removed === null) throw notFound();
      audit(request, 'test_app.deleted', removed);
      // K-429: the role's own line (the gate cannot write it: whose app it is is decided here).
      roles?.record(
        'shared_write',
        { userId: request.actor?.id ?? null, route: `DELETE ${BASE}/:id`, targetId: id },
        request.log,
      );
      return reply.code(204).send();
    });

    app.post(`${BASE}/uploads`, async (request, reply) => {
      const body = parseOrThrow(CreateTestAppUploadRequest, request.body, 'body');
      const created: CreateTestAppUploadResponse = await service.createUpload(
        uploader(request),
        body,
      );
      return reply.code(201).send(created);
    });

    app.put(`${BASE}/uploads/:id/:n`, { bodyLimit: service.chunkBytes }, async (request, reply) => {
      const { id, n } = parseOrThrow(ChunkParams, request.params, 'params');
      const body = request.body;
      if (body !== undefined && body !== null && !Buffer.isBuffer(body))
        throw new UnsupportedMediaTypeError('Parça application/octet-stream olarak gönderilir');
      await service.writeChunk(id, Number(n), Buffer.isBuffer(body) ? body : Buffer.alloc(0));
      return reply.code(204).send();
    });

    app.post(`${BASE}/uploads/:id/complete`, async (request, reply) => {
      const { id } = parseOrThrow(Params, request.params, 'params');
      const done = await service.complete(id);
      if (done.created) audit(request, 'test_app.uploaded', done.app);
      for (const old of done.removed) audit(request, 'test_app.deleted', old, 'version_limit');
      // 200: the same file of the same app was here already; nothing was stored.
      return reply.code(done.created ? 201 : 200).send(done.app);
    });

    // The bridge fetches the file it is about to install. Outside the sign-in (the door): only
    // a live bridge session's token opens it, checked before anything is said about the id.
    app.get(`${DEVICE_BRIDGE_PREFIX}/apps/:id`, async (request, reply) => {
      const session = bridgeSessionOf(bridge, request);
      const id = (request.params as { id?: string }).id ?? '';
      const stored = TEST_APP_ID.test(id) ? service.filePathOf(id) : null;
      // K-413: or the build a run of this computer's owner found; it ends with its installation.
      const offer = TEST_APP_ID.test(id) ? (bridge?.hub.offered(session, id) ?? null) : null;
      const file = stored ?? offer?.path ?? null;
      if (file === null) throw notFound();
      let size: number;
      try {
        size = (await stat(file)).size;
      } catch {
        throw notFound();
      }
      return reply
        .code(200)
        .header('content-length', size)
        .type(OCTET_STREAM)
        .send(createReadStream(file, stored === null && offer ? { signal: offer.ended } : {}));
    });
  });
}
