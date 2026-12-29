/**
 * What a document's text looks like when it goes to Hindsight (K-187, owner decision 2026-12-20,
 * supersedes K-164's "the same cleaner as model-bound content" for ingest):
 *
 * - Company documents go in AS THEY ARE by default: neither secrets nor personal data are masked
 *   ("Belgelerde görüyorsan gerek yok"). Two per-source switches turn masking on:
 *   `maskSecrets` (secrets, token shapes, password phrases, Basic/Bearer headers, connection
 *   strings) and `maskPersonalData` (e-mail, phone, plate, TCKN, IBAN, card number). Both default
 *   to off.
 * - DETECTION always runs, with the same cleaner as Jira text bound for a model
 *   (`sanitizeJiraText`): probable secrets and personal values are counted per document and per
 *   run and shown in the preview and the history. Only counts; a value is never logged.
 * - A document that is mostly secrets (a credential store written as Markdown) is not sent at all
 *   (`secret`), whatever the switches say; like `.env` and key files, which are never read.
 * - Hidden characters (zero-width, directional, TAG) are always removed.
 */
import { MASK } from '../execution/http/mask.ts';
import { maskPersonalText, sanitizeJiraText, stripHidden } from '../jira/text.ts';

/** Most characters a knowledge document carries (the cleaner's own bound, `CONVERT_MAX`). */
export const KNOWLEDGE_TEXT_MAX = 96_000;

export interface MaskSwitches {
  secrets: boolean;
  personal: boolean;
}

export interface PreparedText {
  /** What goes to Hindsight. */
  text: string;
  /** Probable values found (whether masked or not). */
  found: { secrets: number; personal: number };
  /** What was masked in `text`. */
  applied: MaskSwitches;
  truncated: boolean;
  /** Most of the content is secrets: the document must not be sent. */
  secretHeavy: boolean;
}

function count(haystack: string, needle: string): number {
  let n = 0;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length))
    n += 1;
  return n;
}

/** Lines that carry text (not blank, not a lone fence, rule or heading marker). */
const contentLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^(?:```.*|~~~.*|-{3,}|\*{3,}|#+)$/.test(line));

/* -------------------------------------------------------------- citations */

/**
 * Extensions of the files a code-derived document cites (`CODE_EXTENSIONS` and the detailed mode's
 * `DETAIL_EXTENSIONS` of the code generator, without the dot). Source code only: no data or
 * configuration format, where `name: value` may be a real secret.
 */
export const CITATION_EXTENSIONS: readonly string[] = [
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'kt',
  'kts',
  'java',
  'scala',
  'go',
  'py',
  'rb',
  'php',
  'cs',
  'swift',
  'rs',
  'groovy',
  'sql',
  'vue',
  'svelte',
  'cshtml',
  'razor',
  'aspx',
  'ascx',
];

/** `Dir/File.cs:12` or `File.cs:12-40`: a code file name, a colon, line numbers of at most 5 digits. */
const CITATION = new RegExp(
  `(?<![A-Za-z0-9_./-])([A-Za-z0-9_][A-Za-z0-9_./-]*\\.(?:${CITATION_EXTENSIONS.join('|')})):(\\d{1,5}(?:\\s*[-–]\\s*\\d{1,5})?)(?![A-Za-z0-9_])`,
  'g',
);
/** All that is ever put back in place of a mask: line numbers and the Markdown marks glued to them. */
const CITATION_VALUE = /^\d{1,5}(?:\s*[-–]\s*\d{1,5})?[`*_.|]{0,3}$/;
const MASK_CHAR = MASK.slice(-1);
const CONTEXT = 8;
const PROBE = 16;

/**
 * The secret cleaner reads `TicketPhoneTokenService.cs:72-77` as a key (`…Token…`) and its value
 * and masks the line numbers: a citation of a file whose NAME holds "token", "password", "secret"
 * or "key" loses its lines. This puts those line numbers back, and nothing else:
 *
 * - the cleaner itself is not changed and runs first, on the whole text;
 * - only a mask that stands right after `<code file name>:` at the place of a citation of the
 *   original is touched, and only when what was masked there is line numbers (at most 5 digits, or
 *   a range) with the Markdown marks glued to them (`CITATION_VALUE`). Any other masked value, a
 *   real token or password among them, stays masked;
 * - the text around the citation must be the same in both (otherwise the mask stays).
 */
export function restoreCitationLines(original: string, masked: string): string {
  if (!masked.includes(MASK)) return masked;
  let out = '';
  let cursor = 0;
  for (const m of original.matchAll(CITATION)) {
    const head = `${m[1]!}:`;
    const start = m.index + head.length;
    const tail = original.slice(start, start + 64);
    const before = original.slice(Math.max(0, m.index - CONTEXT), m.index);
    // The citation's place in the masked text: the next `<file>:` whose surroundings agree. A
    // masked value of the same file name that is not this citation is passed over, still masked.
    for (let tries = 0; tries < 8; tries += 1) {
      const at = masked.indexOf(head, cursor);
      if (at < 0) break;
      const after = at + head.length;
      if (!masked.startsWith(MASK, after)) {
        out += masked.slice(cursor, after);
        cursor = after;
        break;
      }
      const rest = masked.slice(after + MASK.length);
      const nextMask = rest.indexOf(MASK);
      const probe = rest.slice(0, Math.min(PROBE, nextMask < 0 ? rest.length : nextMask));
      let consumed: string | null = null;
      if (rest === '') consumed = original.slice(start);
      else if (probe !== '')
        for (let j = 1; j <= tail.length; j += 1)
          if (tail.startsWith(probe, j)) {
            consumed = tail.slice(0, j);
            break;
          }
      // What stands before it, back to an earlier mask at most.
      const seen = masked.slice(Math.max(0, at - CONTEXT), at);
      const known = seen.slice(seen.lastIndexOf(MASK_CHAR) + 1);
      const sameBefore = before.endsWith(known);
      const restore = consumed !== null && sameBefore && CITATION_VALUE.test(consumed);
      out += masked.slice(cursor, after) + (restore ? consumed : MASK);
      cursor = after + MASK.length;
      if (restore) break;
    }
  }
  return out + masked.slice(cursor);
}

function bounded(text: string): { text: string; truncated: boolean } {
  return text.length > KNOWLEDGE_TEXT_MAX
    ? { text: `${text.slice(0, KNOWLEDGE_TEXT_MAX - 1)}…`, truncated: true }
    : { text, truncated: false };
}

export function prepareForKnowledge(markdown: string, switches: MaskSwitches): PreparedText {
  const secretsBefore = count(markdown, MASK);
  // The line numbers of a citation are not a secret: they are neither masked nor counted.
  const clean = (options?: {
    personalData: false;
  }): { text: string; redactions: number; truncated: boolean } => {
    const result = sanitizeJiraText(markdown, KNOWLEDGE_TEXT_MAX, options);
    const text = restoreCitationLines(markdown, result.text);
    const restored = count(result.text, MASK) - count(text, MASK);
    return {
      text: text.length > KNOWLEDGE_TEXT_MAX ? `${text.slice(0, KNOWLEDGE_TEXT_MAX - 1)}…` : text,
      redactions: Math.max(0, result.redactions - restored),
      truncated: result.truncated || text.length > KNOWLEDGE_TEXT_MAX,
    };
  };
  const full = clean();
  const secrets = Math.max(0, count(full.text, MASK) - secretsBefore);
  const personal = Math.max(0, full.redactions - secrets);
  const lines = contentLines(full.text);
  const secretLines = lines.filter((line) => line.includes(MASK)).length;
  // What is left once secrets, markup and punctuation are taken out.
  const residue = full.text
    .split(MASK)
    .join('')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  const secretHeavy =
    secrets > 0 && ((secretLines >= 3 && secretLines * 2 >= lines.length) || residue.length < 40);

  let out: { text: string; truncated: boolean };
  if (switches.secrets && switches.personal) out = full;
  else if (switches.secrets) out = clean({ personalData: false });
  else if (switches.personal) out = bounded(maskPersonalText(markdown).text.trim());
  else out = bounded(stripHidden(markdown).trim());
  return {
    text: out.text,
    found: { secrets, personal },
    applied: { ...switches },
    truncated: out.truncated,
    secretHeavy,
  };
}

/** The switches a source's options set (both off unless turned on). */
export const switchesOf = (options: {
  maskSecrets?: boolean;
  maskPersonalData?: boolean;
}): MaskSwitches => ({
  secrets: options.maskSecrets === true,
  personal: options.maskPersonalData === true,
});

/** A short value for the preview screen (front matter): masked and cut. Display only. */
export function maskShort(value: string, max = 200): string {
  return sanitizeJiraText(value, max).text;
}
