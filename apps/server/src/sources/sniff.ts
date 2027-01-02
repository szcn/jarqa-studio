/**
 * K-442: what an attachment IS, from its first bytes. The file name's extension never decides
 * whether a file is opened; it only tells apart the kinds of plain text (csv, html, json …),
 * which have no signature of their own.
 */
import type { RunSourceKind } from '@studio/contracts';

export type SniffedType =
  | 'pdf'
  | 'png'
  | 'jpg'
  | 'gif'
  | 'webp'
  /** A zip container; what it holds is decided from its directory (`attachment.ts`). */
  | 'zip'
  /** The old Office container (`.xls`, `.doc`, `.ppt`, `.msg`), also a password-protected xlsx. */
  | 'ole'
  | 'video'
  | 'audio'
  | 'archive'
  | 'text'
  | 'unknown';

const ascii = (data: Buffer, at: number, length: number): string =>
  data.toString('latin1', at, at + length);

const VIDEO_BRANDS = /^(isom|iso2|mp4|avc1|M4V|qt|3gp|mmp4|MSNV|dash|f4v)/;

/** Text: valid UTF-8 (or UTF-16 with a mark) without control characters a text file never has. */
function looksLikeText(data: Buffer): boolean {
  if (data.length === 0) return false;
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff)) return true;
  const head = data.subarray(0, 64 * 1024);
  let control = 0;
  for (const byte of head) {
    if (byte === 0) return false;
    if (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 12 && byte !== 27)
      control += 1;
  }
  return control <= head.length / 100;
}

export function sniff(data: Buffer): SniffedType {
  if (data.length < 4) return looksLikeText(data) ? 'text' : 'unknown';
  // A UTF-16 byte order mark, before the signatures that begin with the same byte.
  if ((data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff))
    return 'text';
  if (ascii(data, 0, 5) === '%PDF-') return 'pdf';
  if (data.readUInt32BE(0) === 0x89504e47) return 'png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (ascii(data, 0, 4) === 'GIF8') return 'gif';
  if (ascii(data, 0, 4) === 'RIFF' && data.length >= 12) {
    const form = ascii(data, 8, 4);
    return form === 'WEBP'
      ? 'webp'
      : form === 'AVI '
        ? 'video'
        : form === 'WAVE'
          ? 'audio'
          : 'unknown';
  }
  if (ascii(data, 0, 2) === 'PK' && (data[2] === 3 || data[2] === 5) && data[3] === data[2]! + 1)
    return 'zip';
  if (data.readUInt32BE(0) === 0xd0cf11e0) return 'ole';
  if (data.length >= 12 && ascii(data, 4, 4) === 'ftyp')
    return VIDEO_BRANDS.test(ascii(data, 8, 4)) ? 'video' : 'unknown';
  if (data.readUInt32BE(0) === 0x1a45dfa3) return 'video';
  if (ascii(data, 0, 3) === 'ID3' || (data[0] === 0xff && (data[1]! & 0xe0) === 0xe0))
    return 'audio';
  if (
    (data[0] === 0x1f && data[1] === 0x8b) ||
    ascii(data, 0, 6) === '7z\xbc\xaf\x27\x1c' ||
    ascii(data, 0, 4) === 'Rar!' ||
    ascii(data, 0, 3) === 'BZh'
  )
    return 'archive';
  return looksLikeText(data) ? 'text' : 'unknown';
}

/** The lower-case extension of a file name, without the dot; empty when it has none. */
export function extensionOf(filename: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(filename.trim());
  return match ? match[1]!.toLowerCase() : '';
}

/** Which rendering a plain-text file gets, by its extension and, for HTML, by its start. */
export function textFlavour(
  data: Buffer,
  filename: string,
): { kind: RunSourceKind; format: string } {
  const ext = extensionOf(filename);
  const head = data.toString('utf8', 0, Math.min(data.length, 2048)).trimStart().toLowerCase();
  if (
    ext === 'html' ||
    ext === 'htm' ||
    head.startsWith('<!doctype html') ||
    head.startsWith('<html')
  )
    return { kind: 'html', format: 'html' };
  if (ext === 'csv' || ext === 'tsv') return { kind: 'sheet', format: ext };
  if (['md', 'json', 'xml', 'log', 'yaml', 'yml', 'sql', 'har'].includes(ext))
    return { kind: 'text', format: ext };
  return { kind: 'text', format: 'txt' };
}
