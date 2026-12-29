/**
 * K-364: what an agent wrote as a test's tags, made into the stored form: lower case, Turkish
 * letters folded, spaces to hyphens, de-duplicated, at most `TEST_TAGS_MAX`. What does not fit
 * the tag shape is dropped, never an error: a tag is a label, not a reason to refuse a test.
 */
import { TEST_TAGS_MAX, TestTag } from '@studio/contracts';

const FOLD: Record<string, string> = {
  ç: 'c',
  ğ: 'g',
  ı: 'i',
  ö: 'o',
  ş: 's',
  ü: 'u',
};

/** The team's words for a known tag. */
const ALIAS: Record<string, string> = { guvenlik: 'security' };

export function normalizeTags(raw: unknown): string[] {
  const list = typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw : [];
  const tags: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const folded = entry
      .trim()
      .toLocaleLowerCase('tr')
      .replace(/[çğıöşü]/g, (letter) => FOLD[letter] ?? letter)
      .replace(/\s+/g, '-');
    const tag = ALIAS[folded] ?? folded;
    if (!TestTag.safeParse(tag).success || tags.includes(tag)) continue;
    tags.push(tag);
    if (tags.length === TEST_TAGS_MAX) break;
  }
  return tags;
}
