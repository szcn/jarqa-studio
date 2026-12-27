import type { DefinitionDiff, DiffLine } from '@studio/contracts';

/**
 * What `DiffView` draws: the counts and hunks of the server's `DefinitionDiff` (the answer of
 * `GET /api/skills/:name/diff` and `GET /api/agents/:id/diff`). `from` / `to` are revision
 * numbers and are not needed to draw, so a diff of two texts that are not saved revisions
 * (an unsaved preview, a draft and its previous iteration) has the same shape.
 */
export type DiffData = Pick<DefinitionDiff, 'added' | 'removed' | 'hunks'>;

const CONTEXT = 3;
/** Above this many table cells the texts are shown as one replaced block instead. */
const MAX_CELLS = 4_000_000;

const splitLines = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

type Edit = { kind: DiffLine['kind']; text: string };

/** Longest common subsequence over the middle part (common prefix and suffix are cut first). */
export function editsOf(before: string[], after: string[]): Edit[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  const context = (lines: string[]): Edit[] => lines.map((text) => ({ kind: 'context', text }));
  const middle: Edit[] = [];

  if (a.length * b.length > MAX_CELLS) {
    middle.push(...a.map((text): Edit => ({ kind: 'removed', text })));
    middle.push(...b.map((text): Edit => ({ kind: 'added', text })));
  } else {
    const width = b.length + 1;
    const table = new Uint32Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        table[i * width + j] =
          a[i] === b[j]
            ? table[(i + 1) * width + j + 1]! + 1
            : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        middle.push({ kind: 'context', text: a[i]! });
        i++;
        j++;
      } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
        middle.push({ kind: 'removed', text: a[i++]! });
      } else {
        middle.push({ kind: 'added', text: b[j++]! });
      }
    }
    while (i < a.length) middle.push({ kind: 'removed', text: a[i++]! });
    while (j < b.length) middle.push({ kind: 'added', text: b[j++]! });
  }
  return [...context(before.slice(0, start)), ...middle, ...context(before.slice(endBefore))];
}

/**
 * Line diff of two texts in the server's `DefinitionDiff` shape, for comparisons the server
 * has no revisions for. Saved revisions are compared by the server (`useSkillDiff`).
 */
export function textDiff(before: string, after: string): DiffData {
  const edits = editsOf(splitLines(before), splitLines(after));
  let oldLine = 0;
  let newLine = 0;
  const lines: DiffLine[] = edits.map((edit) => ({
    kind: edit.kind,
    text: edit.text,
    oldLine: edit.kind === 'added' ? null : ++oldLine,
    newLine: edit.kind === 'removed' ? null : ++newLine,
  }));

  const hunks: DiffData['hunks'] = [];
  let current: DiffLine[] | null = null;
  let lastChange = -Infinity;
  lines.forEach((line, index) => {
    if (line.kind === 'context') return;
    if (current === null || index - lastChange > CONTEXT * 2 + 1) {
      if (current !== null) {
        current.push(...lines.slice(lastChange + 1, lastChange + 1 + CONTEXT));
        hunks.push({ lines: current });
      }
      current = lines.slice(Math.max(0, index - CONTEXT), index);
    } else {
      current.push(...lines.slice(lastChange + 1, index));
    }
    current.push(line);
    lastChange = index;
  });
  if (current !== null) {
    (current as DiffLine[]).push(...lines.slice(lastChange + 1, lastChange + 1 + CONTEXT));
    hunks.push({ lines: current });
  }

  return {
    added: lines.filter((line) => line.kind === 'added').length,
    removed: lines.filter((line) => line.kind === 'removed').length,
    hunks,
  };
}

/**
 * A three-way merge by lines: the changes `mine` made to `base`, made again on `theirs` (the
 * same text as someone else saved it since). Lines `mine` removed are removed where they still
 * are; lines `mine` added go after the line they followed, or to the end when they were added
 * at the end. Nothing `theirs` added is dropped, which a plain "use my text" would do.
 */
export function rebaseText(base: string, mine: string, theirs: string): string {
  if (theirs === base || mine === theirs) return mine;
  if (mine === base) return theirs;
  const trailing = /\n*$/.exec(theirs)![0];
  const lines = (text: string) => {
    const trimmed = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    return trimmed === '' ? [] : trimmed.split('\n');
  };
  const result = lines(theirs);
  const edits = editsOf(lines(base), lines(mine));
  let position = 0;
  edits.forEach((edit, index) => {
    if (edit.kind === 'added') {
      // Added after the last line of the base: it belongs at the end, after their additions.
      const atEnd = edits.slice(index + 1).every((later) => later.kind === 'added');
      if (atEnd) position = result.length;
      if (result[position] !== edit.text) result.splice(position, 0, edit.text);
      position += 1;
      return;
    }
    const found = result.indexOf(edit.text, position);
    const at = found === -1 ? result.indexOf(edit.text) : found;
    if (at === -1) return; // they removed or rewrote the line: nothing to anchor on or remove
    if (edit.kind === 'removed') {
      result.splice(at, 1);
      position = at;
    } else {
      position = at + 1;
    }
  });
  return result.join('\n') + trailing;
}
