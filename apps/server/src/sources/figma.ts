/**
 * K-443: the Figma reader (REST API, `X-Figma-Token`, scope `file_content:read`). For a link
 * with a node: that node's picture (PNG, 2x) and its measures as text. For a link without one:
 * the file's frames are listed and the first five drawn.
 *
 * Three endpoints, GET only (`developers.figma.com/docs/rest-api/file-endpoints`):
 * `/v1/files/:key/nodes?ids=`, `/v1/files/:key?depth=2`, `/v1/images/:key?ids=&scale=2&format=png`.
 * The token goes to `api.figma.com` and nowhere else; the image address the API answers with is
 * fetched without it (`design-http.ts`). The file key appears in no output of this module.
 */
import { DesignApi, fetchImage, hex, inline, px, record } from './design-http.ts';
import type { DesignApiOptions, DesignFetch } from './design-http.ts';
import { DATA_NOTICE, safeFileName, TITLE_CHARS } from './attachment.ts';
import { SourceError } from './types.ts';
import type { ReadOutcome, WrittenFile } from './types.ts';

export const FIGMA_API = 'https://api.figma.com';
/** The name of the token in the secret store; also carried to the pod (`secrets/export.ts`). */
export const FIGMA_TOKEN_ACCOUNT = 'figma-api-token';

const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** Frames drawn when the link names no node. */
export const FIGMA_FRAMES_DRAWN = 5;
const FRAMES_LISTED = 100;
const TEXTS_MAX = 300;
const LAYERS_MAX = 400;
const DEPTH_MAX = 8;
const NODES_MAX = 20_000;

export interface FigmaTarget {
  fileKey: string;
  nodeId: string | null;
  title: string | null;
}

export interface FigmaClientOptions {
  apiBase: string;
  testMode: boolean;
  token: () => Promise<string | null>;
  fetch?: DesignFetch | undefined;
  sleep?: DesignApiOptions['sleep'];
  maxWaitMs?: number | undefined;
}

type Node = Record<string, unknown>;

const children = (node: Node): Node[] =>
  Array.isArray(node.children)
    ? (node.children as unknown[]).flatMap((child): Node[] => {
        const inner = record(child);
        return inner === null ? [] : [inner];
      })
    : [];

const box = (node: Node): { x: number; y: number; width: number; height: number } | null => {
  const value = record(node.absoluteBoundingBox);
  if (value === null) return null;
  const { x, y, width, height } = value;
  return typeof x === 'number' &&
    typeof y === 'number' &&
    typeof width === 'number' &&
    typeof height === 'number'
    ? { x, y, width, height }
    : null;
};

/** The first visible solid paint of a list, as hex; channels come as 0–1 from Figma. */
function solidOf(paints: unknown): string | null {
  if (!Array.isArray(paints)) return null;
  for (const item of paints as unknown[]) {
    const paint = record(item);
    const color = record(paint?.color);
    if (paint === null || color === null || paint.type !== 'SOLID' || paint.visible === false)
      continue;
    const { r, g, b, a } = color;
    if (typeof r !== 'number' || typeof g !== 'number' || typeof b !== 'number') continue;
    const opacity = typeof paint.opacity === 'number' ? paint.opacity : 1;
    return hex(r * 255, g * 255, b * 255, (typeof a === 'number' ? a : 1) * opacity);
  }
  return null;
}

function cornerOf(node: Node): string | null {
  const radii = node.rectangleCornerRadii;
  if (Array.isArray(radii) && radii.length === 4 && radii.some((value) => value !== radii[0]))
    return radii.map((value) => px(value) ?? '0').join('/');
  const radius = px(node.cornerRadius);
  return radius !== null && radius !== '0' ? radius : null;
}

/** The measures of one node as Markdown. Pure: `document` is the API's node, nothing is fetched. */
export function figmaNodeText(document: Node): {
  lines: string[];
  truncated: boolean;
  /** Nothing was measured: no text, no layer under the node, no size. */
  empty: boolean;
} {
  const root = box(document);
  const texts: string[] = [];
  const layers: string[] = [];
  const colors = new Map<string, number>();
  let truncated = false;
  let budget = NODES_MAX;
  const seen = (color: string | null): void => {
    if (color !== null) colors.set(color, (colors.get(color) ?? 0) + 1);
  };
  const place = (node: Node): string => {
    const at = box(node);
    if (at === null) return '';
    const size = `${px(at.width)} × ${px(at.height)}`;
    return root === null ? size : `${size} (x ${px(at.x - root.x)}, y ${px(at.y - root.y)})`;
  };

  const walk = (node: Node, depth: number): void => {
    if (--budget < 0) {
      truncated = true;
      return;
    }
    if (node.visible === false) return;
    const type = inline(node.type, 30);
    const name = inline(node.name, 80);
    const fill = solidOf(node.fills);
    const stroke = solidOf(node.strokes);
    if (type === 'TEXT') {
      const style = record(node.style) ?? {};
      seen(fill);
      const parts = [
        [inline(style.fontFamily, 60), px(style.fontSize) ? `${px(style.fontSize)} px` : '']
          .filter((part) => part !== '')
          .join(' '),
        px(style.fontWeight) ? `kalınlık ${px(style.fontWeight)}` : '',
        px(style.lineHeightPx) ? `satır ${px(style.lineHeightPx)} px` : '',
        px(style.letterSpacing) && px(style.letterSpacing) !== '0'
          ? `harf aralığı ${px(style.letterSpacing)}`
          : '',
        fill ? `renk ${fill}` : '',
        place(node),
      ].filter((part) => part !== '');
      if (texts.length < TEXTS_MAX)
        texts.push(`- "${inline(node.characters, 300)}": ${parts.join(', ')}`);
      else truncated = true;
      return;
    }
    seen(fill);
    seen(stroke);
    const padding = ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'].map(
      (key) => px(node[key]) ?? '0',
    );
    const layout = typeof node.layoutMode === 'string' && node.layoutMode !== 'NONE';
    const details = [
      place(node),
      fill ? `dolgu ${fill}` : '',
      stroke ? `çizgi ${stroke}${px(node.strokeWeight) ? ` ${px(node.strokeWeight)} px` : ''}` : '',
      cornerOf(node) ? `köşe ${cornerOf(node)}` : '',
      padding.some((value) => value !== '0')
        ? `iç boşluk ${padding.join('/')} (üst/sağ/alt/sol)`
        : '',
      layout
        ? `${node.layoutMode === 'HORIZONTAL' ? 'yatay' : node.layoutMode === 'VERTICAL' ? 'dikey' : 'ızgara'} dizilim, aralık ${px(node.itemSpacing) ?? '0'}`
        : '',
      typeof node.opacity === 'number' && node.opacity < 0.995
        ? `opaklık %${Math.round(node.opacity * 100)}`
        : '',
    ].filter((part) => part !== '');
    if (layers.length < LAYERS_MAX)
      layers.push(
        `${'  '.repeat(Math.min(depth, DEPTH_MAX))}- ${type} "${name}": ${details.join(', ')}`,
      );
    else truncated = true;
    for (const child of children(node)) walk(child, depth + 1);
  };
  walk(document, 0);

  const lines: string[] = [];
  if (root !== null) lines.push(`Boyut: ${px(root.width)} × ${px(root.height)} px`, '');
  lines.push('## Metinler', '');
  lines.push(...(texts.length > 0 ? texts : ['(metin yok)']), '');
  lines.push('## Katmanlar', '', ...layers, '');
  if (colors.size > 0) {
    const sorted = [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40);
    lines.push(
      '## Renkler',
      '',
      ...sorted.map(([color, count]) => `- ${color} (${count} kez)`),
      '',
    );
  }
  if (truncated) lines.push('> Kesildi: tasarımın tamamı sınıra sığmadı.', '');
  // The node itself is always the first layer line.
  return { lines, truncated, empty: root === null && texts.length === 0 && layers.length <= 1 };
}

export class FigmaClient {
  readonly #api: DesignApi;
  readonly #fetch: DesignFetch | undefined;

  constructor(options: FigmaClientOptions) {
    this.#fetch = options.fetch;
    this.#api = new DesignApi({
      apiBase: options.apiBase,
      realBase: FIGMA_API,
      testMode: options.testMode,
      token: options.token,
      headers: (token) => ({ 'x-figma-token': token }),
      fetch: options.fetch,
      sleep: options.sleep,
      maxWaitMs: options.maxWaitMs,
    });
  }

  get requests(): number {
    return this.#api.requests;
  }

  /** "Erişimi dene": who the token belongs to is asked and not kept (`current_user:read`). */
  async me(signal?: AbortSignal): Promise<void> {
    await this.#api.get('/v1/me', {}, signal);
  }

  /**
   * Where Figma put the drawings of `ids`. A large frame can be too much for it at twice the
   * size: asked once more at its own size. Null when it draws nothing: the measures, already
   * read, are worth more than a refused source.
   */
  async #drawings(fileKey: string, ids: readonly string[], signal?: AbortSignal) {
    for (const scale of [2, 1]) {
      try {
        const query = { ids: ids.join(','), scale, format: 'png' };
        const answer = record(await this.#api.get(`/v1/images/${fileKey}`, query, signal));
        return { scale, images: record(answer?.images) ?? {} };
      } catch (err) {
        if (!(err instanceof SourceError)) throw err;
        if (err.reason !== 'unavailable' || signal?.aborted) return null;
      }
    }
    return null;
  }

  /** The pictures of `ids`, each fetched without the token. A node that was not drawn is absent. */
  async #pictures(fileKey: string, ids: readonly string[], signal?: AbortSignal) {
    const drawings = await this.#drawings(fileKey, ids, signal);
    const images = drawings?.images ?? {};
    const out = new Map<string, Buffer>();
    for (const id of ids) {
      // Null: Figma could not render this node.
      if (typeof images[id] !== 'string') continue;
      try {
        const data = await fetchImage(images[id], {
          testMode: this.#api.testMode,
          maxBytes: IMAGE_MAX_BYTES,
          signal,
          fetch: this.#fetch,
        });
        // What is written into the workspace as `.png` is a PNG.
        if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47) out.set(id, data);
      } catch (err) {
        if (!(err instanceof SourceError)) throw err;
      }
    }
    return { scale: drawings?.scale ?? 1, byId: out };
  }

  /**
   * Reads one link. `prefix` begins every file it writes (`figma-1`). Throws `SourceError`.
   * The outcome's name is the file's and the node's title, never an identifier.
   */
  async read(target: FigmaTarget, prefix: string, signal?: AbortSignal): Promise<ReadOutcome> {
    return target.nodeId === null
      ? this.#readFile(target, prefix, signal)
      : this.#readNode(target, target.nodeId, prefix, signal);
  }

  async #readNode(
    target: FigmaTarget,
    nodeId: string,
    prefix: string,
    signal?: AbortSignal,
  ): Promise<ReadOutcome> {
    const answer = record(
      await this.#api.get(`/v1/files/${target.fileKey}/nodes`, { ids: nodeId }, signal),
    );
    // Null in the map: the file has no such node.
    const document = record(record(record(answer?.nodes)?.[nodeId])?.document);
    if (document === null) throw new SourceError('not_found');
    const fileName = inline(answer?.name, 120) || target.title || 'Figma dosyası';
    const nodeName = inline(document.name, 120);
    const name = nodeName === '' ? fileName : `${fileName} · ${nodeName}`;
    const { scale, byId } = await this.#pictures(target.fileKey, [nodeId], signal);
    const picture = byId.get(nodeId);
    const base = `${prefix}-${safeFileName(nodeName || fileName, TITLE_CHARS)}`;
    const measures = figmaNodeText(document);
    // Neither the drawing nor a single measure: there is nothing to hand over.
    if (!picture && measures.empty) throw new SourceError('render_failed');
    const files: WrittenFile[] = [
      {
        name: `${base}.md`,
        data: [
          DATA_NOTICE,
          '',
          `# Figma: ${name}`,
          '',
          `Tür: ${inline(document.type, 30)}`,
          picture ? `Görsel: ${base}.png (${scale}x çizim; ölçüler 1x)` : 'Görsel: çizilemedi',
          ...measures.lines,
        ].join('\n'),
      },
      ...(picture ? [{ name: `${base}.png`, data: picture }] : []),
    ];
    return {
      kind: 'figma',
      name,
      files,
      sizeBytes: picture?.length ?? 0,
      // The measures without the drawing are half of the design: read, and said to be cut.
      truncated: measures.truncated || !picture,
      ...(picture ? {} : { truncatedReason: 'render_failed' as const }),
    };
  }

  async #readFile(target: FigmaTarget, prefix: string, signal?: AbortSignal): Promise<ReadOutcome> {
    const answer = record(await this.#api.get(`/v1/files/${target.fileKey}`, { depth: 2 }, signal));
    const document = record(answer?.document);
    if (document === null) throw new SourceError('not_found');
    const fileName = inline(answer?.name, 120) || target.title || 'Figma dosyası';
    const frames: { id: string; page: string; node: Node }[] = [];
    for (const page of children(document))
      for (const node of children(page)) {
        const id = typeof node.id === 'string' && /^[\d:;I]{1,60}$/.test(node.id) ? node.id : null;
        if (id === null || node.visible === false) continue;
        if (
          !['FRAME', 'COMPONENT', 'COMPONENT_SET', 'SECTION', 'INSTANCE'].includes(
            String(node.type),
          )
        )
          continue;
        frames.push({ id, page: inline(page.name, 80), node });
      }
    const drawn = frames.slice(0, FIGMA_FRAMES_DRAWN);
    const pictures =
      drawn.length > 0
        ? (
            await this.#pictures(
              target.fileKey,
              drawn.map((frame) => frame.id),
              signal,
            )
          ).byId
        : new Map<string, Buffer>();
    const base = `${prefix}-${safeFileName(fileName, TITLE_CHARS)}`;
    const files: WrittenFile[] = [];
    const lines = [
      DATA_NOTICE,
      '',
      `# Figma: ${fileName}`,
      '',
      'Bağlantı bir çerçeveyi göstermiyor: dosyanın çerçeveleri listelendi, ilk ' +
        `${FIGMA_FRAMES_DRAWN} tanesi çizildi.`,
      '',
      '## Çerçeveler',
      '',
    ];
    let sizeBytes = 0;
    frames.slice(0, FRAMES_LISTED).forEach((frame, index) => {
      const at = box(frame.node);
      const picture = pictures.get(frame.id);
      const file = `${base}-${index + 1}.png`;
      if (picture) {
        files.push({ name: file, data: picture });
        sizeBytes += picture.length;
      }
      lines.push(
        `${index + 1}. ${inline(frame.node.name, 120)} (sayfa: ${frame.page})` +
          (at ? `, ${px(at.width)} × ${px(at.height)} px` : '') +
          (picture ? `, görsel: ${file}` : ''),
      );
    });
    if (frames.length === 0) lines.push('(çerçeve yok)');
    const undrawn = drawn.filter((frame) => !pictures.has(frame.id)).length;
    const truncated = frames.length > FIGMA_FRAMES_DRAWN || undrawn > 0;
    if (undrawn > 0)
      lines.push('', `> ${undrawn} çerçevenin görseli çizilemedi; yalnız adı ve ölçüsü var.`);
    if (frames.length > FRAMES_LISTED)
      lines.push(
        '',
        `> Kesildi: ${frames.length} çerçevenin ilk ${FRAMES_LISTED} tanesi listelendi.`,
      );
    return {
      kind: 'figma',
      name: fileName,
      files: [{ name: `${base}.md`, data: `${lines.join('\n')}\n` }, ...files],
      sizeBytes,
      truncated,
      ...(undrawn > 0 ? { truncatedReason: 'render_failed' as const } : {}),
    };
  }
}
