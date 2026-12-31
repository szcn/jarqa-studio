/**
 * Mock Bitrise: a small local HTTP server with the four read endpoints Studio uses, in the shape
 * the real API answers with (as observed). For isolated tests only; not part of the
 * product. Node core only, in-memory state, binds to 127.0.0.1 on a port the system gives.
 *
 * Every id, name, message and address here is made up. The `MOCK_*` marks stand where the real
 * answer carries what Studio must never pass on (commit message, people, signed and install page
 * addresses): a test looks for them in everything Studio writes.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Put together from parts, so that a secret scanner does not take it for a real token. */
export const MOCK_BITRISE_TOKEN = ['uydurma', 'bitrise', 'belirteci', '0123456789'].join('_');
export const MOCK_COMMIT_MESSAGE = 'Uydurma commit iletisi: gizli ayrıntı';
export const MOCK_PERSON = 'Uydurma Kişi';
export const MOCK_SIGNATURE = 'uydurmaimza0123';
export const MOCK_INSTALL_PAGE = 'uydurmakurulumsayfasi01';

export interface MockArtifact {
  slug: string;
  /** Default `android-apk`. */
  type?: string;
  /** Default `com.example.shop.test`; null: no app info at all. */
  packageName?: string | null;
  versionName?: unknown;
  versionCode?: unknown;
  size?: unknown;
}

export interface MockBuild {
  number: number;
  /** Default `build-000<number>`. */
  slug?: string;
  branch?: string | null;
  /** Bitrise's own number: 0 not finished, 1 success, 2 failed, 3 and 4 aborted. Default 1. */
  status?: number;
  /** Default `deploy-to-bitrise`. */
  workflow?: string | null;
  commit?: string | null;
  /** Default: one test APK (`file-000<number>`) when the build succeeded, else none. */
  artifacts?: MockArtifact[];
}

/** One request as the mock saw it. The Authorization value is never kept. */
export interface RecordedRequest {
  method: string;
  /** Path and query. */
  url: string;
  auth: 'valid' | 'invalid' | 'none';
}

/** Answers matching requests instead of the normal answer, `times` times (default 1). */
export interface MockFault {
  match?: RegExp;
  times?: number;
  /** The connection stays open and nothing is answered. */
  hang?: boolean;
  /** Answered as usual, but not before this. */
  until?: Promise<void>;
  status?: number;
  headers?: Record<string, string>;
  /** A function gets the Authorization header: a server that echoes it back. */
  body?: string | ((authorization: string) => string);
}

export interface BitriseMock {
  readonly url: string;
  readonly requests: RecordedRequest[];
  /** Replaces an app's builds. An app that was never set answers 404. */
  setBuilds(appSlug: string, builds: MockBuild[]): void;
  /**
   * The file behind an artifact's download address; its size becomes the reported one. Without it
   * that address answers like any unknown one. As the real file server, it asks for no token.
   */
  setFile(artifactSlug: string, body: Buffer): void;
  /** The files are sent only once this is over: a download that takes its time. */
  holdFiles(until: Promise<void>): void;
  fail(...faults: MockFault[]): void;
  clearFaults(): void;
  /** The API takes no notice of these query parameters. */
  ignoreFilters(...names: string[]): void;
  close(): Promise<void>;
}

export const mockBuildSlug = (number: number): string => `build-000${number}`;
export const mockArtifactSlug = (number: number): string => `file-000${number}`;

export async function startBitriseMock(): Promise<BitriseMock> {
  const apps = new Map<string, MockBuild[]>();
  const files = new Map<string, Buffer>();
  const requests: RecordedRequest[] = [];
  const faults: Array<{ fault: MockFault; left: number }> = [];
  const ignored = new Set<string>();
  let base = '';
  let held: Promise<void> = Promise.resolve();

  const slugOf = (build: MockBuild): string => build.slug ?? mockBuildSlug(build.number);
  const artifactsOf = (build: MockBuild): MockArtifact[] =>
    build.artifacts ??
    ((build.status ?? 1) === 1 ? [{ slug: mockArtifactSlug(build.number) }] : []);
  const buildJson = (build: MockBuild) => {
    const { branch = null, status = 1, workflow = 'deploy-to-bitrise' } = build;
    const commit = build.commit === undefined ? `${build.number}`.padStart(12, 'a') : build.commit;
    return {
      abort_reason: null,
      branch,
      build_number: build.number,
      commit_hash: commit,
      commit_message: MOCK_COMMIT_MESSAGE,
      is_on_hold: false,
      original_build_params: {
        branch,
        commit_message: MOCK_COMMIT_MESSAGE,
        pull_request_author: MOCK_PERSON,
      },
      slug: slugOf(build),
      status,
      status_text: 'uydurma',
      triggered_at: '2026-12-01T08:00:00Z',
      triggered_by: `webhook/${MOCK_PERSON}`,
      triggered_workflow: workflow,
    };
  };
  const artifactJson = (artifact: MockArtifact) => {
    const { slug, type = 'android-apk', packageName = 'com.example.shop.test' } = artifact;
    const size = artifact.size ?? files.get(slug)?.length ?? 1000;
    return {
      artifact_meta:
        packageName === null
          ? null
          : {
              app_info: {
                app_name: 'Uydurma Uygulama',
                min_sdk_version: '24',
                package_name: packageName,
                version_code: artifact.versionCode ?? '579',
                version_name: artifact.versionName ?? '6.1.8',
              },
              file_size_bytes: size,
              signed_by: `CN=${MOCK_PERSON}`,
            },
      artifact_type: type,
      file_size_bytes: size,
      is_public_page_enabled: true,
      slug,
      title: 'uydurma.apk',
    };
  };

  /** One page: at most 50, `next` is the first id of the following page. */
  const page = <T>(items: T[], idOf: (item: T) => string, query: URLSearchParams) => {
    const limit = Math.min(50, Number(query.get('limit') ?? '50'));
    const next = query.get('next');
    const from = next === null ? 0 : items.findIndex((item) => idOf(item) === next);
    const following = items[from + limit];
    return {
      items: items.slice(from, from + limit),
      paging: {
        page_item_limit: limit,
        total_item_count: items.length,
        ...(following === undefined ? {} : { next: idOf(following) }),
      },
    };
  };

  const answer = (path: string, query: URLSearchParams): { status: number; body: unknown } => {
    const notFound = { status: 404, body: { message: 'Not Found' } };
    const [, app, buildSlug, artifactSlug] =
      /^\/v0\.1\/apps\/([^/]+)\/builds(?:\/([^/]+)(?:\/artifacts(?:\/([^/]+))?)?)?$/.exec(path) ??
      [];
    const builds = app === undefined ? undefined : apps.get(app);
    if (!builds) return notFound;
    const filter = (name: string): string | null => (ignored.has(name) ? null : query.get(name));
    if (buildSlug === undefined) {
      const branch = filter('branch');
      const number = filter('build_number');
      const found = builds
        .filter((build) => branch === null || build.branch === branch)
        .filter((build) => number === null || build.number === Number(number))
        .sort((a, b) => b.number - a.number);
      const { items, paging } = page(found, slugOf, query);
      return { status: 200, body: { data: items.map(buildJson), paging } };
    }
    const build = builds.find((item) => slugOf(item) === buildSlug);
    if (!build) return notFound;
    if (!path.includes('/artifacts')) return { status: 200, body: { data: buildJson(build) } };
    if (artifactSlug === undefined) {
      const { items, paging } = page(artifactsOf(build), ({ slug }) => slug, query);
      return { status: 200, body: { data: items.map(artifactJson), paging } };
    }
    const artifact = artifactsOf(build).find(({ slug }) => slug === artifactSlug);
    if (!artifact) return notFound;
    return {
      status: 200,
      body: {
        data: {
          ...artifactJson(artifact),
          expiring_download_url: `${base}/indir/${artifact.slug}?X-Goog-Signature=${MOCK_SIGNATURE}`,
          public_install_page_url: `${base}/kur/${MOCK_INSTALL_PAGE}`,
        },
      },
    };
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://mock');
    const authorization = req.headers.authorization;
    // The documented form: the bare token, no scheme before it.
    const valid = authorization === MOCK_BITRISE_TOKEN;
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      auth: authorization === undefined ? 'none' : valid ? 'valid' : 'invalid',
    });
    const send = (status: number, body: string, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body);
    };
    const usual = (): void => {
      if (req.method !== 'GET') return send(405, '{}');
      const file = files.get(/^\/indir\/([^/]+)$/.exec(pathname)?.[1] ?? '');
      if (file) {
        if (searchParams.get('X-Goog-Signature') !== MOCK_SIGNATURE) return send(403, '{}');
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return void held.then(() => res.end(file));
      }
      if (!valid) return send(401, JSON.stringify({ message: 'Unauthorized' }));
      const { status, body } = answer(pathname, searchParams);
      send(status, JSON.stringify(body));
    };
    const scripted = faults.find(
      ({ fault, left }) => left > 0 && (fault.match?.test(req.url ?? '') ?? true),
    );
    if (scripted) {
      scripted.left -= 1;
      const { hang, until, status = 500, headers, body = '{}' } = scripted.fault;
      if (hang === true) return;
      if (until) return void until.then(usual);
      return send(status, typeof body === 'string' ? body : body(authorization ?? ''), headers);
    }
    usual();
  };

  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    requests,
    setBuilds: (appSlug, builds) => void apps.set(appSlug, builds),
    setFile: (artifactSlug, body) => void files.set(artifactSlug, body),
    holdFiles: (until) => void (held = until),
    fail: (...more) => {
      for (const fault of more) faults.push({ fault, left: fault.times ?? 1 });
    },
    clearFaults: () => void (faults.length = 0),
    ignoreFilters: (...names) => {
      for (const name of names) ignored.add(name);
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
