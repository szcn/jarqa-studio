/**
 * Alan yolu: `a.b[0].c`, `$.a.b`, `$[0]`, `a["nokta.lı anahtar"]`. Negatif dizin sondan sayar.
 * Joker (`*`), dilim ve süzgeç yoktur: yol tek bir değeri gösterir.
 */
import type { Json } from '@studio/contracts';

export class PathSyntaxError extends Error {
  constructor(path: string, detail: string) {
    super(`Alan yolu geçersiz ("${path}"): ${detail}`);
    this.name = 'PathSyntaxError';
  }
}

export type PathSegment = string | number;

export function parsePath(path: string): PathSegment[] {
  const text = path.trim();
  const segments: PathSegment[] = [];
  let at = 0;
  if (text.startsWith('$')) at = 1;
  else if (text.length === 0) throw new PathSyntaxError(path, 'yol boş');

  const readName = (): void => {
    const start = at;
    while (at < text.length && text[at] !== '.' && text[at] !== '[' && text[at] !== ']') at += 1;
    if (at === start) throw new PathSyntaxError(path, `${start + 1}. konumda alan adı bekleniyor`);
    segments.push(text.slice(start, at));
  };

  if (at === 0) readName();
  while (at < text.length) {
    const char = text[at];
    if (char === '.') {
      at += 1;
      readName();
    } else if (char === '[') {
      at += 1;
      const quote = text[at];
      if (quote === '"' || quote === "'") {
        const end = text.indexOf(quote, at + 1);
        if (end < 0) throw new PathSyntaxError(path, 'tırnak kapatılmamış');
        segments.push(text.slice(at + 1, end));
        at = end + 1;
      } else {
        const end = text.indexOf(']', at);
        if (end < 0) throw new PathSyntaxError(path, '"]" eksik');
        const index = text.slice(at, end);
        if (!/^-?\d+$/.test(index)) {
          throw new PathSyntaxError(path, `"[${index}]" bir dizin değil`);
        }
        segments.push(Number(index));
        at = end;
      }
      if (text[at] !== ']') throw new PathSyntaxError(path, '"]" eksik');
      at += 1;
    } else {
      throw new PathSyntaxError(path, `${at + 1}. konumda beklenmeyen "${char}"`);
    }
  }
  return segments;
}

export function readPath(
  root: Json,
  segments: readonly PathSegment[],
): { found: true; value: Json } | { found: false } {
  let current: Json = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index =
        typeof segment === 'number' ? segment : /^\d+$/.test(segment) ? Number(segment) : null;
      if (index === null) return { found: false };
      const resolved = index < 0 ? current.length + index : index;
      if (resolved < 0 || resolved >= current.length) return { found: false };
      current = current[resolved] as Json;
    } else if (current !== null && typeof current === 'object') {
      const key = String(segment);
      if (!Object.hasOwn(current, key)) return { found: false };
      current = current[key] as Json;
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}
