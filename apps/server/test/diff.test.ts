import { describe, expect, it } from 'vitest';
import { DefinitionDiff } from '@studio/contracts';
import type { DiffLine } from '@studio/contracts';
import { diffLines, splitLines } from '../src/definitions/diff.ts';

function allLines(oldText: string, newText: string): DiffLine[] {
  // With unlimited context there is one hunk that holds every line of both texts.
  return diffLines(oldText, newText, Number.MAX_SAFE_INTEGER).hunks.flatMap((hunk) => hunk.lines);
}

/** Rebuilds both sides from a full diff and checks every line number on the way. */
function expectFaithful(oldText: string, newText: string): void {
  const lines = allLines(oldText, newText);
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (oldText === newText) {
    expect(lines).toEqual([]);
    return;
  }
  const rebuiltOld = lines.filter((line) => line.kind !== 'added');
  const rebuiltNew = lines.filter((line) => line.kind !== 'removed');
  expect(rebuiltOld.map((line) => line.text)).toEqual(oldLines);
  expect(rebuiltNew.map((line) => line.text)).toEqual(newLines);
  expect(rebuiltOld.map((line) => line.oldLine)).toEqual(oldLines.map((_, i) => i + 1));
  expect(rebuiltNew.map((line) => line.newLine)).toEqual(newLines.map((_, i) => i + 1));
  for (const line of lines) {
    if (line.kind === 'added') expect(line.oldLine).toBeNull();
    if (line.kind === 'removed') expect(line.newLine).toBeNull();
    if (line.kind === 'context') {
      expect(oldLines[line.oldLine! - 1]).toBe(line.text);
      expect(newLines[line.newLine! - 1]).toBe(line.text);
    }
  }
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

describe('diffLines', () => {
  it('reports nothing for identical texts', () => {
    expect(diffLines('a\nb\n', 'a\nb\n')).toEqual({ added: 0, removed: 0, hunks: [] });
    expect(diffLines('', '')).toEqual({ added: 0, removed: 0, hunks: [] });
  });

  it('marks a changed line as removed + added with the right line numbers', () => {
    const diff = diffLines('a\nb\nc\n', 'a\nB\nc\n');
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    expect(diff.hunks).toEqual([
      {
        lines: [
          { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
          { kind: 'removed', text: 'b', oldLine: 2, newLine: null },
          { kind: 'added', text: 'B', oldLine: null, newLine: 2 },
          { kind: 'context', text: 'c', oldLine: 3, newLine: 3 },
        ],
      },
    ]);
  });

  it('handles pure insertion, pure deletion and empty sides', () => {
    expect(diffLines('', 'x\ny\n')).toMatchObject({ added: 2, removed: 0 });
    expect(diffLines('x\ny\n', '')).toMatchObject({ added: 0, removed: 2 });
    const inserted = diffLines('a\nc\n', 'a\nb\nc\n');
    expect(inserted.hunks[0]!.lines).toContainEqual({
      kind: 'added',
      text: 'b',
      oldLine: null,
      newLine: 2,
    });
    expectFaithful('a\nc\n', 'a\nb\nc\n');
    expectFaithful('a\nb\nc\n', 'a\nc\n');
    expectFaithful('', 'only\n');
    expectFaithful('only\n', '');
  });

  it('keeps three context lines and splits distant changes into hunks', () => {
    const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    const changed = [...base];
    changed[4] = 'CHANGED 5';
    changed[29] = 'CHANGED 30';
    const diff = diffLines(base.join('\n'), changed.join('\n'));
    expect(diff.hunks).toHaveLength(2);
    const [first, second] = diff.hunks;
    expect(first!.lines.map((line) => line.oldLine ?? line.newLine)).toEqual([
      2, 3, 4, 5, 5, 6, 7, 8,
    ]);
    expect(first!.lines[0]).toEqual({ kind: 'context', text: 'line 2', oldLine: 2, newLine: 2 });
    expect(second!.lines[0]!.text).toBe('line 27');
    expect(second!.lines.at(-1)!.text).toBe('line 33');
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(2);
  });

  it('merges changes whose context touches into one hunk without repeating lines', () => {
    const base = Array.from({ length: 12 }, (_, i) => `l${i + 1}`);
    const changed = [...base];
    changed[2] = 'X3';
    changed[7] = 'X8';
    const diff = diffLines(base.join('\n'), changed.join('\n'));
    expect(diff.hunks).toHaveLength(1);
    const oldNumbers = diff.hunks[0]!.lines.filter((line) => line.kind !== 'added').map(
      (line) => line.oldLine,
    );
    expect(oldNumbers).toEqual([...oldNumbers].sort((a, b) => a! - b!));
    expect(new Set(oldNumbers).size).toBe(oldNumbers.length);
  });

  it('treats a final newline as a line terminator and keeps CR visible', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('a\nb')).toEqual(['a', 'b']);
    expect(splitLines('a\n\n')).toEqual(['a', '']);
    expect(diffLines('a\n', 'a\r\n')).toMatchObject({ added: 1, removed: 1 });
  });

  it('is faithful for random edits (both sides rebuild from the diff)', () => {
    const next = random(42);
    for (let round = 0; round < 150; round += 1) {
      const length = Math.floor(next() * 40);
      const oldLines = Array.from({ length }, () => `v${Math.floor(next() * 8)}`);
      const newLines = [...oldLines];
      const edits = Math.floor(next() * 8);
      for (let e = 0; e < edits; e += 1) {
        const at = Math.floor(next() * (newLines.length + 1));
        const kind = next();
        if (kind < 0.4) newLines.splice(at, 0, `n${Math.floor(next() * 8)}`);
        else if (kind < 0.8) newLines.splice(at, 1);
        else if (at < newLines.length) newLines[at] = `c${Math.floor(next() * 8)}`;
      }
      const oldText = oldLines.join('\n');
      const newText = newLines.join('\n');
      expectFaithful(oldText, newText);
      const diff = diffLines(oldText, newText);
      DefinitionDiff.parse({ from: 1, to: 2, ...diff });
      const flat = diff.hunks.flatMap((hunk) => hunk.lines);
      expect(flat.filter((line) => line.kind === 'added')).toHaveLength(diff.added);
      expect(flat.filter((line) => line.kind === 'removed')).toHaveLength(diff.removed);
    }
  });

  it('finds a minimal script: one moved block costs its size twice, not the whole file', () => {
    const base = Array.from({ length: 200 }, (_, i) => `row ${i}`);
    const changed = [...base.slice(0, 50), ...base.slice(60, 200), ...base.slice(50, 60)];
    const diff = diffLines(base.join('\n'), changed.join('\n'));
    expect(diff.added).toBe(10);
    expect(diff.removed).toBe(10);
  });

  it('stays correct (and bounded) when the texts have nothing in common', () => {
    const oldText = Array.from({ length: 3000 }, (_, i) => `old ${i}`).join('\n');
    const newText = Array.from({ length: 3000 }, (_, i) => `new ${i}`).join('\n');
    const started = Date.now();
    const diff = diffLines(`head\n${oldText}\ntail\n`, `head\n${newText}\ntail\n`);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(diff.added).toBe(3000);
    expect(diff.removed).toBe(3000);
    expectFaithful(`head\n${oldText}\ntail\n`, `head\n${newText}\ntail\n`);
  });

  it('handles a 200 kB input with scattered edits', () => {
    const base = Array.from({ length: 5000 }, (_, i) => `content line number ${i} ............`);
    const changed = base.map((line, i) => (i % 97 === 0 ? `${line} edited` : line));
    expect(base.join('\n').length).toBeGreaterThan(150_000);
    const diff = diffLines(base.join('\n'), changed.join('\n'));
    expect(diff.added).toBe(Math.ceil(5000 / 97));
    expect(diff.removed).toBe(diff.added);
  });
});
