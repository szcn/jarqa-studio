/**
 * K-443: the Zeplin reader (API v1, a personal access token as `Authorization: Bearer`). For a
 * screen link: the picture of the screen's latest version and its layers' texts and measures. For
 * a section link: the section's screens, each with its picture, the first ones with measures.
 *
 * GET only (`docs.zeplin.dev/reference`): `/v1/projects/{p}/screens/{s}` (the name) and
 * `…/versions/latest` (picture address, size, layers); for a section
 * `/v1/projects/{p}/screen_sections/{id}` (the name) and `/v1/projects/{p}/screens?section_id=`
 * (its screens, picture addresses included). The token goes to `api.zeplin.dev` and nowhere else;
 * a picture is fetched without it. A short `zpl.io` address is resolved WITHOUT a credential and
 * accepted only when it leads to a screen or a section on `app.zeplin.io`. Project, section and
 * screen ids appear in no output of this module.
 */
import { DesignApi, fetchImage, hex, inline, px, record } from './design-http.ts';
import type { DesignApiOptions, DesignFetch } from './design-http.ts';
import { DATA_NOTICE, safeFileName, TITLE_CHARS } from './attachment.ts';
import { parseDesignUrl } from './links.ts';
import { SourceError } from './types.ts';
import type { ReadOutcome } from './types.ts';

export const ZEPLIN_API = 'https://api.zeplin.dev';
export const ZEPLIN_SHORT = 'https://zpl.io';
/** The name of the token in the secret store; also carried to the pod (`secrets/export.ts`). */
export const ZEPLIN_TOKEN_ACCOUNT = 'zeplin-api-token';

const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const TEXTS_MAX = 300;
const LAYERS_MAX = 400;
const DEPTH_MAX = 8;
const NODES_MAX = 20_000;
const SHORT_HOPS = 4;

/** Of a section: screens listed (one page of the API), drawn, and measured (one request each). */
const SECTION_LISTED = 100;
export const SECTION_DRAWN = 20;
export const SECTION_MEASURED = 6;
const SECTION_BYTES = 40 * 1024 * 1024;
/** Sections inside a section that has no screen of its own. */
const SUBSECTIONS_MAX = 3;
const DOWNLOADS_AT_ONCE = 4;

export type ZeplinTarget =
  { projectId: string; screenId: string } | { projectId: string; sectionId: string };

export interface ZeplinClientOptions {
  apiBase: string;
  /** `https://zpl.io`, or only in test mode `http://127.0.0.1:<port>`. */
  shortBase: string;
  testMode: boolean;
  token: () => Promise<string | null>;
  fetch?: DesignFetch | undefined;
  sleep?: DesignApiOptions['sleep'];
  maxWaitMs?: number | undefined;
}

type Layer = Record<string, unknown>;

const records = (value: unknown): Array<Record<string, unknown>> =>
  Array.isArray(value) ? (value as unknown[]).map(record).filter((item) => item !== null) : [];

/** An id the API gave, before it goes into a path. */
const apiId = (value: unknown): string | null =>
  typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value) ? value : null;

/** The extension a picture's first bytes say; null: not a picture that is written. */
function pictureType(data: Buffer | null): 'png' | 'jpg' | 'webp' | null {
  if (data === null || data.length < 12) return null;
  if (data.readUInt32BE(0) === 0x89504e47) return 'png';
  if (data[0] === 0xff && data[1] === 0xd8) return 'jpg';
  return data.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : null;
}

/** Zeplin's colour: `r`, `g`, `b` as whole numbers (0–255 in its examples), `a` 0–1. */
function colorOf(value: unknown): string | null {
  const color = record(value);
  if (color === null) return null;
  const { r, g, b, a } = color;
  return typeof r === 'number' && typeof g === 'number' && typeof b === 'number'
    ? hex(r, g, b, typeof a === 'number' ? a : 1)
    : null;
}

const firstColor = (list: unknown): string | null => {
  if (!Array.isArray(list)) return null;
  for (const item of list as unknown[]) {
    const entry = record(item);
    const color = colorOf(entry?.color) ?? colorOf(record(entry?.fill)?.color);
    if (color !== null) return color;
  }
  return null;
};

/** The measures of a screen version as Markdown. Pure: nothing is fetched. */
export function zeplinLayerText(version: Record<string, unknown>): {
  lines: string[];
  truncated: boolean;
  /** Nothing was measured: no text, no layer, no size. */
  empty: boolean;
} {
  const texts: string[] = [];
  const layers: string[] = [];
  const colors = new Map<string, number>();
  let truncated = false;
  let budget = NODES_MAX;
  const seen = (color: string | null): void => {
    if (color !== null) colors.set(color, (colors.get(color) ?? 0) + 1);
  };
  const place = (layer: Layer): string => {
    const rect = record(layer.rect);
    if (rect === null || px(rect.width) === null || px(rect.height) === null) return '';
    // `absolute` is the position on the screen; `x`/`y` are relative to the parent layer.
    const at = record(rect.absolute) ?? rect;
    const where = px(at.x) !== null && px(at.y) !== null ? ` (x ${px(at.x)}, y ${px(at.y)})` : '';
    return `${px(rect.width)} × ${px(rect.height)}${where}`;
  };
  const walk = (layer: Layer, depth: number): void => {
    if (--budget < 0) {
      truncated = true;
      return;
    }
    const type = inline(layer.type, 20);
    const name = inline(layer.name, 80);
    if (type === 'text') {
      const style =
        record(record(Array.isArray(layer.text_styles) ? layer.text_styles[0] : null)?.style) ?? {};
      const color = colorOf(style.color);
      seen(color);
      const parts = [
        [inline(style.font_family, 60), px(style.font_size) ? `${px(style.font_size)} px` : '']
          .filter((part) => part !== '')
          .join(' '),
        px(style.font_weight) ? `kalınlık ${px(style.font_weight)}` : '',
        px(style.line_height) ? `satır ${px(style.line_height)} px` : '',
        px(style.letter_spacing) && px(style.letter_spacing) !== '0'
          ? `harf aralığı ${px(style.letter_spacing)}`
          : '',
        color ? `renk ${color}` : '',
        place(layer),
      ].filter((part) => part !== '');
      if (texts.length < TEXTS_MAX)
        texts.push(`- "${inline(layer.content, 300)}": ${parts.join(', ')}`);
      else truncated = true;
    } else {
      const fill = firstColor(layer.fills);
      const border = firstColor(layer.borders);
      seen(fill);
      seen(border);
      const details = [
        place(layer),
        fill ? `dolgu ${fill}` : '',
        border ? `çizgi ${border}` : '',
        px(layer.border_radius) && px(layer.border_radius) !== '0'
          ? `köşe ${px(layer.border_radius)}`
          : '',
        typeof layer.opacity === 'number' && layer.opacity < 0.995
          ? `opaklık %${Math.round(layer.opacity * 100)}`
          : '',
      ].filter((part) => part !== '');
      if (layers.length < LAYERS_MAX)
        layers.push(
          `${'  '.repeat(Math.min(depth, DEPTH_MAX))}- ${type || 'katman'} "${name}": ${details.join(', ')}`,
        );
      else truncated = true;
    }
    if (Array.isArray(layer.layers))
      for (const child of layer.layers as unknown[]) {
        const inner = record(child);
        if (inner !== null) walk(inner, depth + 1);
      }
  };
  if (Array.isArray(version.layers))
    for (const item of version.layers as unknown[]) {
      const layer = record(item);
      if (layer !== null) walk(layer, 0);
    }

  const lines: string[] = [];
  const size =
    px(version.width) !== null && px(version.height) !== null
      ? `Boyut: ${px(version.width)} × ${px(version.height)} px`
      : null;
  const background = colorOf(version.background_color);
  if (size !== null) lines.push(size + (background ? `, arka plan ${background}` : ''), '');
  lines.push('## Metinler', '', ...(texts.length > 0 ? texts : ['(metin yok)']), '');
  lines.push('## Katmanlar', '', ...(layers.length > 0 ? layers : ['(katman yok)']), '');
  if (colors.size > 0) {
    const sorted = [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40);
    lines.push(
      '## Renkler',
      '',
      ...sorted.map(([color, count]) => `- ${color} (${count} kez)`),
      '',
    );
  }
  if (truncated) lines.push('> Kesildi: ekranın tamamı sınıra sığmadı.', '');
  return { lines, truncated, empty: size === null && texts.length === 0 && layers.length === 0 };
}

export class ZeplinClient {
  readonly #api: DesignApi;
  readonly #o: ZeplinClientOptions;

  constructor(options: ZeplinClientOptions) {
    const loopback = /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(options.shortBase);
    if (options.shortBase !== ZEPLIN_SHORT && !(options.testMode && loopback))
      throw new Error('Zeplin kısa adresi kabul edilmiyor');
    this.#o = options;
    this.#api = new DesignApi({
      apiBase: options.apiBase,
      realBase: ZEPLIN_API,
      testMode: options.testMode,
      token: options.token,
      headers: (token) => ({ authorization: `Bearer ${token}` }),
      reasons: { 422: 'archived' },
      fetch: options.fetch,
      sleep: options.sleep,
      maxWaitMs: options.maxWaitMs,
    });
  }

  get requests(): number {
    return this.#api.requests;
  }

  /** "Erişimi dene": the token's own user is asked and not kept. */
  async me(signal?: AbortSignal): Promise<void> {
    await this.#api.get('/v1/users/me', {}, signal);
  }

  /**
   * Where a short address leads. No credential is sent. Each hop must stay on the short host; the
   * first address on `app.zeplin.io` ends the walk and is NOT fetched: it is only parsed. Anything
   * else (another host, neither a screen nor a section, too many hops) is `link_unrecognized`.
   */
  async resolveShort(code: string, signal?: AbortSignal): Promise<ZeplinTarget> {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(code)) throw new SourceError('link_unrecognized');
    const short = new URL(this.#o.shortBase);
    let url = new URL(`/${code}`, short);
    for (let hop = 0; hop < SHORT_HOPS; hop += 1) {
      const timeout = AbortSignal.timeout(15_000);
      let response: Response;
      try {
        response = await (this.#o.fetch ?? fetch)(url.href, {
          method: 'GET',
          redirect: 'manual',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: { accept: 'text/html' },
        });
      } catch {
        throw new SourceError('unavailable');
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404) throw new SourceError('not_found');
      if (response.status < 300 || response.status >= 400)
        throw new SourceError('link_unrecognized');
      const location = response.headers.get('location');
      if (location === null || !URL.canParse(location, url))
        throw new SourceError('link_unrecognized');
      const next = new URL(location, url);
      const parsed = parseDesignUrl(next.href);
      if (next.protocol === 'https:') {
        if (parsed?.kind === 'zeplin')
          return { projectId: parsed.projectId, screenId: parsed.screenId };
        if (parsed?.kind === 'zeplin_section')
          return { projectId: parsed.projectId, sectionId: parsed.sectionId };
      }
      if (next.origin !== short.origin) throw new SourceError('link_unrecognized');
      url = next;
    }
    throw new SourceError('link_unrecognized');
  }

  /**
   * Reads one screen, or the screens of a section. `prefix` begins every file it writes
   * (`zeplin-1`). Throws `SourceError`.
   */
  read(target: ZeplinTarget, prefix: string, signal?: AbortSignal): Promise<ReadOutcome> {
    return 'sectionId' in target
      ? this.#section(target.projectId, target.sectionId, prefix, signal)
      : this.#screen(target.projectId, target.screenId, prefix, signal);
  }

  async #screen(
    projectId: string,
    screenId: string,
    prefix: string,
    signal: AbortSignal | undefined,
  ): Promise<ReadOutcome> {
    const path = `/v1/projects/${projectId}/screens/${screenId}`;
    const [screen, version] = await Promise.all([
      this.#api.get(path, {}, signal).then(record),
      this.#api.get(`${path}/versions/latest`, {}, signal).then(record),
    ]);
    if (screen === null || version === null) throw new SourceError('unavailable');
    const name = inline(screen.name, 120) || 'Zeplin ekranı';
    const base = `${prefix}-${safeFileName(name, TITLE_CHARS)}`;
    const picture = await this.#picture(
      version.image_url ?? record(screen.image)?.original_url,
      signal,
    );
    const type = pictureType(picture);
    const measures = zeplinLayerText(version);
    const drawn = type !== null && picture !== null;
    // Neither the picture nor a single measure: there is nothing to hand over.
    if (!drawn && measures.empty) throw new SourceError('render_failed');
    return {
      kind: 'zeplin',
      name,
      files: [
        {
          name: `${base}.md`,
          data: measuresFile(name, type === null ? null : `${base}.${type}`, version, measures),
        },
        ...(picture !== null && type !== null ? [{ name: `${base}.${type}`, data: picture }] : []),
      ],
      sizeBytes: drawn ? picture.length : 0,
      // The measures without the picture are half of the design: read, and said to be cut.
      truncated: measures.truncated || !drawn,
      ...(drawn ? {} : { truncatedReason: 'render_failed' as const }),
    };
  }

  /**
   * A section: one file that lists its screens, a picture per screen (the list already carries
   * the addresses) and, for the first ones, the measures. A screen whose picture or measures
   * cannot be had stays in the list and says so.
   */
  async #section(
    projectId: string,
    sectionId: string,
    prefix: string,
    signal: AbortSignal | undefined,
  ): Promise<ReadOutcome> {
    const project = `/v1/projects/${projectId}`;
    const [section, own] = await Promise.all([
      this.#api.get(`${project}/screen_sections/${sectionId}`, {}, signal).then(record),
      this.#screensOf(project, sectionId, signal),
    ]);
    if (section === null) throw new SourceError('unavailable');
    const name = inline(section.name, 120) || 'Zeplin bölümü';
    const base = `${prefix}-${safeFileName(name, TITLE_CHARS)}`;
    const found = own.length > 0 ? own : await this.#screensInside(project, sectionId, signal);
    const screens = found.slice(0, SECTION_LISTED);

    const drawn = screens.slice(0, SECTION_DRAWN);
    const pictures: Array<Buffer | null> = [];
    let bytes = 0;
    for (let at = 0; at < drawn.length && bytes < SECTION_BYTES; at += DOWNLOADS_AT_ONCE) {
      const some = await Promise.all(
        drawn
          .slice(at, at + DOWNLOADS_AT_ONCE)
          .map((screen) => this.#picture(record(screen.image)?.original_url, signal)),
      );
      pictures.push(...some);
      bytes = pictures.reduce((sum, picture) => sum + (picture?.length ?? 0), 0);
    }

    const files: ReadOutcome['files'] = [];
    const lines: string[] = [];
    let sizeBytes = 0;
    let truncated = found.length > drawn.length || pictures.length < drawn.length;
    /** Screens whose picture was asked for and could not be had. */
    let undrawn = 0;
    let anyMeasured = false;
    for (const [at, screen] of screens.entries()) {
      const title = inline(screen.name, 120) || 'Adsız ekran';
      const picture = pictures[at] ?? null;
      const type = pictureType(picture);
      const file = `${base}-${at + 1}`;
      const pictureName = type === null ? null : `${file}.${type}`;
      if (at < pictures.length && pictureName === null) undrawn += 1;
      let measured = false;
      const id = apiId(screen.id);
      if (at < SECTION_MEASURED && id !== null && this.#api.requestsLeft > 0) {
        const version = await this.#api
          .get(`${project}/screens/${id}/versions/latest`, {}, signal)
          .then(record)
          .catch((err: unknown) => {
            if (err instanceof SourceError) return null;
            throw err;
          });
        if (version !== null) {
          const measures = zeplinLayerText(version);
          measured = true;
          anyMeasured = true;
          truncated ||= measures.truncated;
          files.push({
            name: `${file}.md`,
            data: measuresFile(`${name} · ${title}`, pictureName, version, measures),
          });
        }
      }
      if (picture !== null && pictureName !== null) {
        files.push({ name: pictureName, data: picture });
        sizeBytes += picture.length;
      }
      const image = record(screen.image);
      const size =
        px(image?.width) !== null && px(image?.height) !== null
          ? `, ${px(image?.width)} × ${px(image?.height)} px`
          : '';
      lines.push(
        `${at + 1}. ${title}${size}, ${pictureName === null ? 'görsel yok' : `görsel: ${pictureName}`}${measured ? `, ölçüler: ${file}.md` : ''}`,
      );
    }
    if (screens.length > SECTION_MEASURED) truncated = true;
    // Not one picture and not one measure of a section that has screens: nothing was read.
    if (screens.length > 0 && sizeBytes === 0 && !anyMeasured)
      throw new SourceError('render_failed');
    if (undrawn > 0) truncated = true;
    const count = `${screens.length}${found.length > screens.length ? ' (daha fazlası var)' : ''}`;
    return {
      kind: 'zeplin',
      name,
      files: [
        {
          name: `${base}.md`,
          data: [
            DATA_NOTICE,
            '',
            `# Zeplin bölümü: ${name}`,
            '',
            ...(inline(section.description, 500) === ''
              ? []
              : [`Açıklama: ${inline(section.description, 500)}`, '']),
            screens.length === 0
              ? 'Bu bölümde ekran yok.'
              : `Bağlantı tek bir ekranı değil, bir bölümü gösteriyor: ${count} ekran.`,
            '',
            ...lines,
            '',
            ...(screens.length > SECTION_MEASURED
              ? [
                  `> Görseli alınan ekran en çok ${SECTION_DRAWN}, ölçüsü alınan en çok ${SECTION_MEASURED}.`,
                  '',
                ]
              : []),
          ].join('\n'),
        },
        ...files,
      ],
      sizeBytes,
      truncated,
      ...(undrawn > 0 ? { truncatedReason: 'render_failed' as const } : {}),
    };
  }

  /** The screens directly in a section, in the order Zeplin shows them. */
  async #screensOf(
    project: string,
    sectionId: string,
    signal: AbortSignal | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    return records(
      await this.#api.get(
        `${project}/screens`,
        { section_id: sectionId, sort: 'section', limit: SECTION_LISTED },
        signal,
      ),
    );
  }

  /** A section without a screen of its own can hold sections: theirs, the first few. */
  async #screensInside(
    project: string,
    sectionId: string,
    signal: AbortSignal | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    const inner = records(await this.#api.get(`${project}/screen_sections`, { limit: 100 }, signal))
      .filter((section) => record(section.parent)?.id === sectionId)
      .map((section) => apiId(section.id))
      .filter((id) => id !== null);
    const screens: Array<Record<string, unknown>> = [];
    for (const id of inner.slice(0, SUBSECTIONS_MAX))
      screens.push(...(await this.#screensOf(project, id, signal)));
    return screens;
  }

  /** A picture without a credential; null when it cannot be had. */
  async #picture(address: unknown, signal: AbortSignal | undefined): Promise<Buffer | null> {
    try {
      return await fetchImage(address, {
        testMode: this.#api.testMode,
        maxBytes: IMAGE_MAX_BYTES,
        signal,
        fetch: this.#o.fetch,
      });
    } catch (err) {
      if (err instanceof SourceError) return null;
      throw err;
    }
  }
}

/** The text of one screen: where its picture is, then its measures. */
function measuresFile(
  name: string,
  picture: string | null,
  version: Record<string, unknown>,
  measures: { lines: string[] },
): string {
  const density = px(version.density_scale);
  return [
    DATA_NOTICE,
    '',
    `# Zeplin: ${name}`,
    '',
    picture !== null
      ? `Görsel: ${picture}${density ? ` (${density}x çizim; ölçüler 1x)` : ''}`
      : 'Görsel: alınamadı',
    ...measures.lines,
  ].join('\n');
}
