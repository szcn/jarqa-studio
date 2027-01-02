import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_PREFIX, EXTERNAL_KEY_SCOPES } from '@studio/contracts';
import type { ExternalPerson } from '@studio/contracts';
import { AppError, ForbiddenError, ValidationError } from '../errors.ts';
import { AdminKeys } from '../identity/admin-keys.ts';
import { SERVICE_ACTOR_ID } from '../identity/ownership.ts';
import { IDENTITY_PATTERN, PERSON_UNKNOWN_TEXT } from '../identity/store.ts';
import type { IdentityStore } from '../identity/store.ts';

const KEY_HEADER = 'x-studio-external-key';
const PERSON_HEADER = 'x-studio-person';

const header = (request: FastifyRequest, name: string): string => {
  const value = request.headers[name];
  return typeof value === 'string' ? value.trim() : '';
};

const noPerson = (path: string, message: string) => new ValidationError([{ path, message }]);

/**
 * K-436: another application of the company starts tests for the people who use it. It speaks to
 * Studio's MCP server, which asks here for whom. It says so with its one key (`tests:run`, or the
 * development agent's `fixes:write`; issued by an administrator) and the person's name: the key
 * proves the application, the person is its word. Nobody is created by being named, and somebody
 * who has not signed in themselves for a long time is not taken (K-457).
 *
 * What follows runs as that person's own work, through the same door as their personal key
 * (K-358), so never with an administrator's rights.
 */
export function registerExternalRoutes(
  app: FastifyInstance,
  deps: {
    keysFile: string;
    admins: readonly string[];
    identity: IdentityStore;
  },
): void {
  const keys = new AdminKeys({ file: deps.keysFile });
  const admins = new Set(deps.admins);

  app.get(`${API_PREFIX}/external/person`, async (request): Promise<ExternalPerson> => {
    if (request.actor?.id !== SERVICE_ACTOR_ID)
      throw new ForbiddenError('Bu yol yalnız MCP sunucusuna açıktır.');
    const key = keys.verify(header(request, KEY_HEADER));
    if (key === null || !EXTERNAL_KEY_SCOPES.includes(key.scope) || !admins.has(key.identity))
      throw new AppError(
        'identity_required',
        401,
        'Dış sistem anahtarı geçersiz, süresi dolmuş ya da iptal edilmiş.',
      );
    const named = header(request, PERSON_HEADER).toLowerCase();
    if (!IDENTITY_PATTERN.test(named))
      throw noPerson(
        'headers.' + PERSON_HEADER,
        'İşin adına yapıldığı kişinin kimliği (e-posta) gerekli',
      );
    const person = deps.identity.named(named);
    if (person === null) throw new AppError('person_unknown', 403, PERSON_UNKNOWN_TEXT);
    keys.recordPerson(key.id, named);
    request.log.info({ event: 'external.person', keyId: key.id, userId: person.id }, 'external');
    return { identity: named, name: person.name };
  });
}
