import { describe, expect, it } from 'vitest';
import { SkillEditOp } from '@studio/contracts';
import { applySkillOps, setFrontmatterValue, SkillEditError } from '../src/skills/edit.ts';
import { parseSkill } from '../src/skills/parse.ts';
import { hasErrors, validateSkill } from '../src/skills/validate.ts';
import { RICH_SKILL, skillMd } from './skill-fixtures.ts';

type Op = SkillEditOp;
/** Ops as a client sends them (defaults applied by the contract). */
function ops(...input: Array<Record<string, unknown>>): Op[] {
  return input.map((op) => SkillEditOp.parse(op));
}
function apply(markdown: string, ...input: Array<Record<string, unknown>>): string {
  return applySkillOps(markdown, ops(...input));
}

/**
 * The fixture with exactly one piece of text replaced. Asserting equality with this proves
 * that every other byte (comments, unknown keys, spacing, user sections) is untouched.
 */
function swap(text: string, from: string, to: string): string {
  const first = text.indexOf(from);
  expect(first, `fixture should contain ${JSON.stringify(from)}`).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(from, first + 1), 'fixture text should be unique').toBe(-1);
  return text.slice(0, first) + to + text.slice(first + from.length);
}

const STEP_1 =
  '1. **Alan envanteri** (zorunlu) — Formdaki her alanı listele.\n   - alt ayrıntı bir\n   - alt ayrıntı iki\n';
const STEP_2 = '2. **Negatif senaryolar** — Hatalı girdileri dene.\n';
const STEP_3 = '3. Son adım: raporu yaz.\n';

describe('applySkillOps: set_metadata keeps every other byte', () => {
  it('replaces only the value of an existing key (comment on the same line stays)', () => {
    expect(apply(RICH_SKILL, { op: 'set_metadata', field: 'title', value: 'Yeni Başlık' })).toBe(
      swap(RICH_SKILL, 'studio-title: Form Validation   #', 'studio-title: Yeni Başlık   #'),
    );
    expect(apply(RICH_SKILL, { op: 'set_metadata', field: 'version', value: '2.1.0' })).toBe(
      swap(RICH_SKILL, 'studio-version: 1.0.0', 'studio-version: 2.1.0'),
    );
    expect(
      apply(RICH_SKILL, { op: 'set_metadata', field: 'tags', value: ['yeni', ' etiket ', ''] }),
    ).toBe(
      swap(RICH_SKILL, 'studio-tags: "form, doğrulama, negatif"', 'studio-tags: yeni, etiket'),
    );
  });

  it('replaces a block scalar and a block sequence as a whole, nothing around them', () => {
    expect(
      apply(RICH_SKILL, { op: 'set_metadata', field: 'description', value: 'Yeni açıklama.' }),
    ).toBe(
      swap(
        RICH_SKILL,
        'description: >-\n  Form alanlarının doğrulama kurallarını sınar.\n  Zorunlu alan ve biçim denetimleri için kullanılır.\n',
        'description: Yeni açıklama.\n',
      ),
    );
    expect(
      apply(RICH_SKILL, {
        op: 'set_metadata',
        field: 'allowedTools',
        value: ['skill.read', 'user.ask'],
      }),
    ).toBe(
      swap(
        RICH_SKILL,
        'allowed-tools:\n  - skill.read\n  - skill.list\n',
        'allowed-tools: skill.read user.ask\n',
      ),
    );
  });

  it('adds a missing studio key as one line at the end of the metadata map', () => {
    const cases: Array<[string, string | string[], string]> = [
      ['author', 'Ada Lovelace', '  studio-author: Ada Lovelace\n'],
      ['domain', 'web-ui', '  studio-domain: web-ui\n'],
      [
        'supportedAgents',
        ['ui-test-expert', 'qa-reviewer'],
        '  studio-supported-agents: ui-test-expert, qa-reviewer\n',
      ],
      ['requiredCapabilities', ['ui_testing'], '  studio-required-capabilities: ui_testing\n'],
      ['taskTypes', 'ui_test, api_test', '  studio-task-types: ui_test, api_test\n'],
    ];
    for (const [field, value, line] of cases) {
      const edited = apply(RICH_SKILL, { op: 'set_metadata', field, value });
      expect(edited, field).toBe(
        swap(
          RICH_SKILL,
          "  vendor-note: 'elle yazıldı'\n",
          `  vendor-note: 'elle yazıldı'\n${line}`,
        ),
      );
    }
  });

  it('removes the line when a value is cleared, and is a no-op for an absent key', () => {
    expect(apply(RICH_SKILL, { op: 'set_metadata', field: 'tags', value: [] })).toBe(
      swap(RICH_SKILL, '  studio-tags: "form, doğrulama, negatif"\n', ''),
    );
    expect(apply(RICH_SKILL, { op: 'set_metadata', field: 'allowedTools', value: '' })).toBe(
      swap(RICH_SKILL, 'allowed-tools:\n  - skill.read\n  - skill.list\n', ''),
    );
    expect(apply(RICH_SKILL, { op: 'set_metadata', field: 'author', value: '' })).toBe(RICH_SKILL);
  });

  it('quotes values YAML would misread and reads them back unchanged', () => {
    const tricky = [
      'a: b # c',
      '"quoted" \'single\'',
      '1.0',
      'true',
      '- dash',
      '{brace}',
      'é ü ş — ∑',
      '   ',
    ];
    for (const value of tricky) {
      const edited = apply(RICH_SKILL, { op: 'set_metadata', field: 'author', value });
      const parsed = parseSkill(edited);
      expect(parsed.issues, value).toEqual([]);
      expect(parsed.document.metadata.author, value).toBe(
        value.trim() === '' ? null : value.trim(),
      );
      // Everything outside the one inserted line is byte-identical.
      const added = edited.split('\n').filter((line) => line.startsWith('  studio-author:'));
      expect(edited.replace(added.length ? `${added[0]}\n` : '', '')).toBe(RICH_SKILL);
    }
    const multi = apply(RICH_SKILL, {
      op: 'set_metadata',
      field: 'description',
      value: 'ilk satır\nikinci: satır',
    });
    expect(parseSkill(multi).document.metadata.description).toBe('ilk satır\nikinci: satır');
    expect(multi.slice(multi.indexOf('custom-key'))).toBe(
      RICH_SKILL.slice(RICH_SKILL.indexOf('custom-key')),
    );
  });

  it('creates the metadata map when the file has none', () => {
    const bare = '---\nname: bare\n# yorum\ndescription: d\n---\n\n## İş akışı\n1. **A**\n';
    expect(apply(bare, { op: 'set_metadata', field: 'title', value: 'Çıplak' })).toBe(
      '---\nname: bare\n# yorum\ndescription: d\nmetadata:\n  studio-title: Çıplak\n---\n\n## İş akışı\n1. **A**\n',
    );
    const nullMap = '---\nname: bare\ndescription: d\nmetadata:\nlicense: MIT\n---\nbody\n';
    const edited = apply(nullMap, { op: 'set_metadata', field: 'version', value: '1.2.3' });
    expect(parseSkill(edited).document.metadata).toMatchObject({
      version: '1.2.3',
      license: 'MIT',
    });
    expect(edited.endsWith('---\nbody\n')).toBe(true);
  });

  it('falls back to a rewrite for flow maps, still keeping keys, comments and the body', () => {
    const flow =
      '---\n# üst yorum\nname: flow\ndescription: d\nmetadata: {studio-title: Eski, keep: "x"}\nextra: 1\n---\n\n## Gövde\ndokunulmaz   metin\n';
    const edited = apply(flow, { op: 'set_metadata', field: 'title', value: 'Yeni' });
    const parsed = parseSkill(edited);
    expect(parsed.issues).toEqual([]);
    expect(parsed.document.metadata.title).toBe('Yeni');
    expect(parsed.raw).toMatchObject({ name: 'flow', extra: 1, metadata: { keep: 'x' } });
    expect(Object.keys(parsed.raw)).toEqual(['name', 'description', 'metadata', 'extra']);
    expect(edited).toContain('# üst yorum\n');
    expect(edited.slice(edited.indexOf('---\n\n## Gövde'))).toBe(
      flow.slice(flow.indexOf('---\n\n## Gövde')),
    );
  });

  it('refuses to edit unreadable frontmatter and wrong value shapes', () => {
    expect(() =>
      apply('# no frontmatter\n', { op: 'set_metadata', field: 'title', value: 'x' }),
    ).toThrow(SkillEditError);
    expect(() =>
      apply('---\nname: [x\n---\nb\n', { op: 'set_metadata', field: 'title', value: 'x' }),
    ).toThrow(SkillEditError);
    expect(() =>
      apply(RICH_SKILL, { op: 'set_metadata', field: 'title', value: ['a', 'b'] }),
    ).toThrow(SkillEditError);
    expect(() => apply(RICH_SKILL, { op: 'set_metadata', field: 'title', value: 'a\nb' })).toThrow(
      SkillEditError,
    );
  });

  it('setFrontmatterValue renames and bumps without touching anything else', () => {
    expect(setFrontmatterValue(RICH_SKILL, ['name'], 'renamed-skill')).toBe(
      swap(RICH_SKILL, 'name: form-validation', 'name: renamed-skill'),
    );
    expect(setFrontmatterValue(RICH_SKILL, ['metadata', 'studio-version'], '1.0.1')).toBe(
      swap(RICH_SKILL, 'studio-version: 1.0.0', 'studio-version: 1.0.1'),
    );
    expect(setFrontmatterValue(RICH_SKILL, ['license'], null)).toBe(
      swap(RICH_SKILL, 'license: MIT\n', ''),
    );
  });
});

describe('applySkillOps: sections keep every other byte', () => {
  it('set_section replaces the content lines only', () => {
    expect(
      apply(RICH_SKILL, {
        op: 'set_section',
        id: 'amac',
        markdown: '\nYeni amaç.\n\nİkinci paragraf.\n\n',
      }),
    ).toBe(
      swap(
        RICH_SKILL,
        'Formların doğrulama davranışını sınamak.\n',
        'Yeni amaç.\n\nİkinci paragraf.\n',
      ),
    );
    // The odd heading (double spaces, closing hashes) is not normalised.
    const edited = apply(RICH_SKILL, { op: 'set_section', id: 'ozel-bolum', markdown: 'kısa' });
    expect(edited).toBe(
      swap(
        RICH_SKILL,
        'serbest metin\tsekmeli\n```\n## kod içindeki sahte başlık\n1. kod içindeki sahte adım\n```\n',
        'kısa\n',
      ),
    );
    expect(edited).toContain('## Özel   Bölüm ##\nkısa\n');
  });

  it('set_section fills and empties a section', () => {
    const emptied = apply(RICH_SKILL, { op: 'set_section', id: 'amac', markdown: '' });
    expect(emptied).toBe(swap(RICH_SKILL, 'Formların doğrulama davranışını sınamak.\n', ''));
    expect(parseSkill(emptied).document.sections[0]).toMatchObject({ id: 'amac', markdown: '' });
    expect(apply(emptied, { op: 'set_section', id: 'amac', markdown: 'Geri geldi.' })).toBe(
      swap(RICH_SKILL, 'Formların doğrulama davranışını sınamak.\n', 'Geri geldi.\n'),
    );
  });

  it('add_section inserts after a section or at the end, in the document style', () => {
    expect(
      apply(RICH_SKILL, {
        op: 'add_section',
        kind: 'rules',
        heading: 'Kurallar',
        markdown: '- k1\n- k2',
        afterId: 'amac',
      }),
    ).toBe(swap(RICH_SKILL, 'sınamak.\n', 'sınamak.\n\n## Kurallar\n- k1\n- k2\n'));
    expect(
      apply(RICH_SKILL, {
        op: 'add_section',
        kind: 'other',
        heading: '## Notlar',
        markdown: 'son söz',
      }),
    ).toBe(`${RICH_SKILL}\n## Notlar\nson söz\n`);
    const added = parseSkill(
      apply(RICH_SKILL, {
        op: 'add_section',
        kind: 'rules',
        heading: 'Kurallar',
        markdown: '- k1',
        afterId: 'amac',
      }),
    );
    expect(added.document.sections.map((s) => [s.id, s.kind])).toEqual([
      ['amac', 'purpose'],
      ['kurallar', 'rules'],
      ['is-akisi', 'workflow'],
      ['ozel-bolum', 'other'],
      ['referanslar', 'references'],
    ]);

    // A document that leaves a blank line under its headings gets one too.
    const spaced = '---\nname: s\ndescription: d\n---\n\n## Amaç\n\nmetin\n';
    expect(
      apply(spaced, { op: 'add_section', kind: 'inputs', heading: 'Girdiler', markdown: '- g' }),
    ).toBe(`${spaced}\n## Girdiler\n\n- g\n`);
    // No final newline: the last line gets one, nothing else changes.
    expect(
      apply(spaced.trimEnd(), {
        op: 'add_section',
        kind: 'inputs',
        heading: 'Girdiler',
        markdown: '- g',
      }),
    ).toBe(`${spaced}\n## Girdiler\n\n- g\n`);
  });

  it('remove_section removes the section and its separating blank lines only', () => {
    expect(apply(RICH_SKILL, { op: 'remove_section', id: 'amac' })).toBe(
      swap(RICH_SKILL, '## Amaç\nFormların doğrulama davranışını sınamak.\n\n', ''),
    );
    expect(apply(RICH_SKILL, { op: 'remove_section', id: 'referanslar' })).toBe(
      swap(RICH_SKILL, '\n## Referanslar\n- [Sınır değerleri](references/boundaries.md)\n', ''),
    );
  });
});

describe('applySkillOps: workflow steps keep every other byte', () => {
  it('add_step appends and inserts, renumbering only the digits', () => {
    expect(apply(RICH_SKILL, { op: 'add_step', title: 'Dördüncü', detail: 'Kapat.' })).toBe(
      swap(RICH_SKILL, STEP_3, `${STEP_3}4. **Dördüncü** — Kapat.\n`),
    );
    expect(
      apply(RICH_SKILL, {
        op: 'add_step',
        title: 'Sıfır',
        detail: 'a\nb\n- c',
        required: true,
        index: 0,
      }),
    ).toBe(
      swap(
        RICH_SKILL,
        `${STEP_1}${STEP_2}\n${STEP_3}`,
        `1. **Sıfır** (zorunlu) — a\n   b\n   - c\n2${STEP_1.slice(1)}3${STEP_2.slice(1)}\n4${STEP_3.slice(1)}`,
      ),
    );
    expect(apply(RICH_SKILL, { op: 'add_step', title: 'Araya', index: 1 })).toBe(
      swap(
        RICH_SKILL,
        `${STEP_2}\n${STEP_3}`,
        `2. **Araya**\n3${STEP_2.slice(1)}\n4${STEP_3.slice(1)}`,
      ),
    );
  });

  it('update_step touches the marker line only unless the detail changes', () => {
    expect(apply(RICH_SKILL, { op: 'update_step', index: 1, title: 'Olumsuz yollar' })).toBe(
      swap(RICH_SKILL, '2. **Negatif senaryolar** —', '2. **Olumsuz yollar** —'),
    );
    expect(apply(RICH_SKILL, { op: 'update_step', index: 0, required: false })).toBe(
      swap(RICH_SKILL, '**Alan envanteri** (zorunlu) —', '**Alan envanteri** —'),
    );
    expect(apply(RICH_SKILL, { op: 'update_step', index: 2, required: true })).toBe(
      swap(RICH_SKILL, '3. Son adım: raporu yaz.', '3. **Son adım** (zorunlu) — raporu yaz.'),
    );
    expect(
      apply(RICH_SKILL, { op: 'update_step', index: 0, detail: 'Yeni ayrıntı.\n\n```\nkod\n```' }),
    ).toBe(
      swap(
        RICH_SKILL,
        STEP_1,
        '1. **Alan envanteri** (zorunlu) — Yeni ayrıntı.\n\n   ```\n   kod\n   ```\n',
      ),
    );
    expect(apply(RICH_SKILL, { op: 'update_step', index: 0, detail: '' })).toBe(
      swap(RICH_SKILL, STEP_1, '1. **Alan envanteri** (zorunlu)\n'),
    );
  });

  it('update_step with unchanged values changes nothing', () => {
    expect(
      apply(RICH_SKILL, {
        op: 'update_step',
        index: 0,
        title: 'Alan envanteri',
        required: true,
        detail: 'Formdaki her alanı listele.\n- alt ayrıntı bir\n- alt ayrıntı iki',
      }),
    ).toBe(RICH_SKILL);
    expect(apply(RICH_SKILL, { op: 'update_step', index: 2 })).toBe(RICH_SKILL);
    expect(apply(RICH_SKILL, { op: 'move_step', from: 1, to: 1 })).toBe(RICH_SKILL);
  });

  it('remove_step removes the item with its separator and closes the numbering', () => {
    expect(apply(RICH_SKILL, { op: 'remove_step', index: 1 })).toBe(
      swap(RICH_SKILL, `${STEP_2}\n${STEP_3}`, `2${STEP_3.slice(1)}`),
    );
    expect(apply(RICH_SKILL, { op: 'remove_step', index: 2 })).toBe(
      swap(RICH_SKILL, `\n${STEP_3}`, ''),
    );
    expect(apply(RICH_SKILL, { op: 'remove_step', index: 0 })).toBe(
      swap(RICH_SKILL, `${STEP_1}${STEP_2}\n${STEP_3}`, `1${STEP_2.slice(1)}\n2${STEP_3.slice(1)}`),
    );
  });

  it('move_step moves whole item blocks (nested lines included)', () => {
    expect(apply(RICH_SKILL, { op: 'move_step', from: 0, to: 2 })).toBe(
      swap(
        RICH_SKILL,
        `${STEP_1}${STEP_2}\n${STEP_3}`,
        `1${STEP_2.slice(1)}2${STEP_3.slice(1)}\n3${STEP_1.slice(1)}`,
      ),
    );
    expect(apply(RICH_SKILL, { op: 'move_step', from: 2, to: 0 })).toBe(
      swap(
        RICH_SKILL,
        `${STEP_1}${STEP_2}\n${STEP_3}`,
        `1${STEP_3.slice(1)}2${STEP_1.slice(1)}\n3${STEP_2.slice(1)}`,
      ),
    );
    const there = apply(RICH_SKILL, { op: 'move_step', from: 0, to: 1 });
    expect(apply(there, { op: 'move_step', from: 1, to: 0 })).toBe(RICH_SKILL);
  });

  it('creates the workflow section or its list when missing', () => {
    const noWorkflow = '---\nname: n\ndescription: d\n---\n\n## Amaç\nx\n';
    expect(apply(noWorkflow, { op: 'add_step', title: 'İlk', detail: 'yap', required: true })).toBe(
      `${noWorkflow}\n## İş akışı\n1. **İlk** (zorunlu) — yap\n`,
    );
    const noList = '---\nname: n\ndescription: d\n---\n\n## Steps\nGiriş cümlesi.\n\n## Son\ny\n';
    expect(apply(noList, { op: 'add_step', title: 'First' })).toBe(
      swap(noList, 'Giriş cümlesi.\n', 'Giriş cümlesi.\n\n1. **First**\n'),
    );
    const emptySection = '---\nname: n\ndescription: d\n---\n\n## Steps\n\n## Son\ny\n';
    expect(
      parseSkill(apply(emptySection, { op: 'add_step', title: 'First' })).document.workflow,
    ).toEqual([{ index: 0, title: 'First', detail: '', required: false }]);
  });

  it('keeps the list style: indent, delimiter, "(required)" wording, all-ones numbering', () => {
    const styled =
      '---\nname: n\ndescription: d\n---\n\n## Steps\n  1) **One** (required) — a\n\n  1) **Two** — b\n';
    const edited = apply(styled, { op: 'add_step', title: 'Three', required: true });
    expect(edited).toBe(`${styled}\n  1) **Three** (required)\n`);
    expect(apply(styled, { op: 'remove_step', index: 0 })).toBe(
      swap(styled, '  1) **One** (required) — a\n\n', ''),
    );
    const offset = '---\nname: n\ndescription: d\n---\n\n## Steps\n5. **A**\n6. **B**\n';
    expect(apply(offset, { op: 'add_step', title: 'C', index: 0 })).toBe(
      swap(offset, '5. **A**\n6. **B**\n', '5. **C**\n6. **A**\n7. **B**\n'),
    );
  });

  it('reports the failing operation and returns nothing partial', () => {
    const failing: Array<[Record<string, unknown>, number]> = [
      [{ op: 'set_section', id: 'yok', markdown: 'x' }, 1],
      [{ op: 'remove_section', id: 'yok' }, 1],
      [{ op: 'add_section', kind: 'other', heading: 'X', markdown: '', afterId: 'yok' }, 1],
      [{ op: 'update_step', index: 3, title: 'x' }, 1],
      [{ op: 'remove_step', index: 3 }, 1],
      [{ op: 'move_step', from: 0, to: 3 }, 1],
      [{ op: 'move_step', from: 7, to: 0 }, 1],
      [{ op: 'add_step', title: 'x', index: 9 }, 1],
    ];
    for (const [op, index] of failing) {
      try {
        apply(RICH_SKILL, { op: 'set_metadata', field: 'title', value: 'ok' }, op);
        throw new Error(`expected ${JSON.stringify(op)} to fail`);
      } catch (err) {
        expect(err, JSON.stringify(op)).toBeInstanceOf(SkillEditError);
        expect((err as SkillEditError).opIndex).toBe(index);
      }
    }
    expect(() => apply(RICH_SKILL, { op: 'add_step', title: '   ' })).toThrow(SkillEditError);
  });
});

describe('applySkillOps: whole-document properties', () => {
  const everyOp: Array<Record<string, unknown>> = [
    { op: 'set_metadata', field: 'title', value: 'Başlık' },
    { op: 'set_metadata', field: 'description', value: 'Açıklama.' },
    { op: 'set_metadata', field: 'version', value: '4.5.6' },
    { op: 'set_metadata', field: 'author', value: 'Yazar' },
    { op: 'set_metadata', field: 'domain', value: 'api' },
    { op: 'set_metadata', field: 'tags', value: ['a', 'b'] },
    { op: 'set_metadata', field: 'supportedAgents', value: ['api-test-expert'] },
    { op: 'set_metadata', field: 'requiredCapabilities', value: ['api_testing'] },
    { op: 'set_metadata', field: 'allowedTools', value: ['skill.read'] },
    { op: 'set_metadata', field: 'taskTypes', value: ['api_test'] },
    { op: 'set_section', id: 'amac', markdown: 'Amaç metni.' },
    {
      op: 'add_section',
      kind: 'inputs',
      heading: 'Girdiler',
      markdown: '- uç nokta',
      afterId: 'amac',
    },
    { op: 'remove_section', id: 'referanslar' },
    { op: 'add_step', title: 'Ekle', detail: 'ayrıntı\n- madde', required: true, index: 1 },
    { op: 'update_step', index: 0, title: 'Envanter', required: false },
    { op: 'update_step', index: 2, detail: 'yeni ayrıntı' },
    { op: 'move_step', from: 3, to: 0 },
    { op: 'remove_step', index: 2 },
  ];

  it('round trip: parse → every op → parse gives exactly the intended document', () => {
    const edited = apply(RICH_SKILL, ...everyOp);
    const parsed = parseSkill(edited);
    expect(parsed.issues).toEqual([]);
    expect(hasErrors(validateSkill(parsed, { dirName: 'form-validation' }))).toBe(false);
    expect(parsed.document.metadata).toEqual({
      name: 'form-validation',
      title: 'Başlık',
      description: 'Açıklama.',
      version: '4.5.6',
      author: 'Yazar',
      domain: 'api',
      tags: ['a', 'b'],
      supportedAgents: ['api-test-expert'],
      requiredCapabilities: ['api_testing'],
      allowedTools: ['skill.read'],
      taskTypes: ['api_test'],
      license: 'MIT',
    });
    expect(parsed.document.sections.map((s) => [s.id, s.kind])).toEqual([
      ['amac', 'purpose'],
      ['girdiler', 'inputs'],
      ['is-akisi', 'workflow'],
      ['ozel-bolum', 'other'],
    ]);
    expect(parsed.document.sections[0]!.markdown).toBe('Amaç metni.');
    expect(parsed.document.sections[1]!.markdown).toBe('- uç nokta');
    // [Alan, Ekle, Negatif, Son] → rename/unrequire Alan → detail of Negatif → Son first → drop Ekle
    expect(parsed.document.workflow).toEqual([
      { index: 0, title: 'Son adım', detail: 'raporu yaz.', required: false },
      {
        index: 1,
        title: 'Envanter',
        detail: 'Formdaki her alanı listele.\n- alt ayrıntı bir\n- alt ayrıntı iki',
        required: false,
      },
      { index: 2, title: 'Negatif senaryolar', detail: 'yeni ayrıntı', required: false },
    ]);
    // What no operation concerned is still there, byte for byte.
    for (const untouched of [
      '# baş yorum: dokunulmamalı\n',
      'custom-key: [1, 2]   # bilinmeyen anahtar\n',
      "  vendor-note: 'elle yazıldı'\n",
      'license: MIT\n',
      '# Form Validation\n\nGiriş paragrafı;   tuhaf   boşluklar korunur.\n',
      'Önce şu listeyi izle:\n',
      'Liste sonrası not.\n',
      '## Özel   Bölüm ##\nserbest metin\tsekmeli\n```\n## kod içindeki sahte başlık\n1. kod içindeki sahte adım\n```\n',
    ])
      expect(edited, untouched).toContain(untouched);
    expect(parsed.document.unknownFrontmatterKeys).toEqual(['custom-key']);
    expect(Object.keys(parsed.raw)).toEqual([
      'name',
      'description',
      'custom-key',
      'allowed-tools',
      'metadata',
      'license',
    ]);
  });

  it('what a step says survives add → parse for awkward details', () => {
    const details = [
      '',
      'tek satır',
      'ilk\nikinci\n\nüçüncü paragraf',
      '- yalnız madde\n- ikinci madde',
      '1. iç numara\n2. iç numara',
      '```js\nconst a = 1;\n\n  indented();\n```',
      'metin\n    dört boşluk girintili',
      '> alıntı',
      'İki nokta: var — tire de var',
    ];
    for (const detail of details) {
      const edited = apply(skillMd('steps'), {
        op: 'add_step',
        title: 'Yeni adım',
        detail,
        required: true,
      });
      const step = parseSkill(edited).document.workflow.at(-1);
      expect(step, JSON.stringify(detail)).toEqual({
        index: 2,
        title: 'Yeni adım',
        detail,
        required: true,
      });
    }
  });

  it('keeps CRLF line endings on every line it writes', () => {
    const crlf = RICH_SKILL.replace(/\n/g, '\r\n');
    for (const op of everyOp) {
      let expected: string;
      try {
        expected = apply(RICH_SKILL, op);
      } catch {
        continue; // ops that depend on an earlier one
      }
      const edited = apply(crlf, op);
      expect(edited.replace(/\r\n/g, '').includes('\n'), JSON.stringify(op)).toBe(false);
      expect(edited, JSON.stringify(op)).toBe(expected.replace(/\n/g, '\r\n'));
    }
    expect(apply(crlf, ...everyOp)).toBe(apply(RICH_SKILL, ...everyOp).replace(/\n/g, '\r\n'));
  });

  it('applying no effective change returns the identical text', () => {
    const parsed = parseSkill(RICH_SKILL);
    const same = apply(
      RICH_SKILL,
      { op: 'set_metadata', field: 'title', value: parsed.document.metadata.title },
      { op: 'set_metadata', field: 'version', value: parsed.document.metadata.version },
      ...parsed.document.sections.map((s) => ({
        op: 'set_section',
        id: s.id,
        markdown: s.markdown,
      })),
      ...parsed.document.workflow.map((s) => ({ op: 'update_step', ...s })),
    );
    expect(same).toBe(RICH_SKILL);
  });
});
