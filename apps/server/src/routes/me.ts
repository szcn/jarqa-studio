import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_PREFIX, SaveClaudeAccountRequest } from '@studio/contracts';
import type { ClaudeAccountStatus, DeploymentFacts } from '@studio/contracts';
import type { Config } from '../config.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';
import type { Actor } from '../identity/actor.ts';
import type { ClaudeAccounts } from '../identity/claude-accounts.ts';

const BASE = `${API_PREFIX}/me`;

/**
 * K-342: who is asking and what this installation can do (`GET /api/me`), and the person's own
 * Claude account (`/api/me/claude-account`, pod only). The token is write-only.
 */
export function registerMeRoutes(
  app: FastifyInstance,
  options: { config: Config; accounts: ClaudeAccounts },
): void {
  const { config, accounts } = options;
  const pod = config.deployment === 'pod';

  const actorOf = (request: FastifyRequest): Actor => {
    // Locally there is no person and no personal account: the machine's own sign-in is used.
    // K-358: a request Studio's MCP server makes for a named person has one, locally too.
    if (request.actor === null)
      throw new NotFoundError('Kişisel Claude hesabı yalnız ortak kurulumda (pod) kullanılır');
    return request.actor;
  };

  app.get(BASE, async (request): Promise<DeploymentFacts> => {
    const actor = request.actor;
    const account = actor !== null ? await accounts.status(actor.id) : null;
    return {
      mode: pod ? 'pod' : 'local',
      identity: { required: pod, present: actor !== null, user: actor },
      provider: {
        tokenRequired: pod || actor !== null,
        tokenPresent: account?.state === 'connected',
        account,
      },
      // A container has no display, no device beside it, and its paths are not the user's.
      capabilities: { visibleBrowser: !pod, localMobile: !pod, localPaths: !pod },
    };
  });

  app.get(`${BASE}/claude-account`, async (request): Promise<ClaudeAccountStatus> =>
    accounts.status(actorOf(request).id),
  );

  app.put(`${BASE}/claude-account`, async (request): Promise<ClaudeAccountStatus> => {
    const actor = actorOf(request);
    const body = parseOrThrow(SaveClaudeAccountRequest, request.body, 'body');
    return accounts.save(actor.id, body);
  });

  app.delete(`${BASE}/claude-account`, async (request, reply) => {
    await accounts.remove(actorOf(request).id);
    return reply.code(204).send();
  });
}
