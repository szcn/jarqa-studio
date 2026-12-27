import type { DefinitionDiff, DiffLine } from '@studio/contracts';

/**
 * Line diff (Myers, O(ND)) for definition revisions. Inputs are at most a few hundred
 * kilobytes. When the two texts are too far apart to be worth aligning (more than
 * `MAX_EDIT_DISTANCE` changed lines after trimming the common ends), the differing middle is
 * reported as "everything removed, everything added": still a correct diff, in bounded memory.
 */

const MAX_EDIT_DISTANCE = 2000;
export const DIFF_CONTEXT_LINES = 3;

export type LineDiff = Omit<DefinitionDiff, 'from' | 'to'>;

/** A final newline ends the last line; it does not start an empty one. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type Edit = 0 | 1 | 2; // context, removed, added

/** Edit script for `a[aStart..aEnd)` → `b[bStart..bEnd)`, or null when over the distance cap. */
function myers(a: Int32Array, b: Int32Array): Edit[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d += 1) {
    // Snapshot of the furthest-reaching x for k in [-d-1, d+1] before this round.
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], distance: number, n: number, m: number): Edit[] {
  const reversed: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = distance; d >= 0; d -= 1) {
    const snapshot = trace[d]!;
    const at = (k: number): number => snapshot[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      reversed.push(0);
      x -= 1;
      y -= 1;
    }
    if (d > 0) reversed.push(x === prevX ? 2 : 1);
    x = prevX;
    y = prevY;
  }
  return reversed.reverse();
}

function editScript(oldLines: string[], newLines: string[]): Edit[] {
  let prefix = 0;
  const shortest = Math.min(oldLines.length, newLines.length);
  while (prefix < shortest && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shortest - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  )
    suffix += 1;

  // Lines become integers so the inner loop compares numbers, not strings.
  const ids = new Map<string, number>();
  const intern = (lines: string[], start: number, end: number): Int32Array => {
    const out = new Int32Array(end - start);
    for (let i = start; i < end; i += 1) {
      const line = lines[i]!;
      let id = ids.get(line);
      if (id === undefined) {
        id = ids.size;
        ids.set(line, id);
      }
      out[i - start] = id;
    }
    return out;
  };
  const a = intern(oldLines, prefix, oldLines.length - suffix);
  const b = intern(newLines, prefix, newLines.length - suffix);

  const middle: Edit[] = myers(a, b) ?? [
    ...new Array<Edit>(a.length).fill(1),
    ...new Array<Edit>(b.length).fill(2),
  ];
  return [...new Array<Edit>(prefix).fill(0), ...middle, ...new Array<Edit>(suffix).fill(0)];
}

export function diffLines(
  oldText: string,
  newText: string,
  context: number = DIFF_CONTEXT_LINES,
): LineDiff {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const script = editScript(oldLines, newLines);

  const lines: DiffLine[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  let added = 0;
  let removed = 0;
  for (const edit of script) {
    if (edit === 0) {
      lines.push({
        kind: 'context',
        text: oldLines[oldIndex]!,
        oldLine: oldIndex + 1,
        newLine: newIndex + 1,
      });
      oldIndex += 1;
      newIndex += 1;
    } else if (edit === 1) {
      lines.push({
        kind: 'removed',
        text: oldLines[oldIndex]!,
        oldLine: oldIndex + 1,
        newLine: null,
      });
      oldIndex += 1;
      removed += 1;
    } else {
      lines.push({
        kind: 'added',
        text: newLines[newIndex]!,
        oldLine: null,
        newLine: newIndex + 1,
      });
      newIndex += 1;
      added += 1;
    }
  }

  // Keep each change with `context` unchanged lines around it; nearby changes share a hunk.
  const hunks: Array<{ lines: DiffLine[] }> = [];
  let current: DiffLine[] | null = null;
  let lastKept = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.kind === 'context') continue;
    const start = Math.max(i - context, lastKept + 1, 0);
    if (current === null || start > lastKept + 1) {
      current = [];
      hunks.push({ lines: current });
    }
    for (let j = start; j <= i; j += 1) current.push(lines[j]!);
    lastKept = i;
    // Trailing context, up to the next change.
    let j = i + 1;
    while (j < lines.length && j <= i + context && lines[j]!.kind === 'context') {
      current.push(lines[j]!);
      lastKept = j;
      j += 1;
    }
  }
  return { added, removed, hunks };
}
