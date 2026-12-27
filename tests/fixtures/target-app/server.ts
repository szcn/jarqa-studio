/**
 * Pazar: Studio ajanlarının gerçek tarayıcı ve gerçek HTTP ile sınadığı küçük ilan sitesi.
 * Studio'dan bağımsızdır; yalnız Node çekirdek modüllerini kullanır, durum bellek içindedir.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openApiDocument } from './openapi.ts';
import {
  favoritesPage,
  listingsPage,
  loginPage,
  notFoundPage,
  profilePage,
  registerPage,
} from './pages.ts';
import {
  CATEGORIES,
  LISTINGS,
  createStore,
  findListing,
  type Listing,
  type Store,
  type User,
} from './store.ts';
import {
  hasErrors,
  normalizeEmail,
  validateLogin,
  validateProfile,
  validateRegister,
  type FieldErrors,
} from './validation.ts';

export interface TargetAppOptions {
  port: number;
  host?: string;
  /** `/__control` uçlarını açar. */
  faults?: boolean;
}

export interface TargetApp {
  url: string;
  port: number;
  close(): Promise<void>;
  /** Tohum durumuna döner ve etkin arızaları kaldırır. */
  reset(): void;
}

type FaultKind = 'api_timeout' | 'api_500' | 'slow';

interface Fault {
  kind: FaultKind;
  path: string;
  ms: number;
}

interface Session {
  token: string;
  user: User;
}

interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: string[];
  session: Session | null;
}

interface Route {
  method: string;
  pattern: RegExp;
  handler: (context: Context) => Promise<void> | void;
}

const COOKIE = 'pazar_session';
const PAGE_SIZE = 10;
const FAVORITE_LIMIT = 5;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 60_000;
const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
const BODY_LIMIT = 64 * 1024;
const STORED_BIO_LENGTH = 100;
const FAULT_KINDS: readonly string[] = ['api_timeout', 'api_500', 'slow'];

class HttpError extends Error {
  status: number;
  code: string;
  fields: FieldErrors | undefined;
  headers: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    fields?: FieldErrors,
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.headers = headers;
  }
}

const ASSETS: Record<string, { type: string; body: Buffer }> = {
  '/assets/app.js': {
    type: 'text/javascript; charset=utf-8',
    body: readFileSync(new URL('./public/app.js', import.meta.url)),
  },
  '/assets/app.css': {
    type: 'text/css; charset=utf-8',
    body: readFileSync(new URL('./public/app.css', import.meta.url)),
  },
};

const BASE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function send(
  res: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': type, ...headers });
  res.end(body);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(body), headers);
}

function sendEmpty(res: ServerResponse, headers: Record<string, string> = {}): void {
  res.writeHead(204, { ...BASE_HEADERS, ...headers });
  res.end();
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  send(res, status, 'text/html; charset=utf-8', html, {
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
  });
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string> = {}) {
  res.writeHead(303, { ...BASE_HEADERS, Location: location, ...headers });
  res.end();
}

function sendError(res: ServerResponse, error: HttpError): void {
  const payload: { code: string; message: string; fields?: FieldErrors } = {
    code: error.code,
    message: error.message,
  };
  if (error.fields) payload.fields = error.fields;
  sendJson(res, error.status, { error: payload }, error.headers);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > BODY_LIMIT) throw new HttpError(413, 'payload_too_large', 'İstek gövdesi çok büyük');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'İstek gövdesi geçerli bir JSON değil');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_json', 'İstek gövdesi bir JSON nesnesi olmalıdır');
  }
  return parsed as Record<string, unknown>;
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return cookies;
}

function sessionCookie(token: string, remember: boolean): string {
  const maxAge = remember ? `; Max-Age=${REMEMBER_SECONDS}` : '';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${maxAge}`;
}

const CLEAR_COOKIE = `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

function safeNext(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return '/listings';
  }
  return value;
}

/** Türkçe harfleri gözeten büyük/küçük harf duyarsız karşılaştırma anahtarı. */
function fold(value: string): string {
  return value.toLocaleLowerCase('tr').replaceAll('ı', 'i').replaceAll('i̇', 'i');
}

function publicUser(user: User): { id: number; email: string; name: string } {
  return { id: user.id, email: user.email, name: user.name };
}

function profileOf(user: User): Record<string, string> {
  return { email: user.email, displayName: user.name, phone: user.phone, bio: user.bio };
}

function parseListingId(raw: string | undefined): number {
  if (raw === undefined || !/^[1-9]\d{0,8}$/.test(raw)) {
    throw new HttpError(400, 'invalid_id', 'İlan kimliği pozitif bir tam sayı olmalıdır');
  }
  return Number(raw);
}

function queryNumber(url: URL, name: string, fields: FieldErrors): number | undefined {
  const raw = (url.searchParams.get(name) ?? '').trim();
  if (raw === '') return undefined;
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    fields[name] = 'Fiyat sıfır ya da daha büyük bir sayı olmalıdır';
    return undefined;
  }
  return Number(raw);
}

export async function startTargetApp(options: TargetAppOptions): Promise<TargetApp> {
  const host = options.host ?? '127.0.0.1';
  const controlEnabled = options.faults === true || process.env.TARGET_APP_CONTROL === '1';
  let store: Store = createStore();
  let faults: Fault[] = [];
  const hanging = new Set<ServerResponse>();
  let baseUrl = '';

  function clearFaults(): void {
    faults = [];
    for (const res of hanging) res.destroy();
    hanging.clear();
  }

  function reset(): void {
    store = createStore();
    clearFaults();
  }

  function sessionOf(req: IncomingMessage): Session | null {
    const authorization = req.headers.authorization;
    let token: string | undefined;
    if (authorization && /^Bearer\s+/i.test(authorization)) {
      token = authorization.replace(/^Bearer\s+/i, '').trim();
    } else {
      token = parseCookies(req.headers.cookie).get(COOKIE);
    }
    if (!token) return null;
    const email = store.sessions.get(token);
    const user = email === undefined ? undefined : store.users.get(email);
    return user ? { token, user } : null;
  }

  function requireSession(context: Context): Session {
    if (!context.session) {
      throw new HttpError(401, 'unauthorized', 'Bu işlem için giriş yapmalısınız');
    }
    return context.session;
  }

  function favoritesOf(user: User): number[] {
    let list = store.favorites.get(user.email);
    if (!list) {
      list = [];
      store.favorites.set(user.email, list);
    }
    return list;
  }

  async function login({ req, res }: Context): Promise<void> {
    const body = await readJson(req);
    const fields = validateLogin(body);
    if (hasErrors(fields)) {
      throw new HttpError(422, 'validation_failed', 'Girilen bilgileri denetleyin', fields);
    }
    const email = normalizeEmail(body.email);
    const password = body.password as string;
    const now = Date.now();
    const failure = store.loginFailures.get(email);
    if (failure && failure.lockedUntil > now) {
      const seconds = Math.ceil((failure.lockedUntil - now) / 1000);
      throw new HttpError(
        429,
        'too_many_attempts',
        'Çok fazla hatalı deneme. Hesap geçici olarak kilitlendi; 1 dakika sonra tekrar deneyin.',
        undefined,
        { 'Retry-After': String(seconds) },
      );
    }
    if (failure && failure.lockedUntil !== 0) store.loginFailures.delete(email);

    const user = store.users.get(email);
    const matches =
      user !== undefined && (password === user.password || password.trimEnd() === user.password);
    if (!user || !matches) {
      const entry = store.loginFailures.get(email) ?? { count: 0, lockedUntil: 0 };
      entry.count += 1;
      if (entry.count >= LOGIN_MAX_FAILURES) entry.lockedUntil = now + LOGIN_LOCK_MS;
      store.loginFailures.set(email, entry);
      throw new HttpError(401, 'invalid_credentials', 'E-posta ya da parola hatalı');
    }
    store.loginFailures.delete(email);
    if (user.locked) throw new HttpError(403, 'account_locked', 'Hesap kilitli');

    const token = randomBytes(24).toString('hex');
    store.sessions.set(token, user.email);
    sendJson(
      res,
      200,
      { token, user: publicUser(user) },
      { 'Set-Cookie': sessionCookie(token, body.remember === true) },
    );
  }

  function logout({ res, session }: Context): void {
    if (session) store.sessions.delete(session.token);
    sendEmpty(res, { 'Set-Cookie': CLEAR_COOKIE });
  }

  async function register({ req, res }: Context): Promise<void> {
    const body = await readJson(req);
    const fields = validateRegister(body);
    if (hasErrors(fields)) {
      throw new HttpError(422, 'validation_failed', 'Girilen bilgileri denetleyin', fields);
    }
    const email = normalizeEmail(body.email);
    if (store.users.has(email)) {
      throw new HttpError(409, 'email_taken', 'Bu e-posta ile kayıtlı bir hesap var', {
        email: 'Bu e-posta ile kayıtlı bir hesap var',
      });
    }
    const user: User = {
      id: store.nextUserId,
      email,
      password: body.password as string,
      name: (body.name as string).trim(),
      phone: typeof body.phone === 'string' ? body.phone.trim() : '',
      bio: '',
      age: body.age as number,
      locked: false,
    };
    store.nextUserId += 1;
    store.users.set(email, user);
    sendJson(res, 201, publicUser(user));
  }

  function searchListings({ res, url }: Context): void {
    const fields: FieldErrors = {};
    const q = (url.searchParams.get('q') ?? '').trim();
    if (q.length > 100) fields.q = 'Arama metni en fazla 100 karakter olabilir';
    const min = queryNumber(url, 'min', fields);
    const max = queryNumber(url, 'max', fields);
    const category = (url.searchParams.get('category') ?? '').trim();
    if (category !== '' && !CATEGORIES.some((item) => item.id === category)) {
      fields.category = 'Bilinmeyen kategori';
    }
    const rawPage = (url.searchParams.get('page') ?? '').trim();
    if (rawPage !== '' && !/^[1-9]\d{0,8}$/.test(rawPage)) {
      fields.page = 'Sayfa 1 ya da daha büyük bir tam sayı olmalıdır';
    }
    if (hasErrors(fields)) {
      throw new HttpError(400, 'invalid_query', 'Arama ölçütleri geçersiz', fields);
    }
    const page = rawPage === '' ? 1 : Number(rawPage);
    const usePrice = min === undefined || max === undefined || min <= max;
    const needle = fold(q);
    const matched = LISTINGS.filter((listing) => {
      if (category !== '' && listing.category !== category) return false;
      if (usePrice && min !== undefined && listing.price < min) return false;
      if (usePrice && max !== undefined && listing.price > max) return false;
      if (needle === '') return true;
      return fold(listing.title).includes(needle) || fold(listing.description).includes(needle);
    });
    const start = (page - 1) * PAGE_SIZE;
    sendJson(res, 200, {
      items: matched.slice(start, start + PAGE_SIZE),
      page,
      pageSize: PAGE_SIZE,
      total: matched.length,
      totalPages: Math.ceil(matched.length / PAGE_SIZE),
    });
  }

  function getListing({ res, params }: Context): void {
    const listing = findListing(parseListingId(params[0]));
    if (!listing) throw new HttpError(404, 'not_found', 'İlan bulunamadı');
    const body =
      listing.category === 'vasita' ? { ...listing, price: String(listing.price) } : listing;
    sendJson(res, 200, body);
  }

  function listFavorites(context: Context): void {
    const { user } = requireSession(context);
    const items = favoritesOf(user)
      .map((id) => findListing(id))
      .filter((listing): listing is Listing => listing !== undefined);
    sendJson(context.res, 200, { items, limit: FAVORITE_LIMIT });
  }

  function addFavorite(context: Context): void {
    const { user } = requireSession(context);
    const id = parseListingId(context.params[0]);
    if (findListing(id)) {
      const list = favoritesOf(user);
      if (!list.includes(id)) {
        if (list.length >= FAVORITE_LIMIT) {
          throw new HttpError(
            409,
            'favorites_limit',
            `En fazla ${FAVORITE_LIMIT} favori ekleyebilirsiniz`,
          );
        }
        list.push(id);
      }
    }
    sendJson(context.res, 200, { listingId: id, favorite: true });
  }

  function removeFavorite(context: Context): void {
    const { user } = requireSession(context);
    const id = parseListingId(context.params[0]);
    if (!findListing(id)) throw new HttpError(404, 'not_found', 'İlan bulunamadı');
    if (id !== 7) {
      const list = favoritesOf(user);
      const index = list.indexOf(id);
      if (index !== -1) list.splice(index, 1);
    }
    sendEmpty(context.res);
  }

  async function updateProfile(context: Context): Promise<void> {
    const { user } = requireSession(context);
    const body = await readJson(context.req);
    const fields = validateProfile(body);
    if (hasErrors(fields)) {
      throw new HttpError(422, 'validation_failed', 'Girilen bilgileri denetleyin', fields);
    }
    user.name = (body.displayName as string).trim();
    if (typeof body.phone === 'string') user.phone = body.phone.trim();
    const saved = profileOf(user);
    if (typeof body.bio === 'string') {
      saved.bio = body.bio;
      user.bio = body.bio.slice(0, STORED_BIO_LENGTH);
    }
    sendJson(context.res, 200, saved);
  }

  const routes: Route[] = [
    {
      method: 'GET',
      pattern: /^\/api\/health$/,
      handler: ({ res }) => sendJson(res, 200, { status: 'ok' }),
    },
    {
      method: 'GET',
      pattern: /^\/api\/openapi\.json$/,
      handler: ({ res }) => sendJson(res, 200, openApiDocument(baseUrl)),
    },
    { method: 'POST', pattern: /^\/api\/login$/, handler: login },
    { method: 'POST', pattern: /^\/api\/logout$/, handler: logout },
    {
      method: 'GET',
      pattern: /^\/api\/me$/,
      handler: (context) => sendJson(context.res, 200, publicUser(requireSession(context).user)),
    },
    { method: 'POST', pattern: /^\/api\/register$/, handler: register },
    { method: 'GET', pattern: /^\/api\/listings$/, handler: searchListings },
    { method: 'GET', pattern: /^\/api\/listings\/([^/]+)$/, handler: getListing },
    { method: 'GET', pattern: /^\/api\/favorites$/, handler: listFavorites },
    { method: 'PUT', pattern: /^\/api\/favorites\/([^/]+)$/, handler: addFavorite },
    { method: 'DELETE', pattern: /^\/api\/favorites\/([^/]+)$/, handler: removeFavorite },
    {
      method: 'GET',
      pattern: /^\/api\/profile$/,
      handler: (context) => sendJson(context.res, 200, profileOf(requireSession(context).user)),
    },
    { method: 'PUT', pattern: /^\/api\/profile$/, handler: updateProfile },
  ];

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const matching = routes.filter((route) => route.pattern.test(url.pathname));
      if (matching.length === 0) throw new HttpError(404, 'not_found', 'Böyle bir uç yok');
      const route = matching.find((candidate) => candidate.method === req.method);
      if (!route) {
        const allow = matching.map((candidate) => candidate.method).join(', ');
        throw new HttpError(
          405,
          'method_not_allowed',
          'Bu uç bu yöntemi desteklemiyor',
          undefined,
          {
            Allow: allow,
          },
        );
      }
      const params = (route.pattern.exec(url.pathname) ?? []).slice(1);
      await route.handler({ req, res, url, params, session: sessionOf(req) });
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) sendError(res, error);
      else sendError(res, new HttpError(500, 'internal_error', 'Beklenmeyen bir hata oluştu'));
    }
  }

  function handlePage(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const path = url.pathname;
    const session = sessionOf(req);
    const user = session ? session.user : null;

    if (path === '/logout') {
      if (req.method !== 'POST') {
        send(res, 405, 'text/plain; charset=utf-8', 'Yöntem desteklenmiyor', { Allow: 'POST' });
        return;
      }
      req.resume();
      if (session) store.sessions.delete(session.token);
      redirect(res, '/login', { 'Set-Cookie': CLEAR_COOKIE });
      return;
    }
    if (req.method !== 'GET') {
      send(res, 405, 'text/plain; charset=utf-8', 'Yöntem desteklenmiyor', { Allow: 'GET' });
      return;
    }
    const asset = ASSETS[path];
    if (asset) {
      send(res, 200, asset.type, asset.body);
      return;
    }
    const loginFor = (): void => redirect(res, `/login?next=${encodeURIComponent(path)}`);
    switch (path) {
      case '/':
        redirect(res, '/listings');
        return;
      case '/login':
        if (user) redirect(res, '/listings');
        else {
          const registered = url.searchParams.get('registered') === '1';
          sendHtml(res, 200, loginPage(safeNext(url.searchParams.get('next')), registered));
        }
        return;
      case '/register':
        if (user) redirect(res, '/listings');
        else sendHtml(res, 200, registerPage());
        return;
      case '/listings':
        sendHtml(res, 200, listingsPage(user));
        return;
      case '/favorites':
        if (user) sendHtml(res, 200, favoritesPage(user));
        else loginFor();
        return;
      case '/profile':
        if (user) sendHtml(res, 200, profilePage(user));
        else loginFor();
        return;
      default:
        sendHtml(res, 404, notFoundPage(user));
    }
  }

  async function handleControl(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!controlEnabled) {
      send(res, 404, 'text/plain; charset=utf-8', 'Bulunamadı');
      return;
    }
    try {
      if (req.method !== 'POST') {
        throw new HttpError(405, 'method_not_allowed', 'Denetim uçları yalnız POST kabul eder');
      }
      if (url.pathname === '/__control/reset') {
        req.resume();
        reset();
        sendJson(res, 200, { ok: true });
      } else if (url.pathname === '/__control/clear') {
        req.resume();
        clearFaults();
        sendJson(res, 200, { ok: true, faults });
      } else if (url.pathname === '/__control/fault') {
        const body = await readJson(req);
        const kind = body.kind;
        if (typeof kind !== 'string' || !FAULT_KINDS.includes(kind)) {
          throw new HttpError(
            400,
            'invalid_fault',
            `kind şunlardan biri olmalıdır: ${FAULT_KINDS}`,
          );
        }
        const path = body.path === undefined ? '/api/' : body.path;
        if (typeof path !== 'string' || !path.startsWith('/')) {
          throw new HttpError(400, 'invalid_fault', 'path "/" ile başlayan bir metin olmalıdır');
        }
        const ms = body.ms === undefined ? 2000 : body.ms;
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > 600_000) {
          throw new HttpError(400, 'invalid_fault', 'ms 0–600000 arasında bir sayı olmalıdır');
        }
        faults.push({ kind: kind as FaultKind, path, ms });
        sendJson(res, 200, { ok: true, faults });
      } else {
        throw new HttpError(404, 'not_found', 'Böyle bir denetim ucu yok');
      }
    } catch (error) {
      if (error instanceof HttpError) sendError(res, error);
      else sendError(res, new HttpError(500, 'internal_error', 'Beklenmeyen bir hata oluştu'));
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://target-app.invalid');
    } catch {
      send(res, 400, 'text/plain; charset=utf-8', 'Geçersiz istek');
      return;
    }
    if (url.pathname.startsWith('/__control/')) {
      await handleControl(req, res, url);
      return;
    }
    const isApi = url.pathname.startsWith('/api/');
    const fault = faults.find((candidate) => url.pathname.startsWith(candidate.path));
    if (fault) {
      if (fault.kind === 'api_timeout') {
        hanging.add(res);
        res.on('close', () => hanging.delete(res));
        return;
      }
      if (fault.kind === 'api_500') {
        req.resume();
        if (isApi) sendError(res, new HttpError(500, 'internal_error', 'Sunucu hatası'));
        else send(res, 500, 'text/plain; charset=utf-8', 'Sunucu hatası');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, fault.ms));
      if (res.destroyed) return;
    }
    if (isApi) await handleApi(req, res, url);
    else handlePage(req, res, url);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', 'Sunucu hatası');
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://${host}:${port}`;

  return {
    url: baseUrl,
    port,
    reset,
    close: () =>
      new Promise<void>((resolve, reject) => {
        clearFaults();
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

if (import.meta.main) {
  const port = Number(process.env.TARGET_APP_PORT ?? '8890');
  const app = await startTargetApp({ port });
  console.log(`Pazar hedef uygulaması: ${app.url}`);
  const stop = (): void => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
