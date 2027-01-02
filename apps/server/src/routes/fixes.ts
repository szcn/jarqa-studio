/**
 * K-446 – K-448: fix requests, from both sides. A person sends the findings of their own finished
 * run to the company's development agent; the agent, with its own external system key
 * (`fixes:write`, K-456), reads the requests, the findings and says how far it is. The key's door
 * is `/api/external/fixes` (`http/security.ts`): no signed-in person enters it, and the key
 * reaches nothing else here.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  Id,
  ListFixesQuery,
  OpenFixRequest,
  ReportFixRequest,
  SendFixRequest,
} from '@studio/contracts';
import type { Fix, FixBrief, FixListResponse, RunFix, RunFixStatus } from '@studio/contracts';
import { AppError, ForbiddenError, parseOrThrow, ValidationError } from '../errors.ts';
import type { StudioContext } from '../context.ts';
import { adminKeysFile } from '../http/security.ts';
import { AdminKeys } from '../identity/admin-keys.ts';
import { FIXES_PREFIX } from '../identity/ownership.ts';
import { IDENTITY_PATTERN, PERSON_UNKNOWN_TEXT } from '../identity/store.ts';

const Params = z.object({ id: Id });
const EvidenceParams = z.object({ id: Id, evidenceId: Id });
const PERSON_HEADER = 'x-studio-person';

export function registerFixRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const { fixes, ownership } = ctx;
  const idOf = (request: FastifyRequest): string =>
    parseOrThrow(Params, request.params, 'params').id;

  const ofRun = `${API_PREFIX}/test-runs/:id/fix`;
  app.get(ofRun, async (request): Promise<RunFixStatus> => {
    const id = idOf(request);
    return fixes.status(id, ownership.ownerFor(ownership.viewer(request), 'run', id) === null);
  });
  app.post(ofRun, async (request, reply): Promise<RunFix> => {
    const { note } = parseOrThrow(SendFixRequest, request.body ?? {}, 'body');
    const fix = await fixes.send(idOf(request), note);
    void reply.code(201);
    return fix;
  });
  app.post(`${ofRun}/cancel`, async (request): Promise<RunFix> => fixes.cancel(idOf(request)));

  // Keys exist only on a shared installation; there is no door elsewhere.
  if (ctx.config.deployment !== 'pod') return;
  const keys = new AdminKeys({ file: adminKeysFile(ctx.config.dataDir) });
  const keyOf = (request: FastifyRequest): string => request.actor?.adminKey?.id ?? '';

  /** The person a request names; nobody is created by being named (K-436). */
  const personOf = (request: FastifyRequest) => {
    const raw = request.headers[PERSON_HEADER];
    const identity = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!IDENTITY_PATTERN.test(identity))
      throw new ValidationError([
        {
          path: `headers.${PERSON_HEADER}`,
          message: 'İşin adına yapıldığı kişinin kimliği (e-posta) gerekli',
        },
      ]);
    const person = ctx.identity.named(identity);
    if (person === null) throw new AppError('person_unknown', 403, PERSON_UNKNOWN_TEXT);
    return { identity, person };
  };

  app.get(FIXES_PREFIX, async (request): Promise<FixListResponse> => {
    const { state } = parseOrThrow(ListFixesQuery, request.query, 'query');
    keys.recordRead(keyOf(request));
    return { items: fixes.list(state ?? null, keyOf(request)) };
  });

  app.post(FIXES_PREFIX, async (request, reply): Promise<Fix> => {
    const { runId, note } = parseOrThrow(OpenFixRequest, request.body, 'body');
    const { identity, person } = personOf(request);
    const fix = await fixes.open(runId, note, person, keyOf(request));
    keys.recordPerson(keyOf(request), identity);
    void reply.code(201);
    return fix;
  });

  app.get(`${FIXES_PREFIX}/:id`, async (request): Promise<Fix> =>
    fixes.get(idOf(request), keyOf(request)),
  );

  app.post(`${FIXES_PREFIX}/:id`, async (request): Promise<Fix> =>
    fixes.report(
      idOf(request),
      parseOrThrow(ReportFixRequest, request.body, 'body'),
      keyOf(request),
    ),
  );

  app.get(`${FIXES_PREFIX}/:id/brief`, async (request): Promise<FixBrief> => {
    const { fix, brief } = await fixes.brief(idOf(request), keyOf(request));
    keys.recordRead(keyOf(request), { runId: fix.runId, name: fix.jiraKey });
    return brief;
  });

  app.get(`${FIXES_PREFIX}/:id/evidence/:evidenceId`, async (request, reply) => {
    const { id, evidenceId } = parseOrThrow(EvidenceParams, request.params, 'params');
    const evidence = await fixes.evidence(id, evidenceId, keyOf(request));
    const content = ctx.execution.evidence.open(evidence);
    if (content.status === 'missing')
      throw new AppError('not_found', 410, 'Kanıt dosyası artık yok (saklama süresi doldu)');
    if (content.status === 'unsafe') throw new ForbiddenError('Kanıt dosyası okunamıyor');
    return reply
      .header('content-type', evidence.mediaType)
      .header('content-length', String(content.sizeBytes))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'no-store')
      .send(content.stream);
  });
}
