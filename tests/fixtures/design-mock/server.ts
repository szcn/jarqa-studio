/**
 * A local stand-in for the design services the sources feature reads (K-443): Figma's REST API,
 * Zeplin's API, Zeplin's short links and a file server for rendered pictures, all on one loopback
 * port. Tests and the E2E server only; nothing in `apps/server/src` imports it.
 *
 * The shapes follow the public references (`developers.figma.com/docs/rest-api/file-endpoints`,
 * `docs.zeplin.dev/reference`): Figma refuses a wrong token with 403, Zeplin with 401; a node the
 * file does not have is `null` in the `nodes` map; a picture address is answered WITHOUT asking
 * for a credential, and every request records whether it carried one.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';

/** Never real; must not appear in any log, event, report or index. */
export const MOCK_FIGMA_TOKEN = 'figd_mock-figma-token-1d9c4e7a2b';
export const MOCK_ZEPLIN_TOKEN = 'zpl_mock-zeplin-token-8e2f6a1c3d';
/** The signature in the mock's picture addresses; must not leave the server either. */
export const MOCK_IMAGE_SIGNATURE = 'mock-image-signature-5a7d2c9e';

export const MOCK_FIGMA_FILE = 'AbCdEfGhIjKlMnOpQrStUv';
export const MOCK_FIGMA_NODE = '12:34';
export const MOCK_FIGMA_INSTANCE_NODE = 'I12:34;5:6';
export const MOCK_ZEPLIN_PROJECT = '5f1a2b3c4d5e6f7a8b9c0d1e';
export const MOCK_ZEPLIN_SCREEN = '6a1b2c3d4e5f6a7b8c9d0e1f';
export const MOCK_ZEPLIN_SHORT = 'aBcD123';
/** A section of the project, and one that only holds the other. */
export const MOCK_ZEPLIN_SECTION = '7f1a2b3c4d5e6f7a8b9c0d1e';
export const MOCK_ZEPLIN_PARENT_SECTION = '7f1a2b3c4d5e6f7a8b9c0d1f';
/** What "Copy section web link" gives: it leads to `/project/<p>?seid=<section>`. */
export const MOCK_ZEPLIN_SHORT_SECTION = 'cDeF456';
/** A short link that leads somewhere else than a Zeplin screen. */
export const MOCK_ZEPLIN_SHORT_ELSEWHERE = 'zzEvil9';

export type DesignMode = 'ok' | 401 | 403 | 404 | 422 | 429 | 500;

export interface DesignRequest {
  /** `figma`, `zeplin`: the API; `image`: the file server; `short`: the short link. */
  service: 'figma' | 'zeplin' | 'image' | 'short';
  method: string;
  path: string;
  /** Whether the request carried any credential header (`X-Figma-Token`, `Authorization`). */
  credential: boolean;
}

export interface DesignMock {
  readonly url: string;
  readonly port: number;
  readonly requests: DesignRequest[];
  setFigmaMode(mode: DesignMode): void;
  setZeplinMode(mode: DesignMode): void;
  /** `Retry-After` of a 429, in seconds (default 1). */
  setRetryAfter(seconds: number): void;
  /** The picture of this Figma node is not rendered (`null` in the image map). */
  failRender(nodeId: string): void;
  /** Figma's drawing endpoint answers 400 ("Render timeout") at these scales. */
  failScales(...scales: number[]): void;
  /** The title of the Figma file. */
  setFigmaTitle(title: string): void;
  /** How many screens the Zeplin section has (default 3). */
  setSectionScreens(count: number): void;
  reset(): void;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ a real PNG */

function crc32(data: Buffer): number {
  let crc = ~0;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

/** A valid PNG of one colour, `width` × `height`. */
export function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(2, 9);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(width).fill(rgb).flat())]);
  const raw = Buffer.concat(Array<Buffer>(height).fill(row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* -------------------------------------------------------------------- the data */

const color = (r: number, g: number, b: number, a = 1) => ({ r, g, b, a });

/** The node of the mock file: a checkout frame with a heading, a price and a button. */
export const FIGMA_NODE_DOCUMENT = {
  id: MOCK_FIGMA_NODE,
  name: 'Ödeme · Sepet özeti',
  type: 'FRAME',
  absoluteBoundingBox: { x: 100, y: 200, width: 375, height: 812 },
  fills: [{ type: 'SOLID', color: color(1, 1, 1) }],
  layoutMode: 'VERTICAL',
  paddingTop: 24,
  paddingRight: 16,
  paddingBottom: 24,
  paddingLeft: 16,
  itemSpacing: 12,
  children: [
    {
      id: '12:35',
      name: 'Başlık',
      type: 'TEXT',
      characters: 'Sepet özeti',
      absoluteBoundingBox: { x: 116, y: 224, width: 200, height: 28 },
      style: { fontFamily: 'Inter', fontSize: 20, fontWeight: 700, lineHeightPx: 28 },
      fills: [{ type: 'SOLID', color: color(0.102, 0.102, 0.102) }],
    },
    {
      id: '12:36',
      name: 'Tutar',
      type: 'TEXT',
      characters: '1.250.000 TL',
      absoluteBoundingBox: { x: 116, y: 264, width: 160, height: 24 },
      style: { fontFamily: 'Inter', fontSize: 16, fontWeight: 400, lineHeightPx: 24 },
      fills: [{ type: 'SOLID', color: color(0.2, 0.2, 0.2) }],
    },
    {
      id: '12:37',
      name: 'Düğme',
      type: 'FRAME',
      absoluteBoundingBox: { x: 116, y: 900, width: 343, height: 48 },
      cornerRadius: 12,
      fills: [{ type: 'SOLID', color: color(0.878, 0.125, 0.125) }],
      children: [
        {
          id: '12:38',
          name: 'Düğme metni',
          type: 'TEXT',
          characters: 'Ödemeye geç',
          absoluteBoundingBox: { x: 216, y: 912, width: 120, height: 24 },
          style: { fontFamily: 'Inter', fontSize: 16, fontWeight: 600, lineHeightPx: 24 },
          fills: [{ type: 'SOLID', color: color(1, 1, 1) }],
        },
        {
          id: '12:39',
          name: 'Gizli katman',
          type: 'TEXT',
          visible: false,
          characters: 'görünmez',
          style: { fontFamily: 'Inter', fontSize: 10 },
        },
      ],
    },
  ],
};

const frame = (id: string, name: string) => ({
  id,
  name,
  type: 'FRAME',
  absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
});

/** The file without a node: two pages, seven frames (five are drawn). */
const FIGMA_FILE = {
  name: 'Ödeme akışı',
  lastModified: '2026-12-30T10:00:00Z',
  document: {
    id: '0:0',
    type: 'DOCUMENT',
    children: [
      {
        id: '0:1',
        name: 'Ekranlar',
        type: 'CANVAS',
        children: [
          frame('1:1', 'Sepet'),
          frame('1:2', 'Adres'),
          frame('1:3', 'Ödeme'),
          frame('1:4', 'Onay'),
          { id: '1:9', name: 'Not', type: 'TEXT', characters: 'taslak' },
        ],
      },
      {
        id: '0:2',
        name: 'Hata durumları',
        type: 'CANVAS',
        children: [
          frame('2:1', 'Kart reddedildi'),
          frame('2:2', 'Zaman aşımı'),
          frame('2:3', 'Boş sepet'),
        ],
      },
    ],
  },
};

const zColor = (r: number, g: number, b: number, a = 1) => ({ r, g, b, a });

const ZEPLIN_SCREEN = {
  id: MOCK_ZEPLIN_SCREEN,
  name: 'İlan detayı',
  tags: [],
  created: 1764000000,
  number_of_versions: 3,
  number_of_notes: 0,
  number_of_annotations: 0,
};

export const ZEPLIN_VERSION = {
  id: '7b1c2d3e4f5a6b7c8d9e0f1a',
  width: 360,
  height: 640,
  density_scale: 2,
  background_color: zColor(255, 255, 255),
  links: [],
  assets: [],
  created: 1764000100,
  layers: [
    {
      id: 'l1',
      type: 'group',
      name: 'Üst bölüm',
      rect: { x: 0, y: 0, width: 360, height: 120, absolute: { x: 0, y: 0 } },
      opacity: 1,
      layers: [
        {
          id: 'l2',
          type: 'text',
          name: 'Başlık',
          rect: { x: 16, y: 24, width: 300, height: 32, absolute: { x: 16, y: 24 } },
          opacity: 1,
          content: '2020 model otomobil',
          text_styles: [
            {
              range: { location: 0, length: 19 },
              style: {
                font_family: 'Roboto',
                font_size: 24,
                font_weight: 700,
                line_height: 32,
                color: zColor(33, 33, 33),
              },
            },
          ],
        },
        {
          id: 'l3',
          type: 'shape',
          name: 'Fiyat kutusu',
          rect: { x: 16, y: 64, width: 200, height: 40, absolute: { x: 16, y: 64 } },
          opacity: 0.9,
          border_radius: 8,
          fills: [{ type: 'color', color: zColor(224, 32, 32) }],
          borders: [{ thickness: 1, position: 'inside', fill: { color: zColor(0, 0, 0, 0.2) } }],
        },
      ],
    },
  ],
};

/** The id of the section's n-th screen; the first is the screen other links name. */
const sectionScreenId = (n: number): string =>
  n === 0 ? MOCK_ZEPLIN_SCREEN : `6b${n.toString(16).padStart(22, '0')}`;

/* ------------------------------------------------------------------- the server */

const json = (res: ServerResponse, status: number, body: unknown, headers = {}): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
};

export async function startDesignMock(options: { port?: number } = {}): Promise<DesignMock> {
  const requests: DesignRequest[] = [];
  const failed = new Set<string>();
  const failedScales = new Set<string>();
  let figmaTitle = FIGMA_FILE.name;
  let sectionScreens = 3;
  let figmaMode: DesignMode = 'ok';
  let zeplinMode: DesignMode = 'ok';
  let retryAfter = 1;
  let origin = '';
  const picture = solidPng(8, 8, [224, 32, 32]);

  const refuse = (res: ServerResponse, mode: DesignMode): boolean => {
    if (mode === 'ok') return false;
    json(
      res,
      mode,
      { status: mode, err: 'mock', message: 'mock' },
      mode === 429 ? { 'retry-after': String(retryAfter) } : {},
    );
    return true;
  };

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', origin);
    const path = url.pathname;
    const credential =
      req.headers['x-figma-token'] !== undefined || req.headers.authorization !== undefined;
    const note = (service: DesignRequest['service']): void => {
      requests.push({
        service,
        method: req.method ?? 'GET',
        path: `${path}${url.search}`,
        credential,
      });
    };
    if (req.method !== 'GET') {
      note('figma');
      return json(res, 405, { message: 'mock: GET only' });
    }

    /* ---- the file server of rendered pictures: signed address, no credential asked ---- */
    if (path.startsWith('/img/')) {
      note('image');
      if (url.searchParams.get('sig') !== MOCK_IMAGE_SIGNATURE) return json(res, 403, {});
      res.writeHead(200, { 'content-type': 'image/png' });
      return void res.end(picture);
    }

    /* ---- Zeplin ---- */
    if (path === '/v1/users/me') {
      note('zeplin');
      if (req.headers.authorization !== `Bearer ${MOCK_ZEPLIN_TOKEN}`)
        return json(res, 401, { message: 'Unauthorized' });
      if (refuse(res, zeplinMode)) return;
      return json(res, 200, { id: 'u1', username: 'mock', email: 'mock@example.test' });
    }
    const listed =
      /^\/v1\/projects\/([0-9a-f]{24})\/(screens|screen_sections)(?:\/([0-9a-f]{24}))?$/.exec(path);
    if (listed && (listed[2] === 'screen_sections' || listed[3] === undefined)) {
      note('zeplin');
      if (req.headers.authorization !== `Bearer ${MOCK_ZEPLIN_TOKEN}`)
        return json(res, 401, { message: 'Unauthorized' });
      if (refuse(res, zeplinMode)) return;
      if (listed[1] !== MOCK_ZEPLIN_PROJECT)
        return json(res, 404, { message: 'Project not found' });
      const sections = [
        { id: MOCK_ZEPLIN_PARENT_SECTION, created: 1764000000, name: 'Yeni ilan akışı' },
        {
          id: MOCK_ZEPLIN_SECTION,
          created: 1764000000,
          name: 'İlan Ver',
          description: 'Mobil web, ilk adım',
          parent: { id: MOCK_ZEPLIN_PARENT_SECTION },
        },
      ];
      if (listed[2] === 'screen_sections') {
        if (listed[3] === undefined) return json(res, 200, sections);
        const one = sections.find(({ id }) => id === listed[3]);
        return one ? json(res, 200, one) : json(res, 404, { message: 'Section not found' });
      }
      const limit = Number(url.searchParams.get('limit') ?? '30');
      const count =
        url.searchParams.get('section_id') === MOCK_ZEPLIN_SECTION
          ? Math.min(sectionScreens, limit)
          : 0;
      return json(
        res,
        200,
        Array.from({ length: count }, (_, n) => ({
          ...ZEPLIN_SCREEN,
          id: sectionScreenId(n),
          name: n === 0 ? ZEPLIN_SCREEN.name : `Adım ${n + 1}`,
          section: { id: MOCK_ZEPLIN_SECTION },
          image: {
            width: 360,
            height: 640,
            original_url: `${origin}/img/zeplin/${n}.png?sig=${MOCK_IMAGE_SIGNATURE}`,
          },
        })),
      );
    }
    const screen =
      /^\/v1\/projects\/([0-9a-f]{24})\/screens\/([0-9a-f]{24})(\/versions\/latest)?$/.exec(path);
    if (screen) {
      note('zeplin');
      if (req.headers.authorization !== `Bearer ${MOCK_ZEPLIN_TOKEN}`)
        return json(res, 401, { message: 'Unauthorized' });
      if (refuse(res, zeplinMode)) return;
      if (screen[1] !== MOCK_ZEPLIN_PROJECT)
        return json(res, 404, { message: 'Project not found' });
      if (
        !Array.from({ length: sectionScreens }, (_, n) => sectionScreenId(n)).includes(screen[2]!)
      )
        return json(res, 404, { message: 'Screen not found' });
      const image = `${origin}/img/zeplin/screen.png?sig=${MOCK_IMAGE_SIGNATURE}`;
      return json(
        res,
        200,
        screen[3]
          ? { ...ZEPLIN_VERSION, image_url: image }
          : { ...ZEPLIN_SCREEN, image: { width: 360, height: 640, original_url: image } },
      );
    }

    /* ---- Figma ---- */
    if (path === '/v1/me' || path.startsWith('/v1/files/') || path.startsWith('/v1/images/')) {
      note('figma');
      // Figma answers an invalid or expired token with 403.
      if (req.headers['x-figma-token'] !== MOCK_FIGMA_TOKEN)
        return json(res, 403, { status: 403, err: 'Invalid token' });
      if (refuse(res, figmaMode)) return;
      if (path === '/v1/me')
        return json(res, 200, { id: 'f1', handle: 'mock', email: 'm@example.test' });
      const [, , kind, key, rest] = path.split('/');
      if (key !== MOCK_FIGMA_FILE) return json(res, 404, { status: 404, err: 'Not found' });
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter((id) => id !== '');
      if (kind === 'images' && failedScales.has(url.searchParams.get('scale') ?? ''))
        return json(res, 400, { status: 400, err: 'Render timeout' });
      if (kind === 'images')
        return json(res, 200, {
          err: null,
          images: Object.fromEntries(
            ids.map((id) => [
              id,
              failed.has(id)
                ? null
                : `${origin}/img/figma/${encodeURIComponent(id)}.png?sig=${MOCK_IMAGE_SIGNATURE}`,
            ]),
          ),
        });
      if (rest === 'nodes')
        return json(res, 200, {
          name: figmaTitle,
          lastModified: FIGMA_FILE.lastModified,
          nodes: Object.fromEntries(
            ids.map((id) => [
              id,
              id === MOCK_FIGMA_NODE || id === MOCK_FIGMA_INSTANCE_NODE
                ? { document: { ...FIGMA_NODE_DOCUMENT, id }, components: {}, styles: {} }
                : null,
            ]),
          ),
        });
      return json(res, 200, { ...FIGMA_FILE, name: figmaTitle });
    }

    /* ---- Zeplin's short links: a redirect, no credential asked ---- */
    note('short');
    if (path === `/${MOCK_ZEPLIN_SHORT}`) {
      res.writeHead(302, {
        location: `https://app.zeplin.io/project/${MOCK_ZEPLIN_PROJECT}/screen/${MOCK_ZEPLIN_SCREEN}`,
      });
      return void res.end();
    }
    if (path === `/${MOCK_ZEPLIN_SHORT_SECTION}`) {
      res.writeHead(302, {
        location: `https://app.zeplin.io/project/${MOCK_ZEPLIN_PROJECT}?seid=${MOCK_ZEPLIN_SECTION}`,
      });
      return void res.end();
    }
    if (path === `/${MOCK_ZEPLIN_SHORT_ELSEWHERE}`) {
      res.writeHead(302, { location: 'https://evil.example.test/project/x/screen/y' });
      return void res.end();
    }
    return json(res, 404, { message: 'Not found' });
  };

  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;

  return {
    url: origin,
    port,
    requests,
    setFigmaMode(mode) {
      figmaMode = mode;
    },
    setZeplinMode(mode) {
      zeplinMode = mode;
    },
    setRetryAfter(seconds) {
      retryAfter = seconds;
    },
    failRender(nodeId) {
      failed.add(nodeId);
    },
    failScales(...scales) {
      for (const scale of scales) failedScales.add(String(scale));
    },
    setFigmaTitle(title) {
      figmaTitle = title;
    },
    setSectionScreens(count) {
      sectionScreens = count;
    },
    reset() {
      requests.length = 0;
      failed.clear();
      failedScales.clear();
      figmaTitle = FIGMA_FILE.name;
      sectionScreens = 3;
      figmaMode = 'ok';
      zeplinMode = 'ok';
      retryAfter = 1;
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.DESIGN_MOCK_PORT ?? '0');
  const mock = await startDesignMock({ port });
  console.log(`design mock listening on ${mock.url}`);
}
