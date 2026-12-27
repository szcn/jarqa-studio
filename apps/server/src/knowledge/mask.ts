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

function bounded(text: string): { text: string; truncated: boolean } {
  return text.length > KNOWLEDGE_TEXT_MAX
    ? { text: `${text.slice(0, KNOWLEDGE_TEXT_MAX - 1)}…`, truncated: true }
    : { text, truncated: false };
}

export function prepareForKnowledge(markdown: string, switches: MaskSwitches): PreparedText {
  const secretsBefore = count(markdown, MASK);
  const full = sanitizeJiraText(markdown, KNOWLEDGE_TEXT_MAX);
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
  else if (switches.secrets)
    out = sanitizeJiraText(markdown, KNOWLEDGE_TEXT_MAX, { personalData: false });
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
