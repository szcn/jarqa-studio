/**
 * FAZ 8 §7.8 (K-253): a customisation or a conflict decision changes the composition's SKILL.md
 * LOCALLY: only the line that carries the rule changes, the rest of the text (the model's layout,
 * the user's own edits) stays byte for byte. Pure functions over the draft's current text.
 */
import type { SkillSectionKind } from '@studio/contracts';
import { defaultHeadingOf, parseSkill } from '../skills/parse.ts';
import { normalizeRule } from './rules.ts';

const NOT_APPLICABLE_MARK = /\s*_\(uygulanamaz:[^)]*\)_\s*$/;
const REQUIRED_MARK = /\s*\((zorunlu|required)\)/i;

function lines(text: string): string[] {
  return text.split('\n');
}

/** The first line that carries the rule's text (list markers and emphasis ignored); -1: none. */
export function ruleLine(text: string, ruleText: string): number {
  const needle = normalizeRule(ruleText);
  if (needle === '') return -1;
  const all = lines(text);
  let inFront = all[0]?.trim() === '---';
  for (let i = inFront ? 1 : 0; i < all.length; i += 1) {
    if (inFront) {
      if (all[i]!.trim() === '---') inFront = false;
      continue;
    }
    if (/^\s*#/.test(all[i]!)) continue;
    if (normalizeRule(all[i]!).includes(needle)) return i;
  }
  return -1;
}

/** Replaces the rule's text on its line; null when the text has no such line. */
export function editRule(text: string, oldText: string, newText: string): string | null {
  const at = ruleLine(text, oldText);
  if (at < 0) return null;
  const all = lines(text);
  const line = all[at]!;
  const exact = line.indexOf(oldText);
  all[at] =
    exact >= 0
      ? `${line.slice(0, exact)}${newText}${line.slice(exact + oldText.length)}`
      : `${/^\s*(?:[-*+]|\d+[.)])\s+/.exec(line)?.[0] ?? ''}${newText}`;
  return all.join('\n');
}

/** Removes the rule's line (and its indented continuation lines); null when not found. */
export function removeRule(text: string, ruleText: string): string | null {
  const at = ruleLine(text, ruleText);
  if (at < 0) return null;
  const all = lines(text);
  const indent = /^\s*/.exec(all[at]!)![0].length;
  let end = at + 1;
  while (end < all.length && all[end]!.trim() !== '' && /^\s*/.exec(all[end]!)![0].length > indent)
    end += 1;
  all.splice(at, end - at);
  return all.join('\n');
}

/** Sets or clears the "(uygulanamaz: …)" mark on the rule's line; null when not found. */
export function markApplicability(
  text: string,
  ruleText: string,
  detail: string | null,
): string | null {
  const at = ruleLine(text, ruleText);
  if (at < 0) return null;
  const all = lines(text);
  const bare = all[at]!.replace(NOT_APPLICABLE_MARK, '');
  const clean =
    detail
      ?.replace(/[()\n]/g, ' ')
      .trim()
      .slice(0, 200) ?? '';
  all[at] = detail === null ? bare : `${bare} _(uygulanamaz: ${clean || 'ayrıntı yok'})_`;
  return all.join('\n');
}

/** Adds or removes "(zorunlu)" on the rule's line; null when not found. */
export function markMandatory(text: string, ruleText: string, mandatory: boolean): string | null {
  const at = ruleLine(text, ruleText);
  if (at < 0) return null;
  const all = lines(text);
  const line = all[at]!;
  if (mandatory === REQUIRED_MARK.test(line)) return text;
  if (!mandatory) all[at] = line.replace(REQUIRED_MARK, '');
  else {
    // After a bold step title (`1. **Başlık** (zorunlu) — …`), else at the end of the line.
    const bold = /^(\s*(?:[-*+]|\d+[.)])\s+\*\*[^*]+\*\*)/.exec(line);
    all[at] = bold ? `${bold[1]} (zorunlu)${line.slice(bold[1]!.length)}` : `${line} (zorunlu)`;
  }
  return all.join('\n');
}

/**
 * Adds a rule as a list item at the end of the first section of its kind; a new section with the
 * kind's standard heading is appended when there is none.
 */
export function addRule(
  text: string,
  kind: SkillSectionKind,
  ruleText: string,
  mandatory: boolean,
): string {
  const item = `- ${ruleText}${mandatory ? ' (zorunlu)' : ''}`;
  const parsed = parseSkill(text);
  const section = parsed.sections.find((s) => s.kind === kind);
  const all = lines(text);
  if (section) {
    // `endLine` is 1-based and inclusive; insert after its last non-empty line.
    let last = Math.min(section.endLine, all.length) - 1;
    while (last > section.startLine - 1 && all[last]!.trim() === '') last -= 1;
    all.splice(last + 1, 0, item);
    return all.join('\n');
  }
  const heading = defaultHeadingOf(kind) ?? 'Ek kurallar';
  const body = text.replace(/\s*$/, '');
  return `${body}\n\n## ${heading}\n\n${item}\n`;
}
