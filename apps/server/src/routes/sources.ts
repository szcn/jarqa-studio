import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  DesignProvider,
  JiraIssueKey,
  SaveDesignTokenRequest,
} from '@studio/contracts';
import type {
  DesignAccessCode,
  DesignAccessResponse,
  DesignTokenStatus,
  SourcesOverview,
} from '@studio/contracts';
import { SKILL_SOURCES_PATH, SKILL_TOKEN_HEADER } from '../agents/skill-workspace.ts';
import { AppError, parseOrThrow } from '../errors.ts';
import type { DesignTokens, SourcesService } from '../sources/service.ts';
import { SourceError } from '../sources/types.ts';

const BASE = `${API_PREFIX}/sources`;
const ProviderParams = z.object({ provider: DesignProvider });
const KeyParams = z.object({ key: JiraIssueKey });

export interface SourceRoutesDeps {
  service: SourcesService;
  tokens: DesignTokens;
  /** The live skill-mode run a token belongs to (`AgentRuntime.skillRun`). */
  skillRun: (
    token: string,
  ) => { runId: string; conversationId: string | null; workspace: string } | null;
  /** One request that proves the stored token: the service's "who am I". Throws `SourceError`. */
  probe: (provider: DesignProvider, signal: AbortSignal) => Promise<void>;
}

/** Aborted when the client goes away before the answer was sent. */
function signalOf(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) controller.abort();
  });
  return controller.signal;
}

/** A failure of the secret store. Its own error is dropped: it could carry the value. */
async function stored<T>(work: Promise<T>, message: string): Promise<T> {
  try {
    return await work;
  } catch {
    throw new AppError('internal_error', 500, message);
  }
}

/**
 * Sources of a test (K-441 – K-445): the door of the workspace's `bin/kaynaklar`, and the Figma and
 * Zeplin tokens. One token of each serves the whole installation; who may write one is decided in
 * `identity/ownership.ts` (an administrator, as for the Bitrise token). No route returns or logs a
 * token, an address or a file's content.
 */
export function registerSourceRoutes(app: FastifyInstance, deps: SourceRoutesDeps): void {
  const { service, tokens, skillRun, probe } = deps;
  const providerOf = (params: unknown): DesignProvider =>
    parseOrThrow(ProviderParams, params, 'params').provider;
  const tokenStored = (provider: DesignProvider): Promise<boolean> =>
    stored(tokens.stored(provider), 'Güvenli depo okunamadı');

  // K-441: `bin/kaynaklar <KEY>` (this run's token; text). The reading goes on when the helper
  // goes away: the files are for the run, and a second call answers from the first.
  app.get(`${SKILL_SOURCES_PATH}/:key`, async (request, reply) => {
    const { key } = parseOrThrow(KeyParams, request.params, 'params');
    const token = request.headers[SKILL_TOKEN_HEADER];
    const run = typeof token === 'string' && token !== '' ? skillRun(token) : null;
    if (run === null)
      throw new AppError('forbidden', 403, 'Geçersiz ya da süresi dolmuş skill belirteci');
    const text = await service.collect({
      issueKey: key,
      agentRunId: run.runId,
      conversationId: run.conversationId,
      workspace: run.workspace,
    });
    return reply.type('text/plain; charset=utf-8').send(text);
  });

  app.get(BASE, async (): Promise<SourcesOverview> => ({
    secureStoreAvailable: tokens.available,
    providers: await Promise.all(
      DesignProvider.options.map(async (provider) => ({
        provider,
        tokenStored: await tokenStored(provider),
      })),
    ),
  }));

  app.put(`${BASE}/:provider/token`, async (request): Promise<DesignTokenStatus> => {
    const provider = providerOf(request.params);
    const body = parseOrThrow(SaveDesignTokenRequest, request.body, 'body');
    if (!tokens.available)
      throw new AppError(
        'provider_unavailable',
        503,
        'Bu makinede güvenli depo yok; belirteç kaydedilemez',
      );
    await stored(tokens.save(provider, body.token), 'Belirteç güvenli depoya yazılamadı');
    return { provider, tokenStored: true };
  });

  app.delete(`${BASE}/:provider/token`, async (request): Promise<DesignTokenStatus> => {
    const provider = providerOf(request.params);
    const failure = 'Belirteç güvenli depodan silinemedi';
    await stored(tokens.remove(provider), failure);
    // The keychain command does not report every failure: "removed" is said only when it is gone.
    if (await tokenStored(provider)) throw new AppError('internal_error', 500, failure);
    return { provider, tokenStored: false };
  });

  app.post(`${BASE}/:provider/test`, async (request, reply): Promise<DesignAccessResponse> => {
    const provider = providerOf(request.params);
    let code: DesignAccessCode = 'tamam';
    try {
      await probe(provider, signalOf(reply));
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      code =
        err.reason === 'not_connected'
          ? 'belirtec_yok'
          : err.reason === 'token_invalid' || err.reason === 'no_access'
            ? 'belirtec_gecersiz'
            : err.reason === 'rate_limited'
              ? 'hiz_siniri'
              : 'ulasilamadi';
    }
    request.log.info({ provider, code }, 'design token tried');
    return { provider, code };
  });
}
