/**
 * Modelin (ya da test edilen ürünün belgesinin) verdiği JSON şemaları için iki denetim:
 *
 * 1. Boş doğrulama: hiçbir şeyi kısıtlamayan şema (`{}`, yalnız açıklama taşıyan şema) her
 *    yanıtı geçirir; böyle bir şema "geçti" üretmemelidir.
 * 2. Düzenli ifade güvenliği: `pattern` / `patternProperties` sunucuda çalıştırılır. Çok uzun
 *    ya da iç içe yinelemeli (`(a+)+`) ifade felaket geri izlemeyle süreci kilitleyebilir;
 *    böyle bir şema derlenmeden reddedilir. Düzenli ifade çalıştıran şema ayrıca çok uzun
 *    metin içeren yanıta uygulanmaz.
 */
import type { Json } from '@studio/contracts';

export const MAX_PATTERN_CHARS = 200;
/** Düzenli ifadeyle sınanacak tek metnin en çok uzunluğu (karakter). */
export const MAX_REGEX_SUBJECT_CHARS = 100_000;

type Node = { [key: string]: unknown };
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/* ------------------------------------------------------------ boş doğrulama */

/** Doğrulamayı etkilemeyen anahtarlar (açıklama, kimlik, tanım deposu, OpenAPI ekleri). */
const ANNOTATIONS = new Set([
  '$schema',
  '$id',
  '$anchor',
  '$comment',
  '$vocabulary',
  '$defs',
  'definitions',
  'title',
  'description',
  'default',
  'example',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
  'nullable',
  'externalDocs',
  'xml',
  // Tek başına `if` hiçbir şeyi kısıtlamaz; kısıt `then` / `else` ile gelir.
  'if',
]);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', 'dependentSchemas']);
const SCHEMA_LISTS = new Set(['allOf', 'prefixItems']);
const SINGLE_SCHEMAS = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'propertyNames',
  'then',
  'else',
]);
const MAX_DEPTH = 30;

/**
 * Şema en az bir değeri reddedebilir mi. `$ref` kısıtlayıcı sayılır (hedefi izlenmez).
 * Kuşkulu durumda `true` döner: amaç yalnız açıkça boş şemaları yakalamaktır.
 */
export function schemaConstrains(schema: unknown, depth = 0): boolean {
  if (schema === false) return true;
  if (!isNode(schema)) return false;
  if (depth > MAX_DEPTH) return true;
  const inner = (value: unknown): boolean => schemaConstrains(value, depth + 1);
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key) || key.startsWith('x-')) continue;
    if (SCHEMA_MAPS.has(key)) {
      if (isNode(value) && Object.values(value).some(inner)) return true;
    } else if (SCHEMA_LISTS.has(key)) {
      if (Array.isArray(value) && value.some(inner)) return true;
    } else if (key === 'anyOf') {
      // Dallardan biri boşsa bütün `anyOf` boştur.
      if (Array.isArray(value) && value.every(inner)) return true;
    } else if (SINGLE_SCHEMAS.has(key)) {
      if (inner(value)) return true;
    } else {
      return true;
    }
  }
  return false;
}

/* ------------------------------------------------------- düzenli ifadeler */

/** `index` konumunda sınırsız yineleme (`+`, `*`, `{n,}`) başlıyor mu. */
function repeatsAt(source: string, index: number): boolean {
  const char = source[index];
  if (char === '+' || char === '*') return true;
  return char === '{' && /^\{\d+,\}/.test(source.slice(index, index + 12));
}

/** İçinde sınırsız yineleme olan bir öbeğin kendisi de sınırsız yineleniyor mu: `(a+)+`. */
export function hasNestedQuantifier(source: string): boolean {
  /** Açık öbekler: içinde sınırsız yineleme görüldü mü. */
  const open: boolean[] = [];
  let inClass = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      index += 1;
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
    } else if (char === '(') {
      open.push(false);
    } else if (char === ')') {
      const inner = open.pop() ?? false;
      const repeated = repeatsAt(source, index + 1);
      if (inner && repeated) return true;
      if ((inner || repeated) && open.length > 0) open[open.length - 1] = true;
    } else if (open.length > 0 && repeatsAt(source, index)) {
      open[open.length - 1] = true;
    }
  }
  return false;
}

/** Düzenli ifade sunucuda çalıştırılamayacaksa Türkçe neden, çalıştırılabilirse null. */
export function unsafePatternReason(source: string): string | null {
  if (source.length > MAX_PATTERN_CHARS) {
    return `düzenli ifade ${MAX_PATTERN_CHARS} karakterden uzun (${source.length})`;
  }
  if (hasNestedQuantifier(source)) {
    return `düzenli ifade iç içe yineleme içeriyor ("(a+)+" biçimi felaket geri izlemeye yol açar): ${source}`;
  }
  return null;
}

export interface SchemaScan {
  /** Reddedilen ilk düzenli ifadenin nedeni; yoksa null. */
  unsafe: string | null;
  /** Şema düzenli ifade çalıştırır (`pattern`, `patternProperties`, `format`). */
  usesRegex: boolean;
  /** `resolveRef`'in çözemediği bir `$ref` görüldü: tarama eksik kalmış olabilir. */
  unresolvedRef: boolean;
}

/** Değeri şema olmayan, içine girilmeyen anahtarlar. */
const DATA_KEYWORDS = new Set(['enum', 'const', 'default', 'example', 'examples']);
const NAMED_SCHEMAS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
  'definitions',
]);

/**
 * Şemayı ve ulaştığı yerel `$ref` hedeflerini dolaşır. `resolveRef` çözemediği başvuru için
 * `undefined` döner (uzak başvuru izlenmez; derleme aşaması onu zaten reddeder).
 */
export function scanSchema(schema: unknown, resolveRef: (ref: string) => unknown): SchemaScan {
  const scan: SchemaScan = { unsafe: null, usesRegex: false, unresolvedRef: false };
  const seen = new Set<unknown>();
  const pending: unknown[] = [schema];
  const check = (source: string): void => {
    scan.usesRegex = true;
    scan.unsafe ??= unsafePatternReason(source);
  };
  while (pending.length > 0 && scan.unsafe === null) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      pending.push(...(current as unknown[]));
      continue;
    }
    if (!isNode(current) || seen.has(current)) continue;
    seen.add(current);
    for (const [key, value] of Object.entries(current)) {
      if (DATA_KEYWORDS.has(key)) continue;
      if (key === 'pattern' && typeof value === 'string') check(value);
      else if (key === 'format' && typeof value === 'string') scan.usesRegex = true;
      else if (key === '$ref' && typeof value === 'string') {
        const target = resolveRef(value);
        if (target === undefined) scan.unresolvedRef = true;
        else pending.push(target);
      } else if (NAMED_SCHEMAS.has(key) && isNode(value)) {
        if (key === 'patternProperties') for (const source of Object.keys(value)) check(source);
        pending.push(...Object.values(value));
      } else if (typeof value === 'object') pending.push(value);
    }
  }
  return scan;
}

/** JSON değerindeki en uzun metnin (anahtarlar dahil) uzunluğu. */
export function longestString(value: Json | undefined): number {
  let longest = 0;
  const pending: (Json | undefined)[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === 'string') longest = Math.max(longest, current.length);
    else if (Array.isArray(current)) pending.push(...current);
    else if (current !== null && typeof current === 'object') {
      for (const [key, inner] of Object.entries(current)) {
        longest = Math.max(longest, key.length);
        pending.push(inner);
      }
    }
  }
  return longest;
}

/** Düzenli ifade çalıştıran şema bu yanıta uygulanamıyorsa Türkçe neden. */
export function regexSubjectTooLong(scan: SchemaScan, json: Json | undefined): string | null {
  if (!scan.usesRegex || longestString(json) <= MAX_REGEX_SUBJECT_CHARS) return null;
  return `Yanıtta ${MAX_REGEX_SUBJECT_CHARS} karakterden uzun metin var; düzenli ifade ya da biçim denetimi içeren şema bu yanıtta çalıştırılmaz.`;
}
