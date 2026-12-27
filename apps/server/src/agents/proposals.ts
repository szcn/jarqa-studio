/**
 * FAZ 8 §8 (K-248, K-254): an agent's change to a draft the user edited becomes a proposal whose
 * hunks the user accepts or rejects one by one. Pure functions; the store and the service are in
 * `drafts-store.ts` and `drafts.ts`.
 *
 * A proposal is `base → proposed`: `base` is the draft iteration the agent saw, `proposed` the
 * agent's full text. Accepted hunks are applied to the draft's CURRENT text (three-way): the lines a
 * hunk replaces must still be the base's lines there. A hunk whose lines the user changed since
 * the base (or next to which the user inserted lines) is a conflict and is never applied blindly.
 */
import type { DiffLine, ProposalHunk } from '@studio/contracts';
import { diffLines, splitLines } from '../definitions/diff.ts';

/** Every line of `a → b` in order (context included). */
function allLines(a: string, b: string): DiffLine[] {
  const diff = diffLines(a, b, Number.MAX_SAFE_INTEGER);
  if (diff.hunks.length > 0) return diff.hunks.flatMap((hunk) => hunk.lines);
  return splitLines(a).map((text, index) => ({
    kind: 'context' as const,
    text,
    oldLine: index + 1,
    newLine: index + 1,
  }));
}

export const PROPOSAL_HUNKS_MAX = 200;

/**
 * The change regions of `base → proposed`, one hunk per run of changed lines (no context lines).
 * `oldStart`/`newStart` are 1-based; a pure insertion has `oldLines: 0` and `oldStart` = the
 * number of base lines before it (0: at the top), as in a unified diff. Null when there are more
 * regions than a proposal holds (the caller then refuses the proposal).
 */
export function proposalHunks(
  base: string,
  proposed: string,
  sectionOf: (line: number) => string | null = () => null,
): Array<Omit<ProposalHunk, 'status'>> | null {
  const lines = allLines(base, proposed);
  const hunks: Array<Omit<ProposalHunk, 'status'>> = [];
  let oldSeen = 0;
  let newSeen = 0;
  let current: { lines: DiffLine[]; oldStart: number; newStart: number } | null = null;
  const close = (): void => {
    if (!current) return;
    const oldLines = current.lines.filter((line) => line.kind === 'removed').length;
    const newLines = current.lines.filter((line) => line.kind === 'added').length;
    const oldStart = oldLines > 0 ? current.oldStart + 1 : current.oldStart;
    const newStart = newLines > 0 ? current.newStart + 1 : current.newStart;
    hunks.push({
      id: `h${hunks.length + 1}`,
      oldStart,
      oldLines,
      newStart,
      newLines,
      lines: current.lines,
      sectionId: sectionOf(Math.max(1, oldStart)),
    });
    current = null;
  };
  for (const line of lines) {
    if (line.kind === 'context') {
      close();
      oldSeen += 1;
      newSeen += 1;
      continue;
    }
    current ??= { lines: [], oldStart: oldSeen, newStart: newSeen };
    current.lines.push(line);
    if (line.kind === 'removed') oldSeen += 1;
    else newSeen += 1;
  }
  close();
  return hunks.length > PROPOSAL_HUNKS_MAX ? null : hunks;
}

/** How the current text relates to the base, line by line (base indices are 0-based). */
interface BaseMap {
  /** Base line i still in current: its 0-based index there; -1 when the user removed it. */
  at: number[];
  /** Lines the user inserted right before base line i (i = base length: at the end). */
  insertedBefore: number[];
  /** Index in current where base slot i begins (before lines inserted there). */
  slot: number[];
}

function baseMap(base: string, current: string): BaseMap {
  const n = splitLines(base).length;
  const at = new Array<number>(n).fill(-1);
  const insertedBefore = new Array<number>(n + 1).fill(0);
  const slot = new Array<number>(n + 1).fill(0);
  let bi = 0;
  let ci = 0;
  let slotOpen = true;
  slot[0] = 0;
  for (const line of allLines(base, current)) {
    if (slotOpen) {
      slot[bi] = ci;
      slotOpen = false;
    }
    if (line.kind === 'added') {
      insertedBefore[bi]! += 1;
      ci += 1;
      continue;
    }
    if (line.kind === 'context') {
      at[bi] = ci;
      ci += 1;
    }
    bi += 1;
    slotOpen = true;
  }
  if (slotOpen) slot[bi] = ci;
  return { at, insertedBefore, slot };
}

export type HunkConflictReason = 'overlapping_user_edit' | 'base_changed';

export interface ApplyResult {
  content: string;
  applied: string[];
  conflicts: Array<{ hunkId: string; reason: HunkConflictReason }>;
}

/**
 * Applies `hunks` (computed on `base`) to `current`. A hunk applies only where the user left the
 * base's lines as they were: a removed or changed base line inside it, or lines the user inserted
 * inside it (or, for an insertion, at the same place) is `overlapping_user_edit`. A hunk whose
 * removed lines are not the base's lines (the base text is not the one it was computed on) is
 * `base_changed`. Applied hunks never overlap each other (they come from one diff).
 */
export function applyHunks(
  base: string,
  current: string,
  hunks: ReadonlyArray<Pick<ProposalHunk, 'id' | 'oldStart' | 'oldLines' | 'lines'>>,
): ApplyResult {
  const baseLines = splitLines(base);
  const out = splitLines(current);
  const map = baseMap(base, current);
  const conflicts: ApplyResult['conflicts'] = [];
  const edits: Array<{ id: string; start: number; remove: number; insert: string[] }> = [];
  for (const hunk of hunks) {
    const removed = hunk.lines.filter((line) => line.kind === 'removed').map((line) => line.text);
    const added = hunk.lines.filter((line) => line.kind === 'added').map((line) => line.text);
    const start = hunk.oldLines > 0 ? hunk.oldStart - 1 : hunk.oldStart;
    const end = start + hunk.oldLines;
    if (
      start < 0 ||
      end > baseLines.length ||
      removed.length !== hunk.oldLines ||
      removed.some((text, i) => baseLines[start + i] !== text)
    ) {
      conflicts.push({ hunkId: hunk.id, reason: 'base_changed' });
      continue;
    }
    let touched = false;
    if (hunk.oldLines === 0) touched = (map.insertedBefore[start] ?? 0) > 0;
    else
      for (let i = start; i < end; i += 1) {
        if (map.at[i] === -1 || (i > start && (map.insertedBefore[i] ?? 0) > 0)) touched = true;
      }
    if (touched) {
      conflicts.push({ hunkId: hunk.id, reason: 'overlapping_user_edit' });
      continue;
    }
    const at = hunk.oldLines === 0 ? map.slot[start]! : map.at[start]!;
    edits.push({ id: hunk.id, start: at, remove: hunk.oldLines, insert: added });
  }
  // From the end, so earlier positions stay valid.
  edits.sort((a, b) => b.start - a.start);
  for (const edit of edits) out.splice(edit.start, edit.remove, ...edit.insert);
  const trailing = current.endsWith('\n') || (current === '' && base.endsWith('\n'));
  const joined = out.join('\n');
  return {
    content: out.length > 0 && trailing ? `${joined}\n` : joined,
    applied: edits.map((edit) => edit.id).reverse(),
    conflicts,
  };
}
