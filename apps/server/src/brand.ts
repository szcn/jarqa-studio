/**
 * The organisation's logo for the report header (`STUDIO_BRAND_LOGO`, `STUDIO_BRAND_NAME`).
 * The file is read and checked ONCE, at startup. Only a PNG or an SVG that can do nothing but be
 * drawn is accepted: no script, no event attribute, no `foreignObject`, no reference to anything
 * outside the document. A file that is refused or cannot be read never stops the server: one
 * warning (the file's base name and a reason code) and the header shows no organisation logo.
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { BRAND_LOGO_MAX_BYTES } from '@studio/contracts';
import type { BrandOrganisation } from '@studio/contracts';
import type { Config } from './config.ts';
import type { Logger } from './logger.ts';
import { imageSize } from './reports/image-size.ts';

export interface Brand {
  /** Null: not configured, or the file was refused. */
  organisation: BrandOrganisation | null;
}

export const NO_BRAND: Brand = { organisation: null };

export type BrandLogoRefusal =
  | 'unreadable'
  | 'not_a_file'
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'png_malformed'
  | 'svg_malformed'
  | 'svg_doctype'
  | 'svg_script'
  | 'svg_event_attribute'
  | 'svg_foreign_object'
  | 'svg_external_reference'
  | 'svg_css_escape';

export type BrandLogoCheck =
  { ok: true; mediaType: 'image/png' | 'image/svg+xml' } | { ok: false; reason: BrandLogoRefusal };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const decodeEntities = (value: string): string =>
  value.replace(
    /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi,
    (_, decimal?: string, hex?: string, named?: string) => {
      if (named !== undefined) return NAMED_ENTITIES[named.toLowerCase()] ?? '';
      const code =
        decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? '', 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    },
  );

/**
 * What a value (an attribute, or the text of a `style` element) may not hold: `javascript:`,
 * `@import`, and a `url(…)` that is not a `#fragment` of this document. White space is taken out
 * first, so a line break inside a word hides nothing.
 */
function valueProblem(raw: string): BrandLogoRefusal | null {
  const flat = decodeEntities(raw)
    .replace(/[\p{Cc}\s]+/gu, '')
    .toLowerCase();
  if (flat.includes('javascript:')) return 'svg_script';
  if (flat.includes('@import')) return 'svg_external_reference';
  for (const match of flat.matchAll(/url\(/g)) {
    const target = flat.slice(match.index + 4).replace(/^["']/, '');
    if (!target.startsWith('#')) return 'svg_external_reference';
  }
  return null;
}

/** CSS: a backslash escape can spell `url(` without writing it, so none is allowed. */
const cssProblem = (raw: string): BrandLogoRefusal | null =>
  decodeEntities(raw).includes('\\') ? 'svg_css_escape' : valueProblem(raw);

const NAME = '[A-Za-z_][\\w.:-]*';
const OPEN = new RegExp(`<(${NAME})`, 'y');
const ATTRIBUTE = new RegExp(`\\s+(${NAME})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`, 'y');
const TAG_END = /\s*(\/?)>/y;
const CLOSE = new RegExp(`</(${NAME})\\s*>`, 'y');
const local = (name: string): string => name.slice(name.lastIndexOf(':') + 1).toLowerCase();
const ANIMATION = new Set(['set', 'animate', 'animatetransform', 'animatemotion']);

/**
 * Walks the document tag by tag (no XML library): one `svg` root in the SVG namespace, every tag
 * closed, and nothing in it that runs or reaches outside. Null: the document is fine.
 */
export function svgProblem(text: string): BrandLogoRefusal | null {
  let at = 0;
  // The declaration only: `<?xml-stylesheet` is an instruction and is refused below.
  if (/^<\?xml\s/.test(text)) {
    const end = text.indexOf('?>');
    if (end === -1) return 'svg_malformed';
    at = end + 2;
  }
  const stack: string[] = [];
  let rootSeen = false;
  while (at < text.length) {
    const lt = text.indexOf('<', at);
    const chunk = text.slice(at, lt === -1 ? text.length : lt);
    const parent = stack.at(-1);
    if (parent === undefined) {
      if (chunk.trim() !== '') return rootSeen ? 'svg_malformed' : 'unsupported_type';
    } else if (local(parent) === 'style') {
      const problem = cssProblem(chunk);
      if (problem !== null) return problem;
    }
    if (lt === -1) break;

    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end === -1) return 'svg_malformed';
      at = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (parent === undefined || end === -1) return 'svg_malformed';
      if (local(parent) === 'style') {
        const problem = cssProblem(text.slice(lt + 9, end));
        if (problem !== null) return problem;
      }
      at = end + 3;
      continue;
    }
    // A document type can declare entities and name an outside DTD.
    if (text.startsWith('<!', lt)) return 'svg_doctype';
    // The only instruction an SVG carries after its declaration is `xml-stylesheet`.
    if (text.startsWith('<?', lt)) return 'svg_external_reference';

    CLOSE.lastIndex = lt;
    const closing = CLOSE.exec(text);
    if (closing !== null) {
      if (stack.pop() !== closing[1]) return 'svg_malformed';
      at = CLOSE.lastIndex;
      continue;
    }

    OPEN.lastIndex = lt;
    const opening = OPEN.exec(text);
    if (opening === null) return rootSeen ? 'svg_malformed' : 'unsupported_type';
    const name = opening[1]!;
    const element = local(name);
    if (stack.length === 0) {
      if (rootSeen) return 'svg_malformed';
      if (name !== 'svg') return 'unsupported_type';
      rootSeen = true;
    }
    if (element === 'script') return 'svg_script';
    if (element === 'foreignobject') return 'svg_foreign_object';

    let namespace: string | null = null;
    let cursor = OPEN.lastIndex;
    for (;;) {
      ATTRIBUTE.lastIndex = cursor;
      const attribute = ATTRIBUTE.exec(text);
      if (attribute === null) break;
      cursor = ATTRIBUTE.lastIndex;
      const key = attribute[1]!.toLowerCase();
      const value = attribute[2] ?? attribute[3] ?? '';
      // A namespace name is a name, not an address anything is read from.
      if (key === 'xmlns' || key.startsWith('xmlns:')) {
        if (key === 'xmlns') namespace = value;
        continue;
      }
      const property = local(key);
      if (key.startsWith('on') || property.startsWith('on')) return 'svg_event_attribute';
      const decoded = decodeEntities(value).trim();
      if ((property === 'href' || property === 'src') && !decoded.startsWith('#'))
        return 'svg_external_reference';
      // An animation may not write an address into another element either.
      if (
        ANIMATION.has(element) &&
        property === 'attributename' &&
        local(decoded.toLowerCase()) === 'href'
      )
        return 'svg_external_reference';
      const problem = property === 'style' ? cssProblem(value) : valueProblem(value);
      if (problem !== null) return problem;
    }
    TAG_END.lastIndex = cursor;
    const end = TAG_END.exec(text);
    if (end === null) return 'svg_malformed';
    if (stack.length === 0 && namespace !== SVG_NAMESPACE) return 'svg_malformed';
    if (end[1] !== '/') stack.push(name);
    at = TAG_END.lastIndex;
  }
  return rootSeen && stack.length === 0 ? null : rootSeen ? 'svg_malformed' : 'unsupported_type';
}

/** What the bytes are, by their content (the file's name is not believed). */
export function checkBrandLogo(bytes: Uint8Array): BrandLogoCheck {
  if (bytes.length === 0) return { ok: false, reason: 'empty' };
  if (bytes.length > BRAND_LOGO_MAX_BYTES) return { ok: false, reason: 'too_large' };
  if (PNG_SIGNATURE.every((byte, index) => bytes[index] === byte))
    return imageSize(bytes) === null
      ? { ok: false, reason: 'png_malformed' }
      : { ok: true, mediaType: 'image/png' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'unsupported_type' };
  }
  text = text.replace(/^\u{feff}/u, '').trimStart();
  if (!text.startsWith('<') || text.includes('\x00'))
    return { ok: false, reason: 'unsupported_type' };
  const problem = svgProblem(text);
  return problem === null
    ? { ok: true, mediaType: 'image/svg+xml' }
    : { ok: false, reason: problem };
}

function readLogo(
  file: string,
): { ok: true; logo: string } | { ok: false; reason: BrandLogoRefusal } {
  let bytes: Buffer;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return { ok: false, reason: 'not_a_file' };
    // Decided before the read: a huge file is never taken into memory.
    if (stat.size > BRAND_LOGO_MAX_BYTES) return { ok: false, reason: 'too_large' };
    bytes = readFileSync(file);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const check = checkBrandLogo(bytes);
  return check.ok
    ? { ok: true, logo: `data:${check.mediaType};base64,${bytes.toString('base64')}` }
    : check;
}

/** Called once while the server is built. Never throws. */
export function loadBrand(
  config: Pick<Config, 'brandLogo' | 'brandName'>,
  logger: Pick<Logger, 'warn'>,
): Brand {
  if (config.brandLogo === undefined) return NO_BRAND;
  const read = readLogo(config.brandLogo);
  if (!read.ok) {
    // The base name only: where the file lives is nobody's business in a log.
    logger.warn(
      { file: path.basename(config.brandLogo), reason: read.reason },
      'organisation logo is not used',
    );
    return NO_BRAND;
  }
  return { organisation: { name: config.brandName ?? null, logo: read.logo } };
}
