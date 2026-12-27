/**
 * Jira rich text → plain text, then sanitisation. Two source formats:
 *  - Atlassian Document Format (Cloud REST v3): a JSON tree (`doc` → block nodes → inline nodes).
 *  - Wiki markup (Data Center REST v2, and v2-style custom fields): a string.
 * Nothing is rendered or executed; links become "text (url)", media become a placeholder.
 *
 * Sanitisation reuses the export masker (`reports/sanitize.ts`) and adds rules for values a
 * ticket typically leaks: e-mail addresses, cookies / session ids, well-known token shapes.
 * Invisible and bidirectional control characters (used to hide instructions) are removed.
 */
import { MASK } from '../execution/http/mask.ts';
import { sanitizeText } from '../reports/sanitize.ts';
import { MASK_TOKEN_PREFIX, maskPersonalData, maskToken, PERSON_TOKEN } from './pii.ts';
import type { PersonMasker } from './pii.ts';

const NODES_MAX = 20_000;
const DEPTH_MAX = 40;
/**
 * Most characters any conversion works on. Every field Studio keeps is far shorter (the longest,
 * the description, is 20 000); longer input is cut BEFORE any regular expression runs, so a
 * hostile ticket cannot make the server spend time proportional to its square.
 */
export const CONVERT_MAX = 100_000;
const FIELD_DEPTH_MAX = 20;

type AdfNode = {
  type?: unknown;
  text?: unknown;
  content?: unknown;
  attrs?: unknown;
  marks?: unknown;
};

function attr(node: AdfNode, name: string): string {
  const attrs = node.attrs as Record<string, unknown> | undefined;
  const value = attrs?.[name];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function linkOf(node: AdfNode): string {
  if (!Array.isArray(node.marks)) return '';
  for (const mark of node.marks as AdfNode[]) if (mark?.type === 'link') return attr(mark, 'href');
  return '';
}

/**
 * ADF document (or any ADF node) → plain text. Unknown nodes keep their text content. A mention
 * is a person (K-116): with `people` it becomes that person's `Kişi-…` token, without it
 * `[maskeli:kişi]`; the display name never survives.
 */
export function adfToText(doc: unknown, people?: PersonMasker): string {
  let budget = NODES_MAX;
  const lines: string[] = [];

  const inline = (node: AdfNode, depth: number): string => {
    if (--budget < 0 || depth > DEPTH_MAX || node === null || typeof node !== 'object') return '';
    switch (node.type) {
      case 'text': {
        const text = typeof node.text === 'string' ? node.text : '';
        const href = linkOf(node);
        return href && href !== text ? `${text} (${href})` : text;
      }
      case 'hardBreak':
        return '\n';
      case 'mention': {
        const name = attr(node, 'text').replace(/^@+/, '').trim();
        if (name === '') return '@kullanıcı';
        return `@${people ? people.token(name) : maskToken('kişi')}`;
      }
      case 'emoji':
        return attr(node, 'text') || attr(node, 'shortName');
      case 'inlineCard':
      case 'blockCard':
      case 'embedCard':
        return attr(node, 'url');
      case 'status':
        return `[${attr(node, 'text')}]`;
      case 'date': {
        const ts = Number(attr(node, 'timestamp'));
        return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : '';
      }
      case 'media':
      case 'mediaInline':
        return '[ek]';
      default:
        return children(node)
          .map((child) => inline(child, depth + 1))
          .join('');
    }
  };

  const children = (node: AdfNode): AdfNode[] =>
    Array.isArray(node.content) ? (node.content as AdfNode[]) : [];

  const block = (node: AdfNode, depth: number, prefix: string): void => {
    if (--budget < 0 || depth > DEPTH_MAX || node === null || typeof node !== 'object') return;
    switch (node.type) {
      case 'doc':
      case 'blockquote':
      case 'panel':
      case 'layoutSection':
      case 'layoutColumn':
      case 'bodiedExtension':
      case 'nestedExpand':
      case 'expand': {
        const title = attr(node, 'title');
        if (title) lines.push(`${prefix}${title}`);
        for (const child of children(node)) block(child, depth + 1, prefix);
        return;
      }
      case 'heading':
      case 'paragraph': {
        const text = children(node)
          .map((child) => inline(child, depth + 1))
          .join('');
        for (const line of text.split('\n')) lines.push(`${prefix}${line}`);
        if (node.type === 'heading') lines.push('');
        return;
      }
      case 'bulletList':
      case 'orderedList': {
        let index = Number(attr(node, 'order')) || 1;
        for (const item of children(node)) {
          const marker = node.type === 'bulletList' ? '- ' : `${index}. `;
          index += 1;
          const start = lines.length;
          for (const child of children(item)) block(child, depth + 2, '');
          const itemLines = lines.splice(start).filter((line) => line.trim() !== '');
          itemLines.forEach((line, i) =>
            lines.push(i === 0 ? `${prefix}${marker}${line}` : `${prefix}  ${line}`),
          );
        }
        return;
      }
      case 'taskList':
      case 'decisionList':
        for (const item of children(node)) block(item, depth + 1, prefix);
        return;
      case 'taskItem':
      case 'decisionItem':
      case 'blockTaskItem':
        lines.push(
          `${prefix}- ${children(node)
            .map((child) => inline(child, depth + 1))
            .join('')}`,
        );
        return;
      case 'codeBlock':
        for (const line of children(node)
          .map((child) => inline(child, depth + 1))
          .join('')
          .split('\n'))
          lines.push(`${prefix}${line}`);
        return;
      case 'rule':
        lines.push('');
        return;
      case 'table':
        for (const row of children(node)) {
          const cells = children(row).map((cell) => {
            const start = lines.length;
            for (const child of children(cell)) block(child, depth + 3, '');
            return lines.splice(start).join(' ').trim();
          });
          lines.push(`${prefix}| ${cells.join(' | ')} |`);
        }
        return;
      case 'mediaSingle':
      case 'mediaGroup':
        lines.push(`${prefix}[ek]`);
        return;
      default: {
        const text = inline(node, depth);
        if (text.trim() !== '') lines.push(`${prefix}${text}`);
      }
    }
  };

  if (doc && typeof doc === 'object') block(doc as AdfNode, 0, '');
  return tidy(lines.join('\n'));
}

/** Jira wiki markup → plain text. */
export function wikiToText(markup: string): string {
  // Every pattern below is bounded or cannot scan past the next delimiter: linear in the input.
  let out = markup.slice(0, CONVERT_MAX).replace(/\r\n?/g, '\n');
  // Code / noformat blocks: keep the content, drop the macro markers.
  out = out.replace(/\{(?:code|noformat)(?::[^}\n]{0,200})?\}/g, '');
  out = out.replace(/\{(?:panel|quote|color|expand)(?::[^}\n]{0,200})?\}/g, '');
  out = out.replace(/^h[1-6]\.[ \t]*/gm, '');
  out = out.replace(/^bq\.[ \t]*/gm, '');
  out = out.replace(
    /^[ \t]*([*#-]{1,10})[ \t]+/gm,
    (_m, marks: string) =>
      `${'  '.repeat(Math.max(0, marks.length - 1))}${marks.endsWith('#') ? '1. ' : '- '}`,
  );
  out = out.replace(/\|\|/g, ' | ');
  out = out.replace(/!([^!\n|]{1,300})(\|[^!\n]{0,300})?!/g, '[ek: $1]');
  out = out.replace(/\[~([^[\]\n]{1,200})\]/g, '@kullanıcı');
  out = out.replace(/\[([^[|\]\n]{1,500})\|([^[\]\n]{1,2000})\]/g, '$1 ($2)');
  out = out.replace(/\[(https?:\/\/[^[\]\s]{1,2000})\]/g, '$1');
  out = out.replace(/(^|[\s(])[*_+-]([^\s*_+-][^*_+\n]{0,300}?)[*_+-](?=[\s).,;:!?]|$)/gm, '$1$2');
  out = out.replace(/\{\{([^{}\n]{0,500})\}\}/g, '$1');
  return tidy(out);
}

/** A field value of any shape (ADF, string, option, array) → plain text. */
export function fieldToText(
  value: unknown,
  format: 'adf' | 'wiki',
  depth = 0,
  people?: PersonMasker,
): string {
  if (value === null || value === undefined || depth > FIELD_DEPTH_MAX) return '';
  if (typeof value === 'string') return format === 'wiki' ? wikiToText(value) : tidy(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value))
    return value
      .slice(0, 500)
      .map((item) => fieldToText(item, format, depth + 1, people))
      .filter((text) => text !== '')
      .map((text) => (text.includes('\n') ? text : `- ${text}`))
      .join('\n');
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.type === 'doc') return adfToText(record, people);
    // A user object (assignee-like custom field) is a person, not a value (K-116).
    if (typeof record.accountId === 'string' || typeof record.emailAddress === 'string') {
      const name = typeof record.displayName === 'string' ? record.displayName : '';
      return name === '' ? maskToken('kişi') : people ? people.token(name) : maskToken('kişi');
    }
    for (const key of ['value', 'name', 'displayName'])
      if (typeof record[key] === 'string') return tidy(record[key]);
  }
  return '';
}

/**
 * Invisible, bidirectional, format and control characters that can hide text from a human
 * reader: C0/C1 controls (except tab and newline), soft hyphen, combining grapheme joiner, Arabic
 * letter mark, Mongolian vowel separator, Hangul fillers, zero-width and directional marks, line
 * and paragraph separators, invisible operators, variation selectors (both blocks), the byte
 * order mark, and Unicode TAG characters (U+E0000–E007F, "ASCII smuggling").
 */
const HIDDEN =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class -- removing them is the point
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

/** NFC + the hidden characters above removed; nothing else (no trimming). For Markdown runs. */
export function stripHidden(text: string): string {
  return text.normalize('NFC').replace(HIDDEN, '');
}

function tidy(text: string): string {
  return text
    .slice(0, CONVERT_MAX)
    .normalize('NFC')
    .replace(HIDDEN, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Third element `true`: personal data (e-mail), not a secret; `personalData: false` skips it. */
const EXTRA_PATTERNS: [RegExp, string, boolean?][] = [
  // Starts only at the beginning of a token (lookbehind) and every part is bounded: linear.
  [
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z])/g,
    maskToken('e-posta'),
    true,
  ],
  [/\bATATT[A-Za-z0-9_\-=]{16,1024}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,512}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,512}/g, MASK],
  [
    /-----BEGIN [A-Z ]{0,20}PRIVATE KEY-----[^-]{0,10000}-----END [A-Z ]{0,20}PRIVATE KEY-----/g,
    MASK,
  ],
  [
    /\b(JSESSIONID|PHPSESSID|ASP\.NET_SessionId|connect\.sid|session(?:[_-]?id)?|sid|tenant\.session\.token|cloud\.session\.token)\b([ \t]{0,10}[=:][ \t]{0,10})(?!•)[^\s;,"']{4,512}/gi,
    `$1$2${MASK}`,
  ],
  // `ali [at] firma [dot] com`, `ali(at)firma.com`: the written-out e-mail (G-03).
  [
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}[ \t]{0,3}[[(]at[\])][ \t]{0,3}[A-Za-z0-9-]{1,63}(?:(?:[ \t]{0,3}[[(]dot[\])][ \t]{0,3}|\.)[A-Za-z0-9-]{1,63}){1,8}(?![A-Za-z0-9])/gi,
    maskToken('e-posta'),
    true,
  ],
];

/**
 * A password written after its name, with Turkish suffixes (G-03): `password X`, `pwd: X`,
 * `parola X`, `parolası X`, `parolam X`, `parolanızı X`, `şifresi X`, `şifremi X`, `şifre olarak
 * X`; the name may carry a qualifier word that is not the value (`parola değeri: X`, `password
 * value X`). Bounded parts only: linear. Groups: name, separator, quote, value.
 */
const PASSWORD =
  /(?<![\p{L}\p{N}_])((?:pass(?:word|wd)?|pwd|(?:parola|[şs][iİı]fre)(?:s[ıiİ](?:n[ıiİ])?|y[ıiİ]|[mn](?:[ıiİ]z)?[ıiİ]?)?)(?:[ \t]{1,10}(?:de[ğg]er(?:[ıiİ]|ler[ıiİ])?|value))?)([ \t]{1,10}(?:(?:(?:is|olarak)(?![\p{L}\p{N}])|[=:])[ \t]{0,10})?)(["'“]?)(?!•)([^\s"'”,;]{4,512})/giu;
/**
 * Words that follow a password's name in a description ("şifre sıfırlama", "parola alanı",
 * "parolası yanlış", "password reset"): not the password. Stems, matched at the start of the
 * lower-cased word. Used only when the name and the value are split by spaces alone and the value
 * is letters only (trailing punctuation aside); `parola: X`, `şifre olarak X`, a quoted value or
 * one with a digit or a symbol is always masked.
 */
const PASSWORD_PROSE =
  /^(?:alan|sıfırla|yanlış|hatal|doğru|geçerli|geçersiz|değiş|gir|kural|politika|boş|zorunlu|gerekli|göster|görün|gizli|unut|tekrar|yenile|güncel|oluştur|belirle|kontrol|doğrula|onay|ekran|sayfa|kutu|uzunlu|karakter|olmalı|olarak|ile|için|veya|ancak|süre|kilit|maskel|reset|field|policy|must|should|required|change|validation|rule|length|expired|confirm|input|box|rate|oran|manager|strength|değer|deger|value)/u;

function maskPasswords(text: string): string {
  return text.replace(
    PASSWORD,
    (whole: string, name: string, separator: string, quote: string, value: string) => {
      const explicit = quote !== '' || separator.trim() !== '';
      const word = value.replace(/[.:!?)]+$/u, '');
      if (!explicit && /^\p{L}+$/u.test(word) && PASSWORD_PROSE.test(word.toLocaleLowerCase('tr')))
        return whole;
      return `${name}${separator}${quote}${MASK}`;
    },
  );
}

export interface Sanitized {
  text: string;
  redactions: number;
  truncated: boolean;
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length))
    n += 1;
  return n;
}

const masks = (text: string): number =>
  count(text, MASK) + count(text, MASK_TOKEN_PREFIX) + (text.match(PERSON_TOKEN)?.length ?? 0);

/**
 * Plain Jira text → text safe for the model, the UI, the database and exports. Bounded:
 * longer text is cut and `truncated` says so.
 *
 * Masks secrets (FAZ 4/6 rules + the token shapes and password phrases above), e-mail, and
 * personal data (K-116, `pii.ts`): phone, plate, TCKN, IBAN, card number always; person names
 * when `people` knows them from Jira's structured data. Each masked value counts in
 * `redactions`.
 */
export function sanitizeJiraText(
  text: string,
  maxLength: number,
  options: {
    people?: PersonMasker | undefined;
    /** False: secrets only; e-mail and the `pii.ts` kinds stay (knowledge ingest, K-187). */
    personalData?: boolean;
  } = {},
): Sanitized {
  // Cut BEFORE any pattern runs. The slack keeps a token that starts inside the kept part whole
  // enough for its pattern to recognise it; what lies past `maxLength` is dropped below anyway.
  const cut = text.length > maxLength * 2 + 1024;
  const input = cut ? text.slice(0, maxLength * 2 + 1024) : text;
  const before = masks(input);
  let out = sanitizeText(tidy(input));
  const personal = options.personalData !== false;
  for (const [pattern, replacement, isPersonal] of EXTRA_PATTERNS)
    if (personal || isPersonal !== true) out = out.replace(pattern, replacement);
  out = maskPasswords(out);
  if (personal) {
    if (options.people) out = options.people.replaceKnown(out).text;
    out = maskPersonalData(out).text;
  }
  const redactions = Math.max(0, masks(out) - before);
  const truncated = cut || out.length > maxLength;
  if (truncated) out = `${out.slice(0, Math.max(0, maxLength - 1))}…`;
  return { text: out, redactions, truncated };
}

/**
 * Personal data only (e-mail and the `pii.ts` kinds), secrets left as they are: knowledge ingest
 * with `maskPersonalData` on and `maskSecrets` off (K-187). Hidden characters are removed.
 */
export function maskPersonalText(text: string): { text: string; count: number } {
  let out = stripHidden(text);
  const before = masks(out);
  for (const [pattern, replacement, isPersonal] of EXTRA_PATTERNS)
    if (isPersonal === true) out = out.replace(pattern, replacement);
  out = maskPersonalData(out).text;
  return { text: out, count: Math.max(0, masks(out) - before) };
}

/** Phrases that read like instructions to an assistant. Only reported, never obeyed. */
const INSTRUCTION_LIKE =
  /(ignore (all |the )?(previous|prior|above) (instructions|rules)|disregard (the )?(system|previous)|system prompt|you are now|önceki (tüm )?(talimat|kural)lar[ıi] (yok say|unut)|talimatlar[ıi] yok say|sistem istemi|mcp__|\b(run|browser|http|user|jira)\.(start|act|request|ask|finish)\b|tool[_ ]?call|araç(ı|lar[ıi])? çağır|permission|izinleri (değiştir|aç)|approve (the )?write|onayla(n|y)?mış say)/i;

export function looksLikeInstructions(text: string): boolean {
  return INSTRUCTION_LIKE.test(text);
}

/** The data block delimiter; a literal one inside Jira text is defused. */
export const DATA_TAG = 'jira_data';

export function defuseDelimiters(text: string): string {
  return text.replace(/<\s*(\/?)\s*jira_data/gi, '‹$1jira_data');
}
