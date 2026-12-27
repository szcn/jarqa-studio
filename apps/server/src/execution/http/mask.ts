/**
 * HTTP kanıtı için maskeleme. Kural: `docs/EXECUTION.md` "Sırlar ve maskeleme".
 *
 * Üç katman vardır ve hepsi kayda giren her metne uygulanır:
 * 1. Hassas başlıklar (`Authorization`, `Cookie` …) tümüyle `••••••` olur.
 * 2. Adı hassas olan JSON/form/sorgu alanlarının değeri `••••••` olur (iç içe dahil).
 * 3. Çözülmüş sır değerleri nerede geçerse geçsin `{{secret:AD}}` başvurusuna geri çevrilir.
 */
import type { Json } from '@studio/contracts';

export const MASK = '••••••';

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
]);
/** `X-Auth*`: `X-Auth`, `X-Auth-User`, `X-Authenticated-As`, `X-Authorization`; `X-Author` değil. */
const SENSITIVE_HEADER_PATTERN =
  /token|secret|api[-_]?key|^x-auth($|[^a-z]|enticat|oriz|n|z)|^x-(session|csrf|xsrf)/i;
/** Adın neresinde geçerse geçsin hassas sayılan parçalar. */
const SENSITIVE_FIELD_PATTERN =
  /password|parola|[sş][iİı]fre|token|secret|api[_-]?key|authorization/i;
/** Ayraçlar atılıp küçük harfe çevrilmiş adda aranan parçalar (`session_id`, `privateKey`). */
const SENSITIVE_COMPACT_PATTERN =
  /passwd|passphrase|sessionid|accesskey|privatekey|credential|signature|jwt|csrf|xsrf/;
/**
 * Yalnız ayrı sözcük olarak hassas olan kısa adlar: `pin`, `pinCode`, `user_pin` eşleşir;
 * `shipping`, `spinner`, `passenger` eşleşmez.
 */
const SENSITIVE_WORDS = new Set(['pwd', 'pass', 'sid', 'otp', 'pin', 'cvv', 'cvc', 'auth']);
/** Yalnız adın tamamı buysa hassas: `access` eşleşir, `accessLevel` eşleşmez. */
const SENSITIVE_WHOLE_NAMES = new Set(['access', 'refresh']);

/** Adı sözcüklerine ayırır: `userPIN`, `user_pin`, `user-pin` → `user`, `pin`. */
function words(name: string): string[] {
  return name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

export function isSensitiveHeader(name: string): boolean {
  const trimmed = name.trim();
  return SENSITIVE_HEADERS.has(trimmed.toLowerCase()) || SENSITIVE_HEADER_PATTERN.test(trimmed);
}

export function isSensitiveField(key: string): boolean {
  if (SENSITIVE_FIELD_PATTERN.test(key)) return true;
  const parts = words(key);
  const compact = parts.join('');
  return (
    SENSITIVE_WHOLE_NAMES.has(compact) ||
    SENSITIVE_COMPACT_PATTERN.test(compact) ||
    parts.some((word) => SENSITIVE_WORDS.has(word))
  );
}

export type ValueMasker = (text: string) => string;

/** WHATWG URL ayrıştırıcısının yol ve sorguda kendiliğinden kodladığı karakterler. */
function percentEncode(value: string, extra: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || code >= 0x7f || extra.includes(char)) {
      out += [...Buffer.from(char, 'utf8')]
        .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`)
        .join('');
    } else {
      out += char;
    }
  }
  return out;
}

/** Bir değerin istekte ve yanıtta görülebileceği kodlanmış biçimleri. */
function variants(value: string): Set<string> {
  const out = new Set<string>([value]);
  const add = (produce: () => string): void => {
    try {
      const variant = produce();
      if (variant.length > 0) out.add(variant);
    } catch {
      // Kodlanamayan değer (ör. yalnız vekil çift): bu biçim yok.
    }
  };
  add(() => encodeURIComponent(value));
  add(() => encodeURI(value));
  add(() => new URLSearchParams({ a: value }).toString().slice(2));
  add(() => JSON.stringify(value).slice(1, -1));
  add(() => percentEncode(value, '"<>`{}^'));
  add(() => percentEncode(value, '"<>\''));
  return out;
}

/**
 * Verilen değerleri (ve kodlanmış biçimlerini) metinde bulup yerine başvuruyu yazan işlev.
 * Uzun değer önce değiştirilir ki biri ötekinin parçasıysa yarım kalmasın.
 */
export function createValueMasker(
  entries: readonly { value: string; replacement: string }[],
): ValueMasker {
  const pairs: [string, string][] = [];
  for (const entry of entries) {
    if (entry.value.length === 0) continue;
    for (const variant of variants(entry.value)) pairs.push([variant, entry.replacement]);
  }
  if (pairs.length === 0) return (text) => text;
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (text) => {
    let out = text;
    for (const [needle, replacement] of pairs) {
      if (out.includes(needle)) out = out.split(needle).join(replacement);
    }
    return out;
  };
}

export function hasSensitiveKey(value: Json): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasSensitiveKey);
  return Object.entries(value).some(
    ([key, inner]) => isSensitiveField(key) || hasSensitiveKey(inner),
  );
}

/** Adı hassas olan her alanın değerini (türü ne olursa olsun) maskeler. */
export function maskJson(value: Json): Json {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(maskJson);
  const out: { [key: string]: Json } = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = isSensitiveField(key) ? MASK : maskJson(inner);
  }
  return out;
}

/** JSON değerindeki her metin yaprağına (ve anahtara) değer maskesini uygular. */
export function maskJsonValues(value: Json, maskValue: ValueMasker): Json {
  if (typeof value === 'string') return maskValue(value);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((inner) => maskJsonValues(inner, maskValue));
  const out: { [key: string]: Json } = {};
  for (const [key, inner] of Object.entries(value)) {
    out[maskValue(key)] = maskJsonValues(inner, maskValue);
  }
  return out;
}

export function maskHeaders(
  headers: Record<string, string>,
  maskValue: ValueMasker,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = isSensitiveHeader(name) ? MASK : maskValue(value);
  }
  return out;
}

function decodeKey(raw: string): string {
  try {
    return decodeURIComponent(raw.replaceAll('+', ' '));
  } catch {
    return raw;
  }
}

/** `a=1&parola=x` biçimindeki metinde hassas adların değerini maskeler. */
export function maskPairs(text: string): string {
  return text
    .split('&')
    .map((part) => {
      const eq = part.indexOf('=');
      if (eq < 0) return part;
      const rawKey = part.slice(0, eq);
      return isSensitiveField(decodeKey(rawKey)) ? `${rawKey}=${MASK}` : part;
    })
    .join('&');
}

/** Adresteki kullanıcı bilgisini ve hassas sorgu/parça değerlerini maskeler. */
export function maskUrl(raw: string, maskValue: ValueMasker): string {
  const hashAt = raw.indexOf('#');
  const beforeHash = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const hash = hashAt >= 0 ? raw.slice(hashAt + 1) : null;
  const queryAt = beforeHash.indexOf('?');
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : null;

  let out = base.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, `$1${MASK}@`);
  if (query !== null) out += `?${maskPairs(query)}`;
  if (hash !== null) out += `#${hash.includes('=') ? maskPairs(hash) : hash}`;
  return maskValue(out);
}

const LOOSE_JSON_FIELD =
  /("((?:[^"\\]|\\.)*)"\s*:\s*)("(?:[^"\\]|\\.)*"?|-?\d[\d.eE+-]*|true|false|null)/g;

/**
 * Gövde metnini maskeler. JSON ayrıştırıldıysa ve hassas alan içeriyorsa gövde maskeli
 * değerden yeniden yazılır; ayrıştırılamadıysa (kesilmiş ya da JSON olmayan gövde) hassas
 * adlı `"ad": değer` çiftleri ve form çiftleri metin üzerinde maskelenir.
 */
export function maskBodyText(
  text: string,
  contentType: string | null,
  json: Json | undefined,
  maskValue: ValueMasker,
): string {
  let out = text;
  if (json !== undefined) {
    if (hasSensitiveKey(json)) {
      out = JSON.stringify(maskJson(json), null, text.includes('\n') ? 2 : undefined);
    }
  } else if (contentType !== null && /x-www-form-urlencoded/i.test(contentType)) {
    out = maskPairs(text);
  } else {
    out = text.replace(LOOSE_JSON_FIELD, (match, prefix: string, key: string) =>
      isSensitiveField(key) ? `${prefix}"${MASK}"` : match,
    );
  }
  return maskValue(out);
}

/** Metni UTF-8 bayt sınırına göre keser; yarım kalan son karakter atılır. */
export function cutToBytes(text: string, maxBytes: number): { text: string; cut: boolean } {
  if (text.length <= maxBytes / 4) return { text, cut: false };
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, cut: false };
  return {
    text: bytes.subarray(0, maxBytes).toString('utf8').replace(/�+$/, ''),
    cut: true,
  };
}
