import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { API_PREFIX, SkillSessionKey } from '@studio/contracts';
import type { SkillSessionDeleteResponse, SkillSessionListResponse } from '@studio/contracts';
import { SHARED_SESSION_KEY, sessionKey } from '../agents/skill-session.ts';
import type { SkillSessions } from '../agents/skill-session.ts';
import { parseOrThrow } from '../errors.ts';

const Params = z.object({ key: SkillSessionKey });

/**
 * K-351: the stored skill-mode browser sessions. Counts and times only; no route returns a
 * cookie or a storage value.
 * - `GET /api/skill-sessions` → `SkillSessionListResponse` (`enabled`: the feature's switch;
 *   files left from an earlier start are listed and can be deleted while it is off).
 * - `DELETE /api/skill-sessions/:key` → `{ deleted }` (0 when there was none).
 * - `DELETE /api/skill-sessions` → `{ deleted }`: all of them.
 */
export function registerSkillSessionRoutes(
  app: FastifyInstance,
  deps: {
    sessions: SkillSessions;
    enabled: boolean;
    environments: () => ReadonlyArray<{ name: string; baseUrl: string }>;
  },
): void {
  app.get(`${API_PREFIX}/skill-sessions`, async (): Promise<SkillSessionListResponse> => {
    const names = new Map<string, string[]>();
    for (const environment of deps.environments()) {
      const key = sessionKey(environment.baseUrl);
      if (key === null) continue;
      names.set(key, [...(names.get(key) ?? []), environment.name.slice(0, 200)]);
    }
    return {
      enabled: deps.enabled,
      items: deps.sessions.list().map((item) => ({
        ...item,
        environments: (names.get(item.key) ?? []).slice(0, 50),
        ...(item.key === SHARED_SESSION_KEY ? { shared: true } : {}),
      })),
    };
  });

  app.delete(
    `${API_PREFIX}/skill-sessions/:key`,
    async (request): Promise<SkillSessionDeleteResponse> => ({
      deleted: deps.sessions.remove(parseOrThrow(Params, request.params, 'params').key),
    }),
  );

  app.delete(`${API_PREFIX}/skill-sessions`, async (): Promise<SkillSessionDeleteResponse> => ({
    deleted: deps.sessions.remove(),
  }));
}
