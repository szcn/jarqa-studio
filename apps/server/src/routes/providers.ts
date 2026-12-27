import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  API_PREFIX,
  ProviderKind,
  ProviderTestRequest,
  PutCredentialRequest,
} from '@studio/contracts';
import type { ProvidersResponse, ProviderStatus, ProviderTestResult } from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { AppError, NotFoundError, parseOrThrow, ValidationError } from '../errors.ts';
import { API_KEY_PATTERN } from '../providers/keychain.ts';

const KindParams = z.object({ kind: ProviderKind });
const BASE = `${API_PREFIX}/providers`;
const CREDENTIAL = `${BASE}/anthropic-api/credential`;

export function registerProviderRoutes(app: FastifyInstance, ctx: StudioContext): void {
  const registry = ctx.providers;
  const requireKind = (params: unknown): z.infer<typeof ProviderKind> => {
    const { kind } = parseOrThrow(KindParams, params, 'params');
    if (!registry.get(kind)) throw new NotFoundError('Sağlayıcı bulunamadı');
    return kind;
  };

  app.get(BASE, async (): Promise<ProvidersResponse> => ({
    providers: await registry.list(),
    defaultKind: registry.defaultKind,
  }));

  /** Re-runs discovery. No model is called. */
  app.post(`${BASE}/:kind/check`, async (request): Promise<ProviderStatus> =>
    registry.check(requireKind(request.params)),
  );

  /** Real model call: uses subscription quota or API credit. */
  app.post(`${BASE}/:kind/test`, async (request): Promise<ProviderTestResult> => {
    const kind = requireKind(request.params);
    const body = parseOrThrow(ProviderTestRequest, request.body ?? {}, 'body');
    return registry.test(kind, body.model ?? null);
  });

  /** The key goes straight to the OS credential store. It is never logged or returned. */
  app.put(CREDENTIAL, async (request): Promise<ProviderStatus> => {
    const { apiKey } = parseOrThrow(PutCredentialRequest, request.body, 'body');
    if (!registry.get('anthropic-api')) throw new NotFoundError('Sağlayıcı bulunamadı');
    if (!ctx.credentials.available)
      throw new AppError('provider_unavailable', 503, 'Bu makinede güvenli anahtar deposu yok');
    if (!API_KEY_PATTERN.test(apiKey))
      throw new ValidationError([{ path: 'body.apiKey', message: 'Anahtar biçimi tanınmıyor' }]);
    try {
      await ctx.credentials.set(apiKey);
    } catch {
      throw new AppError('internal_error', 500, 'Anahtar güvenli depoya yazılamadı');
    }
    return registry.check('anthropic-api');
  });

  app.delete(CREDENTIAL, async (): Promise<ProviderStatus> => {
    if (!registry.get('anthropic-api')) throw new NotFoundError('Sağlayıcı bulunamadı');
    await ctx.credentials.delete();
    return registry.check('anthropic-api');
  });
}
