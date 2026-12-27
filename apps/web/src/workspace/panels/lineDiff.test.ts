import { describe, expect, it } from 'vitest';
import { changedFields, fieldItems, removedFields, splitDefinition } from './frontmatter';
import { diffHunks, diffLines, summarizeDiff } from './lineDiff';

describe('diffLines', () => {
  it('marks added and removed lines with their line numbers', () => {
    const rows = diffLines('a\nb\nc\n', 'a\nx\nc\nd\n');
    expect(rows.map((row) => [row.kind, row.text, row.oldLine, row.newLine])).toEqual([
      ['context', 'a', 1, 1],
      ['removed', 'b', 2, null],
      ['added', 'x', null, 2],
      ['context', 'c', 3, 3],
      ['added', 'd', null, 4],
    ]);
    const summary = summarizeDiff(rows);
    expect([summary.added, summary.removed, [...summary.addedLines]]).toEqual([2, 1, [2, 4]]);
  });

  it('reports nothing for equal texts and everything for a first text', () => {
    expect(summarizeDiff(diffLines('a\nb', 'a\nb'))).toMatchObject({ added: 0, removed: 0 });
    expect(summarizeDiff(diffLines('', 'a\nb'))).toMatchObject({ added: 2, removed: 0 });
  });

  it('keeps only the neighbourhood of changes in hunks', () => {
    const before = Array.from({ length: 30 }, (_, index) => `satır ${index}`);
    const after = [...before];
    after[2] = 'değişti';
    after[25] = 'bu da';
    const hunks = diffHunks(diffLines(before.join('\n'), after.join('\n')), 1);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]!.map((row) => row.kind)).toEqual(['context', 'removed', 'added', 'context']);
  });
});

describe('front matter for display', () => {
  const file = [
    '---',
    'name: ornek-ajan',
    'description: Örnek: iki nokta içeren açıklama',
    'tools: [skill.list, skill.read]',
    'studio:',
    '  title: Örnek ajan',
    '  expertise:',
    '    - Kullanıcı akışları',
    '    - Form doğrulama',
    '  limits: { max-turns: 20 }',
    'x-ozel: korunur',
    '---',
    '',
    'Gövde metni.',
    '',
  ].join('\n');

  it('reads keys as dotted paths and keeps the body', () => {
    const parts = splitDefinition(file);
    expect(parts.hasFrontmatter).toBe(true);
    expect(parts.fields.map((field) => [field.key, field.raw])).toEqual([
      ['name', 'ornek-ajan'],
      ['description', 'Örnek: iki nokta içeren açıklama'],
      ['tools', '[skill.list, skill.read]'],
      ['studio.title', 'Örnek ajan'],
      ['studio.expertise', '- Kullanıcı akışları\n- Form doğrulama'],
      ['studio.limits', '{ max-turns: 20 }'],
      ['x-ozel', 'korunur'],
    ]);
    expect(parts.body).toBe('Gövde metni.\n');
    expect(parts.fields[3]!.line).toBe(6);
  });

  it('lists the items of flow and block lists', () => {
    expect(fieldItems('[skill.list, skill.read]')).toEqual(['skill.list', 'skill.read']);
    expect(fieldItems('- a\n- "b"')).toEqual(['a', 'b']);
    // YAML's "no value" is an empty field, not the word.
    expect(fieldItems('null')).toEqual([]);
    expect(fieldItems('~')).toEqual([]);
    expect(fieldItems('[]')).toEqual([]);
    expect(fieldItems('{ max-turns: 20 }')).toEqual(['{ max-turns: 20 }']);
  });

  it('shows a file without front matter as body only', () => {
    expect(splitDefinition('# Başlık\n')).toMatchObject({ hasFrontmatter: false, fields: [] });
    expect(splitDefinition('---\nname: x\n')).toMatchObject({ hasFrontmatter: false });
  });

  it('names changed, new and removed fields', () => {
    const before = splitDefinition(file).fields;
    const after = splitDefinition(
      file
        .replace('Örnek ajan', 'Yeni ad')
        .replace('x-ozel: korunur', 'model: null')
        .replace('    - Form doğrulama', '    - Form doğrulama\n    - Mobil'),
    ).fields;
    expect(changedFields(before, after)).toEqual({
      'studio.title': 'changed',
      'studio.expertise': 'changed',
      model: 'added',
    });
    expect(removedFields(before, after)).toEqual(['x-ozel']);
  });
});
