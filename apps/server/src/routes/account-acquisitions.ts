import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccountAcquireRequest, API_PREFIX, Id } from '@studio/contracts';
import type {
  AccountAcquireResult,
  AccountAcquisitionListResponse,
  AccountAcquisitionRecord,
} from '@studio/contracts';
import type { AccountAcquisitionService } from '../accounts/service.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';
import type { EnvironmentService } from '../execution/environments.ts';
import { narrowed } from '../identity/ownership.ts';

const BASE = `${API_PREFIX}/account-acquisitions`;
const Query = z.object({
  environmentId: Id.optional(),
  conversationId: Id.optional(),
  agentRunId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const Params = z.object({ id: Id });

/**
 * K-333: acquisition records (ids, codes, user names; never a value) and one acquisition by
 * the user (the supervised real run). A direct call's use is the server process
 * (`manual:<boot id>`): at most the definition's limit per server start. Origin checks and the
 * loopback bind are the server's own.
 */
export function registerAccountAcquisitionRoutes(
  app: FastifyInstance,
  service: AccountAcquisitionService,
  environments: EnvironmentService,
  bootId: string,
): void {
  app.get(BASE, async (request): Promise<AccountAcquisitionListResponse> => {
    const query = parseOrThrow(Query, request.query, 'query');
    const found = service.list(query);
    return { ...found, items: narrowed(request, 'acquisition', found.items, (a) => a.id) };
  });

  app.get(`${BASE}/:id`, async (request): Promise<AccountAcquisitionRecord> => {
    const { id } = parseOrThrow(Params, request.params, 'params');
    const found = service.get(id);
    if (!found) throw new NotFoundError('Hesap edinme kaydı bulunamadı');
    return found;
  });

  app.post(BASE, async (request): Promise<AccountAcquireResult> => {
    const body = parseOrThrow(AccountAcquireRequest, request.body, 'body');
    environments.get(body.environmentId);
    return service.acquire(body, {
      useKey: `manual:${bootId}`,
      agentRunId: null,
      conversationId: null,
    });
  });
}
