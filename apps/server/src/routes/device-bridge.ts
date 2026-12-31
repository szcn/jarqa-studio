import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DeviceBridgeViewQuery,
  API_PREFIX,
  DeviceBridgeSessionRequest,
  DeviceBridgeState,
  deviceBridgeText,
} from '@studio/contracts';
import type { DeviceBridgeSessionResponse, DeviceBridgeView } from '@studio/contracts';
import type { DeviceBridge } from '../device-bridge/index.ts';
import type { BridgeSession, Lane } from '../device-bridge/hub.ts';
import {
  AppError,
  IdentityRequiredError,
  NotFoundError,
  parseOrThrow,
  TooManyRequestsError,
} from '../errors.ts';
import type { IdentityStore } from '../identity/store.ts';

export const DEVICE_BRIDGE_PREFIX = API_PREFIX + '/device-bridge';
/** The routes a signed-in person uses (the web); everything else under the prefix is the door. */
const WEB_ROUTES = new Set([DEVICE_BRIDGE_PREFIX, DEVICE_BRIDGE_PREFIX + '/computers/:computerId']);

/**
 * K-379: is this route (its pattern) part of the door a person's COMPUTER uses? Those are
 * outside the sign-in: each proves itself with a personal MCP key, a bridge session or a run's
 * own token. Like K-375's door, nothing else of Studio is reachable that way.
 */
export const isDeviceBridgeDoor = (route: string): boolean =>
  route.startsWith(DEVICE_BRIDGE_PREFIX + '/') && !WEB_ROUTES.has(route);

const WRONG_KEYS_MAX = 5;
const WRONG_KEY_WINDOW_MS = 15 * 60_000;
const RESULT_BYTES_MAX = 8 * 1024 * 1024;
const STATE_BYTES_MAX = 64 * 1024;
const EXEC_BYTES_MAX = 512 * 1024;
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NextQuery = z.object({ lane: z.enum(['action', 'frame']).default('action') });
const ExecBody = z.object({ args: z.array(z.string().max(8192)).min(1).max(40) });
const ComputerParams = z.object({ computerId: z.string().regex(/^[a-f0-9-]{8,64}$/) });

const bearer = (request: FastifyRequest): string | null => {
  const header = request.headers.authorization;
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : null;
};
const loopback = (request: FastifyRequest): boolean => {
  const address = request.raw.socket.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
};

/**
 * The checked session behind a request's bearer token, the way every bridge-session route asks
 * for it: 404 where the installation has no bridge, 401 without a live session's token.
 */
export function bridgeSessionOf(
  bridge: DeviceBridge | null,
  request: FastifyRequest,
): BridgeSession {
  if (bridge === null) throw new NotFoundError('Cihaz köprüsü bu kurulumda yok');
  const session = bridge.hub.bySession(bearer(request));
  if (session === null) throw new IdentityRequiredError('Köprü oturumu bitti');
  return session;
}

export function registerDeviceBridgeRoutes(
  app: FastifyInstance,
  options: {
    bridge: DeviceBridge | null;
    identity: IdentityStore;
    /** Studio's address as people reach it; null = the install script cannot be served. */
    publicUrl: string | null;
    /**
     * K-417 (`STUDIO_MCP_PREAPPROVE`): the served setup also adds Claude Code's permission rule
     * for Studio's MCP server. Absent or false: the setup leaves Claude Code's settings alone.
     */
    preapprove?: boolean;
  },
): void {
  const { bridge, identity, publicUrl } = options;
  const preapprove = options.preapprove === true ? '1' : '0';

  // Nothing of the bridge is kept by a cache on the way.
  app.addHook('onSend', (request, reply, payload, done) => {
    if (request.url.startsWith(DEVICE_BRIDGE_PREFIX)) reply.header('cache-control', 'no-store');
    done(null, payload);
  });

  // The person's own bridge, for the web and for Studio's MCP server. Always there, so the
  // screens can ask; `available: false` where the installation has no bridge.
  app.get(DEVICE_BRIDGE_PREFIX, async (request): Promise<DeviceBridgeView> => {
    // K-391 (bekleyen test): the platform a waiting test asked for; absent: any.
    const { platform, computerId } = parseOrThrow(DeviceBridgeViewQuery, request.query, 'query');
    const actor = request.actor;
    if (bridge === null || actor === null)
      return {
        available: false,
        code: 'not_connected',
        message: deviceBridgeText('not_connected'),
        computers: [],
        installMac: null,
        installWindows: null,
      };
    return {
      ...bridge.view(actor.id, platform ?? 'any', computerId),
      installMac: publicUrl === null ? null : publicUrl + DEVICE_BRIDGE_PREFIX + '/install/mac',
      installWindows:
        publicUrl === null ? null : publicUrl + DEVICE_BRIDGE_PREFIX + '/install/windows',
    };
  });
  // The routes exist on every installation (one table of routes); without a bridge they are 404.
  const live = (): DeviceBridge => {
    if (bridge === null) throw new NotFoundError('Cihaz köprüsü bu kurulumda yok');
    return bridge;
  };

  // "Bağlantıyı kes": the person stops the bridge of one of their own computers.
  app.delete(DEVICE_BRIDGE_PREFIX + '/computers/:computerId', async (request, reply) => {
    const actor = request.actor;
    const { computerId } = parseOrThrow(ComputerParams, request.params, 'params');
    if (actor === null || !live().hub.disconnect(actor.id, computerId))
      throw new NotFoundError('Bu bilgisayar bağlı değil');
    return reply.code(204).send();
  });

  /* ------------------------------ the door ------------------------------ */

  // The body of a result is the remote program's output as it is; a state is small JSON.
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: RESULT_BYTES_MAX },
    (_request, body, done) => done(null, body),
  );

  const wrongKeys = new Map<string, number[]>();
  /** Not a defence against guessing (a key is 256 random bits); it stops a stream of them. */
  const wrongKey = (request: FastifyRequest): Error => {
    const address = request.raw.socket.remoteAddress ?? '';
    const now = Date.now();
    const recent = (wrongKeys.get(address) ?? []).filter((at) => now - at < WRONG_KEY_WINDOW_MS);
    if (recent.length >= WRONG_KEYS_MAX) {
      wrongKeys.set(address, recent);
      return new TooManyRequestsError(
        'Çok fazla yanlış anahtar denendi; 15 dakika sonra yeniden dene',
      );
    }
    wrongKeys.set(address, [...recent, now]);
    if (wrongKeys.size > 1000) wrongKeys.delete(wrongKeys.keys().next().value as string);
    return new IdentityRequiredError('Geçerli bir kişisel MCP anahtarı gerekiyor');
  };

  const sessionOf = (request: FastifyRequest): BridgeSession => bridgeSessionOf(bridge, request);

  app.post(
    DEVICE_BRIDGE_PREFIX + '/sessions',
    { bodyLimit: 8192 },
    async (request, reply): Promise<DeviceBridgeSessionResponse> => {
      const key = bearer(request);
      const found = key !== null ? live().keys.verify(key) : null;
      const person = found !== null ? identity.resolve(found.identity) : null;
      if (found === null || person === null) throw wrongKey(request);
      const body = parseOrThrow(DeviceBridgeSessionRequest, request.body, 'body');
      const opened = live().hub.open({ userId: person.id, name: person.name }, found.sha256, body);
      if (!opened.ok) {
        if (opened.reason === 'too_many')
          throw new AppError(
            'conflict',
            409,
            'En çok 5 bilgisayar bağlanabilir. Ayarlar > Bilgisayarımdaki cihaz bölümünden birinin bağlantısını kes.',
            [{ path: 'deviceBridge', message: 'too_many' }],
          );
        throw new AppError('conflict', 426, deviceBridgeText('bridge_outdated'), [
          { path: 'deviceBridge', message: 'bridge_outdated' },
        ]);
      }
      reply.code(201);
      return { session: opened.session, user: opened.user, pollSeconds: opened.pollSeconds };
    },
  );

  app.get(DEVICE_BRIDGE_PREFIX + '/next', async (request, reply) => {
    const session = sessionOf(request);
    const { lane } = parseOrThrow(NextQuery, request.query, 'query');
    const abort = new AbortController();
    request.raw.once('close', () => abort.abort());
    const line = await live().hub.next(session, lane as Lane, abort.signal);
    if (line === null) return reply.code(204).send();
    return reply.code(200).type('text/plain; charset=utf-8').send(line);
  });

  app.post(
    DEVICE_BRIDGE_PREFIX + '/results/:id',
    { bodyLimit: RESULT_BYTES_MAX },
    async (request, reply) => {
      const session = sessionOf(request);
      const id = (request.params as { id?: string }).id ?? '';
      const exit = Number(request.headers['x-exit'] ?? Number.NaN);
      if (!JOB_ID.test(id) || !Number.isInteger(exit) || exit < 0 || exit > 255)
        throw new NotFoundError('Bu iş yok');
      const header = request.headers['x-stderr'];
      const stderr =
        typeof header === 'string' && /^[A-Za-z0-9+/=]{0,1024}$/.test(header)
          ? Buffer.from(header, 'base64').toString('utf8')
          : '';
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      if (!live().hub.result(session, id, { exit, stderr, body }))
        throw new NotFoundError('Bu işin süresi geçti');
      return reply.code(204).send();
    },
  );

  app.put(
    DEVICE_BRIDGE_PREFIX + '/state',
    { bodyLimit: STATE_BYTES_MAX },
    async (request, reply) => {
      const session = sessionOf(request);
      live().hub.setState(session, parseOrThrow(DeviceBridgeState, request.body, 'body'));
      return reply.code(204).send();
    },
  );

  app.delete(DEVICE_BRIDGE_PREFIX + '/sessions/current', async (request, reply) => {
    live().hub.leave(sessionOf(request));
    return reply.code(204).send();
  });

  // The proxy in the image (in place of `mobilecli`), with the run's own token. Only from this
  // machine: a request that came through a proxy is not the image's.
  app.post(
    DEVICE_BRIDGE_PREFIX + '/exec',
    { bodyLimit: EXEC_BYTES_MAX },
    async (request, reply) => {
      if (!loopback(request) || request.headers['x-forwarded-for'] !== undefined)
        throw new IdentityRequiredError("Bu yol yalnız Studio'nun kendi makinesinden açılır");
      const { args } = parseOrThrow(ExecBody, request.body, 'body');
      const result = await live().exec(bearer(request), args);
      if (result === null) throw new IdentityRequiredError('Bu koşunun cihaz köprüsü yok');
      return reply
        .code(200)
        .header('x-exit', String(result.exit))
        .header('x-stderr', Buffer.from(result.stderr.slice(0, 600), 'utf8').toString('base64'))
        .type('application/octet-stream')
        .send(result.body);
    },
  );

  // The script the person's one-line command fetches. No secret in it; the address is the
  // configured one, never the request's own host name.
  const script = (name: string) => async (_request: FastifyRequest, reply: FastifyReply) => {
    if (publicUrl === null) throw new NotFoundError('Bu kurulumun dış adresi ayarlı değil');
    const read = (file: string): string =>
      readFileSync(new URL('../device-bridge/install/' + file, import.meta.url), 'utf8');
    let text: string;
    try {
      // A line `@@file@@` stands for that file: the setup writes the two programs it carries.
      text = read(name).replace(/^@@([a-z-]+\.(?:zsh|ps1))@@$/gm, (_line, file: string) =>
        read(file).trimEnd(),
      );
    } catch {
      throw new NotFoundError('Kurulum betiği bu sürümde yok');
    }
    return reply
      .code(200)
      .type('text/plain; charset=utf-8')
      .send(
        text.split('__STUDIO_URL__').join(publicUrl).split('__MCP_PREAPPROVE__').join(preapprove),
      );
  };
  app.get(DEVICE_BRIDGE_PREFIX + '/install/mac', script('kur-mac.zsh'));
  // Düzeltme 7: the same for Windows (`irm <address> | iex`). The charset in the content type is
  // what makes Windows PowerShell 5.1 read the Turkish letters right.
  app.get(DEVICE_BRIDGE_PREFIX + '/install/windows', script('kur-windows.ps1'));
}
