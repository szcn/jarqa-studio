/** HTTP motoru testleri için: 127.0.0.1 üzerinde geçici portlu hedef sunucu ve yardımcılar. */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { CallOptions, HttpSession, OriginPolicy } from '../src/execution/ports.ts';
import { createHttpEngine } from '../src/execution/http/index.ts';
import type { HttpEngineOptions } from '../src/execution/http/index.ts';

export interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface TargetServer {
  origin: string;
  /** Sunucuya ulaşan istekler (sırayla). */
  seen: SeenRequest[];
  close(): Promise<void>;
}

export const OPENAPI_DOCUMENT = {
  openapi: '3.0.3',
  info: { title: 'Pazar API', version: '1.2.0' },
  servers: [{ url: '/api' }],
  security: [{ bearer: [] }],
  paths: {
    '/users': {
      get: {
        operationId: 'listUsers',
        summary: 'Kullanıcıları listeler',
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/User' } },
              },
            },
          },
        },
      },
      post: {
        operationId: 'createUser',
        responses: { '201': { $ref: '#/components/responses/UserCreated' } },
      },
    },
    '/users/me': {
      get: {
        operationId: 'me',
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['self'],
                  properties: { self: { const: true } },
                },
              },
            },
          },
        },
      },
    },
    '/users/{id}': {
      get: {
        operationId: 'getUser',
        security: [],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } },
          },
          default: {
            description: 'hata',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Problem' } } },
          },
        },
      },
      delete: { responses: { '204': { description: 'silindi' } } },
    },
  },
  components: {
    responses: {
      UserCreated: {
        description: 'oluşturuldu',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } },
      },
    },
    schemas: {
      User: {
        type: 'object',
        required: ['id', 'name'],
        properties: {
          id: { type: 'integer', minimum: 0, exclusiveMinimum: true },
          name: { type: 'string' },
          email: { type: 'string', format: 'email', nullable: true },
          manager: { $ref: '#/components/schemas/User' },
        },
      },
      Problem: {
        type: 'object',
        required: ['error'],
        properties: { error: { type: 'string' } },
      },
    },
  },
};

export const OPENAPI_YAML = `
openapi: 3.1.0
info:
  title: YAML API
  version: "2"
paths:
  /status/{code}:
    get:
      summary: Durum döner
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Status"
        4XX:
          description: istemci hatası
components:
  schemas:
    Status:
      type: object
      required: [status]
      properties:
        status:
          type: integer
        note:
          type: [string, "null"]
`;

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers = {}): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(body));
}

export const SERVER_TOKEN = 'tok-9f8e7d6c5b4a';

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  seen: SeenRequest[],
): Promise<void> {
  const body = await readBody(request);
  const url = new URL(request.url ?? '/', 'http://target.invalid');
  const method = request.method ?? 'GET';
  seen.push({ method, url: request.url ?? '/', headers: request.headers, body });
  const path = url.pathname;

  if (path === '/echo') {
    let json: unknown = null;
    try {
      json = JSON.parse(body);
    } catch {
      // gövde JSON değil
    }
    sendJson(response, 200, {
      method,
      path,
      query: Object.fromEntries(url.searchParams),
      headers: request.headers,
      body,
      json,
    });
  } else if (path === '/login') {
    sendJson(
      response,
      200,
      {
        token: SERVER_TOKEN,
        user: { id: 7, name: 'Ada', password: 'hunter2-plain', tags: ['a', 'b', 'c'] },
        ratio: 1.5,
        nothing: null,
        active: true,
      },
      {
        'set-cookie': ['sid=cookie-secret-1; Path=/; HttpOnly', 'theme=dark'],
        'x-auth-token': 'header-token-value',
        'x-request-id': 'req-42',
      },
    );
  } else if (path === '/redirect') {
    response.writeHead(Number(url.searchParams.get('status') ?? 302), {
      location: url.searchParams.get('to') ?? '/echo',
    });
    response.end();
  } else if (path === '/loop') {
    response.writeHead(302, { location: `/loop?n=${Number(url.searchParams.get('n') ?? 0) + 1}` });
    response.end();
  } else if (path === '/slow') {
    setTimeout(() => sendJson(response, 200, { slow: true }), 3000).unref();
  } else if (path === '/big') {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('a'.repeat(2 * 1024 * 1024 + 4096));
  } else if (path === '/medium') {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ş'.repeat(200 * 1024));
  } else if (path === '/long-json') {
    sendJson(response, 200, { short: 'ok', text: 'a'.repeat(100_001) });
  } else if (path === '/binary') {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.end(Buffer.from([0, 1, 2, 255, 254]));
  } else if (path === '/text-json') {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('{"plain": true}');
  } else if (path === '/html') {
    response.writeHead(500, { 'content-type': 'text/html' });
    response.end('<h1>Hata</h1>');
  } else if (path === '/form-echo') {
    response.writeHead(200, { 'content-type': 'application/x-www-form-urlencoded' });
    response.end(body);
  } else if (path === '/openapi.json') {
    sendJson(response, 200, OPENAPI_DOCUMENT);
  } else if (path === '/openapi.yaml') {
    response.writeHead(200, { 'content-type': 'application/yaml' });
    response.end(OPENAPI_YAML);
  } else if (path === '/api/users' && method === 'GET') {
    sendJson(response, 200, [
      { id: 1, name: 'Ada', email: null },
      { id: 2, name: 'Can', manager: { id: 1, name: 'Ada' } },
    ]);
  } else if (path === '/api/users' && method === 'POST') {
    sendJson(response, 201, { id: 3, name: 'Yeni' });
  } else if (path === '/api/users/me') {
    sendJson(response, 200, { self: true });
  } else if (path === '/api/users/1') {
    if (method === 'DELETE') {
      response.writeHead(204);
      response.end();
    } else sendJson(response, 200, { id: 1, name: 'Ada', email: 'ada@example.com' });
  } else if (path === '/api/users/bad') {
    sendJson(response, 200, { id: 0, name: 5, email: 'değil' });
  } else if (path === '/api/users/missing') {
    sendJson(response, 404, { error: 'yok' });
  } else if (path === '/api/users/created') {
    sendJson(response, 201, { id: 9, name: 'x' });
  } else if (path.startsWith('/status/')) {
    const code = Number(path.slice('/status/'.length));
    sendJson(response, code, { status: code, note: null });
  } else {
    sendJson(response, 404, { error: 'bulunamadı' });
  }
}

export async function startTarget(): Promise<TargetServer> {
  const seen: SeenRequest[] = [];
  const server: Server = createServer((request, response) => {
    void handle(request, response, seen);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function policyFor(
  baseUrl: string,
  options: { allowWrites?: boolean; extraOrigins?: string[] } = {},
): OriginPolicy {
  const origins = new Set([new URL(baseUrl).origin, ...(options.extraOrigins ?? [])]);
  return {
    baseUrl,
    allowWrites: options.allowWrites ?? true,
    allows: (url) => origins.has(new URL(url).origin),
    allowsStatic: (url) => origins.has(new URL(url).origin),
  };
}

export const SECRETS: Record<string, string> = {
  API_PASSWORD: 'S3cr3t!Value#1',
  API_KEY: 'key-abcdef-123456',
  SPACED: 'gizli değer & işaret',
};

/** Yürütme motorunun kasası gibi davranır: bilinmeyen ad için hata atar. */
export function resolveSecrets(text: string): string {
  return text.replace(/\{\{secret:([A-Z0-9_]+)\}\}/g, (_match, name: string) => {
    const value = SECRETS[name];
    if (value === undefined) throw new Error(`Bilinmeyen sır: ${name}`);
    return value;
  });
}

export function callOptions(overrides: Partial<CallOptions> = {}): CallOptions {
  return { signal: new AbortController().signal, resolve: resolveSecrets, ...overrides };
}

export function sessionFor(policy: OriginPolicy, options?: HttpEngineOptions): HttpSession {
  return createHttpEngine(options).createSession({ runId: 'run-test', policy });
}
