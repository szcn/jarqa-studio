import type { DiffLine } from '@studio/contracts';
import { textDiff, type DiffData } from '../../../skills/lineDiff';

/**
 * Rule changes of a skill draft (FAZ 5). A rule is a list line of `SKILL.md` ("- …", "1. …"):
 * that is how the rules, steps and checks of a skill are written. Everything here is derived
 * from two texts the server gave; nothing is stored.
 */

const RULE_LINE = /^\s*(?:[-*+]|\d+[.)])\s+(\S.*?)\s*$/;

/** The rule a line states, without its list marker; null when the line is not a list line. */
export function ruleText(line: string): string | null {
  return RULE_LINE.exec(line)?.[1] ?? null;
}

export interface RuleChanges {
  /** Rule lines the newer text has and the older one does not, in file order. */
  added: string[];
  removed: string[];
  /** Changed lines that are not rules (front matter, headings, prose). */
  otherAdded: number;
  otherRemoved: number;
}

const changed = (diff: DiffData): DiffLine[] =>
  diff.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.kind !== 'context');

export function ruleChanges(diff: DiffData): RuleChanges {
  const changes: RuleChanges = { added: [], removed: [], otherAdded: 0, otherRemoved: 0 };
  for (const line of changed(diff)) {
    const rule = ruleText(line.text);
    if (line.kind === 'added') {
      if (rule === null) changes.otherAdded += 1;
      else changes.added.push(rule);
    } else if (rule === null) changes.otherRemoved += 1;
    else changes.removed.push(rule);
  }
  return changes;
}

/** Two diffs say the same when they add and remove the same lines at the same places. */
export function sameChanges(a: DiffData, b: DiffData): boolean {
  const left = changed(a);
  const right = changed(b);
  return (
    left.length === right.length &&
    left.every((line, index) => {
      const other = right[index]!;
      return (
        line.kind === other.kind &&
        line.text === other.text &&
        line.oldLine === other.oldLine &&
        line.newLine === other.newLine
      );
    })
  );
}

export interface SavedComparison {
  /** What the panel showed before the save: previous iteration → the draft's text. */
  onScreen: DiffData;
  /** The same comparison against the text the server stored: previous iteration → revision. */
  saved: DiffData;
  /** Draft text → stored text; empty when the server stored exactly what was on screen. */
  drift: DiffData;
  same: boolean;
  /**
   * The server raised the skill's `studio-version` on save (same version, new content: the
   * patch number goes up) and changed nothing else: the text on screen was saved, with the
   * version the server wrote. Null otherwise.
   */
  versionBump: { from: string; to: string } | null;
}

const VERSION_LINE = /^\s*studio-version:\s*["']?([^"'\s]+)["']?\s*$/;

/** The drift is exactly one `studio-version` line replaced by another. */
function versionOnly(drift: DiffData): { from: string; to: string } | null {
  const lines = changed(drift);
  if (lines.length !== 2) return null;
  const removed = lines.find((line) => line.kind === 'removed');
  const added = lines.find((line) => line.kind === 'added');
  const from = removed === undefined ? null : VERSION_LINE.exec(removed.text)?.[1];
  const to = added === undefined ? null : VERSION_LINE.exec(added.text)?.[1];
  return from && to && from !== to ? { from, to } : null;
}

/**
 * Acceptance 1: is the change the user saw the change that was saved? Both diffs start from
 * the same older text (`previous`; a first iteration starts from nothing), so they are equal
 * exactly when the stored revision is the text that was on screen.
 */
export function compareWithSaved(
  previous: string | null,
  draft: string,
  saved: string,
): SavedComparison {
  const base = previous ?? '';
  const onScreen = textDiff(base, draft);
  const savedDiff = textDiff(base, saved);
  const drift = textDiff(draft, saved);
  const versionBump = versionOnly(drift);
  return {
    onScreen,
    saved: savedDiff,
    drift,
    same:
      versionBump !== null ||
      (drift.added + drift.removed === 0 && sameChanges(onScreen, savedDiff)),
    versionBump,
  };
}
