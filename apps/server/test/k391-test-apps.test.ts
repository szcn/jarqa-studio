/**
 * K-391: test apps. A test build of the mobile app is uploaded once, in chunks; Studio reads what
 * it is, keeps the newest versions and hands the file to the device bridge. Synthetic data only:
 * the "apps" are random bytes and the file reader is a stand-in (the real one has its own test).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TEST_APP_CHUNK_BYTES,
  TEST_APP_MAX_BYTES,
  TEST_APP_NOTICE,
  TEST_APP_VERSIONS_KEPT,
  TestApp,
  TestAppListResponse,
} from '@studio/contracts';
import { loadConfig } from '../src/config.ts';
import { isClassifiedRoute } from '../src/identity/ownership.ts';
import { isDeviceBridgeDoor } from '../src/routes/device-bridge.ts';
import type { InspectResult } from '../src/test-apps/inspect.ts';
import { sanitizeFileName, UPLOAD_TTL_MS } from '../src/test-apps/service.ts';
import type { Logger } from '../src/logger.ts';
import { captureLogger, startApp, tempDir } from './helpers.ts';

const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';
const BASE = '/api/test-apps';
const BRIDGE = '/api/device-bridge';
const UNKNOWN = '00000000-0000-4000-8000-000000000000';
const web = (who: string) => ({ 'x-forwarded-email': who });
const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

type Verdict = (fileName: string, filePath: string) => InspectResult;
const android =
  (version: string, pkg = 'com.example.app'): Verdict =>
  () => ({
    ok: true,
    app: { platform: 'android', name: 'Ornek', package: pkg, version, build: '42' },
  });

async function world(
  options: {
    chunkBytes?: number;
    maxTotalBytes?: number;
    freeBytes?: () => Promise<number>;
    logger?: Logger;
    dataDir?: string;
  } = {},
) {
  const dataDir = options.dataDir ?? tempDir();
  const clock = { now: Date.parse('2026-12-30T10:00:00.000Z') };
  const reader: { verdict: Verdict; seen: string[] } = { verdict: android('1.0.0'), seen: [] };
  const { app } = await startApp({
    dataDir,
    skillModePlaywright: () => null,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    config: {
      deployment: 'pod',
      identityHeader: 'x-forwarded-email',
      delegateSecret: 'kume-mcp-ortak-sirri-0123456789',
      mcpPublicUrl: 'https://studio.example.test/mcp',
      mcpKeysFile: path.join(dataDir, 'mcp-keys.json'),
      guards: 'off',
      ...(options.maxTotalBytes !== undefined ? { testAppsMaxBytes: options.maxTotalBytes } : {}),
    },
    testApps: {
      now: () => clock.now,
      freeBytes: options.freeBytes ?? (async () => 100 * 1024 * 1024 * 1024),
      inspect: async (filePath, fileName) => {
        reader.seen.push(filePath);
        return reader.verdict(fileName, filePath);
      },
      ...(options.chunkBytes !== undefined ? { chunkBytes: options.chunkBytes } : {}),
    },
  });
  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown,
  ) =>
    app.inject({
      method,
      url,
      headers,
      remoteAddress: '10.42.0.17',
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
  const begin = (fileName: string, sizeBytes: number, who = AYSE) =>
    call('POST', BASE + '/uploads', web(who), { fileName, sizeBytes });
  const chunk = (uploadId: string, n: number | string, body: Buffer, who = AYSE) =>
    call(
      'PUT',
      `${BASE}/uploads/${uploadId}/${String(n)}`,
      { ...web(who), 'content-type': 'application/octet-stream' },
      body,
    );
  const complete = (uploadId: string, who = AYSE) =>
    call('POST', `${BASE}/uploads/${uploadId}/complete`, web(who));
  /** A whole upload, chunks in the given order (default: ascending). */
  const upload = async (fileName: string, bytes: Buffer, who = AYSE, order?: number[]) => {
    const begun = await begin(fileName, bytes.length, who);
    expect(begun.statusCode, begun.body).toBe(201);
    const { uploadId, chunkBytes } = begun.json() as { uploadId: string; chunkBytes: number };
    const count = Math.ceil(bytes.length / chunkBytes);
    for (const n of order ?? [...Array(count).keys()]) {
      const sent = await chunk(uploadId, n, bytes.subarray(n * chunkBytes, (n + 1) * chunkBytes));
      expect(sent.statusCode, sent.body).toBe(204);
    }
    return complete(uploadId, who);
  };
  const list = async (who = AYSE): Promise<TestApp[]> =>
    TestAppListResponse.parse((await call('GET', BASE, web(who))).json()).items;
  const storeDir = path.join(dataDir, 'test-apps');
  const uploadsDir = path.join(storeDir, 'uploads');
  const stored = (): string[] => readdirSync(storeDir).filter((name) => name !== 'uploads');
  const session = async (who: string): Promise<string> => {
    const issued = await call('POST', '/api/me/mcp-key', web(who));
    expect(issued.statusCode, issued.body).toBe(201);
    const key = issued.json().key as string;
    const opened = await call('POST', BRIDGE + '/sessions', bearer(key), {
      protocol: 1,
      bridge: 'mac/2',
      computerId: 'aaaaaaaa-0001',
      computer: 'Ayse MacBook',
      os: 'macos',
      osVersion: '27.0',
      mobilecli: '1.0.32',
    });
    expect(opened.statusCode, opened.body).toBe(201);
    return opened.json().session as string;
  };
  return {
    app,
    dataDir,
    clock,
    reader,
    call,
    begin,
    chunk,
    complete,
    upload,
    list,
    storeDir,
    uploadsDir,
    stored,
    session,
  };
}

const refused = (response: { json: () => unknown }): { message: string; notice: string } => {
  const body = response.json() as {
    error: { message: string; details?: { path: string; message: string }[] };
  };
  return {
    message: body.error.message,
    notice: body.error.details?.find((d) => d.path === 'testApp')?.message ?? '',
  };
};

describe('K-391: uploading a test app', () => {
  it('takes the file in chunks in any order, a chunk twice, and lists, serves and deletes it', async () => {
    const { logger, lines } = await captureLogger();
    const w = await world({ logger });
    const bytes = randomBytes(TEST_APP_CHUNK_BYTES * 2 + 12_345);
    const begun = await w.begin('ornek-1.0.0.apk', bytes.length);
    expect(begun.statusCode, begun.body).toBe(201);
    const { uploadId, chunkBytes } = begun.json() as { uploadId: string; chunkBytes: number };
    expect(chunkBytes).toBe(TEST_APP_CHUNK_BYTES);
    const part = (n: number): Buffer => bytes.subarray(n * chunkBytes, (n + 1) * chunkBytes);

    expect((await w.chunk(uploadId, 2, part(2))).statusCode).toBe(204);
    // The first try of chunk 0 carried other bytes; the retry overwrites it, nothing is doubled.
    expect((await w.chunk(uploadId, 0, randomBytes(chunkBytes))).statusCode).toBe(204);
    expect((await w.chunk(uploadId, 0, part(0))).statusCode).toBe(204);
    expect((await w.chunk(uploadId, 1, part(1))).statusCode).toBe(204);
    expect((await w.chunk(uploadId, 2, part(2))).statusCode).toBe(204);

    const done = await w.complete(uploadId);
    expect(done.statusCode, done.body).toBe(201);
    const app = TestApp.parse(done.json());
    expect(app).toMatchObject({
      platform: 'android',
      fileName: 'ornek-1.0.0.apk',
      name: 'Ornek',
      package: 'com.example.app',
      version: '1.0.0',
      build: '42',
      sizeBytes: bytes.length,
      sha256: sha(bytes),
      uploadedBy: w.app.studio.identity.resolve(AYSE)?.name,
      uploadedAt: '2026-12-30T10:00:00.000Z',
    });
    expect(app.uploadedBy).toBeTruthy();

    // On disk: one file named by the generated id, owner-only, and no upload left over.
    expect(w.stored()).toEqual([app.id + '.bin']);
    const file = path.join(w.storeDir, app.id + '.bin');
    expect(readFileSync(file).equals(bytes)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(w.storeDir).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(w.uploadsDir)).toEqual([]);
    // The reader saw the upload's own file, never a path made of the file's name.
    expect(w.reader.seen).toEqual([path.join(w.uploadsDir, uploadId + '.part')]);

    // Shared: somebody else sees it; the service gives the run binding what it will need.
    expect(await w.list(BORA)).toEqual([app]);
    const service = w.app.studio.testApps;
    expect(service.get(app.id)).toEqual(app);
    expect(service.latestFor('android')).toEqual(app);
    expect(service.latestFor('ios')).toBeNull();
    expect(service.filePathOf(app.id)).toBe(file);
    expect(service.filePathOf(UNKNOWN)).toBeNull();
    // The upload is over: its id answers nothing any more.
    expect((await w.complete(uploadId)).statusCode).toBe(404);

    // Anybody signed in deletes; row and file go.
    expect((await w.call('DELETE', `${BASE}/${app.id}`, web(BORA))).statusCode).toBe(204);
    expect(await w.list()).toEqual([]);
    expect(w.stored()).toEqual([]);
    const again = await w.call('DELETE', `${BASE}/${app.id}`, web(BORA));
    expect(again.statusCode).toBe(404);
    expect(refused(again)).toEqual({ message: TEST_APP_NOTICE.not_found, notice: 'not_found' });

    // One line per upload and per delete: who and which file, at info level.
    const audit = lines.filter((line) => String(line.event ?? '').startsWith('test_app.'));
    expect(audit.map((line) => [line.event, line.level])).toEqual([
      ['test_app.uploaded', 30],
      ['test_app.deleted', 30],
    ]);
    expect(audit[0]).toMatchObject({
      userId: w.app.studio.identity.resolve(AYSE)?.id,
      testAppId: app.id,
      platform: 'android',
      package: 'com.example.app',
      version: '1.0.0',
      sizeBytes: bytes.length,
      sha256: sha(bytes),
    });
    expect(audit[1]).toMatchObject({
      userId: w.app.studio.identity.resolve(BORA)?.id,
      testAppId: app.id,
      sha256: sha(bytes),
    });
  });

  it('needs a signed-in person, and every route says whose it is', async () => {
    const w = await world({ chunkBytes: 1000 });
    expect((await w.call('GET', BASE)).statusCode).toBe(401);
    expect(
      (await w.call('POST', BASE + '/uploads', {}, { fileName: 'a.apk', sizeBytes: 10 }))
        .statusCode,
    ).toBe(401);
    expect((await w.call('DELETE', `${BASE}/${UNKNOWN}`)).statusCode).toBe(401);
    const routes = w.app.routePatterns.filter(
      (route) => route.includes(BASE) || route.includes(BRIDGE + '/apps'),
    );
    expect(routes.length).toBeGreaterThanOrEqual(6);
    for (const route of routes)
      expect(isClassifiedRoute(route.replace(/^HEAD /, 'GET ')), route).toBe(true);
    expect(isDeviceBridgeDoor(BRIDGE + '/apps/:id')).toBe(true);
    expect(isDeviceBridgeDoor(BASE)).toBe(false);
  });

  it('refuses at the start what it could never install or keep', async () => {
    const w = await world({ chunkBytes: 1000 });
    const cases: [string, number, number, string][] = [
      ['uygulama.aab', 1000, 415, 'aab'],
      ['Uygulama.AAB', 1000, 415, 'aab'],
      ['uygulama.ipa', 1000, 415, 'ipa'],
      ['uygulama.exe', 1000, 415, 'unsupported'],
      ['uygulama', 1000, 415, 'unsupported'],
      ['uygulama.apk.txt', 1000, 415, 'unsupported'],
      ['uygulama.apk', TEST_APP_MAX_BYTES + 1, 413, 'too_large'],
    ];
    for (const [fileName, sizeBytes, status, notice] of cases) {
      const response = await w.begin(fileName, sizeBytes);
      expect(response.statusCode, fileName).toBe(status);
      expect(refused(response), fileName).toEqual({
        notice,
        message: TEST_APP_NOTICE[notice as keyof typeof TEST_APP_NOTICE],
      });
    }
    expect(TEST_APP_NOTICE.aab).toBe('AAB dosyası telefona kurulamaz; APK yükle.');
    expect(TEST_APP_NOTICE.ipa).toBe(
      'Gerçek iPhone henüz desteklenmiyor; simülatör için derlenmiş .app dosyasını zip olarak yükle.',
    );
    expect(TEST_APP_NOTICE.unsupported).toBe(
      'Bu dosya türü desteklenmiyor. Android için .apk, iPhone simülatörü için içinde tek .app olan .zip yükle.',
    );
    expect(TEST_APP_NOTICE.too_large).toBe('Dosya çok büyük; en çok 500 MB yüklenebilir.');
    // Not a size at all.
    for (const sizeBytes of [0, -5, 1.5, '10'])
      expect(
        (await w.call('POST', BASE + '/uploads', web(AYSE), { fileName: 'a.apk', sizeBytes }))
          .statusCode,
        String(sizeBytes),
      ).toBe(400);
    expect((await w.call('POST', BASE + '/uploads', web(AYSE), { sizeBytes: 10 })).statusCode).toBe(
      400,
    );
    // The largest allowed size is accepted (nothing is written until chunks come).
    expect((await w.begin('buyuk.zip', TEST_APP_MAX_BYTES)).statusCode).toBe(201);
    expect(w.stored()).toEqual([]);
  });

  it('refuses a file that would pass the space set aside for test apps', async () => {
    const w = await world({ chunkBytes: 1000, maxTotalBytes: 5000 });
    expect((await w.upload('a.apk', randomBytes(3000))).statusCode).toBe(201);
    const full = await w.begin('b.apk', 2001);
    expect(full.statusCode).toBe(409);
    expect(refused(full)).toEqual({
      notice: 'storage_full',
      message:
        'Test uygulamaları için ayrılan alan doldu. Eski uygulamalardan birini silip yeniden yükle.',
    });
    // An upload on its way counts too: two people cannot fill the space together.
    expect((await w.begin('c.apk', 1500)).statusCode).toBe(201);
    expect((await w.begin('d.apk', 600, BORA)).statusCode).toBe(409);
    expect((await w.begin('d.apk', 500, BORA)).statusCode).toBe(201);
  });

  it("refuses when Studio's disk has no room for the file twice", async () => {
    let free = 64 * 1024 * 1024 + 1999;
    const w = await world({ chunkBytes: 1000, freeBytes: async () => free });
    const none = await w.begin('a.apk', 1000);
    expect(none.statusCode).toBe(409);
    expect(refused(none)).toEqual({
      notice: 'disk_full',
      message: "Studio'nun diskinde yer yok. Eski uygulamalardan birini silip yeniden yükle.",
    });
    expect(readdirSync(w.uploadsDir)).toEqual([]);
    free += 1;
    expect((await w.begin('a.apk', 1000)).statusCode).toBe(201);
  });

  it('holds every chunk to its place and its length', async () => {
    const w = await world({ chunkBytes: 1000 });
    const bytes = randomBytes(2500);
    const { uploadId } = (await w.begin('a.apk', bytes.length)).json() as { uploadId: string };

    for (const [n, length] of [
      [0, 999],
      [0, 1001],
      [1, 500],
      [2, 1000],
      [2, 499],
      [2, 0],
    ] as const) {
      const wrong = await w.chunk(uploadId, n, randomBytes(length));
      expect([wrong.statusCode, refused(wrong).notice], `${String(n)}:${String(length)}`).toEqual(
        length > 1000 ? [413, ''] : [400, 'chunk_size'],
      );
    }
    for (const n of [3, 4, 999_999]) {
      const outside = await w.chunk(uploadId, n, randomBytes(1000));
      expect([outside.statusCode, refused(outside).notice], String(n)).toEqual([
        400,
        'chunk_index',
      ]);
    }
    // Not bytes.
    expect(
      (await w.call('PUT', `${BASE}/uploads/${uploadId}/0`, web(AYSE), { a: 1 })).statusCode,
    ).toBe(415);
    // An upload nobody started.
    const unknown = await w.chunk(UNKNOWN, 0, randomBytes(1000));
    expect([unknown.statusCode, refused(unknown).notice]).toEqual([404, 'upload_not_found']);
    expect((await w.complete(UNKNOWN)).statusCode).toBe(404);

    // A missing chunk: not complete, and the upload stays so the chunk can still come.
    expect((await w.chunk(uploadId, 0, bytes.subarray(0, 1000))).statusCode).toBe(204);
    expect((await w.chunk(uploadId, 2, bytes.subarray(2000))).statusCode).toBe(204);
    const early = await w.complete(uploadId);
    expect(early.statusCode).toBe(409);
    expect(refused(early)).toEqual({
      notice: 'incomplete',
      message: 'Yükleme tamamlanmadı; eksik parça var.',
    });
    expect(w.reader.seen).toEqual([]);
    expect((await w.chunk(uploadId, 1, bytes.subarray(1000, 2000))).statusCode).toBe(204);
    const done = await w.complete(uploadId);
    expect(done.statusCode, done.body).toBe(201);
    expect(done.json().sha256).toBe(sha(bytes));
    expect(readFileSync(path.join(w.storeDir, done.json().id + '.bin')).equals(bytes)).toBe(true);
  });

  it('keeps nothing of a file the reader refuses', async () => {
    const w = await world({ chunkBytes: 1000 });
    w.reader.verdict = () => ({
      ok: false,
      code: 'invalid',
      message: 'Dosya bir Android uygulaması değil.',
    });
    const begun = await w.begin('bozuk.apk', 1500);
    const { uploadId } = begun.json() as { uploadId: string };
    await w.chunk(uploadId, 0, randomBytes(1000));
    await w.chunk(uploadId, 1, randomBytes(500));
    expect(readdirSync(w.uploadsDir)).toEqual([uploadId + '.part']);
    const done = await w.complete(uploadId);
    expect(done.statusCode).toBe(422);
    expect(refused(done)).toEqual({
      notice: 'invalid',
      message: 'Dosya bir Android uygulaması değil.',
    });
    expect(readdirSync(w.uploadsDir)).toEqual([]);
    expect(w.stored()).toEqual([]);
    expect(await w.list()).toEqual([]);
    expect((await w.complete(uploadId)).statusCode).toBe(404);
    expect(w.app.studio.testApps.openUploads()).toBe(0);
  });

  it('cannot be led outside its own directory', async () => {
    // The data directory lies a few levels deep in a directory of this test's own, so that a
    // file written "two levels up" would still land where the test can see it.
    const root = tempDir();
    const dataDir = path.join(root, 'bir', 'iki', 'veri');
    mkdirSync(dataDir, { recursive: true });
    const w = await world({ chunkBytes: 1000, dataDir });
    const tree = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? tree(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
      );

    // The name is a label: its base name is kept, and no file is ever called by it.
    expect(sanitizeFileName('../../x.apk')).toBe('x.apk');
    expect(sanitizeFileName('C:\\Users\\a\\y.apk')).toBe('y.apk');
    expect(sanitizeFileName('a\x00b\x1f\n.apk')).toBe('ab.apk');
    expect(sanitizeFileName('u'.repeat(400) + '.apk')).toHaveLength(200);
    expect(sanitizeFileName('u'.repeat(400) + '.apk').endsWith('.apk')).toBe(true);
    expect((await w.begin('../../x.aab', 10)).statusCode).toBe(415);
    expect((await w.begin('x.apk/..', 10)).statusCode).toBe(415);
    const bytes = randomBytes(1500);
    const done = await w.upload('../../x.apk', bytes);
    expect(done.statusCode, done.body).toBe(201);
    const app = TestApp.parse(done.json());
    expect(app.fileName).toBe('x.apk');
    expect(w.stored()).toEqual([app.id + '.bin']);
    expect(tree(w.dataDir).filter((file) => /x\.apk/.test(file))).toEqual([]);

    // Ids and chunk numbers are checked before anything touches the disk.
    const { uploadId } = (await w.begin('z.apk', 1500)).json() as { uploadId: string };
    const one = randomBytes(1000);
    const paths = [
      `${BASE}/uploads/..%2F..%2F${app.id}/0`,
      `${BASE}/uploads/%2e%2e%2f%2e%2e%2f${app.id}.bin/0`,
      `${BASE}/uploads/..%2Fuploads%2F${uploadId}/0`,
      `${BASE}/uploads/${uploadId}%2F..%2F${uploadId}/0`,
      `${BASE}/uploads/${uploadId}.part/0`,
      `${BASE}/uploads/${uploadId.toUpperCase()}/0`,
      `${BASE}/uploads/${uploadId}/..%2F0`,
      `${BASE}/uploads/${uploadId}/0%2F..%2F1`,
      `${BASE}/uploads/${uploadId}/-1`,
      `${BASE}/uploads/${uploadId}/1e0`,
      `${BASE}/uploads/${uploadId}/0x1`,
      `${BASE}/uploads/${uploadId}/%20`,
      `${BASE}/uploads/../../${app.id}/0`,
    ];
    for (const url of paths) {
      const response = await w.call(
        'PUT',
        url,
        { ...web(AYSE), 'content-type': 'application/octet-stream' },
        one,
      );
      expect([400, 404], url + ' ' + String(response.statusCode)).toContain(response.statusCode);
    }
    for (const url of [
      `${BASE}/uploads/..%2F..%2F${app.id}/complete`,
      `${BASE}/uploads/${uploadId}%2F/complete`,
    ])
      expect([400, 404], url).toContain((await w.call('POST', url, web(AYSE))).statusCode);
    for (const url of [
      `${BASE}/..%2F${app.id}`,
      `${BASE}/${app.id}.bin`,
      `${BASE}/uploads%2F${uploadId}.part`,
    ])
      expect([400, 404], url).toContain((await w.call('DELETE', url, web(AYSE))).statusCode);

    // Nothing moved: the stored app is whole, the open upload is untouched, nothing new anywhere.
    expect(readFileSync(path.join(w.storeDir, app.id + '.bin')).equals(bytes)).toBe(true);
    expect(w.stored()).toEqual([app.id + '.bin']);
    expect(readdirSync(w.uploadsDir)).toEqual([uploadId + '.part']);
    expect(
      readFileSync(path.join(w.uploadsDir, uploadId + '.part')).equals(Buffer.alloc(1500)),
    ).toBe(true);
    expect(
      tree(root).filter(
        (file) => !file.startsWith(w.storeDir + path.sep) && /\.(apk|bin|part)$/.test(file),
      ),
    ).toEqual([]);
    expect(readdirSync(root)).toEqual(['bir']);
    expect(readdirSync(path.join(root, 'bir'))).toEqual(['iki']);
    expect(readdirSync(path.join(root, 'bir', 'iki'))).toEqual(['veri']);
  });

  it('keeps the newest versions of one app and deletes the oldest, file and row', async () => {
    const { logger, lines } = await captureLogger();
    const w = await world({ chunkBytes: 1000, logger });
    const ids: string[] = [];
    for (const version of ['1.0.0', '1.0.1', '1.0.2']) {
      w.clock.now += 60_000;
      w.reader.verdict = android(version);
      const done = await w.upload(`ornek-${version}.apk`, randomBytes(1200));
      expect(done.statusCode, done.body).toBe(201);
      ids.push(done.json().id as string);
    }
    // Another app and another platform's app of the same id do not count.
    w.clock.now += 60_000;
    w.reader.verdict = android('9.9.9', 'com.example.other');
    const other = (await w.upload('baska.apk', randomBytes(1200))).json().id as string;
    w.reader.verdict = () => ({
      ok: true,
      app: {
        platform: 'ios',
        name: 'Ornek',
        package: 'com.example.app',
        version: '1.0.0',
        build: '1',
      },
    });
    const ios = (await w.upload('Ornek.zip', randomBytes(1200))).json().id as string;
    expect(w.stored().sort()).toEqual([...ids, other, ios].map((id) => id + '.bin').sort());

    w.clock.now += 60_000;
    w.reader.verdict = android('1.0.3');
    const fourth = await w.upload('ornek-1.0.3.apk', randomBytes(1200));
    expect(fourth.statusCode, fourth.body).toBe(201);
    const newest = fourth.json().id as string;

    const kept = (await w.list()).map((app) => app.id);
    expect(kept).toEqual([newest, ios, other, ids[2], ids[1]]);
    expect(kept.filter((id) => [...ids, newest].includes(id))).toHaveLength(TEST_APP_VERSIONS_KEPT);
    expect(existsSync(path.join(w.storeDir, ids[0] + '.bin'))).toBe(false);
    expect(w.stored().sort()).toEqual(kept.map((id) => id + '.bin').sort());
    expect(w.app.studio.testApps.get(ids[0] as string)).toBeNull();
    expect(w.app.studio.testApps.latestFor('android')?.id).toBe(newest);
    expect(w.app.studio.testApps.latestFor('ios')?.id).toBe(ios);
    // The delete the limit caused is on record like any other.
    expect(
      lines
        .filter((line) => line.event === 'test_app.deleted')
        .map((line) => [line.testAppId, line.reason, line.version]),
    ).toEqual([[ids[0], 'version_limit', '1.0.0']]);
  });

  it('answers the same file of the same app with the record it already has', async () => {
    const w = await world({ chunkBytes: 1000 });
    const bytes = randomBytes(2300);
    const first = await w.upload('ornek.apk', bytes);
    expect(first.statusCode).toBe(201);
    w.clock.now += 5 * 60_000;
    const again = await w.upload('baska-ad.apk', bytes, BORA, [2, 1, 0]);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(await w.list()).toHaveLength(1);
    expect(w.stored()).toEqual([first.json().id + '.bin']);
    expect(readdirSync(w.uploadsDir)).toEqual([]);
    // The same bytes as another app are another record.
    w.reader.verdict = android('1.0.0', 'com.example.other');
    expect((await w.upload('ornek.apk', bytes)).statusCode).toBe(201);
    expect(await w.list()).toHaveLength(2);
  });

  it('removes a half-finished upload an hour after it began', async () => {
    const w = await world({ chunkBytes: 1000 });
    const old = (await w.begin('eski.apk', 2500)).json() as { uploadId: string };
    expect((await w.chunk(old.uploadId, 0, randomBytes(1000))).statusCode).toBe(204);
    w.clock.now += UPLOAD_TTL_MS - 1;
    const young = (await w.begin('yeni.apk', 2500)).json() as { uploadId: string };
    // Not yet: the first one is a millisecond short of its hour.
    expect(readdirSync(w.uploadsDir).sort()).toEqual(
      [old.uploadId + '.part', young.uploadId + '.part'].sort(),
    );
    w.clock.now += 1;
    // Each new upload sweeps.
    const third = (await w.begin('ucuncu.apk', 2500)).json() as { uploadId: string };
    expect(readdirSync(w.uploadsDir).sort()).toEqual(
      [young.uploadId + '.part', third.uploadId + '.part'].sort(),
    );
    const gone = await w.chunk(old.uploadId, 1, randomBytes(1000));
    expect([gone.statusCode, refused(gone).notice]).toEqual([404, 'upload_not_found']);
    expect((await w.complete(old.uploadId)).statusCode).toBe(404);
    expect((await w.chunk(young.uploadId, 0, randomBytes(1000))).statusCode).toBe(204);
    // The timer's sweep is the same one.
    w.clock.now += UPLOAD_TTL_MS;
    expect(await w.app.studio.testApps.sweep()).toBe(2);
    expect(readdirSync(w.uploadsDir)).toEqual([]);
    expect(w.app.studio.testApps.openUploads()).toBe(0);
  });

  it('removes at start-up what an earlier process left unfinished', async () => {
    const dataDir = tempDir();
    const uploads = path.join(dataDir, 'test-apps', 'uploads');
    mkdirSync(uploads, { recursive: true });
    writeFileSync(path.join(uploads, UNKNOWN + '.part'), randomBytes(100));
    const w = await world({ dataDir });
    expect(readdirSync(w.uploadsDir)).toEqual([]);
    expect((await w.complete(UNKNOWN)).statusCode).toBe(404);
  });

  it('limits the uploads open at once, per person and in all', async () => {
    const w = await world({ chunkBytes: 1000 });
    for (let i = 0; i < 3; i += 1) expect((await w.begin('a.apk', 100)).statusCode).toBe(201);
    const busy = await w.begin('a.apk', 100);
    expect(busy.statusCode).toBe(429);
    expect(refused(busy)).toEqual({
      notice: 'busy',
      message: 'Süren başka yüklemeler var; bitmelerini bekle.',
    });
    // Somebody else still uploads; in all there are ten places.
    for (const who of [BORA, 'cem@example.test'])
      for (let i = 0; i < 3; i += 1)
        expect((await w.begin('a.apk', 100, who)).statusCode).toBe(201);
    expect((await w.begin('a.apk', 100, 'deniz@example.test')).statusCode).toBe(201);
    expect((await w.begin('a.apk', 100, 'deniz@example.test')).statusCode).toBe(429);
    expect(w.app.studio.testApps.openUploads()).toBe(10);
    // A finished upload frees its place.
    w.clock.now += UPLOAD_TTL_MS;
    expect((await w.begin('a.apk', 100)).statusCode).toBe(201);
    expect(w.app.studio.testApps.openUploads()).toBe(1);
  });
});

describe('K-391: the bridge downloads a test app', () => {
  it('opens only to a bridge session, and sends the file as it is', async () => {
    const w = await world();
    const bytes = randomBytes(TEST_APP_CHUNK_BYTES + 4321);
    const app = TestApp.parse((await w.upload('ornek.apk', bytes)).json());
    const url = `${BRIDGE}/apps/${app.id}`;

    // Nobody, the web sign-in alone, a personal MCP key alone, a made-up session.
    expect((await w.call('GET', url)).statusCode).toBe(401);
    expect((await w.call('GET', url, web(AYSE))).statusCode).toBe(401);
    const key = (await w.call('POST', '/api/me/mcp-key', web(BORA))).json().key as string;
    expect((await w.call('GET', url, bearer(key))).statusCode).toBe(401);
    expect((await w.call('GET', url, { ...web(BORA), ...bearer(key) })).statusCode).toBe(401);
    expect((await w.call('GET', url, bearer('dbs_' + 'x'.repeat(43)))).statusCode).toBe(401);
    // Without a session nothing is said about which ids exist.
    expect((await w.call('GET', `${BRIDGE}/apps/${UNKNOWN}`)).statusCode).toBe(401);

    const session = await w.session(AYSE);
    const got = await w.call('GET', url, bearer(session));
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('application/octet-stream');
    expect(got.headers['content-length']).toBe(String(bytes.length));
    expect(got.headers['cache-control']).toBe('no-store');
    expect(got.headers['content-encoding']).toBeUndefined();
    expect(got.rawPayload.equals(bytes)).toBe(true);

    for (const id of [UNKNOWN, '..%2F..%2Fstudio.db', app.id + '.bin', `..%2Fuploads%2F${app.id}`])
      expect((await w.call('GET', `${BRIDGE}/apps/${id}`, bearer(session))).statusCode, id).toBe(
        404,
      );
    // The session of a web-signed-in person does not open the shared list's own routes.
    expect((await w.call('GET', BASE, bearer(session))).statusCode).toBe(401);
    // A deleted app is gone for the bridge too.
    expect((await w.call('DELETE', `${BASE}/${app.id}`, web(AYSE))).statusCode).toBe(204);
    expect((await w.call('GET', url, bearer(session))).statusCode).toBe(404);
    // A session that ended opens nothing.
    expect((await w.call('DELETE', BRIDGE + '/sessions/current', bearer(session))).statusCode).toBe(
      204,
    );
    expect((await w.call('GET', url, bearer(session))).statusCode).toBe(401);
  });

  it('does not exist where the installation has no bridge', async () => {
    const { app } = await startApp({
      testApps: {
        inspect: async () => android('1.0.0')('', ''),
        freeBytes: async () => 10 * 1024 * 1024 * 1024,
        chunkBytes: 1000,
      },
    });
    // Locally nobody signs in: the list works and the uploader is unknown.
    const bytes = randomBytes(700);
    const begun = await app.inject({
      method: 'POST',
      url: BASE + '/uploads',
      payload: { fileName: 'ornek.apk', sizeBytes: bytes.length },
    });
    expect(begun.statusCode, begun.body).toBe(201);
    const { uploadId } = begun.json() as { uploadId: string };
    await app.inject({
      method: 'PUT',
      url: `${BASE}/uploads/${uploadId}/0`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: bytes,
    });
    const done = await app.inject({ method: 'POST', url: `${BASE}/uploads/${uploadId}/complete` });
    expect(done.statusCode, done.body).toBe(201);
    expect(TestApp.parse(done.json()).uploadedBy).toBeNull();
    const got = await app.inject({
      method: 'GET',
      url: `${BRIDGE}/apps/${done.json().id as string}`,
      headers: bearer('dbs_' + 'x'.repeat(43)),
    });
    expect(got.statusCode).toBe(404);
  });
});

describe('K-391: the setting', () => {
  it('STUDIO_TEST_APPS_MAX_BYTES defaults to 5 GB and is at least one file', () => {
    expect(loadConfig({}).testAppsMaxBytes).toBe(5 * 1024 * 1024 * 1024);
    expect(
      loadConfig({ STUDIO_TEST_APPS_MAX_BYTES: String(TEST_APP_MAX_BYTES) }).testAppsMaxBytes,
    ).toBe(TEST_APP_MAX_BYTES);
    expect(() =>
      loadConfig({ STUDIO_TEST_APPS_MAX_BYTES: String(TEST_APP_MAX_BYTES - 1) }),
    ).toThrow(/STUDIO_TEST_APPS_MAX_BYTES/);
    expect(() => loadConfig({ STUDIO_TEST_APPS_MAX_BYTES: 'çok' })).toThrow(
      /STUDIO_TEST_APPS_MAX_BYTES/,
    );
  });
});
