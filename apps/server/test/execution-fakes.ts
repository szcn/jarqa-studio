import { randomUUID } from 'node:crypto';
import type {
  ApiAssertionSpec,
  BrowserAction,
  HttpRequestSpec,
  Json,
  Target,
  UiAssertionSpec,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import type { ExecutionEvent } from '@studio/contracts';
import type { RunCaller, RunTools } from '../src/execution/engine-api.ts';
import type { Execution } from '../src/execution/index.ts';
import { maskUrl } from '../src/execution/http/mask.ts';
import { varRefs } from '../src/execution/secrets.ts';
import { LocatorError } from '../src/execution/ports.ts';
import type {
  ActResult,
  ApiAssertionOutcome,
  BrowserEngine,
  BrowserSession,
  CallOptions,
  HttpEngine,
  HttpExchange,
  HttpSession,
  LiveFrameData,
  OriginPolicy,
  RawEvidence,
  UiAssertionOutcome,
} from '../src/execution/ports.ts';
import { startApp } from './helpers.ts';
import type { TestApp } from './helpers.ts';

export const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

export interface Gate {
  promise: Promise<void>;
  open(): void;
}

export function gate(): Gate {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

/** Scriptable stand-in for the Playwright engine. */
export class FakeBrowser implements BrowserEngine {
  readonly sessions: FakeSession[] = [];
  /** Every call, in order: `open <url>`, `act <action>`, `assert <type>` … */
  readonly calls: string[] = [];
  /** K-325: the `Authorization` header the page "sent" (per session: what `authorizationHeader` returns). */
  bearer: string | null = null;
  /** `act` waits for this before it returns (honours the abort signal). */
  hold: Gate | null = null;
  /** Resolved every time an `act` has started. */
  onActStarted: () => void = () => {};
  /** Outcome of an assertion; `session` is the index of the browser session (0 = first). */
  onAssert: (spec: UiAssertionSpec, session: number) => Partial<UiAssertionOutcome> = () => ({});
  onAct: (action: BrowserAction, session: number) => Partial<ActResult> | LocatorError | Error =
    () => ({});
  onRead: (target: Target, what: string, name: string | undefined) => Json = () => 'text';
  shutdowns = 0;

  /** What `storageState()` of a session returns (the session's index is added). */
  state: (session: number) => unknown = (session) => ({ cookies: [`session-${session}`] });

  createSession(input: {
    runId: string;
    policy: OriginPolicy;
    storageState?: unknown;
  }): Promise<BrowserSession> {
    const session = new FakeSession(this, this.sessions.length, input.policy, input.storageState);
    this.sessions.push(session);
    return Promise.resolve(session);
  }

  get open(): number {
    return this.sessions.filter((s) => !s.closed).length;
  }

  stats(): { sessions: number; browserPid: number | null } {
    return { sessions: this.open, browserPid: null };
  }

  shutdown(): Promise<void> {
    this.shutdowns += 1;
    for (const session of this.sessions) session.closed = true;
    return Promise.resolve();
  }
}

export class FakeSession implements BrowserSession {
  closed = false;
  /** Like the real session: set once a secret was resolved in it. */
  sensitive = false;
  /** The `storageState` it was created with (a verification replay's seed). */
  readonly seed: unknown;
  url = 'about:blank';
  /** What the engines were given after `resolve` (to prove secrets reach the browser). */
  readonly typed: string[] = [];
  readonly #engine: FakeBrowser;
  readonly #index: number;
  readonly policy: OriginPolicy;
  #frameListener: ((frame: Omit<LiveFrameData, 'jpeg'>) => void) | null = null;
  #sequence = 0;

  constructor(engine: FakeBrowser, index: number, policy: OriginPolicy, seed?: unknown) {
    this.#engine = engine;
    this.#index = index;
    this.policy = policy;
    this.seed = seed;
  }

  storageState(): Promise<unknown> {
    this.#engine.calls.push('storageState');
    return Promise.resolve(this.#engine.state(this.#index));
  }

  #page(extra: Partial<ActResult> = {}): ActResult {
    return {
      url: this.url,
      title: 'Sayfa',
      alerts: [],
      wroteData: false,
      dialog: null,
      download: null,
      brittle: false,
      ...extra,
    };
  }

  emitFrame(): void {
    this.#sequence += 1;
    this.#frameListener?.({
      sequence: this.#sequence,
      capturedAt: new Date().toISOString(),
      url: this.url,
      title: 'Sayfa',
      viewport: { width: 1280, height: 800 },
    });
  }

  open(url: string, options: CallOptions): Promise<ActResult> {
    this.#engine.calls.push(`open ${url}`);
    this.url = new URL(options.resolve(url), this.policy.baseUrl).toString();
    this.emitFrame();
    return Promise.resolve(this.#page());
  }

  observe(): ReturnType<BrowserSession['observe']> {
    this.#engine.calls.push('observe');
    return Promise.resolve({
      url: this.url,
      title: 'Sayfa',
      snapshot: '- heading "Sayfa"',
      truncated: false,
      alerts: [],
      forms: [],
      console: [],
      network: [],
      pageCount: 1,
    });
  }

  async act(action: BrowserAction, options: CallOptions): Promise<ActResult> {
    this.#engine.calls.push(`act ${action.action}`);
    if ('value' in action && action.value !== undefined) {
      const resolved = options.resolve(action.value);
      if (resolved !== action.value) this.sensitive = true;
      this.typed.push(resolved);
    }
    this.#engine.onActStarted();
    const hold = this.#engine.hold;
    if (hold)
      await new Promise<void>((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(abortError()), { once: true });
        void hold.promise.then(resolve);
      });
    const outcome = this.#engine.onAct(action, this.#index);
    if (outcome instanceof Error) throw outcome;
    if (action.action === 'goto') this.url = action.url;
    return this.#page(outcome);
  }

  assert(spec: UiAssertionSpec): Promise<UiAssertionOutcome> {
    this.#engine.calls.push(`assert ${spec.type}`);
    return Promise.resolve({
      status: 'passed',
      actual: 'gerçek',
      expected: 'expected' in spec ? spec.expected : true,
      reason: null,
      screenshot: {
        type: 'screenshot',
        title: 'Doğrulama anı',
        mediaType: 'image/png',
        extension: 'png',
        data: PNG,
      },
      ...this.#engine.onAssert(spec, this.#index),
    });
  }

  read(target: Target, what: string, name: string | undefined): Promise<Json> {
    this.#engine.calls.push(`read ${what}`);
    return Promise.resolve(this.#engine.onRead(target, what, name));
  }

  screenshot(title: string): Promise<RawEvidence> {
    this.#engine.calls.push('screenshot');
    return Promise.resolve({
      type: 'screenshot',
      title,
      mediaType: 'image/png',
      extension: 'png',
      data: PNG,
    });
  }

  cookieHeader(url: string): Promise<string | null> {
    this.#engine.calls.push(`cookies ${url}`);
    return Promise.resolve(this.seed === undefined ? 'sid=1' : `sid=${JSON.stringify(this.seed)}`);
  }

  authorizationHeader(): Promise<string | null> {
    return Promise.resolve(this.closed ? null : this.#engine.bearer);
  }

  frame(): LiveFrameData | null {
    return this.#sequence === 0
      ? null
      : {
          sequence: this.#sequence,
          capturedAt: new Date().toISOString(),
          url: this.url,
          title: 'Sayfa',
          viewport: { width: 1280, height: 800 },
          jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        };
  }

  onFrame(listener: (frame: Omit<LiveFrameData, 'jpeg'>) => void): void {
    this.#frameListener = listener;
  }

  logs(): ReturnType<BrowserSession['logs']> {
    const at = new Date().toISOString();
    return {
      console: [{ level: 'error', text: 'konsol hatası', at }],
      network: [
        {
          method: 'GET',
          url: this.url,
          status: 200,
          outcome: 'ok',
          resourceType: 'document',
          durationMs: 3,
          at,
        },
      ],
    };
  }

  close(): Promise<{ trace: RawEvidence | null }> {
    if (this.closed) return Promise.resolve({ trace: null });
    this.closed = true;
    return Promise.resolve({
      trace: {
        type: 'trace',
        title: 'İz kaydı',
        mediaType: 'application/zip',
        extension: 'zip',
        data: Buffer.from('PK-trace'),
      },
    });
  }
}

export interface FakeResponse {
  status?: number;
  json?: Json;
  failure?: HttpExchange['failure'];
}

/** Scriptable stand-in for the HTTP engine. */
export class FakeHttp implements HttpEngine {
  readonly requests: {
    spec: HttpRequestSpec;
    resolved: string;
    cookie: string | null;
    /** K-325: what the `Authorization` source gave for the final address. */
    authorization?: string | null;
  }[] = [];
  /** The address a request ends up at (after templates), as the real engine would resolve it. */
  finalUrl: (spec: HttpRequestSpec) => string = (spec) => new URL(spec.url, BASE_URL).toString();
  /** `request` waits for this before it returns (does NOT honour the abort signal). */
  hold: Gate | null = null;
  onRequest: (spec: HttpRequestSpec, n: number) => FakeResponse = () => ({});
  /** Like the real engine: a `{{var:…}}` nobody extracted is an error (off by default). */
  strictVariables = false;
  /** The `variables` every session was created with (a verification replay's seed). */
  readonly seeds: unknown[] = [];

  /** The OpenAPI document every session was created with (null: none). */
  readonly openApiSeeds: (string | null)[] = [];
  /** Every `loadOpenApi` call, in order. */
  readonly loads: ({ url: string } | { document: string })[] = [];
  /** What an `openapi` assertion finds wrong with a response (null: it conforms). */
  schemaProblem: string | null = null;
  /** `loadOpenApi` fails with this message. */
  loadFailure: string | null = null;

  createSession(input: { variables?: unknown } = {}): HttpSession {
    const seed = input.variables as
      { variables: [string, string][]; openapi: string | null } | undefined;
    this.seeds.push(seed?.variables);
    this.openApiSeeds.push(seed?.openapi ?? null);
    // Variables per session: extracted from the top level of a JSON response.
    const variables = new Map<string, string>(seed?.variables ?? []);
    /** The loaded OpenAPI document (its address, or "inline"). */
    let openapi: string | null = seed?.openapi ?? null;
    return {
      request: async (spec, options) => {
        if (this.strictVariables)
          for (const name of varRefs(JSON.stringify(spec)))
            if (!variables.has(name)) throw new Error(`Bilinmeyen değişken: {{var:${name}}}`);
        const resolved = options.resolve(JSON.stringify(spec));
        // Like the real engine: a cookie source that is a function is asked for the final address.
        const cookie =
          typeof options.cookieHeader === 'function'
            ? await options.cookieHeader(this.finalUrl(spec))
            : (options.cookieHeader ?? null);
        const authorization =
          spec.useBrowserSession && options.authorizationHeader
            ? await options.authorizationHeader(this.finalUrl(spec))
            : null;
        this.requests.push({ spec, resolved, cookie, authorization });
        if (this.hold) await this.hold.promise;
        const scripted = this.onRequest(spec, this.requests.length);
        const json = scripted.json ?? { ok: true };
        if (!scripted.failure && typeof json === 'object' && json !== null && !Array.isArray(json))
          for (const { name, path } of spec.extract ?? [])
            if (json[path] !== undefined && json[path] !== null)
              variables.set(name, String(json[path]));
        const write = !['GET', 'HEAD', 'OPTIONS'].includes(spec.method);
        const failure = scripted.failure ?? null;
        const exchange: HttpExchange = {
          // Like the real engine, the exchange carries the masked address.
          request: {
            method: spec.method,
            url: maskUrl(spec.url, (text) => text),
            headers: {},
            body: null,
          },
          response: failure
            ? null
            : {
                status: scripted.status ?? 200,
                statusText: 'OK',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(json),
                json,
                sizeBytes: JSON.stringify(json).length,
                truncated: false,
              },
          failure,
          durationMs: 4,
          startedAt: new Date().toISOString(),
          extracted: {},
          wroteData: write && !failure,
          browserSession: spec.useBrowserSession
            ? {
                origin: URL.canParse(this.finalUrl(spec))
                  ? new URL(this.finalUrl(spec)).origin
                  : '',
                authorization: authorization !== null,
                cookies: cookie !== null,
                refresh: 'not_needed',
              }
            : null,
        };
        return exchange;
      },
      check: (exchange, assertions: readonly ApiAssertionSpec[]): ApiAssertionOutcome[] =>
        assertions.map((spec) => {
          const base = { spec, type: `api.${spec.type}`, description: `api ${spec.type}` };
          if (!exchange.response)
            return { ...base, status: 'error', expected: null, actual: null, reason: 'yanıt yok' };
          if (spec.type === 'openapi') {
            if (openapi === null)
              return {
                ...base,
                status: 'error',
                expected: null,
                actual: null,
                reason: 'OpenAPI belgesi yüklenmedi; önce http.openapi ile belge yüklenmeli',
              };
            const problem = this.schemaProblem;
            return {
              ...base,
              status: problem === null ? 'passed' : 'failed',
              expected: 'şemaya uygun',
              actual: problem,
              reason: problem,
            };
          }
          if (spec.type !== 'status')
            return { ...base, status: 'passed', expected: null, actual: null, reason: null };
          const ok = exchange.response.status === spec.expected;
          return {
            ...base,
            status: ok ? 'passed' : 'failed',
            expected: spec.expected,
            actual: exchange.response.status,
            reason: ok ? null : `durum ${exchange.response.status}`,
          };
        }),
      evidence: (exchange, title) => ({
        type: 'http_exchange',
        title,
        mediaType: 'application/json',
        extension: 'json',
        data: Buffer.from(
          JSON.stringify({
            request: exchange.request,
            response: exchange.response ? { ...exchange.response, json: undefined } : null,
            failure: exchange.failure,
            durationMs: exchange.durationMs,
            startedAt: exchange.startedAt,
          }),
        ),
      }),
      loadOpenApi: (source) => {
        this.loads.push(source);
        if (this.loadFailure !== null) return Promise.reject(new Error(this.loadFailure));
        openapi = 'url' in source ? source.url : 'inline';
        return Promise.resolve({ title: 'API', version: '1', operations: [] });
      },
      variables: () => Object.fromEntries(variables),
      snapshot: () => ({ variables: [...variables], openapi }),
    };
  }
}

export const BASE_URL = 'http://shop.test';

export interface Rig extends TestApp {
  app: FastifyInstance;
  execution: Execution;
  tools: RunTools;
  browser: FakeBrowser;
  http: FakeHttp;
  events: ExecutionEvent[];
  /** Whether the environment answers (the reachability probe). */
  reachable: { value: boolean };
  caller(overrides?: Partial<RunCaller>): RunCaller;
  /** A started run against the registered environment. */
  startRun(overrides?: Partial<RunCaller>, baseUrl?: string): Promise<string>;
}

/** An app with fake engines and one registered environment (`BASE_URL`, writes allowed). */
export async function rig(
  options: Parameters<typeof startApp>[0] & { environment?: boolean } = {},
): Promise<Rig> {
  const browser = new FakeBrowser();
  const http = new FakeHttp();
  const reachable = { value: true };
  const { environment = true, ...rest } = options;
  const started = await startApp({
    ...rest,
    execution: {
      browser,
      http,
      probe: () => Promise.resolve(reachable.value),
      ...rest.execution,
    },
  });
  await started.app.ready();
  const execution = started.app.studio.execution;
  const events: ExecutionEvent[] = [];
  started.app.studio.bus.subscribe((e) => events.push(e));
  if (environment)
    await execution.environments.create({
      name: 'Mağaza',
      baseUrl: BASE_URL,
      extraOrigins: [],
      kind: 'test',
      allowWrites: true,
    });
  const caller = (overrides: Partial<RunCaller> = {}): RunCaller => ({
    conversationId: null,
    agentId: 'ui-test-expert',
    agentRunId: randomUUID(),
    messageId: null,
    signal: new AbortController().signal,
    ...overrides,
  });
  return {
    ...started,
    execution,
    tools: execution.tools,
    browser,
    http,
    events,
    reachable,
    caller,
    startRun: async (overrides = {}, baseUrl = BASE_URL) =>
      (
        await execution.tools.start(
          {
            title: 'Deneme koşusu',
            task: 'Mağazayı test et',
            baseUrl,
            skills: [{ name: 'form-validation', version: '1.0.0', revision: 1 }],
            agent: { id: 'ui-test-expert', name: 'UI uzmanı', version: '1.0.0' },
          },
          caller(overrides),
        )
      ).run.id,
  };
}

export const button = (name: string): Target => ({ locator: { role: 'button', name } });
export const CASE = {
  title: 'Giriş',
  kind: 'ui',
  technique: 'positive',
  requirement: null,
  expected: 'Giriş yapılır',
} as const;
export const VISIBLE: UiAssertionSpec = { type: 'visible', target: button('Çıkış') };

export { LocatorError };
