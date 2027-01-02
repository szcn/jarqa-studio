import type { FastifyInstance, FastifyReply } from 'fastify';
import { API_PREFIX, SaveSlackAllowedRequest, SaveSlackTokensRequest } from '@studio/contracts';
import type { SlackManifestResponse, SlackOverview, SlackTestResponse } from '@studio/contracts';
import { AppError, ConflictError, parseOrThrow } from '../errors.ts';
import type { Slack } from '../slack/index.ts';
import { slackManifestText } from '../slack/manifest.ts';

const BASE = `${API_PREFIX}/slack`;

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
 * K-438: the Slack card of the Connections page. One connection serves the whole installation.
 * Who may call is decided in `identity/ownership.ts`: every write is an administrator's. No route
 * returns or logs a token; the overview says only whether each is stored.
 */
export function registerSlackRoutes(
  app: FastifyInstance,
  { service, secrets }: Slack,
  options: { pod: boolean },
): void {
  const overview = (): Promise<SlackOverview> =>
    stored(service.overview(), 'Güvenli depo okunamadı');
  const requireStore = (): void => {
    if (!secrets.available)
      throw new AppError(
        'provider_unavailable',
        503,
        'Bu makinede güvenli depo yok; belirteç kaydedilemez',
      );
  };

  app.get(BASE, async (): Promise<SlackOverview> => overview());

  app.get(`${BASE}/manifest`, async (): Promise<SlackManifestResponse> => ({
    manifest: slackManifestText(),
  }));

  app.put(`${BASE}/tokens`, async (request): Promise<SlackOverview> => {
    const body = parseOrThrow(SaveSlackTokensRequest, request.body, 'body');
    requireStore();
    await stored(
      secrets.save({ bot: body.botToken, app: body.appToken }),
      'Belirteçler güvenli depoya yazılamadı',
    );
    // The connection is opened in the background: the answer does not wait for Slack.
    void service.restart();
    return { ...(await overview()), state: 'connecting', problem: null };
  });

  app.delete(`${BASE}/tokens`, async (): Promise<SlackOverview> => {
    const failure = 'Belirteçler güvenli depodan silinemedi';
    await stored(secrets.remove(), failure);
    await service.restart();
    const now = await overview();
    // The keychain command does not report every failure: "removed" is said only when gone.
    if (now.botTokenStored || now.appTokenStored)
      throw new AppError('internal_error', 500, failure);
    return now;
  });

  app.put(`${BASE}/allowed`, async (request): Promise<SlackOverview> => {
    const body = parseOrThrow(SaveSlackAllowedRequest, request.body, 'body');
    if (options.pod)
      throw new ConflictError(
        "Ortak kurulumda liste yoktur: Slack'ten yazan kişi Studio'ya giriş yapmış olmalıdır",
      );
    requireStore();
    await stored(secrets.saveAllowed([...new Set(body.emails)]), 'Liste güvenli depoya yazılamadı');
    const before = await overview();
    // The list only opens or closes the connection when it becomes non-empty or empty.
    if (before.state === 'off' || before.problem === 'allow_list_empty' || body.emails.length === 0)
      await service.restart();
    return overview();
  });

  app.post(`${BASE}/test`, async (_request, reply): Promise<SlackTestResponse> => {
    const now = await overview();
    if (!now.botTokenStored || !now.appTokenStored)
      throw new ConflictError('Önce iki belirteci de kaydet');
    return service.test(signalOf(reply));
  });
}
