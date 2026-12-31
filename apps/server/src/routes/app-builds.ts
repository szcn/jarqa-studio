import type { FastifyInstance, FastifyReply } from 'fastify';
import { API_PREFIX, AppResolveRequest, SaveBitriseTokenRequest } from '@studio/contracts';
import type {
  AppBuildAccessResponse,
  AppBuildDefinition,
  AppBuildRecord,
  AppBuildsOverview,
  AppResolveResponse,
  BitriseTokenStatus,
} from '@studio/contracts';
import { accessTo } from '../app-builds/bitrise.ts';
import type { BitriseClient, BitriseToken } from '../app-builds/bitrise.ts';
import { resolveBuild } from '../app-builds/resolve.ts';
import type { BitriseRefsSource } from '../app-builds/types.ts';
import { AppError, ConflictError, parseOrThrow } from '../errors.ts';
import { narrowed } from '../identity/ownership.ts';

const BASE = `${API_PREFIX}/app-builds`;

export interface AppBuildRoutesDeps {
  /** Null: no definition file, the feature is off on this server. */
  definitions: readonly AppBuildDefinition[] | null;
  token: BitriseToken;
  refs: BitriseRefsSource;
  /** A new client for each request: its request ceiling covers one resolution. */
  reader: () => BitriseClient;
  /** The newest acquisition records, newest first. */
  records: (limit: number) => AppBuildRecord[];
}

/** How many records the list shows, and how many are looked at to find that many of one's own. */
const LISTED = 50;
const LOOKED_AT = 1000;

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
 * Mobile test builds (`docs/APP-BUILDS.md`): the settings, the Bitrise token
 * and the selection without a download. One token serves the whole installation. Who may call is
 * decided in `identity/ownership.ts`, as for the Jira and MCP connections: locally the machine's user,
 * in a pod anybody signed in; ordinary MCP users (K-360) and the MCP service (K-371) are refused.
 * No route returns or logs the token, an address or a Bitrise id other than the app's.
 */
export function registerAppBuildRoutes(app: FastifyInstance, deps: AppBuildRoutesDeps): void {
  const { definitions, token, refs, reader, records } = deps;
  const enabledApps = (): readonly AppBuildDefinition[] => {
    if (definitions === null)
      throw new ConflictError(
        'Mobil build özelliği bu sunucuda kapalı: STUDIO_MOBILE_BUILDS_FILE ayarlı değil',
      );
    return definitions;
  };
  const tokenStored = (): Promise<boolean> => stored(token.stored(), 'Güvenli depo okunamadı');

  app.get(BASE, async (request): Promise<AppBuildsOverview> => ({
    enabled: definitions !== null,
    tokenStored: await tokenStored(),
    secureStoreAvailable: token.available,
    apps: (definitions ?? []).map(({ slug, title, platform, packages }) => ({
      slug,
      title,
      platform,
      packages,
    })),
    // K-373: on a shared installation only one's own.
    items: narrowed(request, 'appBuild', records(LOOKED_AT), ({ id }) => id).slice(0, LISTED),
  }));

  // The token may be entered before the definition file is set, and removed after it is gone.
  app.put(`${BASE}/token`, async (request): Promise<BitriseTokenStatus> => {
    const body = parseOrThrow(SaveBitriseTokenRequest, request.body, 'body');
    if (!token.available)
      throw new AppError(
        'provider_unavailable',
        503,
        'Bu makinede güvenli depo yok; belirteç kaydedilemez',
      );
    await stored(token.save(body.token), 'Belirteç güvenli depoya yazılamadı');
    return { tokenStored: true };
  });

  app.delete(`${BASE}/token`, async (): Promise<BitriseTokenStatus> => {
    const failure = 'Belirteç güvenli depodan silinemedi';
    await stored(token.remove(), failure);
    // The keychain command does not report every failure: "removed" is said only when it is gone.
    if (await tokenStored()) throw new AppError('internal_error', 500, failure);
    return { tokenStored: false };
  });

  app.post(`${BASE}/test`, async (_request, reply): Promise<AppBuildAccessResponse> => {
    const apps = enabledApps();
    const client = reader();
    const signal = signalOf(reply);
    return {
      items: await Promise.all(
        apps.map(async (definition) => ({
          slug: definition.slug,
          title: definition.title,
          platform: definition.platform,
          code: await accessTo(definition, client, signal),
        })),
      ),
    };
  });

  app.post(`${BASE}/resolve`, async (request, reply): Promise<AppResolveResponse> => {
    const apps = enabledApps();
    const body = parseOrThrow(AppResolveRequest, request.body, 'body');
    const client = reader();
    const { result, failure } = await resolveBuild(
      { definitions: apps, refs, reader: client },
      body,
      { signal: signalOf(reply) },
    );
    request.log.info(
      {
        issueKey: body.issueKey,
        code: result.code,
        reason: failure,
        requests: client.requests,
      },
      'app build resolved',
    );
    return result;
  });
}
