import type { SkillSection, SkillSectionKind } from '@studio/contracts';

/**
 * Which body sections each workspace view shows. The workflow has its own view; every other
 * section kind appears in exactly one of these.
 */
export const VIEW_SECTIONS = {
  instructions: ['purpose', 'when_to_use', 'references', 'other'],
  rules: ['rules', 'decision_points', 'quality_gates'],
  inputs: ['inputs', 'preconditions'],
  outputs: ['outputs', 'evidence'],
} as const satisfies Record<string, readonly SkillSectionKind[]>;

export type SectionView = keyof typeof VIEW_SECTIONS;

/** Kinds whose content is a list of short items: the editor offers "add an item". */
export const LIST_KINDS: readonly SkillSectionKind[] = [
  'rules',
  'decision_points',
  'quality_gates',
  'inputs',
  'preconditions',
  'outputs',
  'evidence',
];

export const sectionsOfKind = (sections: readonly SkillSection[], kind: SkillSectionKind) =>
  sections.filter((section) => section.kind === kind && section.level === 2);

interface Bullet {
  /** Text of the item without its marker; continuation lines joined with newlines. */
  text: string;
  /** First and last line (inclusive) of the item in the section body. */
  from: number;
  to: number;
}

const MARKER = /^([-*+])\s+(.*)$/;
const lines = (markdown: string) => markdown.replace(/\r\n?/g, '\n').split('\n');

/**
 * The items of a section body that is nothing but one flat bullet list (indented lines belong
 * to the item above). Null for anything else (prose, nested headings, tables): such a body is
 * shown as written and edited as text.
 */
export function bulletItems(markdown: string): Bullet[] | null {
  const items: Bullet[] = [];
  const all = lines(markdown);
  for (let index = 0; index < all.length; index++) {
    const line = all[index]!;
    if (line.trim() === '') continue;
    const match = MARKER.exec(line);
    if (match) items.push({ text: match[2]!, from: index, to: index });
    else if (/^\s+\S/.test(line) && items.length > 0) {
      const last = items[items.length - 1]!;
      last.text += `\n${line.trim()}`;
      last.to = index;
    } else return null;
  }
  return items;
}

/**
 * The section body with one more list item at the end. Only the new line is composed here; the
 * server places the body into the file (`set_section`) and keeps every other byte.
 */
export function withBullet(markdown: string, text: string): string {
  const item = text.replace(/\s+/g, ' ').trim();
  const body = markdown.replace(/\s+$/, '');
  const marker = MARKER.exec(lines(body).find((line) => MARKER.test(line)) ?? '')?.[1] ?? '-';
  return body === '' ? `${marker} ${item}` : `${body}\n${marker} ${item}`;
}

/** The section body without the item at `position` (as numbered by `bulletItems`). */
export function withoutBullet(markdown: string, position: number): string {
  const item = bulletItems(markdown)?.[position];
  if (!item) return markdown;
  const all = lines(markdown);
  all.splice(item.from, item.to - item.from + 1);
  return all.join('\n');
}
