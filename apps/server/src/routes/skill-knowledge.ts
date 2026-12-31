import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SKILL_KNOWLEDGE_PATH, SKILL_TOKEN_HEADER } from '../agents/skill-workspace.ts';
import { AppError, parseOrThrow } from '../errors.ts';
import { clientGone } from '../http/client-gone.ts';
import type { KnowledgeGateway } from '../knowledge/gateway.ts';

/** How long the knowledge service has for one call, from the moment it is asked. */
const CALL_LIMIT_MS = 60_000;

/** A bank's id, never free text: it is repeated in the times of the last searches (K-424). */
const BankParams = z.object({ bank: z.string().regex(/^[\w][\w.:-]{0,199}$/) });
const RecallBody = z.object({
  query: z.string().min(1).max(4000),
  budget: z.enum(['low', 'mid', 'high']).optional(),
  max_tokens: z.number().int().min(1).max(8192).optional(),
});

/**
 * K-342: what the skill-mode workspace's `bin/hindsight-ara` asks when this installation has no
 * keychain for it to read the knowledge key from. Read-only and exactly the helper's two calls
 * (list banks, recall from one); the caller proves itself with its run's token (valid while the
 * run lives), Studio adds the key. The key never reaches the workspace. A recall waits for its
 * turn at the gateway's gate (K-422): the service ranks one bank at a time, whoever asks.
 */
export function registerSkillKnowledgeRoutes(
  app: FastifyInstance,
  options: {
    /** The knowledge service's origin; null = knowledge is off. */
    origin: string | null;
    apiKey: () => Promise<string | null>;
    tokenLive: (token: string) => boolean;
    /** K-422: whose gate the recalls take a turn at; null = knowledge is off. */
    gateway?: () => Pick<KnowledgeGateway, 'direct'> | null;
  },
): void {
  const authorize = (request: FastifyRequest): string => {
    const token = request.headers[SKILL_TOKEN_HEADER];
    if (typeof token !== 'string' || token === '' || !options.tokenLive(token))
      throw new AppError('forbidden', 403, 'Geçersiz ya da süresi dolmuş skill belirteci');
    if (options.origin === null)
      throw new AppError('knowledge_disabled', 404, 'Şirket bilgisi bu kurulumda kapalı');
    return options.origin;
  };

  const forward = async (
    origin: string,
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    gone?: AbortSignal,
  ): Promise<{ status: number; json: unknown }> => {
    const key = await options.apiKey();
    let response: Response;
    try {
      response = await fetch(`${origin}${pathname}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any([
          AbortSignal.timeout(CALL_LIMIT_MS),
          ...(gone === undefined ? [] : [gone]),
        ]),
      });
    } catch {
      throw new AppError('knowledge_unavailable', 502, 'Bilgi servisine ulaşılamadı');
    }
    const json: unknown = await response.json().catch(() => null);
    return { status: response.status, json };
  };

  app.get(`${SKILL_KNOWLEDGE_PATH}/v1/default/banks`, async (request, reply) => {
    const origin = authorize(request);
    const result = await forward(origin, 'GET', '/v1/default/banks?limit=500');
    return reply.code(result.status).send(result.json);
  });

  app.post(
    `${SKILL_KNOWLEDGE_PATH}/v1/default/banks/:bank/memories/recall`,
    async (request, reply) => {
      const origin = authorize(request);
      const { bank } = parseOrThrow(BankParams, request.params, 'params');
      const body = parseOrThrow(RecallBody, request.body, 'body');
      const gone = clientGone(reply);
      const search = () =>
        forward(
          origin,
          'POST',
          `/v1/default/banks/${encodeURIComponent(bank)}/memories/recall`,
          body,
          gone,
        );
      const gateway = options.gateway?.() ?? null;
      const result =
        gateway === null
          ? await search()
          : await gateway.direct(
              { bank, budget: body.budget ?? 'mid', limitMs: CALL_LIMIT_MS, signal: gone },
              async () => {
                const value = await search();
                const found = z.object({ results: z.array(z.unknown()) }).safeParse(value.json);
                return {
                  value,
                  ok: value.status === 200,
                  kept: value.status !== 404,
                  hits: found.success ? found.data.results.length : 0,
                };
              },
            );
      return reply.code(result.status).send(result.json);
    },
  );
}
