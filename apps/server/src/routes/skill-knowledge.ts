import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SKILL_KNOWLEDGE_PATH, SKILL_TOKEN_HEADER } from '../agents/skill-workspace.ts';
import { AppError, parseOrThrow } from '../errors.ts';

const BankParams = z.object({ bank: z.string().min(1).max(200) });
const RecallBody = z.object({
  query: z.string().min(1).max(4000),
  budget: z.enum(['low', 'mid', 'high']).optional(),
  max_tokens: z.number().int().min(1).max(8192).optional(),
});

/**
 * K-342: what the skill-mode workspace's `bin/hindsight-ara` asks when this installation has no
 * keychain for it to read the knowledge key from. Read-only and exactly the helper's two calls
 * (list banks, recall from one); the caller proves itself with its run's token (valid while the
 * run lives), Studio adds the key. The key never reaches the workspace.
 */
export function registerSkillKnowledgeRoutes(
  app: FastifyInstance,
  options: {
    /** The knowledge service's origin; null = knowledge is off. */
    origin: string | null;
    apiKey: () => Promise<string | null>;
    tokenLive: (token: string) => boolean;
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
        signal: AbortSignal.timeout(60_000),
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
      const result = await forward(
        origin,
        'POST',
        `/v1/default/banks/${encodeURIComponent(bank)}/memories/recall`,
        body,
      );
      return reply.code(result.status).send(result.json);
    },
  );
}
