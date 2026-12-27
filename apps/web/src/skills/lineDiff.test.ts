import { describe, expect, it } from 'vitest';
import { rebaseText, textDiff } from './lineDiff';

const text = (lines: string[]) => lines.join('\n') + '\n';

describe('textDiff', () => {
  it('reports no hunks for equal texts', () => {
    expect(textDiff('a\nb\n', 'a\nb\n')).toEqual({ added: 0, removed: 0, hunks: [] });
  });

  it('marks an added line with its new line number and keeps context around it', () => {
    const diff = textDiff(text(['a', 'b', 'c']), text(['a', 'b', 'yeni', 'c']));
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(0);
    expect(diff.hunks).toHaveLength(1);
    expect(diff.hunks[0]!.lines).toEqual([
      { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
      { kind: 'context', text: 'b', oldLine: 2, newLine: 2 },
      { kind: 'added', text: 'yeni', oldLine: null, newLine: 3 },
      { kind: 'context', text: 'c', oldLine: 3, newLine: 4 },
    ]);
  });

  it('shows a changed line as removed then added', () => {
    const diff = textDiff('version: 1.0.0\n', 'version: 1.0.1\n');
    expect(diff.hunks[0]!.lines.map((line) => line.kind)).toEqual(['removed', 'added']);
    expect(diff).toMatchObject({ added: 1, removed: 1 });
  });

  it('splits far-apart changes into separate hunks with three lines of context', () => {
    const before = Array.from({ length: 30 }, (_, index) => `satır ${index + 1}`);
    const after = [...before];
    after[1] = 'değişti 2';
    after[25] = 'değişti 26';
    const diff = textDiff(text(before), text(after));
    expect(diff.hunks).toHaveLength(2);
    expect(diff.hunks[0]!.lines.at(-1)).toMatchObject({ kind: 'context', oldLine: 5 });
    expect(diff.hunks[1]!.lines[0]).toMatchObject({ kind: 'context', oldLine: 23 });
  });

  it('treats CRLF and LF line ends alike and handles an empty side', () => {
    expect(textDiff('a\r\nb\r\n', 'a\nb\n').hunks).toEqual([]);
    expect(textDiff('', 'a\nb\n')).toMatchObject({ added: 2, removed: 0 });
    expect(textDiff('a\n', '')).toMatchObject({ added: 0, removed: 1 });
  });
});

describe('rebaseText', () => {
  const base = text(['- A', '- B']);

  it('is my text when nobody else changed it, and theirs when I changed nothing', () => {
    expect(rebaseText(base, text(['- A', '- B', '- benim']), base)).toBe(
      text(['- A', '- B', '- benim']),
    );
    expect(rebaseText(base, base, text(['- A', '- onların']))).toBe(text(['- A', '- onların']));
  });

  it('keeps a line they added when I added one too: both are there, mine after theirs', () => {
    const mine = text(['- A', '- B', '- benim']);
    const theirs = text(['- A', '- B', '- onların']);
    expect(rebaseText(base, mine, theirs)).toBe(text(['- A', '- B', '- onların', '- benim']));
  });

  it('puts a line I added in the middle after the line it followed', () => {
    const mine = text(['- A', '- benim', '- B']);
    const theirs = text(['- önce', '- A', '- B', '- sonra']);
    expect(rebaseText(base, mine, theirs)).toBe(
      text(['- önce', '- A', '- benim', '- B', '- sonra']),
    );
  });

  it('removes the line I removed and nothing else', () => {
    const mine = text(['- B']);
    const theirs = text(['- A', '- B', '- onların']);
    expect(rebaseText(base, mine, theirs)).toBe(text(['- B', '- onların']));
    // They removed it as well: nothing is left to remove, their text stands.
    expect(rebaseText(base, mine, text(['- B', '- onların']))).toBe(text(['- B', '- onların']));
  });

  it('does not add the same line twice when both added it at the same place', () => {
    const same = text(['- A', '- B', '- aynı']);
    expect(rebaseText(base, same, same)).toBe(same);
    expect(
      rebaseText(base, text(['- A', '- aynı', '- B']), text(['- A', '- aynı', '- B', '- x'])),
    ).toBe(text(['- A', '- aynı', '- B', '- x']));
  });

  it('keeps their line endings at the end of the text', () => {
    expect(rebaseText('- A', '- A\n- benim', '- A\n- onların\n\n')).toBe(
      '- A\n- onların\n- benim\n\n',
    );
    expect(rebaseText('', '- benim\n', '- onların\n')).toBe('- onların\n- benim\n');
  });
});
