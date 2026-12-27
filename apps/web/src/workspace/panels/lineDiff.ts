import type { DiffLine } from '@studio/contracts';

/**
 * Line diff of two texts, in the contract's `DiffLine` shape (the same rows the server's
 * revision diff has). Used for a draft's "what changed since the previous iteration" view;
 * both texts are already on the client, so nothing is asked from the server.
 */

/** Beyond this many cell comparisons the changed middle is shown as replaced as a whole. */
const LCS_CELL_LIMIT = 4_000_000;

const lines = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

export function diffLines(before: string, after: string): DiffLine[] {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const rows: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  const context = (text: string) =>
    rows.push({ kind: 'context', text, oldLine: oldLine++, newLine: newLine++ });
  const removed = (text: string) =>
    rows.push({ kind: 'removed', text, oldLine: oldLine++, newLine: null });
  const added = (text: string) =>
    rows.push({ kind: 'added', text, oldLine: null, newLine: newLine++ });

  for (let index = 0; index < start; index += 1) context(a[index]!);

  const n = endA - start;
  const m = endB - start;
  if (n * m > LCS_CELL_LIMIT) {
    for (let index = start; index < endA; index += 1) removed(a[index]!);
    for (let index = start; index < endB; index += 1) added(b[index]!);
  } else {
    // table[i * width + j] = length of the longest common subsequence of a[i..] and b[j..].
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] =
          a[start + i] === b[start + j]
            ? table[(i + 1) * width + j + 1]! + 1
            : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        context(a[start + i]!);
        i += 1;
        j += 1;
      } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
        removed(a[start + i]!);
        i += 1;
      } else {
        added(b[start + j]!);
        j += 1;
      }
    }
    for (; i < n; i += 1) removed(a[start + i]!);
    for (; j < m; j += 1) added(b[start + j]!);
  }

  for (let index = endA; index < a.length; index += 1) context(a[index]!);
  return rows;
}

export interface DiffSummary {
  added: number;
  removed: number;
  /** 1-based numbers of the lines of the new text that are not in the old one. */
  addedLines: Set<number>;
}

export function summarizeDiff(rows: readonly DiffLine[]): DiffSummary {
  const addedLines = new Set<number>();
  let removed = 0;
  for (const row of rows) {
    if (row.kind === 'added' && row.newLine !== null) addedLines.add(row.newLine);
    else if (row.kind === 'removed') removed += 1;
  }
  return { added: addedLines.size, removed, addedLines };
}

/** Changed rows with `context` unchanged rows around them; far-apart changes become hunks. */
export function diffHunks(rows: readonly DiffLine[], context = 3): DiffLine[][] {
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((row, index) => {
    if (row.kind === 'context') return;
    const from = Math.max(0, index - context);
    const to = Math.min(rows.length - 1, index + context);
    for (let at = from; at <= to; at += 1) keep[at] = true;
  });
  const hunks: DiffLine[][] = [];
  let current: DiffLine[] | null = null;
  rows.forEach((row, index) => {
    if (!keep[index]) {
      current = null;
      return;
    }
    if (current === null) {
      current = [];
      hunks.push(current);
    }
    current.push(row);
  });
  return hunks;
}
