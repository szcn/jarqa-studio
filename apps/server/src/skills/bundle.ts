import { DEFINITION_MARKDOWN_MAX } from '@studio/contracts';
import type { SkillBundle } from '@studio/contracts';
import {
  DEFINITION_FILE_MAX,
  DEFINITION_MAX_FILES,
  DEFINITION_TOTAL_MAX,
  splitRelativePath,
} from '../definitions/store.ts';
import type { DefinitionFileInput } from '../definitions/store.ts';
import { PayloadTooLargeError, ValidationError } from '../errors.ts';

/**
 * `SkillBundle` ⇄ files. A bundle is untrusted input: paths are checked here and again by the
 * store when it writes; sizes are limited; nothing in it is ever executed.
 */

export const SKILL_FILE = 'SKILL.md';
export const BUNDLE_FORMAT = 'jarqa-skill/1';
const BUNDLE_CONTENT_MAX = 2_000_000;

export interface DecodedBundle {
  /** The name the bundle claims; the frontmatter of `SKILL.md` must agree. */
  name: string;
  markdown: string;
  files: DefinitionFileInput[];
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The buffer as text, or null when it is binary (a NUL byte or invalid UTF-8). `truncated`
 * tolerates a multi-byte character cut off at the end.
 */
export function decodeText(data: Buffer, truncated = false): string | null {
  let end = data.length;
  if (truncated && end > 0) {
    // Step back over an incomplete trailing sequence: continuation bytes, then their lead.
    let back = 0;
    while (back < 3 && end - 1 - back >= 0 && (data[end - 1 - back]! & 0xc0) === 0x80) back += 1;
    const lead = data[end - 1 - back];
    if (lead !== undefined && lead >= 0xc0) {
      const needed = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : 1;
      if (back < needed) end = end - 1 - back;
    }
  }
  const slice = data.subarray(0, end);
  if (slice.includes(0)) return null;
  try {
    return utf8.decode(slice);
  } catch {
    return null;
  }
}

export function decodeBundle(bundle: SkillBundle): DecodedBundle {
  let markdown: string | null = null;
  const files: DefinitionFileInput[] = [];
  let total = 0;
  bundle.files.forEach((file, index) => {
    splitRelativePath(file.path);
    let data: Buffer;
    if (file.encoding === 'utf8') data = Buffer.from(file.content, 'utf8');
    else {
      if (file.content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content))
        throw new ValidationError([
          { path: `body.bundle.files.${index}.content`, message: 'Geçersiz base64 içerik' },
        ]);
      data = Buffer.from(file.content, 'base64');
    }
    if (data.length > DEFINITION_FILE_MAX)
      throw new PayloadTooLargeError(`Paket dosyası çok büyük: ${file.path.slice(0, 120)}`);
    total += data.length;
    if (total > DEFINITION_TOTAL_MAX) throw new PayloadTooLargeError('Paket 10 MB sınırını aşıyor');

    if (file.path === SKILL_FILE) {
      if (markdown !== null)
        throw new ValidationError([
          { path: `body.bundle.files.${index}.path`, message: 'Pakette birden çok SKILL.md var' },
        ]);
      const text = file.encoding === 'utf8' ? file.content : decodeText(data);
      if (text === null)
        throw new ValidationError([
          { path: `body.bundle.files.${index}.content`, message: 'SKILL.md metin olmalı' },
        ]);
      if (text.length > DEFINITION_MARKDOWN_MAX)
        throw new PayloadTooLargeError(
          `SKILL.md en çok ${DEFINITION_MARKDOWN_MAX} karakter olabilir`,
        );
      markdown = text;
    } else files.push({ path: file.path, data });
  });
  if (markdown === null || markdown === '')
    throw new ValidationError([
      { path: 'body.bundle.files', message: 'Pakette kök dizinde SKILL.md yok ya da boş' },
    ]);
  return { name: bundle.name, markdown, files };
}

export function encodeBundle(
  name: string,
  markdown: string,
  files: DefinitionFileInput[],
): SkillBundle {
  if (files.length + 1 > DEFINITION_MAX_FILES)
    throw new PayloadTooLargeError(
      `Skill ${DEFINITION_MAX_FILES} dosyadan fazlasını içeriyor; paketlenemez`,
    );
  let total = Buffer.byteLength(markdown, 'utf8');
  const entries: SkillBundle['files'] = [{ path: SKILL_FILE, encoding: 'utf8', content: markdown }];
  for (const file of files) {
    total += file.data.length;
    if (total > DEFINITION_TOTAL_MAX)
      throw new PayloadTooLargeError('Skill 10 MB sınırını aşıyor; paketlenemez');
    const text = decodeText(file.data);
    const content = text ?? file.data.toString('base64');
    if (file.data.length > DEFINITION_FILE_MAX || content.length > BUNDLE_CONTENT_MAX)
      throw new PayloadTooLargeError(`Dosya paketlenemeyecek kadar büyük: ${file.path}`);
    entries.push({ path: file.path, encoding: text === null ? 'base64' : 'utf8', content });
  }
  return { format: BUNDLE_FORMAT, name, files: entries };
}
