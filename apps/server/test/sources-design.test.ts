import { beforeEach, describe, expect, it } from 'vitest';
import {
  FIGMA_NODE_DOCUMENT,
  MOCK_FIGMA_FILE,
  MOCK_FIGMA_INSTANCE_NODE,
  MOCK_FIGMA_NODE,
  MOCK_FIGMA_TOKEN,
  MOCK_IMAGE_SIGNATURE,
  MOCK_ZEPLIN_PROJECT,
  MOCK_ZEPLIN_SCREEN,
  MOCK_ZEPLIN_PARENT_SECTION,
  MOCK_ZEPLIN_SECTION,
  MOCK_ZEPLIN_SHORT,
  MOCK_ZEPLIN_SHORT_ELSEWHERE,
  MOCK_ZEPLIN_SHORT_SECTION,
  MOCK_ZEPLIN_TOKEN,
  startDesignMock,
  ZEPLIN_VERSION,
} from '../../../tests/fixtures/design-mock/server.ts';
import type { DesignMock } from '../../../tests/fixtures/design-mock/server.ts';
import { safeFileName } from '../src/sources/attachment.ts';
import { publicImageUrl } from '../src/sources/design-http.ts';
import { FIGMA_API, FigmaClient, figmaNodeText } from '../src/sources/figma.ts';
import { SourceError } from '../src/sources/types.ts';
import type { ReadOutcome } from '../src/sources/types.ts';
import { ZEPLIN_API, ZEPLIN_SHORT, ZeplinClient, zeplinLayerText } from '../src/sources/zeplin.ts';
import { onCleanup } from './helpers.ts';

/*
 * K-443: the Figma and Zeplin readers against the local mock. The token goes to the API only; the
 * picture is fetched without it; no output carries a token, a signed address or an identifier.
 */

let mock: DesignMock;
beforeEach(async () => {
  mock = await startDesignMock();
  onCleanup(() => mock.close());
});

const figma = (token: string | null = MOCK_FIGMA_TOKEN): FigmaClient =>
  new FigmaClient({
    apiBase: mock.url,
    testMode: true,
    token: async () => token,
    sleep: async () => undefined,
  });
const zeplin = (token: string | null = MOCK_ZEPLIN_TOKEN): ZeplinClient =>
  new ZeplinClient({
    apiBase: mock.url,
    shortBase: mock.url,
    testMode: true,
    token: async () => token,
    sleep: async () => undefined,
  });

const reasonOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (err) {
    if (err instanceof SourceError) return err.reason;
    throw err;
  }
  throw new Error('okundu; okunmaması bekleniyordu');
};

const textOf = (outcome: ReadOutcome): string =>
  outcome.files
    .filter((file) => typeof file.data === 'string')
    .map((file) => file.data as string)
    .join('\n');

/** Nothing that must stay inside the reader is in what it hands on. */
function expectClean(outcome: ReadOutcome): void {
  const all = `${outcome.name ?? ''}\n${outcome.files.map((f) => f.name).join('\n')}\n${textOf(outcome)}`;
  for (const secret of [
    MOCK_FIGMA_TOKEN,
    MOCK_ZEPLIN_TOKEN,
    MOCK_IMAGE_SIGNATURE,
    MOCK_FIGMA_FILE,
    MOCK_ZEPLIN_PROJECT,
    MOCK_ZEPLIN_SCREEN,
    MOCK_ZEPLIN_SECTION,
    mock.url,
    '127.0.0.1',
  ])
    expect(all, secret).not.toContain(secret);
}

describe('Figma: a link with a node', () => {
  it('writes the picture and the measures', async () => {
    const outcome = await figma().read(
      { fileKey: MOCK_FIGMA_FILE, nodeId: MOCK_FIGMA_NODE, title: 'Odeme' },
      'figma-1',
    );
    expect(outcome.kind).toBe('figma');
    expect(outcome.name).toBe('Ödeme akışı · Ödeme · Sepet özeti');
    expect(outcome.files.map((file) => file.name)).toEqual([
      'figma-1-Ödeme-Sepet-özeti.md',
      'figma-1-Ödeme-Sepet-özeti.png',
    ]);
    const png = outcome.files[1]!.data as Buffer;
    expect(png.readUInt32BE(0)).toBe(0x89504e47);
    expect(outcome.sizeBytes).toBe(png.length);
    const text = textOf(outcome);
    expect(text).toContain('# Figma: Ödeme akışı · Ödeme · Sepet özeti');
    expect(text).toContain('Boyut: 375 × 812 px');
    expect(text).toContain(
      '- "Sepet özeti": Inter 20 px, kalınlık 700, satır 28 px, renk #1A1A1A, 200 × 28 (x 16, y 24)',
    );
    expect(text).toContain('- "Ödemeye geç": Inter 16 px, kalınlık 600, satır 24 px, renk #FFFFFF');
    expect(text).toContain(
      '- FRAME "Ödeme · Sepet özeti": 375 × 812 (x 0, y 0), dolgu #FFFFFF, iç boşluk 24/16/24/16 (üst/sağ/alt/sol), dikey dizilim, aralık 12',
    );
    expect(text).toContain('  - FRAME "Düğme": 343 × 48 (x 16, y 700), dolgu #E02020, köşe 12');
    expect(text).toContain('- #FFFFFF (2 kez)');
    // A hidden layer is not part of the design.
    expect(text).not.toContain('görünmez');
    expectClean(outcome);
  });

  it('sends the token to the API and not to the picture address; two requests in all', async () => {
    const client = figma();
    await client.read(
      { fileKey: MOCK_FIGMA_FILE, nodeId: MOCK_FIGMA_NODE, title: null },
      'figma-1',
    );
    expect(client.requests).toBe(2);
    expect(mock.requests.map(({ service, credential }) => [service, credential])).toEqual([
      ['figma', true],
      ['figma', true],
      ['image', false],
    ]);
    expect(mock.requests[0]!.path).toContain('ids=12%3A34');
    expect(mock.requests[1]!.path).toContain('scale=2');
    expect(mock.requests[1]!.path).toContain('format=png');
    expect(mock.requests.every(({ method }) => method === 'GET')).toBe(true);
  });

  it('reads an instance-internal node id', async () => {
    const outcome = await figma().read(
      { fileKey: MOCK_FIGMA_FILE, nodeId: MOCK_FIGMA_INSTANCE_NODE, title: null },
      'figma-2',
    );
    expect(outcome.files).toHaveLength(2);
    expect(mock.requests[0]!.path).toContain(encodeURIComponent(MOCK_FIGMA_INSTANCE_NODE));
  });

  it('a node the file does not have is "not found"; an unrendered one keeps its measures', async () => {
    expect(
      await reasonOf(figma().read({ fileKey: MOCK_FIGMA_FILE, nodeId: '99:99', title: null }, 'f')),
    ).toBe('not_found');
    mock.failRender(MOCK_FIGMA_NODE);
    const outcome = await figma().read(
      { fileKey: MOCK_FIGMA_FILE, nodeId: MOCK_FIGMA_NODE, title: null },
      'figma-1',
    );
    expect(outcome.files).toHaveLength(1);
    expect(textOf(outcome)).toContain('Görsel: çizilemedi');
  });

  it('a frame Figma cannot draw at twice its size is drawn at its own; if not, its measures stay', async () => {
    const target = { fileKey: MOCK_FIGMA_FILE, nodeId: MOCK_FIGMA_NODE, title: null };
    mock.failScales(2);
    const smaller = await figma().read(target, 'figma-1');
    expect(smaller.files).toHaveLength(2);
    expect(textOf(smaller)).toContain('(1x çizim; ölçüler 1x)');
    mock.failScales(1);
    const undrawn = await figma().read(target, 'figma-1');
    expect(undrawn.files).toHaveLength(1);
    expect(textOf(undrawn)).toContain('Görsel: çizilemedi');
    expect(textOf(undrawn)).toContain('- "Sepet özeti": Inter 20 px');
  });
});

describe('Figma: a link without a node', () => {
  it('lists the frames and draws the first five', async () => {
    const outcome = await figma().read(
      { fileKey: MOCK_FIGMA_FILE, nodeId: null, title: 'Odeme' },
      'figma-1',
    );
    expect(outcome.name).toBe('Ödeme akışı');
    expect(outcome.files.map((file) => file.name)).toEqual([
      'figma-1-Ödeme-akışı.md',
      ...[1, 2, 3, 4, 5].map((n) => `figma-1-Ödeme-akışı-${n}.png`),
    ]);
    expect(outcome.truncated).toBe(true);
    const text = textOf(outcome);
    expect(text).toContain(
      '1. Sepet (sayfa: Ekranlar), 375 × 812 px, görsel: figma-1-Ödeme-akışı-1.png',
    );
    expect(text).toContain('7. Boş sepet (sayfa: Hata durumları), 375 × 812 px');
    expect(text).not.toContain('taslak');
    expect(mock.requests.filter(({ service }) => service === 'image')).toHaveLength(5);
    expectClean(outcome);
  });

  it('a long title: five pictures stay five files, under the names the text gives', async () => {
    mock.setFigmaTitle(
      'İlan Ver · Yeni Akış - Bireysel ve Kurumsal Üyeler için Ödeme Adımları (2026, 3. taslak)',
    );
    const outcome = await figma().read(
      { fileKey: MOCK_FIGMA_FILE, nodeId: null, title: null },
      'figma-10',
    );
    const names = outcome.files.map(({ name }) => name);
    // What the service does to every name before it writes the file.
    expect(names.map((name) => safeFileName(name))).toEqual(names);
    expect(new Set(names).size).toBe(6);
    for (const name of names.slice(1)) expect(textOf(outcome)).toContain(`görsel: ${name}`);
  });
});

describe('Figma and Zeplin: refusals', () => {
  const node = { fileKey: MOCK_FIGMA_FILE, nodeId: MOCK_FIGMA_NODE, title: null };
  const screen = { projectId: MOCK_ZEPLIN_PROJECT, screenId: MOCK_ZEPLIN_SCREEN };

  it('no token: nothing is sent', async () => {
    expect(await reasonOf(figma(null).read(node, 'f'))).toBe('not_connected');
    expect(await reasonOf(zeplin(null).read(screen, 'z'))).toBe('not_connected');
    // A value a header cannot carry is no token either.
    expect(await reasonOf(figma('iki satır\nx').read(node, 'f'))).toBe('not_connected');
    expect(mock.requests).toEqual([]);
  });

  it('a wrong token: Figma answers 403, Zeplin 401', async () => {
    expect(await reasonOf(figma('figd_yanlis').read(node, 'f'))).toBe('no_access');
    expect(await reasonOf(zeplin('yanlis').read(screen, 'z'))).toBe('token_invalid');
    expect(await reasonOf(figma('figd_yanlis').me())).toBe('no_access');
    expect(await reasonOf(zeplin('yanlis').me())).toBe('token_invalid');
  });

  it.each([
    [401, 'token_invalid'],
    [403, 'no_access'],
    [404, 'not_found'],
    [500, 'unavailable'],
  ] as const)('the service answers %i', async (status, reason) => {
    mock.setFigmaMode(status);
    mock.setZeplinMode(status);
    expect(await reasonOf(figma().read(node, 'f'))).toBe(reason);
    expect(await reasonOf(zeplin().read(screen, 'z'))).toBe(reason);
  });

  it('429: one more try after Retry-After, then "rate limited"; a long wait is not waited', async () => {
    mock.setFigmaMode(429);
    const waits: number[] = [];
    const client = new FigmaClient({
      apiBase: mock.url,
      testMode: true,
      token: async () => MOCK_FIGMA_TOKEN,
      sleep: async (ms) => void waits.push(ms),
    });
    expect(await reasonOf(client.read(node, 'f'))).toBe('rate_limited');
    expect(waits).toEqual([1000]);
    expect(client.requests).toBe(2);
    mock.setRetryAfter(120);
    const impatient = figma();
    expect(await reasonOf(impatient.read(node, 'f'))).toBe('rate_limited');
    expect(impatient.requests).toBe(1);
  });

  it('a file or screen that is not there', async () => {
    expect(
      await reasonOf(
        figma().read({ fileKey: 'BaskaDosya1234567890', nodeId: null, title: null }, 'f'),
      ),
    ).toBe('not_found');
    expect(
      await reasonOf(
        zeplin().read({ projectId: MOCK_ZEPLIN_PROJECT, screenId: 'a'.repeat(24) }, 'z'),
      ),
    ).toBe('not_found');
  });
});

describe('Zeplin', () => {
  it('writes the latest version: picture, texts and measures', async () => {
    const outcome = await zeplin().read(
      { projectId: MOCK_ZEPLIN_PROJECT, screenId: MOCK_ZEPLIN_SCREEN },
      'zeplin-1',
    );
    expect(outcome.kind).toBe('zeplin');
    expect(outcome.name).toBe('İlan detayı');
    expect(outcome.files.map((file) => file.name)).toEqual([
      'zeplin-1-İlan-detayı.md',
      'zeplin-1-İlan-detayı.png',
    ]);
    const text = textOf(outcome);
    expect(text).toContain('Görsel: zeplin-1-İlan-detayı.png (2x çizim; ölçüler 1x)');
    expect(text).toContain('Boyut: 360 × 640 px, arka plan #FFFFFF');
    expect(text).toContain(
      '- "2020 model otomobil": Roboto 24 px, kalınlık 700, satır 32 px, renk #212121, 300 × 32 (x 16, y 24)',
    );
    expect(text).toContain(
      '  - shape "Fiyat kutusu": 200 × 40 (x 16, y 64), dolgu #E02020, çizgi #000000 (%20 opak), köşe 8, opaklık %90',
    );
    expectClean(outcome);
    expect(mock.requests.map(({ service, credential }) => [service, credential]).sort()).toEqual([
      ['image', false],
      ['zeplin', true],
      ['zeplin', true],
    ]);
  });

  it('a section: every screen listed and drawn, each with its measures', async () => {
    const client = zeplin();
    const target = await client.resolveShort(MOCK_ZEPLIN_SHORT_SECTION);
    expect(target).toEqual({ projectId: MOCK_ZEPLIN_PROJECT, sectionId: MOCK_ZEPLIN_SECTION });
    mock.requests.length = 0;
    const outcome = await client.read(target, 'zeplin-1');
    expect(outcome).toMatchObject({ kind: 'zeplin', name: 'İlan Ver', truncated: false });
    expect(outcome.files.map((file) => file.name)).toEqual([
      'zeplin-1-İlan-Ver.md',
      ...[1, 2, 3].flatMap((n) => [`zeplin-1-İlan-Ver-${n}.md`, `zeplin-1-İlan-Ver-${n}.png`]),
    ]);
    const list = outcome.files[0]!.data as string;
    expect(list).toContain('# Zeplin bölümü: İlan Ver');
    expect(list).toContain('Açıklama: Mobil web, ilk adım');
    expect(list).toContain('bir bölümü gösteriyor: 3 ekran.');
    expect(list).toContain(
      '2. Adım 2, 360 × 640 px, görsel: zeplin-1-İlan-Ver-2.png, ölçüler: zeplin-1-İlan-Ver-2.md',
    );
    expect(outcome.files[1]!.data).toContain('# Zeplin: İlan Ver · İlan detayı');
    expect(outcome.files[1]!.data).toContain('- "2020 model otomobil": Roboto 24 px');
    expectClean(outcome);
    // The name, the list, a version per screen; the pictures without the token.
    expect(client.requests).toBe(5);
    expect(
      mock.requests.filter(({ service, credential }) => service === 'image' && !credential),
    ).toHaveLength(3);
  });

  it('a large section: twenty pictures, six measures, the rest by name; within the ceiling', async () => {
    mock.setSectionScreens(25);
    const client = zeplin();
    const outcome = await client.read(
      { projectId: MOCK_ZEPLIN_PROJECT, sectionId: MOCK_ZEPLIN_SECTION },
      'zeplin-1',
    );
    const names = outcome.files.map((file) => file.name);
    expect(names.filter((name) => name.endsWith('.png'))).toHaveLength(20);
    expect(names.filter((name) => name.endsWith('.md'))).toHaveLength(7);
    expect(outcome.truncated).toBe(true);
    expect(outcome.files[0]!.data).toContain('25. Adım 25, 360 × 640 px, görsel yok');
    expect(client.requests).toBe(8);
  });

  it('a section of sections: the screens of those inside it', async () => {
    const outcome = await zeplin().read(
      { projectId: MOCK_ZEPLIN_PROJECT, sectionId: MOCK_ZEPLIN_PARENT_SECTION },
      'zeplin-1',
    );
    expect(outcome.name).toBe('Yeni ilan akışı');
    expect(outcome.files).toHaveLength(7);
    mock.setSectionScreens(0);
    const empty = await zeplin().read(
      { projectId: MOCK_ZEPLIN_PROJECT, sectionId: MOCK_ZEPLIN_PARENT_SECTION },
      'zeplin-1',
    );
    expect(empty.files).toHaveLength(1);
    expect(textOf(empty)).toContain('Bu bölümde ekran yok.');
  });

  it('an archived project says so; a section that is not there is not found', async () => {
    const target = { projectId: MOCK_ZEPLIN_PROJECT, sectionId: MOCK_ZEPLIN_SECTION };
    expect(await reasonOf(zeplin().read({ ...target, sectionId: 'b'.repeat(24) }, 'z'))).toBe(
      'not_found',
    );
    mock.setZeplinMode(422);
    expect(await reasonOf(zeplin().read(target, 'z'))).toBe('archived');
  });

  it('resolves a short link without a credential, only to a Zeplin screen or section', async () => {
    expect(await zeplin().resolveShort(MOCK_ZEPLIN_SHORT)).toEqual({
      projectId: MOCK_ZEPLIN_PROJECT,
      screenId: MOCK_ZEPLIN_SCREEN,
    });
    expect(mock.requests).toEqual([
      { service: 'short', method: 'GET', path: `/${MOCK_ZEPLIN_SHORT}`, credential: false },
    ]);
    expect(await reasonOf(zeplin().resolveShort(MOCK_ZEPLIN_SHORT_ELSEWHERE))).toBe(
      'link_unrecognized',
    );
    expect(await reasonOf(zeplin().resolveShort('yok123'))).toBe('not_found');
    expect(await reasonOf(zeplin().resolveShort('../v1/users/me'))).toBe('link_unrecognized');
  });
});

describe('addresses', () => {
  it('the API address is the real one, or loopback in test mode only', () => {
    const token = async () => 'x';
    expect(() => new FigmaClient({ apiBase: FIGMA_API, testMode: false, token })).not.toThrow();
    expect(() => new FigmaClient({ apiBase: mock.url, testMode: false, token })).toThrow();
    expect(
      () =>
        new FigmaClient({ apiBase: 'https://api.figma.com.evil.example', testMode: true, token }),
    ).toThrow();
    const real = { apiBase: ZEPLIN_API, shortBase: ZEPLIN_SHORT, testMode: false, token };
    expect(() => new ZeplinClient(real)).not.toThrow();
    expect(() => new ZeplinClient({ ...real, apiBase: mock.url })).toThrow();
    expect(() => new ZeplinClient({ ...real, shortBase: mock.url })).toThrow();
  });

  it('a picture address must be https on a public host name', () => {
    const ok = 'https://bucket.example-cdn.com/a/b.png?sig=1';
    expect(publicImageUrl(ok, false)?.href).toBe(ok);
    for (const bad of [
      'http://bucket.example-cdn.com/a.png',
      'https://127.0.0.1/a.png',
      'https://10.0.0.5/a.png',
      'https://[::1]/a.png',
      'https://localhost/a.png',
      'https://studio.internal/a.png',
      'https://kubernetes.default.svc/a.png',
      'https://user:pw@bucket.example-cdn.com/a.png',
      'https://bucket.example-cdn.com:8443/a.png',
      'file:///etc/passwd',
      `${mock.url}/img/x.png`,
      42,
      null,
    ])
      expect(publicImageUrl(bad, false), String(bad)).toBeNull();
    expect(publicImageUrl(`${mock.url}/img/x.png`, true)).not.toBeNull();
  });
});

describe('the measures are pure functions of the answer', () => {
  it('Figma: hostile shapes do not throw', () => {
    expect(figmaNodeText({}).lines.join('\n')).toContain('(metin yok)');
    expect(
      figmaNodeText({
        type: 'TEXT',
        characters: 5,
        style: 'x',
        fills: [null, 'a', { type: 'SOLID' }],
      }).lines.length,
    ).toBeGreaterThan(0);
    expect(figmaNodeText(FIGMA_NODE_DOCUMENT).truncated).toBe(false);
    const wide = {
      type: 'FRAME',
      name: 'x',
      children: Array(1000).fill({ type: 'FRAME', name: 'y' }),
    };
    expect(figmaNodeText(wide).truncated).toBe(true);
  });

  it('Zeplin: hostile shapes do not throw; a line break in a text stays on one line', () => {
    expect(
      zeplinLayerText({ layers: [null, 5, { type: 'text', content: 'a\nb' }] }).lines.join('\n'),
    ).toContain('- "a b":');
    expect(zeplinLayerText(ZEPLIN_VERSION).truncated).toBe(false);
  });
});
