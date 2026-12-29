import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_PREFIX, SaveClaudeAccountRequest } from '@studio/contracts';
import type {
  ClaudeAccountStatus,
  DeploymentFacts,
  McpKeyIssued,
  McpKeyStatus,
} from '@studio/contracts';
import type { Config } from '../config.ts';
import { NotFoundError, parseOrThrow } from '../errors.ts';
import type { Actor } from '../identity/actor.ts';
import type { ClaudeAccounts } from '../identity/claude-accounts.ts';
import { McpKeys } from '../identity/mcp-keys.ts';
import type { IdentityStore } from '../identity/store.ts';

const BASE = `${API_PREFIX}/me`;

/**
 * K-342: who is asking and what this installation can do (`GET /api/me`), and the person's own
 * Claude account (`/api/me/claude-account`, pod only). The token is write-only.
 */
export function registerMeRoutes(
  app: FastifyInstance,
  options: { config: Config; accounts: ClaudeAccounts; identity?: IdentityStore },
): void {
  const { config, accounts, identity } = options;
  const pod = config.deployment === 'pod';
  // K-371: issuing one's own MCP key needs a sign-in (pod) and the file the MCP server reads.
  const mcpKeys =
    pod && config.mcpKeysFile !== undefined ? new McpKeys({ file: config.mcpKeysFile }) : null;
  const mcpUrl = config.mcpPublicUrl ?? null;
  /** The signed-in person's identity, as the MCP server will name them to Studio. */
  const keyOwner = (request: FastifyRequest): { keys: McpKeys; identity: string } => {
    const who = request.actor !== null ? (identity?.identityOf(request.actor.id) ?? null) : null;
    if (mcpKeys === null || who === null)
      throw new NotFoundError('Bu kurulumda arayüzden MCP anahtarı üretilemiyor');
    return { keys: mcpKeys, identity: who };
  };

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

  // K-371: the person's own MCP key. The key is in the answer of the POST and nowhere else.
  app.get(`${BASE}/mcp-key`, async (request): Promise<McpKeyStatus> => {
    const who = request.actor !== null ? (identity?.identityOf(request.actor.id) ?? null) : null;
    if (mcpKeys === null || who === null)
      return { available: false, present: false, createdAt: null, url: null };
    return {
      available: true,
      present: mcpKeys.has(who),
      createdAt: mcpKeys.createdAt(who),
      url: mcpUrl,
    };
  });

  app.post(`${BASE}/mcp-key`, async (request, reply): Promise<McpKeyIssued> => {
    const owner = keyOwner(request);
    const issued = owner.keys.issue(owner.identity);
    reply.code(201);
    return {
      available: true,
      present: true,
      createdAt: issued.createdAt,
      url: mcpUrl,
      key: issued.key,
    };
  });

  app.delete(`${BASE}/mcp-key`, async (request, reply) => {
    const owner = keyOwner(request);
    owner.keys.revoke(owner.identity);
    return reply.code(204).send();
  });
}
