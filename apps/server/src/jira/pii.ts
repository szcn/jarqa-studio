/**
 * Personal-data masking of Jira text (K-116, `docs/JIRA.md` "Kişisel veri maskelemesi"). Runs
 * inside `sanitizeJiraText`, so every stored, shown, exported and model-bound copy is masked,
 * whatever the connection's content policy.
 *
 * Masked: Turkish mobile and landline numbers, Turkish vehicle plates, TCKN (only when the two
 * check digits hold; also written 3-3-3-2), IBAN (only when mod 97 holds; TR also by its fixed
 * shape; any case, space or dash groups), payment card numbers (only when Luhn holds and the
 * first digits are a card scheme's, G-03) and person names
 * Jira gives as structured data (comment authors, ADF mentions, assignee/reporter display names):
 * a name becomes `Kişi-<6 hex>`, the same token for the same name within the issue. E-mail is
 * masked by `text.ts`. Every other kind becomes `[maskeli:<tür>]`.
 *
 * Every pattern is bounded and anchored on a non-alphanumeric boundary: linear in the input.
 */
import { createHash } from 'node:crypto';

export type PiiKind = 'e-posta' | 'telefon' | 'plaka' | 'tckn' | 'iban' | 'kart' | 'kişi';

export const maskToken = (kind: PiiKind): string => `[maskeli:${kind}]`;

/** The prefix every `[maskeli:…]` token shares (counting). */
export const MASK_TOKEN_PREFIX = '[maskeli:';

/** A masked person: `Kişi-` + 6 hex. */
export const PERSON_TOKEN = /Kişi-[0-9a-f]{6}/g;

/* ------------------------------------------------------------------ TCKN */

/** Turkish identity number: 11 digits, first not 0, two check digits. */
export function isValidTckn(value: string): boolean {
  if (!/^[1-9]\d{10}$/.test(value)) return false;
  const d = [...value].map(Number);
  const odd = d[0]! + d[2]! + d[4]! + d[6]! + d[8]!;
  const even = d[1]! + d[3]! + d[5]! + d[7]!;
  if ((((odd * 7 - even) % 10) + 10) % 10 !== d[9]) return false;
  return d.slice(0, 10).reduce((a, b) => a + b, 0) % 10 === d[10];
}

/* ------------------------------------------------------------------ IBAN */

/**
 * IBAN check (ISO 13616): 15–34 characters, mod 97 = 1; TR is 26 characters, digits only. Spaces
 * and dashes between groups and the letter case do not matter.
 */
export function isValidIban(raw: string): boolean {
  const value = raw.replace(/[ -]/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(value)) return false;
  if (value.startsWith('TR') && !/^TR\d{24}$/.test(value)) return false;
  const moved = `${value.slice(4)}${value.slice(0, 4)}`;
  let rest = 0;
  for (const char of moved) {
    const code = char.charCodeAt(0);
    const digits = code >= 65 ? String(code - 55) : char;
    for (const digit of digits) rest = (rest * 10 + Number(digit)) % 97;
  }
  return rest === 1;
}

/* ---------------------------------------------------------------- cards */

/**
 * Payment card number (PAN): 13–19 digits, Luhn check holds, and the number starts like a card
 * scheme's: 2–6 (Mastercard 2-series, Amex, Diners, JCB, Visa, Mastercard, Maestro, Discover,
 * UnionPay) or 9792 (Troy). Ids and timestamps that start with 0, 1, 7, 8 or 9 are never a card.
 */
export function isValidCardNumber(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  if (!/^[2-6]/.test(digits) && !digits.startsWith('9792')) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/* --------------------------------------------------------------- plates */

/**
 * Turkish plate: province 01–81, 1–3 letters (Q, W, X and the Turkish letters are not used), then
 * digits: 1 letter → 4–5 digits, 2 letters → 3–4, 3 letters → 2–3. Unit-like letter groups are
 * never a plate ("16 GB 512").
 */
const PLATE_UNITS = new Set([
  'KB',
  'MB',
  'GB',
  'TB',
  'PB',
  'MS',
  'TL',
  'HZ',
  'PX',
  'DK',
  'SN',
  'SA',
  'NO',
  'ID',
  'PR',
  'UI',
  'API',
  'USD',
  'EUR',
  'GBP',
  'SKU',
  'KG',
  'GR',
  'LT',
  'CM',
  'MM',
  'KM',
  'MHZ',
  'GHZ',
  'RPS',
  'RPM',
  'FPS',
  'ADT',
  'AD',
]);

function isPlate(letters: string, digits: string): boolean {
  if (PLATE_UNITS.has(letters)) return false;
  const n = digits.length;
  if (letters.length === 1) return n === 4 || n === 5;
  if (letters.length === 2) return n === 3 || n === 4;
  return n === 2 || n === 3;
}

/* ------------------------------------------------------------- patterns */

/** Country code + 2 check digits + 4-character groups, any case, groups split by a space or dash. */
const IBAN =
  /(?<![\p{L}\p{N}])([A-Za-z]{2}\d{2}(?:[ -]?[A-Za-z0-9]{4}){2,7}(?:[ -]?[A-Za-z0-9]{1,4})?)(?![\p{L}\p{N}])/gu;
/** The last group of a candidate, after its separator (a following word the pattern took). */
const IBAN_LAST_GROUP = /[ -][A-Za-z0-9]{1,4}$/;
/**
 * A card number: 13–19 digits in one run, or a 4-digit group and 2–5 more groups of 3–6 digits,
 * split by the same single space or dash (`4111 1111 1111 1111`, `3782-822463-10005`). Never
 * starts inside a digit run, a word, a version or a key (`A-1`), nor after `1234 `.
 */
const CARD =
  /(?<![\p{L}\p{N}_./-])(?<!\d[ -])(\d{13,19}|\d{4}([ -])\d{3,6}(?:\2\d{3,6}){1,4})(?![\p{L}\p{N}_]|[.,]\d)/gu;
/** 11 digits on their own: not inside a number, word, version (`1.2`), path or key (`A-1`). */
const TCKN = /(?<![\p{L}\p{N}_./-])([1-9]\d{10})(?![\p{L}\p{N}_]|[.,]\d)/gu;
/** The same 11 digits written 3-3-3-2 with one kind of separator: `100 000 001 46`, `100-000-001-46`. */
const TCKN_GROUPED =
  /(?<![\p{L}\p{N}_./-])(?<!\d[ -])([1-9]\d{2}([ -])\d{3}\2\d{3}\2\d{2})(?![\p{L}\p{N}_]|[.,]\d|[ -]\d)/gu;
/** With a trunk / country prefix: +90, 0090 or 0, then a 2xx–5xx code and 7 digits. */
const PHONE_PREFIXED =
  /(?<![\p{L}\p{N}+])(?:(?:\+|00)90[ .-]?|\(?0[ .-]?)\(?[2-5]\d{2}\)?[ .-]?\d{3}[ .-]?\d{2}[ .-]?\d{2}(?![\p{L}\p{N}]|[.,]\d)/gu;
/** A mobile number without prefix only when written in groups: `532 123 45 67`, `(532) 123-4567`. */
const PHONE_MOBILE =
  /(?<![\p{L}\p{N}+])\(?5\d{2}\)?[ .-]\d{3}[ .-]?\d{2}[ .-]?\d{2}(?![\p{L}\p{N}]|[.,]\d)/gu;
const PLATE =
  /(?<![\p{L}\p{N}_./-])(0[1-9]|[1-7]\d|8[01])[ -]?([A-PR-VYZ]{1,3})[ -]?(\d{2,5})(?![\p{L}\p{N}_]|[.,]\d)/gu;
/**
 * A plate written with ONE lower-case letter, split on both sides: `06 a 1234`, `34-b-12345`.
 * Lower-case letter groups of 2–3 are not taken ("25 en 100", "50 ve 1000", short hex ids).
 */
const PLATE_LOWER =
  /(?<![\p{L}\p{N}_./-])(?:0[1-9]|[1-7]\d|8[01])[ -][a-pr-vyz][ -]\d{4,5}(?![\p{L}\p{N}_]|[.,]\d)/gu;

/**
 * The longest valid value at the start of `whole`: `whole` itself, else `whole` without its last
 * separated groups (a word or number the pattern took after the value). Returns the masked text,
 * or null when no prefix is valid.
 */
function maskLeading(
  whole: string,
  lastGroup: RegExp,
  valid: (candidate: string) => boolean,
  token: string,
): string | null {
  for (let candidate = whole; candidate !== '';) {
    if (valid(candidate)) return `${token}${whole.slice(candidate.length)}`;
    const trimmed = candidate.replace(lastGroup, '');
    if (trimmed === candidate) return null;
    candidate = trimmed;
  }
  return null;
}

/**
 * Masks payment card numbers only (Luhn and scheme prefix must hold): `[maskeli:kart]`. Used by
 * `maskPersonalData` and, on their own, by the export sanitiser (`reports/sanitize.ts`) and the
 * provider output redactor (`providers/redact.ts`), whose texts are not Jira's.
 */
export function maskCardNumbers(text: string): { text: string; count: number } {
  let count = 0;
  const out = text.replace(
    CARD,
    (whole: string, _number: string, separator: string | undefined) => {
      const masked =
        separator === undefined
          ? isValidCardNumber(whole)
            ? maskToken('kart')
            : null
          : maskLeading(
              whole,
              separator === ' ' ? / \d+$/ : /-\d+$/,
              (candidate) => isValidCardNumber(candidate.split(separator).join('')),
              maskToken('kart'),
            );
      if (masked === null) return whole;
      count += 1;
      return masked;
    },
  );
  return { text: out, count };
}

/**
 * Masks phones, plates, TCKN, IBAN and card numbers in already-tidied text. Returns the text and
 * how many values were masked. Order: IBAN and card (hold long digit runs) → TCKN → phones →
 * plates.
 */
export function maskPersonalData(text: string): { text: string; count: number } {
  let count = 0;
  let out = text.replace(IBAN, (whole: string) => {
    const masked = maskLeading(whole, IBAN_LAST_GROUP, isValidIban, maskToken('iban'));
    if (masked === null) return whole;
    count += 1;
    return masked;
  });
  const cards = maskCardNumbers(out);
  out = cards.text;
  count += cards.count;
  for (const pattern of [TCKN, TCKN_GROUPED])
    out = out.replace(pattern, (whole: string) => {
      if (!isValidTckn(whole.replace(/[ -]/g, ''))) return whole;
      count += 1;
      return maskToken('tckn');
    });
  for (const pattern of [PHONE_PREFIXED, PHONE_MOBILE])
    out = out.replace(pattern, () => {
      count += 1;
      return maskToken('telefon');
    });
  out = out.replace(PLATE, (whole: string, _province: string, letters: string, digits: string) => {
    if (!isPlate(letters, digits)) return whole;
    count += 1;
    return maskToken('plaka');
  });
  out = out.replace(PLATE_LOWER, () => {
    count += 1;
    return maskToken('plaka');
  });
  return { text: out, count };
}

/* --------------------------------------------------------------- people */

const NAMES_MAX = 200;
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const displayName = (name: string): string =>
  name.normalize('NFC').replace(/^@+/, '').replace(/\s+/g, ' ').trim();
const normalizeName = (name: string): string => displayName(name).toLocaleLowerCase('tr');

/**
 * Person names from Jira's structured data (comment author, ADF mention, assignee, reporter) →
 * `Kişi-<6 hex>`. The token is sha256(salt, normalised name): the service salts with the
 * connection and the issue key, so the same person has the same token in every read of that issue
 * (stable within a read, and a re-read does not look "changed"), while the token cannot be
 * matched across issues. Names seen once are also replaced where they occur in free text of the
 * same read (`replaceKnown`); a first name alone is not.
 */
export class PersonMasker {
  readonly #salt: string;
  /** Normalised name → token and the name as Jira wrote it (the free-text pattern). */
  readonly #names = new Map<string, { token: string; display: string }>();
  /** How many structured names were turned into tokens (`token`). */
  issued = 0;

  constructor(salt: string) {
    this.#salt = salt;
  }

  /** The token of a structured name; registers it for `replaceKnown`. */
  token(name: string): string {
    const key = normalizeName(name);
    if (key === '') return maskToken('kişi');
    this.issued += 1;
    const known = this.#names.get(key);
    if (known !== undefined) return known.token;
    const token = `Kişi-${createHash('sha256').update(`${this.#salt}\n${key}`, 'utf8').digest('hex').slice(0, 6)}`;
    if (this.#names.size < NAMES_MAX) this.#names.set(key, { token, display: displayName(name) });
    return token;
  }

  /** Replaces every registered name (3+ characters, with a letter) in free text. */
  replaceKnown(text: string): { text: string; count: number } {
    let count = 0;
    let out = text;
    // Longest first: "Ayşe Test Yılmaz" before "Ayşe Test".
    const names = [...this.#names.values()]
      .filter(({ display }) => display.length >= 3 && /\p{L}/u.test(display))
      .sort((a, b) => b.display.length - a.display.length);
    for (const { display, token } of names) {
      const pattern = new RegExp(
        `(?<![\\p{L}\\p{N}])@?${escapeRegExp(display).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`,
        'giu',
      );
      out = out.replace(pattern, () => {
        count += 1;
        return token;
      });
    }
    return { text: out, count };
  }
}
