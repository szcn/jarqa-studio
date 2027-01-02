import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { API_PREFIX } from '@studio/contracts';
import { isLoopbackHost, isWildcardHost } from '../config.ts';
import type { Config } from '../config.ts';
import type { StudioContext } from '../context.ts';
import { ForbiddenError, IdentityRequiredError, TooManyRequestsError } from '../errors.ts';
import { runAs } from '../identity/actor.ts';
import type { Actor } from '../identity/actor.ts';
import type { IdentityStore } from '../identity/store.ts';
import { ADMIN_KEY_PREFIX, AdminKeys } from '../identity/admin-keys.ts';
import { isDeviceBridgeDoor } from '../routes/device-bridge.ts';
import {
  ADMIN_READ_PREFIX,
  adminKeyRefusal,
  adminReadUrl,
  FIXES_PREFIX,
  routeRefusal,
  SERVICE_ACTOR_ID,
} from '../identity/ownership.ts';
import type { Ownership } from '../identity/ownership.ts';

const SAFE_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Inbound `x-request-id` is trusted only when it is short and log-safe. */
export function requestIdFor(req: IncomingMessage): string {
  const inbound = req.headers['x-request-id'];
  return typeof inbound === 'string' && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isApiPath(url: string): boolean {
  const pathname = url.split('?', 1)[0] ?? '';
  return pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`);
}

/**
 * K-469: is the answer an API route's? Asked of the ROUTE that will answer
 * (its pattern) as well as of the raw address: Fastify decodes the path before it picks a route,
 * so `/%61pi/health` is answered by `/api/health` although its spelling does not say so. The raw
 * address still counts for what matches no route (a 404 under `/api`).
 */
function answersAsApi(request: FastifyRequest): boolean {
  return isApiPath(request.url) || isApiPath(request.routeOptions.url ?? '');
}

/** Liveness and readiness: asked by the cluster itself, by address and without a person. */
function isProbePath(url: string): boolean {
  const pathname = url.split('?', 1)[0] ?? '';
  return pathname === `${API_PREFIX}/health` || pathname === `${API_PREFIX}/ready`;
}

const sameSecret = (given: unknown, expected: string): boolean => {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * The origins a browser shows for this server itself. Other loopback ports are NOT
 * trusted: Studio drives browsers at local apps under test, and those are foreign origins.
 */
export function ownOrigins(config: Config, port: number): string[] {
  if (port === 0) return [];
  const hosts = new Set(['127.0.0.1', 'localhost']);
  if (isLoopbackHost(config.host)) hosts.add(config.host.replace(/^\[|\]$/g, ''));
  return [...hosts].map((h) => new URL(`http://${h.includes(':') ? `[${h}]` : h}:${port}`).origin);
}

/**
 * Host names (lower case, no brackets) a remote-mode request may carry besides loopback (G-05):
 * `allowedHosts` and the bound address unless it is a wildcard.
 */
export function remoteHosts(config: Config): Set<string> {
  const hosts = new Set((config.allowedHosts ?? []).map((h) => h.toLowerCase()));
  if (!isWildcardHost(config.host)) hosts.add(config.host.toLowerCase().replace(/^\[|\]$/g, ''));
  return hosts;
}

function hostnameOf(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

/** CSP hash sources for the inline `<style>` blocks of a document. */
export function inlineStyleHashes(html: string): string[] {
  return [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(
    (match) =>
      `'sha256-${createHash('sha256')
        .update(match[1] ?? '', 'utf8')
        .digest('base64')}'`,
  );
}

/**
 * No inline scripts and no blanket inline styles. Stylesheets come from the server itself;
 * inline `<style>` blocks are allowed only when they are part of the built index.html (by
 * hash, e.g. first-paint styles). Inline style ATTRIBUTES stay allowed because layout
 * libraries set them; they cannot add rules or selectors.
 *
 * `embedOrigins` (K-437): the applications that may show the page in a frame; none by default.
 */
export function contentSecurityPolicy(
  styleHashes: string[] = [],
  embedOrigins: readonly string[] = [],
): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    ["style-src 'self'", ...styleHashes].join(' '),
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    // 'self' also covers the same-origin ws:// event stream (CSP3).
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${embedOrigins.length > 0 ? embedOrigins.join(' ') : "'none'"}`,
  ].join('; ');
}

function builtIndexHtml(webDist: string): string {
  try {
    return readFileSync(path.join(webDist, 'index.html'), 'utf8');
  } catch {
    return ''; // no web build: API only
  }
}

/**
 * Local-first hardening for a server without authentication:
 *  - security headers and request id on every response;
 *  - Host allow-list (DNS-rebinding defence) while bound to loopback;
 *  - exact Origin allow-list on state-changing requests and WebSocket upgrades (CSRF /
 *    CSWSH defence): the server's own origin plus `config.allowedOrigins`. A request without
 *    Origin passes only when it carries no `Sec-Fetch-Site` either, i.e. it does not come
 *    from a browser (curl, tests); browsers always send Origin on these requests.
 * No CORS headers are ever sent.
 *
 * Every `/api` response also carries `x-studio-boot-id` and `x-studio-sequence`: the event
 * sequence at the moment the request ARRIVED. The response body reflects at least every
 * event up to that sequence, so a client that loaded state over REST applies stream events
 * with a higher sequence (same boot id) and can ignore the rest.
 */
/** K-375: the narrow door of an administrator's key. */
export const ADMIN_VAULT_PREFIX = `${API_PREFIX}/admin/vault`;
/** What only a key opens: a vault's, the reading key's, an external system's (K-446). */
const KEY_DOORS = [ADMIN_VAULT_PREFIX, ADMIN_READ_PREFIX, FIXES_PREFIX];
export const adminKeysFile = (dataDir: string): string => path.join(dataDir, 'admin-keys.json');
const WRONG_KEYS_MAX = 5;
const WRONG_KEY_WINDOW_MS = 15 * 60_000;

export function registerSecurity(
  app: FastifyInstance,
  ctx: StudioContext,
  identity?: IdentityStore,
): void {
  const { config } = ctx;
  const pod = config.deployment === 'pod';
  app.decorateRequest('actor', null);
  // Computed once: after rebuilding the web app, restart the server.
  const styleHashes = inlineStyleHashes(builtIndexHtml(config.webDist));
  const csp = contentSecurityPolicy(styleHashes);
  // K-437: the page and its files may be framed by the applications named in the settings; an
  // answer of the API never.
  const embedCsp =
    (config.embedOrigins ?? []).length > 0
      ? contentSecurityPolicy(styleHashes, config.embedOrigins)
      : null;
  const remote = remoteHosts(config);

  // The real port is only known once listening (STUDIO_PORT=0 picks a free one).
  let allowedOrigins = new Set([...ownOrigins(config, config.port), ...config.allowedOrigins]);
  app.addHook('onListen', async () => {
    const address = app.server.address();
    if (typeof address === 'object' && address !== null) {
      allowedOrigins = new Set([...ownOrigins(config, address.port), ...config.allowedOrigins]);
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    const api = answersAsApi(request);
    if (embedCsp !== null && !api) {
      reply.header('content-security-policy', embedCsp);
    } else {
      reply.header('x-frame-options', 'DENY');
      reply.header('content-security-policy', csp);
    }
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('cross-origin-resource-policy', 'same-origin');

    if (api) {
      reply.header('cache-control', 'no-store');
      reply.header('x-studio-boot-id', ctx.bootId);
      reply.header('x-studio-sequence', ctx.bus.lastSequence);
    }

    // DNS rebinding: a foreign name pointed at Studio's address is refused, also in remote mode
    // (G-05), where only the configured names are accepted.
    const host = request.headers.host;
    // K-342: the cluster's probes ask by pod address; they read two status endpoints only.
    const probe = pod && request.method === 'GET' && isProbePath(request.url);
    if (host !== undefined && !probe) {
      const hostname = hostnameOf(host);
      if (
        hostname === null ||
        !(isLoopbackHost(hostname) || (config.allowRemote && remote.has(hostname)))
      )
        throw new ForbiddenError('Host not allowed');
    }

    const isUpgrade = typeof request.headers.upgrade === 'string';
    if (isUpgrade) {
      // An upgrade that is answered over plain HTTP (refused, 404, ...) leaves a socket the
      // HTTP server no longer manages; close it so it cannot linger or stall shutdown.
      const socket = request.raw.socket;
      reply.header('connection', 'close');
      reply.raw.once('finish', () => socket.destroySoon());
    }
    if (isUpgrade || UNSAFE_METHODS.has(request.method)) {
      const origin = request.headers.origin;
      if (origin === undefined) {
        if (request.headers['sec-fetch-site'] !== undefined)
          throw new ForbiddenError('Origin not allowed');
      } else {
        // Behind a TLS-terminating ingress the browser's origin is https on the same host.
        const sameOriginRemote =
          config.allowRemote &&
          host !== undefined &&
          (origin === `http://${host}` || origin === `https://${host}`);
        if (!allowedOrigins.has(origin) && !sameOriginRemote)
          throw new ForbiddenError('Origin not allowed');
      }
    }

    // Clients often send `content-type: application/json` on body-less DELETEs; do not
    // fail those with an "empty JSON body" error.
    const length = request.headers['content-length'];
    if (
      request.method === 'DELETE' &&
      (length === undefined || length === '0') &&
      !request.headers['transfer-encoding']
    ) {
      delete request.raw.headers['content-type'];
    }
  });

  // K-374: the people of `STUDIO_ADMINS`, by the identity they sign in with. Only here, on the
  // web sign-in: a request Studio's MCP server makes for a person is never an administrator's.
  const admins = new Set(config.admins ?? []);
  // K-427: where administrators are named, everybody else only uses an environment's vault.
  const notAdmin = (actor: Actor): Actor =>
    admins.size > 0 ? { ...actor, vaultReadOnly: true } : actor;
  // K-429: with roles on, everybody carries one: the web's administrators `admin`, everybody
  // else (and everybody the MCP server names) `tester`. Off: the actor is as it was.
  const roles = ctx.roles;
  const orAdmin = (actor: Actor): Actor =>
    roles.assign(
      admins.size > 0 && admins.has((identity?.identityOf(actor.id) ?? '').toLowerCase())
        ? { ...actor, admin: true }
        : notAdmin(actor),
    );

  // K-375: an administrator's key opens its own prefixes and is read nowhere else. The door takes the
  // key and nothing in its place: a signed-in browser is not let in (no cookie, no header), so
  // nothing a page does can reach it. Whose key it is must still be an administrator, now.
  const adminKeys = pod ? new AdminKeys({ file: adminKeysFile(config.dataDir) }) : null;
  const wrongKeys = new Map<string, number[]>();
  const adminKeyActor = (request: FastifyRequest): Actor | Error => {
    const header = request.headers.authorization;
    const key =
      typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : null;
    const found = key !== null && adminKeys !== null ? adminKeys.verify(key) : null;
    const person =
      found !== null && admins.has(found.identity)
        ? (identity?.resolve(found.identity) ?? null)
        : null;
    if (found !== null && person !== null) {
      // Never an administrator's sight of other people's work: only the key's own routes.
      const { admin: _admin, restricted: _restricted, ...who } = person;
      return { ...who, adminKey: { id: found.id, scope: found.scope } };
    }
    // Not a defence against guessing (a key is 256 random bits, and the right key is never held
    // back: behind an ingress every caller has the ingress's address). It only stops a stream of
    // wrong keys from being answered one by one.
    if (key !== null && key.startsWith(ADMIN_KEY_PREFIX)) {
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
    }
    return new IdentityRequiredError(
      (request.routeOptions.url ?? '').startsWith(FIXES_PREFIX)
        ? 'Dış sistem anahtarı geçersiz, süresi dolmuş ya da iptal edilmiş.'
        : 'Geçerli bir yönetici anahtarı gerekiyor',
    );
  };

  /** K-398: evidence that may show what could not be masked (the report leaves it out of an export
   * too) is opened on the web only. */
  const sensitiveRefusal = (request: FastifyRequest): Error | null => {
    if (request.routeOptions.url !== `${ADMIN_READ_PREFIX}/evidence/:id/content`) return null;
    const { id } = request.params as { id: string };
    const { sensitive, type } = ctx.execution.evidence.get(id);
    return sensitive || type === 'trace'
      ? new ForbiddenError("Hassas işaretli kanıt yönetici anahtarına kapalı; web'de açılır.")
      : null;
  };
  /** The test run a reading key's request is about, for the key's trail. */
  const runOf = (request: FastifyRequest): { runId: string; name: string } | undefined => {
    const url = request.routeOptions.url ?? '';
    const { id } = request.params as { id?: string };
    if (id === undefined) return undefined;
    const runId = url.startsWith(`${ADMIN_READ_PREFIX}/test-runs/`)
      ? id
      : url.startsWith(`${ADMIN_READ_PREFIX}/evidence/`)
        ? ctx.execution.evidence.get(id).runId
        : undefined;
    return runId === undefined ? undefined : { runId, name: ctx.execution.runs.get(runId).title };
  };

  // K-342 (pod): every API request and event stream is somebody's. The person comes from the
  // sign-in proxy's header; without it (or without the proxy's shared secret, when one is set)
  // nothing but the probes and the static page is served. The rest of the request, and the work
  // it starts, runs on that person's behalf.
  if (pod)
    app.addHook('onRequest', (request, _reply, done) => {
      const isUpgrade = typeof request.headers.upgrade === 'string';
      // Decided on the ROUTE that will answer (its pattern), not on the raw URL: however a path
      // is spelled, a request that reaches an API route needs a person. What matches no route
      // gets the static page or a 404 and carries no data.
      const route = request.routeOptions.url ?? '';
      const api = route === API_PREFIX || route.startsWith(`${API_PREFIX}/`);
      // The skill-mode helper routes are called from inside the pod by a run's own scripts;
      // each proves itself with its run's token instead of a person.
      if (
        !(api || isUpgrade) ||
        isProbePath(route) ||
        route.startsWith(`${API_PREFIX}/skill-mode/`)
      )
        return done();
      // K-379: the device bridge's door: a person's computer, or the proxy of a run. Each of its
      // routes proves itself (personal MCP key, bridge session, run token); nobody is named.
      if (isDeviceBridgeDoor(route)) return done();
      if (KEY_DOORS.some((door) => route === door || route.startsWith(`${door}/`))) {
        const actor = adminKeyActor(request);
        if (actor instanceof Error) return done(actor);
        request.actor = actor;
        return runAs(actor, done);
      }
      // K-371: Studio's own MCP server showing a page behind a link it signed: nobody is named.
      // The shared secret, from the loopback socket only; it reaches only what those pages read
      // (and a question's answer).
      if (
        config.delegateSecret !== undefined &&
        request.headers['x-studio-delegate-service'] !== undefined &&
        !namesDelegate(request)
      ) {
        const actor = fromLoopback(request)
          ? serviceActor(request, config.delegateSecret)
          : new IdentityRequiredError();
        if (actor instanceof Error) return done(actor);
        request.actor = actor;
        return runAs(actor, done);
      }
      // K-371: Studio's own MCP server, a container of this pod, names the person as it does
      // locally (K-358): the shared secret, from the loopback socket only. A request that
      // carries the delegate headers and is not that is refused: it never becomes whoever the
      // sign-in beside the headers says.
      if (config.delegateSecret !== undefined && namesDelegate(request)) {
        const actor = fromLoopback(request)
          ? delegateActor(request, config.delegateSecret, identity, ctx.ownership)
          : new IdentityRequiredError();
        if (actor instanceof Error) return done(actor);
        // K-429: at most a Test mühendisi, with a key that carries the `user` role or without.
        const person = roles.assign(notAdmin(actor));
        request.actor = person;
        return runAs(person, done);
      }
      if (
        config.proxySecret !== undefined &&
        !sameSecret(request.headers['x-studio-proxy-secret'], config.proxySecret)
      )
        return done(new IdentityRequiredError());
      const header = request.headers[config.identityHeader ?? 'x-forwarded-email'];
      const actor = typeof header === 'string' && identity ? identity.signIn(header) : null;
      if (actor === null) return done(new IdentityRequiredError());
      const person = orAdmin(actor);
      request.actor = person;
      runAs(person, done);
    });

  // K-373: routes that narrow a list read it from the server instance. Every route registered
  // from here on is noted, so a test can check that each one says whose work it reaches.
  app.decorate('ownership', ctx.ownership);
  const routes: string[] = [];
  app.decorate('routePatterns', routes);
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) {
      routes.push(`${method} ${route.url}`);
      // K-398 (pod): what a reading key may read answers a second time under the key's own
      // prefix: the same handler, so the same masking, and nothing to keep in step.
      const url = pod ? adminReadUrl(method, route.url) : null;
      if (url !== null) app.route({ method: 'GET', url, handler: route.handler });
    }
  });

  // K-373 (pod): everybody reaches only their own work. Here, after the body is read, because a
  // route may name a conversation in its body. Studio's own MCP server showing what a signed
  // link names is not a person and is already held to its own short list (K-371).
  if (pod)
    app.addHook('preHandler', (request, _reply, done) => {
      const actor = request.actor;
      if (actor === null || actor.id === SERVICE_ACTOR_ID) return done();
      // K-375: a key reaches the routes of its door and nothing else, whatever let it in.
      if (actor.adminKey !== undefined) {
        const { id, scope } = actor.adminKey;
        const refused =
          adminKeyRefusal(ctx.ownership, request, { userId: actor.id, scope }) ??
          sensitiveRefusal(request);
        if (refused === null && scope === 'runs:read') adminKeys?.recordRead(id, runOf(request));
        return done(refused ?? undefined);
      }
      const refusal = routeRefusal(
        ctx.ownership,
        request,
        { id: actor.id, all: actor.admin === true },
        actor.restricted === true,
        // K-429: the role decides what changes; one line per refusal and per shared write.
        {
          role: actor.role,
          audit: (event, route) =>
            roles.record(
              event,
              { userId: actor.id, route, targetId: targetOf(request) },
              request.log,
            ),
        },
      );
      if (refusal !== null) return done(refusal);
      done();
    });

  // K-358 (local): Studio's own MCP server may name the person a request is for. Both headers
  // or neither: a request without them is the machine's own, as before; a wrong secret or an
  // unusable name is refused rather than served as the machine.
  else if (config.delegateSecret !== undefined) {
    const secret = config.delegateSecret;
    app.addHook('onRequest', (request, _reply, done) => {
      if (!namesDelegate(request)) return done();
      const actor = delegateActor(request, secret, identity, ctx.ownership);
      if (actor instanceof Error) return done(actor);
      request.actor = actor;
      runAs(actor, done);
    });
  }
}

/**
 * K-429: the id of what a request is about, for the audit line: the route's own id (a skill's or
 * an agent's name is its id). Never a second parameter: the name of a vault entry stays out.
 */
function targetOf(request: FastifyRequest): string | null {
  const params = (request.params ?? {}) as Record<string, unknown>;
  for (const name of ['id', 'name', 'computerId', 'kind', 'scope']) {
    const value = params[name];
    if (typeof value === 'string' && value !== '') return value.slice(0, 200);
  }
  return null;
}

/** K-358: does the request carry (either of) the headers with which the MCP server names a person? */
const namesDelegate = (request: FastifyRequest): boolean =>
  request.headers['x-studio-delegate-secret'] !== undefined ||
  request.headers['x-studio-delegate-user'] !== undefined;

/**
 * K-371: is the request's SOCKET the loopback? In a pod only a process of the same pod (the MCP
 * server's container) connects from there; what comes through the ingress has the ingress's
 * address. Forwarding headers are not read: they are the client's word.
 */
function fromLoopback(request: FastifyRequest): boolean {
  const address = request.raw.socket.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * K-371: what Studio's MCP server may reach in a pod when it names nobody: the reads behind its
 * report and watch pages (it checked the signed link before asking) and the answer to a question
 * asked on those pages. By route pattern. It cannot start, list, change or configure anything.
 */
const SERVICE_ROUTES = new Set([
  'GET /api/health',
  'GET /api/test-runs',
  'GET /api/test-runs/:id',
  'GET /api/test-runs/:id/steps',
  'GET /api/test-runs/:id/assertions',
  'GET /api/test-runs/:id/evidence',
  'GET /api/test-runs/:id/summary',
  // K-387: what `get_report` quotes, and the file behind its download link.
  'GET /api/test-runs/:id/report.json',
  'GET /api/test-runs/:id/report.html',
  'GET /api/test-runs/:id/frame',
  'GET /api/evidence/:id/content',
  'GET /api/conversations/:id',
  'GET /api/conversations/:id/workspace',
  'GET /api/questions/:id',
  'POST /api/questions/:id/answer',
  // K-436: whose key an external system holds, and whether the person it names exists.
  'GET /api/external/person',
]);

/** The stand-in for the MCP server itself. `restricted`: an answer it carries is not kept (K-369). */
const SERVICE_ACTOR: Actor = { id: SERVICE_ACTOR_ID, name: 'MCP', restricted: true };

function serviceActor(request: FastifyRequest, secret: string): Actor | Error {
  if (!sameSecret(request.headers['x-studio-delegate-service'], secret))
    return new IdentityRequiredError();
  const pattern = request.routeOptions.url;
  if (pattern === undefined || !SERVICE_ROUTES.has(`${request.method} ${pattern}`))
    return new ForbiddenError('Bu işlem MCP sunucusunun kişisiz isteğine kapalı.');
  return SERVICE_ACTOR;
}

/**
 * K-358: the person a delegate request is for, or the refusal. Both headers, the shared secret
 * and a usable name; an ordinary user (K-360) only on the routes open to one.
 */
function delegateActor(
  request: FastifyRequest,
  secret: string,
  identity: IdentityStore | undefined,
  ownership: Ownership,
): Actor | Error {
  const named = request.headers['x-studio-delegate-user'];
  if (!sameSecret(request.headers['x-studio-delegate-secret'], secret))
    return new IdentityRequiredError();
  const known = typeof named === 'string' && identity ? identity.resolve(named) : null;
  if (known === null || !identity) return new IdentityRequiredError();
  // K-360: an ordinary user (registered with an invite code). Anything but `user` is the
  // full access a personal key always had.
  const role = request.headers['x-studio-delegate-role'];
  const actor: Actor = role === 'user' ? { ...known, restricted: true } : known;
  if (actor.restricted === true) {
    const refusal = routeRefusal(ownership, request, { id: actor.id, all: false }, true);
    if (refusal !== null) return refusal;
  }
  return actor;
}
