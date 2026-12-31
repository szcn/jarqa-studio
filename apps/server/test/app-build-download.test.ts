import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { mkdir, open, rename, writeFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CachedApkDownloader } from '../src/app-builds/download.ts';
import {
  BitriseError,
  DownloadError,
  type ApkDownloaderOptions,
  type DownloadAddress,
} from '../src/app-builds/types.ts';

/* The real disk, except for the one call a test makes fail (`mock…Once`). */
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof FsPromises>();
  return {
    ...real,
    mkdir: vi.fn(real.mkdir),
    open: vi.fn(real.open),
    rename: vi.fn(real.rename),
    writeFile: vi.fn(real.writeFile),
  };
});

/* Every id, address and file here is made up. The file server listens on port 0. */
const A = 'a1b2c3d4e5f60718';
const B = 'b1b2c3d4e5f60718';
const C = 'c1b2c3d4-e5f6-0718-9abc-def012345678';
/** Stands for the signature in a download address: it may never show up anywhere. */
const SECRET = 'uydurmaimza4711';
const HOST = 'storage.googleapis.com';
const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 29, 9);
const APK = Buffer.from('uydurma apk içeriği '.repeat(500));

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'studio-apk-'));
  dirs.push(dir);
  return dir;
};

type Answer = (response: ServerResponse, count: number) => void | Promise<void>;

/** Bitrise's file server. `answer` gets the request's number, from 1. */
async function fileServer(answer: Answer = (response) => void response.end(APK)) {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url ?? '', headers: request.headers });
    void answer(response, seen.length);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const address = (sizeBytes = APK.length, file = 'app.apk'): DownloadAddress => ({
    url: `http://127.0.0.1:${port}/${file}?X-Goog-Signature=${SECRET}`,
    sizeBytes,
  });
  return { seen, address };
}

function cache(overrides: Partial<ApkDownloaderOptions> = {}) {
  const dir = path.join(tempDir(), 'app-builds');
  const inUse = new Set<string>();
  const clock = { now: START };
  const downloader = new CachedApkDownloader({
    dir,
    maxBytes: 1_000_000,
    maxAgeMs: 14 * DAY,
    allowedHosts: [HOST],
    allowLoopback: true,
    inUse: () => inUse,
    now: () => clock.now,
    ...overrides,
  });
  const file = (slug: string, name = 'app.apk') => path.join(dir, slug, name);
  return { dir, inUse, clock, downloader, file };
}

/** The error of a call that must fail, checked to carry no part of the address. */
async function failure(call: Promise<unknown>): Promise<unknown> {
  const error: unknown = await call.then(
    () => expect.fail('hata bekleniyordu'),
    (cause: unknown) => cause,
  );
  const everything = [
    inspect(error, { depth: 10, showHidden: true }),
    error instanceof Error ? error.stack : '',
    JSON.stringify(error),
  ].join('\n');
  expect(everything).not.toContain(SECRET);
  expect(everything).not.toContain('127.0.0.1');
  expect(everything).not.toContain(HOST);
  return error;
}

async function reasonOf(call: Promise<unknown>): Promise<string> {
  const error = await failure(call);
  expect(error).toBeInstanceOf(DownloadError);
  expect((error as DownloadError).code).toBe('indirme_basarisiz');
  return (error as DownloadError).reason;
}

const gate = () => Promise.withResolvers<void>();

/** The default second is too short on a machine that runs the whole suite. */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

/** Sends half of the file, then waits for `release` before the rest. */
function halfway() {
  const started = gate();
  const release = gate();
  const closed = gate();
  const answer: Answer = async (response) => {
    response.on('close', () => closed.resolve());
    response.writeHead(200, { 'content-length': APK.length });
    response.write(APK.subarray(0, APK.length / 2), () => started.resolve());
    await release.promise;
    response.end(APK.subarray(APK.length / 2));
  };
  return { answer, started: started.promise, release: release.resolve, closed: closed.promise };
}

describe('APK indirme', () => {
  it('dosyayı akışla .part olarak yazar, tamamlanınca adını değiştirir ve sha256 verir', async () => {
    const half = halfway();
    const server = await fileServer(half.answer);
    const { downloader, dir, file } = cache();
    const call = downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    await half.started;
    // The first half is on disk while the second has not been sent yet.
    await eventually(() => expect(statSync(file(A, 'app.apk.part')).size).toBe(APK.length / 2));
    expect(existsSync(file(A))).toBe(false);
    half.release();

    expect(await call).toEqual({
      path: path.resolve(file(A)),
      sizeBytes: APK.length,
      sha256: sha256(APK),
      fromCache: false,
    });
    expect(readFileSync(file(A)).equals(APK)).toBe(true);
    expect(readdirSync(path.join(dir, A)).sort()).toEqual(['app.apk', 'app.json']);
    expect(readFileSync(file(A, 'app.json'), 'utf8')).not.toContain(SECRET);
    expect(statSync(path.join(dir, A)).mode & 0o777).toBe(0o700);
    expect(statSync(file(A)).mode & 0o777).toBe(0o600);
  });

  it('ikinci istek önbellekten döner: adres istenmez, sunucuya gidilmez', async () => {
    const server = await fileServer();
    const { downloader } = cache();
    const freshAddress = vi.fn(async () => server.address());
    const first = await downloader.download({ artifactSlug: A, freshAddress });
    const second = await downloader.download({ artifactSlug: A, freshAddress });
    expect(second).toEqual({ ...first, fromCache: true });
    expect(freshAddress).toHaveBeenCalledTimes(1);
    expect(server.seen).toHaveLength(1);
  });

  it('önbellek sunucu yeniden başlayınca da geçerli', async () => {
    const server = await fileServer();
    const { downloader, dir } = cache();
    const first = await downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    const freshAddress = vi.fn(async () => server.address());
    const second = await cache({ dir }).downloader.download({ artifactSlug: A, freshAddress });
    expect(second).toEqual({ ...first, fromCache: true });
    expect(freshAddress).not.toHaveBeenCalled();
  });

  it('dosya isteğinde Authorization başlığı ve çerez yok', async () => {
    const server = await fileServer();
    await cache().downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    expect(server.seen).toHaveLength(1);
    expect(server.seen[0]?.headers).not.toHaveProperty('authorization');
    expect(server.seen[0]?.headers).not.toHaveProperty('cookie');
  });

  it('izinli https sunucusuna yönlendirme izlemeden ve kimlik başlığı olmadan gider', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(APK));
    const { downloader } = cache({ fetch, allowLoopback: false });
    const url = `https://${HOST}/dosya?X-Goog-Signature=${SECRET}`;
    await downloader.download({
      artifactSlug: A,
      freshAddress: async () => ({ url, sizeBytes: APK.length }),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [target, init] = fetch.mock.calls[0]!;
    expect(String(target)).toBe(url);
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
  });

  it.each([
    ['http, izinli ad', `http://${HOST}/a`],
    ['başka sunucu', 'https://ornek.com/a'],
    ['izinli adla başlayan başka sunucu', `https://${HOST}.ornek.com/a`],
    ['alt alan adı', `https://a.${HOST}/a`],
    ['adreste kullanıcı bilgisi', `https://biri:${SECRET}@${HOST}/a`],
    ['başka port', `https://${HOST}:8443/a`],
    ['https yerel adres', 'https://127.0.0.1/a'],
    ['localhost adı', 'http://localhost:80/a'],
    ['dosya', 'file:///etc/hosts'],
    ['adres değil', SECRET],
  ])('izinsiz sunucuya istek atılmaz: %s', async (_name, url) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(APK));
    const { downloader, dir } = cache({ fetch });
    const call = downloader.download({
      artifactSlug: A,
      freshAddress: async () => ({ url, sizeBytes: APK.length }),
    });
    expect(await reasonOf(call)).toBe('izinsiz_sunucu');
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(path.join(dir, A))).toBe(false);
  });

  it('yerel adres yalnız test kipinde kabul edilir', async () => {
    const server = await fileServer();
    const call = cache({ allowLoopback: false }).downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    expect(await reasonOf(call)).toBe('izinsiz_sunucu');
    expect(server.seen).toHaveLength(0);
  });

  it('yönlendirme izlenmez', async () => {
    const target = await fileServer();
    const server = await fileServer((response) => {
      response.writeHead(302, { location: target.address().url }).end();
    });
    const { downloader, dir } = cache();
    const freshAddress = vi.fn(async () => server.address());
    expect(await reasonOf(downloader.download({ artifactSlug: A, freshAddress }))).toBe(
      'yonlendirme',
    );
    expect(target.seen).toHaveLength(0);
    expect(freshAddress).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(dir, A))).toBe(false);
  });

  it.each([400, 401, 403])('süresi dolmuş adres (%i) bir kez yenilenir', async (status) => {
    const server = await fileServer((response, count) => {
      if (count === 1) response.writeHead(status).end(`<Details>${SECRET}</Details>`);
      else response.end(APK);
    });
    const freshAddress = vi
      .fn<() => Promise<DownloadAddress>>()
      .mockResolvedValueOnce(server.address(APK.length, 'eski.apk'))
      .mockResolvedValueOnce(server.address(APK.length, 'yeni.apk'));
    const apk = await cache().downloader.download({ artifactSlug: A, freshAddress });
    expect(apk).toMatchObject({ sha256: sha256(APK), fromCache: false });
    expect(freshAddress).toHaveBeenCalledTimes(2);
    expect(server.seen.map(({ url }) => url.split('?')[0])).toEqual(['/eski.apk', '/yeni.apk']);
  });

  it('yenilenen adres de reddedilirse üçüncü kez denenmez', async () => {
    const server = await fileServer((response) => void response.writeHead(400).end());
    const { downloader, dir } = cache();
    const freshAddress = vi.fn(async () => server.address());
    expect(await reasonOf(downloader.download({ artifactSlug: A, freshAddress }))).toBe(
      'adres_suresi_doldu',
    );
    expect(freshAddress).toHaveBeenCalledTimes(2);
    expect(server.seen).toHaveLength(2);
    expect(existsSync(path.join(dir, A))).toBe(false);
  });

  it('yenilenen adres de denetlenir', async () => {
    const server = await fileServer((response) => void response.writeHead(403).end());
    const freshAddress = vi
      .fn<() => Promise<DownloadAddress>>()
      .mockResolvedValueOnce(server.address())
      .mockResolvedValueOnce({ url: 'https://ornek.com/a', sizeBytes: APK.length });
    const call = cache().downloader.download({ artifactSlug: A, freshAddress });
    expect(await reasonOf(call)).toBe('izinsiz_sunucu');
  });

  it.each([204, 206, 404, 500, 503])('yanıt %i ise adres yenilenmez', async (status) => {
    const server = await fileServer((response) => void response.writeHead(status).end());
    const freshAddress = vi.fn(async () => server.address());
    const call = cache().downloader.download({ artifactSlug: A, freshAddress });
    expect(await reasonOf(call)).toBe('http');
    expect(freshAddress).toHaveBeenCalledTimes(1);
    expect(server.seen).toHaveLength(1);
  });

  it('kısa dosya boyut_tutmadi verir; iz kalmaz, sonraki istek yeniden indirir', async () => {
    const server = await fileServer((response, count) => {
      response.write(APK.subarray(0, 100));
      response.end(count === 1 ? undefined : APK.subarray(100));
    });
    const { downloader, dir } = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    expect(await reasonOf(downloader.download(request))).toBe('boyut_tutmadi');
    expect(existsSync(path.join(dir, A))).toBe(false);
    expect(await downloader.download(request)).toMatchObject({ fromCache: false });
  });

  it('bildirilenden uzun dosyada sınır aşılınca durur, sonunu beklemez', async () => {
    const closed = gate();
    // Never ends: only a client that stops reading by itself gets out.
    const server = await fileServer((response) => {
      let open = true;
      response.on('close', () => {
        open = false;
        closed.resolve();
      });
      const more = () => {
        while (open && response.write(APK));
      };
      response.on('drain', more);
      more();
    });
    const { downloader, dir } = cache();
    const call = downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    expect(await reasonOf(call)).toBe('boyut_tutmadi');
    await closed.promise;
    expect(existsSync(path.join(dir, A))).toBe(false);
  });

  it('önbellek sınırından büyük dosya hiç istenmez; sınıra eşit dosya iner', async () => {
    const server = await fileServer();
    const small = cache({ maxBytes: APK.length - 1 }).downloader;
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    expect(await reasonOf(small.download(request))).toBe('cok_buyuk');
    expect(server.seen).toHaveLength(0);
    const exact = cache({ maxBytes: APK.length }).downloader;
    expect(await exact.download(request)).toMatchObject({ sizeBytes: APK.length });
  });

  it.each([0, -1, 1.5, Number.NaN])('geçersiz boyutla (%d) istek atılmaz', async (sizeBytes) => {
    const server = await fileServer();
    const call = cache().downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(sizeBytes),
    });
    expect(await reasonOf(call)).toBe('boyut_tutmadi');
    expect(server.seen).toHaveLength(0);
  });

  it('yarıda kopan bağlantı ve kapalı sunucu ag verir; hata adresi taşımaz', async () => {
    const server = await fileServer((response) => {
      response.writeHead(200, { 'content-length': APK.length });
      response.write(APK.subarray(0, 100), () => response.destroy());
    });
    const { downloader, dir } = cache();
    const cut = downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    expect(await reasonOf(cut)).toBe('ag');
    expect(existsSync(path.join(dir, A))).toBe(false);

    const gone = await fileServer();
    const closed = servers.pop()!;
    await new Promise((resolve) => closed.close(resolve));
    const refused = downloader.download({
      artifactSlug: A,
      freshAddress: async () => gone.address(),
    });
    expect(await reasonOf(refused)).toBe('ag');
  });

  it('önbellek dizininin yerinde dosya varsa istek atılmadan disk verir', async () => {
    const server = await fileServer();
    const blocked = path.join(tempDir(), 'dosya');
    writeFileSync(blocked, '');
    const call = cache({ dir: blocked }).downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    expect(await reasonOf(call)).toBe('disk');
    expect(server.seen).toHaveLength(0);
  });

  it.each([
    '',
    '.',
    '..',
    '../../../etc',
    `../${A}`,
    `${A}/..`,
    `${A}\n`,
    `${A}\0`,
    A.toUpperCase(),
    'kisa',
    'a'.repeat(65),
  ])('geçersiz artifact kimliği diske ve ağa ulaşmaz: %j', async (artifactSlug) => {
    const { downloader, dir } = cache();
    const freshAddress = vi.fn(async () => ({ url: `https://${HOST}/a`, sizeBytes: 1 }));
    await reasonOf(downloader.download({ artifactSlug, freshAddress }));
    expect(freshAddress).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
  });
});

describe('indirme sırasında disk hatası', () => {
  const diskError = (code: string) => Object.assign(new Error(`${code}: uydurma`), { code });

  /** Runs `change` on the handle of the next file that is opened: the `.part` file. */
  function onPartHandle(change: (handle: FsPromises.FileHandle) => void): void {
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      expect(String(args[0])).toMatch(/app\.apk\.part$/);
      const real = await vi.importActual<typeof FsPromises>('node:fs/promises');
      const handle = await real.open(...args);
      change(handle);
      return handle;
    });
  }

  it('indirme sürerken disk dolarsa iki bekleyen de disk alır, bağlantı kapanır, iz kalmaz', async () => {
    const started = gate();
    const more = gate();
    const closed = gate();
    // The first answer never ends by itself: it closes only when the client leaves.
    const server = await fileServer(async (response, count) => {
      if (count > 1) return void response.end(APK);
      response.on('close', () => closed.resolve());
      response.writeHead(200, { 'content-length': APK.length });
      response.write(APK.subarray(0, 4000), () => started.resolve());
      await more.promise;
      response.write(APK.subarray(4000, 8000));
    });
    let full = false;
    let refused = 0;
    onPartHandle((handle) => {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (...args) => {
        if (!full) return write(...args);
        refused += 1;
        throw diskError('ENOSPC');
      };
    });
    const { downloader, dir, file } = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    const calls = [downloader.download(request), downloader.download({ ...request })];
    await started.promise;
    await eventually(() => expect(statSync(file(A, 'app.apk.part')).size).toBe(4000));
    full = true;
    more.resolve();

    for (const call of calls) expect(await reasonOf(call)).toBe('disk');
    expect(refused).toBe(1);
    expect(existsSync(path.join(dir, A))).toBe(false);
    await closed.promise;
    expect(server.seen).toHaveLength(1);

    expect(await downloader.download(request)).toMatchObject({
      sha256: sha256(APK),
      fromCache: false,
    });
    expect(readFileSync(file(A)).equals(APK)).toBe(true);
    expect(readdirSync(path.join(dir, A)).sort()).toEqual(['app.apk', 'app.json']);
  });

  it('yarım dosya hiç açılamazsa disk verir ve okunmamış yanıtın bağlantısını kapatır', async () => {
    const closed = gate();
    // Never ends by itself, and nobody has begun to read it when the file cannot be opened.
    const server = await fileServer((response, count) => {
      if (count > 1) return void response.end(APK);
      response.on('close', () => closed.resolve());
      response.writeHead(200, { 'content-length': APK.length });
      response.write(APK.subarray(0, 4000));
    });
    const { downloader, dir } = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    vi.mocked(open).mockRejectedValueOnce(diskError('ENOSPC'));
    expect(await reasonOf(downloader.download(request))).toBe('disk');
    expect(server.seen).toHaveLength(1);
    await closed.promise;
    expect(existsSync(path.join(dir, A))).toBe(false);
    expect(await downloader.download(request)).toMatchObject({
      sha256: sha256(APK),
      fromCache: false,
    });
  });

  it.each<[string, (failed: () => void) => void]>([
    [
      'klasör açılamazsa',
      (failed) =>
        vi.mocked(mkdir).mockImplementationOnce(async () => {
          failed();
          throw diskError('EACCES');
        }),
    ],
    [
      'yarım dosya kapatılırken hata çıkarsa',
      (failed) =>
        onPartHandle((handle) => {
          const close = handle.close.bind(handle);
          handle.close = async () => {
            await close();
            failed();
            throw diskError('EIO');
          };
        }),
    ],
    [
      'özet kaydı yazılamazsa',
      (failed) =>
        vi.mocked(writeFile).mockImplementationOnce(async (target) => {
          expect(String(target)).toMatch(/app\.json$/);
          failed();
          throw diskError('ENOSPC');
        }),
    ],
    [
      'inen dosya son adını alamazsa',
      (failed) =>
        vi.mocked(rename).mockImplementationOnce(async (from, to) => {
          // The whole file is there and only its name is missing.
          expect(readFileSync(String(from)).equals(APK)).toBe(true);
          expect([from, to].map((name) => path.basename(String(name)))).toEqual([
            'app.apk.part',
            'app.apk',
          ]);
          failed();
          throw diskError('EIO');
        }),
    ],
  ])('%s disk verir; iz kalmaz, sonraki istek temiz başlar', async (_name, breakDisk) => {
    const server = await fileServer();
    const { downloader, dir, file } = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    const failed = vi.fn();
    breakDisk(failed);
    expect(await reasonOf(downloader.download(request))).toBe('disk');
    expect(failed).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(dir, A))).toBe(false);

    expect(await downloader.download(request)).toMatchObject({
      sha256: sha256(APK),
      fromCache: false,
    });
    expect(readFileSync(file(A)).equals(APK)).toBe(true);
    expect(readdirSync(path.join(dir, A)).sort()).toEqual(['app.apk', 'app.json']);
  });
});

describe('bozulmuş önbellek dosyası', () => {
  const flipped = Buffer.from(APK);
  flipped[0]! ^= 1;

  it.each<[string, (file: (slug: string, name?: string) => string) => void]>([
    ['içeriği değişmiş, boyutu aynı', (file) => writeFileSync(file(A), flipped)],
    ['kısalmış', (file) => truncateSync(file(A), 10)],
    ['silinmiş', (file) => rmSync(file(A))],
    ['özet kaydı silinmiş', (file) => rmSync(file(A, 'app.json'))],
    ['özet kaydı yarım', (file) => truncateSync(file(A, 'app.json'), 10)],
    ['özet kaydı boş nesne', (file) => writeFileSync(file(A, 'app.json'), '{}')],
    ['özet kaydı null', (file) => writeFileSync(file(A, 'app.json'), 'null')],
    [
      'yarım dosya kalmış',
      (file) => (rmSync(file(A)), writeFileSync(file(A, 'app.apk.part'), 'x')),
    ],
  ])('%s: verilmez, yeniden indirilir', async (_name, damage) => {
    const server = await fileServer();
    const { downloader, dir, file } = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    await downloader.download(request);
    damage(file);
    expect(await downloader.download(request)).toMatchObject({
      sha256: sha256(APK),
      fromCache: false,
    });
    expect(server.seen).toHaveLength(2);
    expect(readFileSync(file(A)).equals(APK)).toBe(true);
    expect(readdirSync(path.join(dir, A)).sort()).toEqual(['app.apk', 'app.json']);
    expect(await downloader.download(request)).toMatchObject({ fromCache: true });
  });

  it('bozuk dosyanın yerine yenisi inemezse bozuk dosya yine verilmez', async () => {
    const server = await fileServer((response, count) => {
      if (count === 1) response.end(APK);
      else response.writeHead(500).end();
    });
    const { downloader, file } = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    await downloader.download(request);
    writeFileSync(file(A), flipped);
    expect(await reasonOf(downloader.download(request))).toBe('http');
    expect(await reasonOf(downloader.download(request))).toBe('http');
    expect(existsSync(file(A))).toBe(false);
  });

  it('sembolik bağ olan dosya verilmez; bağın gösterdiği dosyaya dokunulmaz', async () => {
    const server = await fileServer();
    const { downloader, file } = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    await downloader.download(request);
    const outside = path.join(tempDir(), 'dis.apk');
    writeFileSync(outside, APK);
    rmSync(file(A));
    symlinkSync(outside, file(A));
    expect(await downloader.download(request)).toMatchObject({ fromCache: false });
    expect(lstatSync(file(A)).isFile()).toBe(true);
    expect(readFileSync(outside).equals(APK)).toBe(true);
  });

  it('sembolik bağ olan artifact klasörüne yazılmaz, oradan okunmaz', async () => {
    const server = await fileServer();
    const outer = cache();
    const request = { artifactSlug: A, freshAddress: async () => server.address() };
    await outer.downloader.download(request);
    const { downloader, dir } = cache();
    mkdirSync(dir);
    symlinkSync(path.join(outer.dir, A), path.join(dir, A));
    expect(await reasonOf(downloader.download(request))).toBe('disk');
    expect(server.seen).toHaveLength(1);
    expect(readdirSync(path.join(outer.dir, A)).sort()).toEqual(['app.apk', 'app.json']);
  });
});

describe('eşzamanlı istek ve iptal', () => {
  it('aynı dosyayı isteyen iki çağıran tek indirmeyi paylaşır', async () => {
    const half = halfway();
    const server = await fileServer(half.answer);
    const { downloader } = cache();
    const firstAddress = vi.fn(async () => server.address());
    const secondAddress = vi.fn(async () => server.address());
    const first = downloader.download({ artifactSlug: A, freshAddress: firstAddress });
    await half.started;
    const second = downloader.download({ artifactSlug: A, freshAddress: secondAddress });
    half.release();
    expect(await second).toEqual(await first);
    expect(await first).toMatchObject({ sha256: sha256(APK), fromCache: false });
    expect(server.seen).toHaveLength(1);
    expect(firstAddress).toHaveBeenCalledTimes(1);
    expect(secondAddress).not.toHaveBeenCalled();
  });

  it('farklı dosyalar birbirini beklemez', async () => {
    const half = halfway();
    const slow = await fileServer(half.answer);
    const quick = await fileServer();
    const { downloader } = cache();
    const first = downloader.download({
      artifactSlug: A,
      freshAddress: async () => slow.address(),
    });
    await half.started;
    await downloader.download({ artifactSlug: B, freshAddress: async () => quick.address() });
    half.release();
    await first;
  });

  it('freshAddress hatası iki çağırana da olduğu gibi çıkar; sonraki istek yeniden dener', async () => {
    const server = await fileServer();
    const { downloader, dir } = cache();
    const error = new BitriseError('artifact_yok', 'dosya_yok');
    const freshAddress = vi
      .fn<() => Promise<DownloadAddress>>()
      .mockRejectedValueOnce(error)
      .mockImplementation(async () => server.address());
    const calls = [
      downloader.download({ artifactSlug: A, freshAddress }),
      downloader.download({ artifactSlug: A, freshAddress }),
    ];
    for (const call of calls) expect(await failure(call)).toBe(error);
    expect(freshAddress).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(dir, A))).toBe(false);
    expect(await downloader.download({ artifactSlug: A, freshAddress })).toMatchObject({
      fromCache: false,
    });
  });

  it('yenileme sırasında çıkan freshAddress hatası da olduğu gibi çıkar', async () => {
    const server = await fileServer((response) => void response.writeHead(403).end());
    const error = new BitriseError('yetki_yok', 'yetki');
    const freshAddress = vi
      .fn<() => Promise<DownloadAddress>>()
      .mockResolvedValueOnce(server.address())
      .mockRejectedValueOnce(error);
    const call = cache().downloader.download({ artifactSlug: A, freshAddress });
    expect(await failure(call)).toBe(error);
  });

  it('tek çağıran vazgeçince indirme durur ve yarım dosya silinir', async () => {
    const half = halfway();
    const server = await fileServer(half.answer);
    const { downloader, dir } = cache();
    const controller = new AbortController();
    const call = downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
      signal: controller.signal,
    });
    await half.started;
    controller.abort();
    expect(await reasonOf(call)).toBe('iptal');
    // The rest was never released: the connection closes because the client left.
    await half.closed;
    await eventually(() => expect(existsSync(path.join(dir, A))).toBe(false));
  });

  it('iki çağırandan biri vazgeçince hemen iptal alır, indirme öbürü için sürer', async () => {
    const half = halfway();
    const server = await fileServer(half.answer);
    const { downloader } = cache();
    const controller = new AbortController();
    const freshAddress = async () => server.address();
    const leaving = downloader.download({
      artifactSlug: A,
      freshAddress,
      signal: controller.signal,
    });
    const staying = downloader.download({ artifactSlug: A, freshAddress });
    await half.started;
    controller.abort();
    // The download is still halfway.
    expect(await reasonOf(leaving)).toBe('iptal');
    half.release();
    expect(await staying).toMatchObject({ sha256: sha256(APK), fromCache: false });
    expect(server.seen).toHaveLength(1);
  });

  it('iki çağıran da vazgeçince indirme durur', async () => {
    const half = halfway();
    const server = await fileServer(half.answer);
    const { downloader, dir } = cache();
    const controllers = [new AbortController(), new AbortController()];
    const calls = controllers.map(({ signal }) =>
      downloader.download({ artifactSlug: A, freshAddress: async () => server.address(), signal }),
    );
    await half.started;
    for (const controller of controllers) controller.abort();
    for (const call of calls) expect(await reasonOf(call)).toBe('iptal');
    await half.closed;
    await eventually(() => expect(existsSync(path.join(dir, A))).toBe(false));
  });

  it('baştan iptal edilmiş istek hiçbir şey başlatmaz', async () => {
    const { downloader, dir } = cache();
    const freshAddress = vi.fn(async () => ({ url: `https://${HOST}/a`, sizeBytes: 1 }));
    const call = downloader.download({
      artifactSlug: A,
      freshAddress,
      signal: AbortSignal.abort(),
    });
    expect(await reasonOf(call)).toBe('iptal');
    // A job that was started all the same would have made the directory by now.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(freshAddress).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
  });

  it('duran indirmeye katılmaz: hemen ardından gelen istek kendi indirmesini yapar', async () => {
    const half = halfway();
    const server = await fileServer((response, count) =>
      count === 1 ? half.answer(response, count) : void response.end(APK),
    );
    const { downloader, dir } = cache();
    const controller = new AbortController();
    const freshAddress = async () => server.address();
    const left = downloader.download({ artifactSlug: A, freshAddress, signal: controller.signal });
    await half.started;
    controller.abort();
    const calls = [
      downloader.download({ artifactSlug: A, freshAddress }),
      downloader.download({ artifactSlug: A, freshAddress }),
    ];
    expect(await reasonOf(left)).toBe('iptal');
    for (const call of calls) expect(await call).toMatchObject({ sha256: sha256(APK) });
    expect(server.seen).toHaveLength(2);
    expect(readdirSync(path.join(dir, A)).sort()).toEqual(['app.apk', 'app.json']);
  });

  it('duran indirmeyi beklerken vazgeçen de hemen iptal alır', async () => {
    const half = halfway();
    const server = await fileServer(half.answer);
    const { downloader } = cache();
    const controllers = [new AbortController(), new AbortController()];
    const later = vi.fn(async () => server.address());
    const first = downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
      signal: controllers[0]!.signal,
    });
    await half.started;
    controllers[0]!.abort();
    const second = downloader.download({
      artifactSlug: A,
      freshAddress: later,
      signal: controllers[1]!.signal,
    });
    controllers[1]!.abort();
    expect(await reasonOf(first)).toBe('iptal');
    expect(await reasonOf(second)).toBe('iptal');
    expect(later).not.toHaveBeenCalled();
  });

  it('adres beklerken vazgeçilir; sinyale uymayan freshAddress sonraki isteği kilitlemez', async () => {
    const server = await fileServer();
    const { downloader } = cache();
    const controller = new AbortController();
    const asked = gate();
    let shared: AbortSignal | undefined;
    const call = downloader.download({
      artifactSlug: A,
      freshAddress: (signal) => {
        shared = signal;
        asked.resolve();
        return new Promise(() => undefined);
      },
      signal: controller.signal,
    });
    await asked.promise;
    controller.abort();
    expect(await reasonOf(call)).toBe('iptal');
    expect(shared?.aborted).toBe(true);
    const next = downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    expect(await next).toMatchObject({ fromCache: false });
  });

  it('adres, vazgeçmiş olanın değil bekleyen çağıranın fonksiyonuyla yenilenir', async () => {
    const started = gate();
    const release = gate();
    const server = await fileServer(async (response, count) => {
      if (count > 1) return void response.end(APK);
      started.resolve();
      await release.promise;
      response.writeHead(403).end();
    });
    const { downloader } = cache();
    const controller = new AbortController();
    const leaving = vi.fn(async () => server.address());
    const staying = vi.fn(async () => server.address());
    const left = downloader.download({
      artifactSlug: A,
      freshAddress: leaving,
      signal: controller.signal,
    });
    const stayed = downloader.download({ artifactSlug: A, freshAddress: staying });
    await started.promise;
    controller.abort();
    expect(await reasonOf(left)).toBe('iptal');
    release.resolve();
    expect(await stayed).toMatchObject({ sha256: sha256(APK) });
    expect(leaving).toHaveBeenCalledTimes(1);
    expect(staying).toHaveBeenCalledTimes(1);
  });

  it('önbellek dosyası denetlenirken vazgeçilirse sağlam dosya silinmez', async () => {
    const server = await fileServer();
    const { downloader } = cache();
    const freshAddress = async () => server.address();
    await downloader.download({ artifactSlug: A, freshAddress });
    const controller = new AbortController();
    const call = downloader.download({ artifactSlug: A, freshAddress, signal: controller.signal });
    controller.abort();
    expect(await reasonOf(call)).toBe('iptal');
    expect(await downloader.download({ artifactSlug: A, freshAddress })).toMatchObject({
      fromCache: true,
    });
    expect(server.seen).toHaveLength(1);
  });

  it('iş bitince çağıranın sinyalinde dinleyici kalmaz', async () => {
    const server = await fileServer();
    const { downloader } = cache();
    const { signal } = new AbortController();
    const freshAddress = async () => server.address();
    await downloader.download({ artifactSlug: A, freshAddress, signal });
    await downloader.download({ artifactSlug: A, freshAddress, signal });
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });
});

describe('önbellek temizliği', () => {
  /** A cache holding complete files of 100 bytes each; `maxBytes` is given in files. */
  function filled(maxFiles: number, overrides: Partial<ApkDownloaderOptions> = {}) {
    const data = Buffer.alloc(100, 'x');
    const made = cache({
      maxBytes: maxFiles * data.length,
      fetch: async () => new Response(data),
      ...overrides,
    });
    /** Downloads the file, or uses it when it is cached, at `day`. */
    const use = async (slug: string, day: number) => {
      made.clock.now = START + day * DAY;
      return made.downloader.download({
        artifactSlug: slug,
        freshAddress: async () => ({ url: `https://${HOST}/a`, sizeBytes: data.length }),
      });
    };
    const cleanUp = (day: number) => {
      made.clock.now = START + day * DAY;
      return made.downloader.cleanUp();
    };
    const left = () => readdirSync(made.dir).sort();
    return { ...made, use, cleanUp, left };
  }

  it('önce en eski kullanılanı siler, sınıra sığınca durur', async () => {
    const { use, cleanUp, left } = filled(2);
    await use(A, 0);
    await use(B, 1);
    await use(C, 2);
    expect(await use(A, 3)).toMatchObject({ fromCache: true });
    await cleanUp(4);
    expect(left()).toEqual([A, C]);
  });

  it('sınıra tam sığan önbellekten bir şey silmez', async () => {
    const { use, cleanUp, left } = filled(2);
    await use(A, 0);
    await use(B, 1);
    await cleanUp(2);
    expect(left()).toEqual([A, B]);
  });

  it('yarım dosyayı siler; yer açıldığı için tam dosyaya dokunmaz', async () => {
    const { use, cleanUp, left, dir, file } = filled(2);
    await use(A, 0);
    await use(B, 1);
    mkdirSync(path.join(dir, C));
    writeFileSync(file(C, 'app.apk.part'), Buffer.alloc(100));
    await cleanUp(2);
    expect(left()).toEqual([A, B]);
  });

  it('tam dosyanın yanında kalmış yarım dosyayı tek başına siler', async () => {
    const { use, cleanUp, left, file } = filled(2);
    await use(A, 0);
    await use(B, 1);
    writeFileSync(file(A, 'app.apk.part'), Buffer.alloc(100));
    await cleanUp(2);
    expect(left()).toEqual([A, B]);
    expect(existsSync(file(A, 'app.apk.part'))).toBe(false);
    expect(await use(A, 3)).toMatchObject({ fromCache: true });
  });

  it('yaşı dolanı en eski kullanılandan önce siler', async () => {
    const { use, cleanUp, left } = filled(1);
    await use(A, 0);
    await use(B, 5);
    // A is the most recently used one, but it was downloaded more than 14 days ago.
    await use(A, 13);
    await cleanUp(15);
    expect(left()).toEqual([B]);
  });

  it('sınır aşılmasa da yaşı dolanı siler; tam 14 günlük dosya durur', async () => {
    const { use, cleanUp, left } = filled(5);
    await use(A, 0);
    await use(B, 1);
    await cleanUp(14);
    expect(left()).toEqual([A, B]);
    await cleanUp(14.5);
    expect(left()).toEqual([B]);
  });

  it('kullanılan dosyayı ne yaş ne sınır için siler, ama sınıra sayar', async () => {
    const { use, cleanUp, left, inUse } = filled(1);
    await use(A, 0);
    await use(B, 10);
    inUse.add(A);
    await cleanUp(20);
    expect(left()).toEqual([A]);
  });

  it('özet kaydı olmayan dosyayı ve boş klasörü siler', async () => {
    const { use, cleanUp, left, dir, file } = filled(5);
    await use(A, 0);
    await use(B, 0);
    rmSync(file(A, 'app.json'));
    mkdirSync(path.join(dir, C));
    await cleanUp(1);
    expect(left()).toEqual([B]);
  });

  it('süren indirmeye dokunmaz', async () => {
    const half = halfway();
    const server = await fileServer(half.answer);
    const { downloader, dir, file } = cache({ maxBytes: APK.length });
    const call = downloader.download({
      artifactSlug: A,
      freshAddress: async () => server.address(),
    });
    await half.started;
    await eventually(() => expect(existsSync(file(A, 'app.apk.part'))).toBe(true));
    await downloader.cleanUp();
    expect(existsSync(file(A, 'app.apk.part'))).toBe(true);
    half.release();
    const apk = await call;
    expect(readFileSync(apk.path).equals(APK)).toBe(true);
    expect(readdirSync(dir)).toEqual([A]);
  });

  it('temizlikle aynı anda istenen eski dosya, dönen yolda durur', async () => {
    for (const downloadFirst of [true, false]) {
      const { use, clock, downloader } = filled(5);
      await use(A, 0);
      clock.now = START + 20 * DAY;
      const cleaning = downloadFirst ? undefined : downloader.cleanUp();
      const call = use(A, 20);
      await Promise.all([call, cleaning ?? downloader.cleanUp()]);
      expect(existsSync((await call).path)).toBe(true);
    }
  });

  it('ölçüldükten sonra verilen dosyayı, eski ölçüme bakıp silmez', async () => {
    let onFirst: (() => void) | undefined;
    const { use, cleanUp, dir, file } = filled(5, {
      inUse: () => {
        onFirst?.();
        onFirst = undefined;
        return new Set();
      },
    });
    await use(A, 0);
    // Leftovers go first and there are many: A is handed out long before its turn comes.
    for (let i = 10; i < 40; i += 1) {
      mkdirSync(path.join(dir, `d1b2c3d4e5f607${i}`));
      writeFileSync(file(`d1b2c3d4e5f607${i}`, 'app.apk.part'), 'x');
    }
    let call: ReturnType<typeof use> | undefined;
    onFirst = () => (call = use(A, 20));
    await cleanUp(20);
    expect(await call).toMatchObject({ fromCache: true });
    expect(readdirSync(dir)).toEqual([A]);
    expect(existsSync(file(A))).toBe(true);
  });

  it('silinmekte olan dosya istenirse silme biter, dosya yeniden iner', async () => {
    // Without the wait the outcome depends on timing, so one round would prove little.
    for (let round = 0; round < 80; round += 1) {
      let call: ReturnType<typeof use> | undefined;
      let armed = false;
      const { use, cleanUp, file } = filled(5, {
        inUse: () => {
          // Asked right before the deletion starts; the microtask runs right after.
          if (armed) queueMicrotask(() => (call = use(A, 20)));
          armed = false;
          return new Set();
        },
      });
      await use(A, 0);
      armed = true;
      await cleanUp(20);
      expect(await call).toMatchObject({ fromCache: false });
      expect(existsSync(file(A))).toBe(true);
      expect(await use(A, 20)).toMatchObject({ fromCache: true });
    }
  });

  it('yalnız kendi dizinindeki kimlik biçimli klasörlere ve kendi dosyalarına dokunur', async () => {
    const { cleanUp, left, dir, file } = filled(0.5);
    const outside = path.join(tempDir(), 'dis');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'app.apk'), 'dış dosya');
    writeFileSync(path.join(outside, 'app.apk.part'), 'dış dosya');
    mkdirSync(dir, { recursive: true });
    symlinkSync(outside, path.join(dir, A));
    mkdirSync(path.join(dir, 'Baska Klasor'));
    writeFileSync(path.join(dir, 'Baska Klasor', 'app.apk.part'), 'x');
    writeFileSync(path.join(dir, 'b1b2c3d4e5f60799'), 'klasör değil');
    mkdirSync(path.join(dir, C));
    writeFileSync(file(C, 'app.apk.part'), 'x');
    writeFileSync(file(C, 'not.txt'), 'yabancı dosya');
    const inner = path.join(outside, 'app.apk');
    mkdirSync(path.join(dir, B));
    symlinkSync(inner, file(B));

    await cleanUp(30);
    expect(left()).toEqual([A, 'Baska Klasor', 'b1b2c3d4e5f60799', C].sort());
    expect(readdirSync(outside).sort()).toEqual(['app.apk', 'app.apk.part']);
    expect(readdirSync(path.join(dir, 'Baska Klasor'))).toEqual(['app.apk.part']);
    expect(readdirSync(path.join(dir, C))).toEqual(['not.txt']);
  });

  it('dizin henüz yoksa sessizce biter', async () => {
    const { downloader, dir } = cache();
    await downloader.cleanUp();
    expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    'silinemeyen klasör öbürlerini durdurmaz; sonuç yine hatadır',
    async () => {
      const { use, clock, downloader, left, dir } = filled(5);
      await use(A, 0);
      await use(B, 0);
      chmodSync(path.join(dir, A), 0o500);
      clock.now = START + 20 * DAY;
      expect(await reasonOf(downloader.cleanUp())).toBe('disk');
      chmodSync(path.join(dir, A), 0o700);
      expect(left()).toEqual([A]);
      await downloader.cleanUp();
      expect(left()).toEqual([]);
    },
  );
});
