import { describe, expect, it } from 'vitest';
import { SkillDocument } from '@studio/contracts';
import type { DefinitionIssue } from '@studio/contracts';
import { parseSkill, parseStepHead, sectionKindOf } from '../src/skills/parse.ts';
import { hasErrors, validateSkill } from '../src/skills/validate.ts';
import type { ValidateSkillOptions } from '../src/skills/validate.ts';
import { RICH_SKILL, skillMd } from './skill-fixtures.ts';

function issuesOf(markdown: string, options: ValidateSkillOptions = {}): DefinitionIssue[] {
  return validateSkill(parseSkill(markdown), options);
}

function codes(markdown: string, options: ValidateSkillOptions = {}): string[] {
  return issuesOf(markdown, options).map((issue) => `${issue.severity}:${issue.code}`);
}

const fm = (frontmatter: string, body = '# T\n\n## İş akışı\n1. **A** — b\n'): string =>
  `---\n${frontmatter}\n---\n\n${body}`;

describe('parseSkill: metadata', () => {
  it('reads every documented field from its source', () => {
    const { document } = parseSkill(
      fm(`name: form-validation
description: Form alanlarını sınar.
license: MIT
allowed-tools: skill.read, skill.list user.ask
metadata:
  studio-title: Form Validation
  studio-version: 2.3.4
  studio-author: JARQA Studio
  studio-domain: web-ui
  studio-tags: "form, doğrulama , negatif,,"
  studio-task-types: "ui_test, test_scenario_generation"
  studio-supported-agents: "ui-test-expert, api-test-expert"
  studio-required-capabilities: "ui_testing, test_design"`),
    );
    expect(document.metadata).toEqual({
      name: 'form-validation',
      title: 'Form Validation',
      description: 'Form alanlarını sınar.',
      version: '2.3.4',
      author: 'JARQA Studio',
      domain: 'web-ui',
      tags: ['form', 'doğrulama', 'negatif'],
      supportedAgents: ['ui-test-expert', 'api-test-expert'],
      requiredCapabilities: ['ui_testing', 'test_design'],
      allowedTools: ['skill.read', 'skill.list', 'user.ask'],
      taskTypes: ['ui_test', 'test_scenario_generation'],
      license: 'MIT',
    });
    expect(document.unknownFrontmatterKeys).toEqual([]);
  });

  it('applies the documented defaults', () => {
    const { document } = parseSkill(fm('name: plain\ndescription: Açıklama.'));
    expect(document.metadata).toEqual({
      name: 'plain',
      title: 'plain',
      description: 'Açıklama.',
      version: '1.0.0',
      author: null,
      domain: null,
      tags: [],
      supportedAgents: [],
      requiredCapabilities: [],
      allowedTools: [],
      taskTypes: [],
      license: null,
    });
    expect(parseSkill(fm('description: x'), { dirName: 'from-dir' }).document.metadata.name).toBe(
      'from-dir',
    );
  });

  it('accepts allowed-tools as a YAML list and reports unknown keys', () => {
    const { document } = parseSkill(
      fm(
        'name: a\ndescription: d\nallowed-tools:\n  - skill.read\n  - user.ask\nmodel: opus\nhooks: {}',
      ),
    );
    expect(document.metadata.allowedTools).toEqual(['skill.read', 'user.ask']);
    expect(document.unknownFrontmatterKeys).toEqual(['model', 'hooks']);
  });

  it('handles CRLF files and a BOM', () => {
    const crlf = `${String.fromCharCode(0xfeff)}${skillMd('crlf')}`.replace(/\n/g, '\r\n');
    const parsed = parseSkill(crlf);
    expect(parsed.issues).toEqual([]);
    expect(parsed.eol).toBe('\r\n');
    expect(parsed.document.metadata.name).toBe('crlf');
    expect(parsed.document.workflow.map((step) => step.title)).toEqual(['İlk adım', 'İkinci adım']);
    expect(hasErrors(validateSkill(parsed, { dirName: 'crlf' }))).toBe(false);
  });

  it('always returns a contract-valid document, whatever the input', () => {
    const inputs = [
      '',
      '\n',
      'no frontmatter at all',
      '---',
      '---\n---',
      '---\nname: [unclosed\n---\nbody',
      '---\n- a\n- b\n---\nbody',
      '---\n"just a string"\n---\nbody',
      '---\nname: 42\ndescription: {a: 1}\nmetadata: nope\nallowed-tools: {x: 1}\n---\nbody',
      `---\nname: ${'x'.repeat(100)}\ndescription: ${'d'.repeat(3000)}\nmetadata:\n  studio-title: ${'t'.repeat(500)}\n  studio-version: one\n  studio-tags: "${Array.from({ length: 60 }, (_, i) => `tag${i}`).join(',')}"\n  studio-supported-agents: "Bad Agent, ok-agent, ${'y'.repeat(90)}"\n---\n## ${'h'.repeat(400)}\n1. ${'s'.repeat(600)}\n`,
      '---\nname: a\nname: b\n---\nbody',
      '---\na: &x [1, 2]\nb: *x\n---\n## İş akışı\n1.\n2. \n',
      `---\nname: deep\ndescription: d\n---\n${'## H\n'.repeat(300)}`,
      '\u0000\u0001binary\uFFFF',
      RICH_SKILL,
    ];
    for (const input of inputs) {
      const parsed = parseSkill(input);
      expect(
        () => SkillDocument.parse(parsed.document),
        JSON.stringify(input.slice(0, 60)),
      ).not.toThrow();
      for (const issue of validateSkill(parsed)) {
        expect(issue.code.length).toBeLessThanOrEqual(80);
        expect(issue.message.length).toBeLessThanOrEqual(500);
      }
    }
  });
});

describe('parseSkill: sections', () => {
  it('recognises every documented heading, ignoring case and Turkish characters', () => {
    const table: Record<string, string[]> = {
      purpose: ['Amaç', 'Purpose', 'Overview', 'Genel bakış', 'AMAÇ', 'amac', 'GENEL BAKIŞ'],
      when_to_use: [
        'Ne zaman kullanılır',
        'When to use',
        'NE ZAMAN KULLANILIR',
        'ne zaman kullanilir',
      ],
      inputs: ['Girdiler', 'Inputs', 'INPUTS', 'GİRDİLER'],
      outputs: [
        'Çıktılar',
        'Beklenen çıktılar',
        'Outputs',
        'Expected outputs',
        'ciktilar',
        'ÇIKTILAR',
      ],
      preconditions: ['Ön koşullar', 'Preconditions', 'Prerequisites', 'on kosullar'],
      workflow: [
        'İş akışı',
        'Adımlar',
        'Workflow',
        'Steps',
        'Instructions',
        'is akisi',
        'İŞ AKIŞI',
        'INSTRUCTIONS',
      ],
      rules: ['Kurallar', 'Rules'],
      decision_points: ['Karar noktaları', 'Decision points', 'karar noktalari'],
      quality_gates: ['Kalite kapıları', 'Quality gates', 'KALİTE KAPILARI'],
      evidence: ['Kanıt gereksinimleri', 'Kanıt', 'Evidence', 'Evidence requirements', 'kanit'],
      references: ['Referanslar', 'Kaynaklar', 'References', 'Additional resources'],
      other: ['Notlar', 'Something else', 'Amaçlar', 'Workflow details'],
    };
    for (const [kind, headings] of Object.entries(table))
      for (const heading of headings) expect(sectionKindOf(heading), heading).toBe(kind);
    expect(sectionKindOf('  İş   akışı:  ')).toBe('workflow');
  });

  it('splits the body into level-2 sections with stable ids and exact line ranges', () => {
    const { document } = parseSkill(RICH_SKILL);
    expect(document.sections.map((s) => [s.id, s.kind, s.heading, s.startLine, s.endLine])).toEqual(
      [
        ['amac', 'purpose', 'Amaç', 23, 25],
        ['is-akisi', 'workflow', 'İş akışı', 26, 37],
        ['ozel-bolum', 'other', 'Özel   Bölüm', 38, 44],
        ['referanslar', 'references', 'Referanslar', 45, 46],
      ],
    );
    const lines = RICH_SKILL.split('\n');
    for (const section of document.sections) {
      expect(lines[section.startLine - 1]).toContain(section.heading);
      expect(section.level).toBe(2);
    }
    // A heading inside a code fence is content, not a section.
    expect(document.sections[2]!.markdown).toBe(
      'serbest metin\tsekmeli\n```\n## kod içindeki sahte başlık\n1. kod içindeki sahte adım\n```',
    );
    expect(document.sections[0]!.markdown).toBe('Formların doğrulama davranışını sınamak.');
  });

  it('keeps sub-headings in the section body and numbers duplicate ids', () => {
    const { document } = parseSkill(
      fm(
        'name: a\ndescription: d',
        '# Top\n\n## Notlar\n### Alt\nmetin\n\n## Notlar\n\n## Notlar\nson\n##NotAHeading\n',
      ),
    );
    expect(document.sections.map((s) => s.id)).toEqual(['notlar', 'notlar-2', 'notlar-3']);
    expect(document.sections[0]!.markdown).toBe('### Alt\nmetin');
    expect(document.sections[1]!.markdown).toBe('');
    expect(document.sections[2]!.markdown).toBe('son\n##NotAHeading');
  });
});

describe('parseSkill: workflow', () => {
  it('reads title, required flag and detail of each top-level item of the first ordered list', () => {
    const { document } = parseSkill(RICH_SKILL);
    expect(document.workflow).toEqual([
      {
        index: 0,
        title: 'Alan envanteri',
        detail: 'Formdaki her alanı listele.\n- alt ayrıntı bir\n- alt ayrıntı iki',
        required: true,
      },
      { index: 1, title: 'Negatif senaryolar', detail: 'Hatalı girdileri dene.', required: false },
      { index: 2, title: 'Son adım', detail: 'raporu yaz.', required: false },
    ]);
  });

  it('understands the step head variants', () => {
    expect(parseStepHead('**Başlık** (zorunlu) — ayrıntı')).toEqual({
      title: 'Başlık',
      required: true,
      requiredWord: 'zorunlu',
      detail: 'ayrıntı',
    });
    expect(parseStepHead('**Title** (Required): detail here')).toMatchObject({
      title: 'Title',
      required: true,
      requiredWord: 'Required',
      detail: 'detail here',
    });
    expect(parseStepHead('**Sadece başlık**')).toMatchObject({
      title: 'Sadece başlık',
      detail: '',
      required: false,
    });
    expect(parseStepHead('**Başlık:** ayrıntı')).toMatchObject({
      title: 'Başlık',
      detail: 'ayrıntı',
    });
    expect(parseStepHead('Düz başlık — ayrıntı metni')).toMatchObject({
      title: 'Düz başlık',
      detail: 'ayrıntı metni',
    });
    expect(parseStepHead('Başlık: ayrıntı')).toMatchObject({ title: 'Başlık', detail: 'ayrıntı' });
    expect(parseStepHead('İlk tümce. İkinci tümce burada.')).toMatchObject({
      title: 'İlk tümce',
      detail: 'İkinci tümce burada.',
    });
    expect(parseStepHead('Tek parça metin (required)')).toMatchObject({
      title: 'Tek parça metin',
      detail: '',
      required: true,
    });
    expect(parseStepHead('Open http://example.com/x now')).toMatchObject({
      title: 'Open http://example.com/x now',
      detail: '',
    });
  });

  it('keeps nested lists, code and paragraphs in the detail and stops at the end of the list', () => {
    const body = `## Adımlar
Giriş.

1) **Bir** — ilk satır
   devam satırı

   \`\`\`sh
   2. kod içinde
   \`\`\`
   1. iç içe numara
2) **İki**

Paragraf listeyi bitirir.

3) **Sayılmaz**

## Diğer
1. **Başka bölüm**
`;
    const { document } = parseSkill(fm('name: a\ndescription: d', body));
    expect(document.workflow).toEqual([
      {
        index: 0,
        title: 'Bir',
        detail: 'ilk satır\ndevam satırı\n\n```sh\n2. kod içinde\n```\n1. iç içe numara',
        required: false,
      },
      { index: 1, title: 'İki', detail: '', required: false },
    ]);
  });

  it('uses only the first workflow section', () => {
    const { document } = parseSkill(
      fm('name: a\ndescription: d', '## Workflow\n1. **A**\n\n## Steps\n1. **B**\n2. **C**\n'),
    );
    expect(document.workflow.map((s) => s.title)).toEqual(['A']);
  });
});

describe('parseSkill: links', () => {
  it('collects relative links, checks existence and flags escapes', () => {
    const body = `## Referanslar
- [var](references/a.md) ve [yok](references/missing.md#bolum)
- ![resim](assets/x.png "başlık") [aynı](./references/a.md)
- [dış](https://example.com/x.md) [posta](mailto:a@b.c) [çapa](#amac) [//](//host/x)
- [kaçış](../other/SKILL.md) [mutlak](/etc/passwd) [iç kaçış](references/../../x.md)
- [normal](references/sub/../b.md) [boşluk](<references/my file.md>) [kodlu](references/%C3%A7.md)
- \`[kod](references/code.md)\`

\`\`\`
[çitte](references/fenced.md)
\`\`\`
`;
    const existing = new Set([
      'references/a.md',
      'assets/x.png',
      'references/b.md',
      'references/ç.md',
    ]);
    const parsed = parseSkill(fm('name: a\ndescription: d', body), {
      fileExists: (rel) => existing.has(rel),
    });
    expect(parsed.document.links).toEqual([
      { path: 'references/a.md', exists: true },
      { path: 'references/missing.md', exists: false },
      { path: 'assets/x.png', exists: true },
      { path: '../other/SKILL.md', exists: false },
      { path: '/etc/passwd', exists: false },
      { path: 'references/../../x.md', exists: false },
      { path: 'references/b.md', exists: true },
      { path: 'references/my file.md', exists: false },
      { path: 'references/ç.md', exists: true },
    ]);
    const issues = validateSkill(parsed);
    expect(
      issues.filter((i) => i.code === 'link.outside').map((i) => [i.severity, i.line]),
    ).toEqual([
      ['error', 10],
      ['error', 10],
      ['error', 10],
    ]);
    expect(issues.filter((i) => i.code === 'link.missing').map((i) => i.severity)).toEqual([
      'warning',
      'warning',
    ]);
  });
});

describe('validateSkill: every documented code', () => {
  it('a well-formed skill has no issues', () => {
    expect(issuesOf(skillMd('good'), { dirName: 'good', knownAgents: [] })).toEqual([]);
  });

  it('frontmatter.missing / frontmatter.invalid_yaml', () => {
    expect(codes('# Just markdown\n\nbody')).toContain('error:frontmatter.missing');
    expect(codes('')).toEqual(
      expect.arrayContaining(['error:frontmatter.missing', 'error:body.empty']),
    );
    expect(codes('---\nname: [oops\n---\nbody')).toContain('error:frontmatter.invalid_yaml');
    expect(codes('---\nname: a\nbody without closing')).toContain('error:frontmatter.invalid_yaml');
    expect(codes('---\n- list\n---\nbody')).toContain('error:frontmatter.invalid_yaml');
    expect(codes('---\nname: a\nname: b\n---\nbody')).toContain('error:frontmatter.invalid_yaml');
    const [issue] = issuesOf('---\nname: ok\ndescription: [oops\n---\nbody');
    expect(issue).toMatchObject({ code: 'frontmatter.invalid_yaml', severity: 'error' });
    expect(issue!.line).toBeGreaterThan(1);
  });

  it('name.missing / name.invalid / name.mismatch / name.reserved', () => {
    expect(codes(fm('description: d'))).toContain('error:name.missing');
    expect(codes(fm('name: ""\ndescription: d'))).toContain('error:name.missing');
    for (const bad of [
      'Form Validation',
      'UPPER',
      'a_b',
      '-a',
      'a--b',
      'x'.repeat(65),
      '42',
      '../x',
    ])
      expect(codes(fm(`name: ${bad}\ndescription: d`)), bad).toContain('error:name.invalid');
    expect(codes(fm('name: [a]\ndescription: d'))).toContain('error:name.invalid');
    expect(codes(fm('name: one\ndescription: d'), { dirName: 'two' })).toContain(
      'error:name.mismatch',
    );
    expect(codes(fm('name: one\ndescription: d'), { dirName: 'one' })).not.toContain(
      'error:name.mismatch',
    );
    expect(codes(fm('name: anthropic-skills\ndescription: d'))).toContain('error:name.reserved');
    expect(codes(fm('name: synced\ndescription: d'))).toContain('error:name.reserved');
    expect(
      issuesOf(fm('description: d\nname: BAD')).find((i) => i.code === 'name.invalid')?.line,
    ).toBe(3);
  });

  it('description.missing / description.too_long', () => {
    expect(codes(fm('name: a'))).toContain('error:description.missing');
    expect(codes(fm('name: a\ndescription: "  "'))).toContain('error:description.missing');
    expect(codes(fm('name: a\ndescription: 12'))).toContain('error:description.missing');
    expect(codes(fm(`name: a\ndescription: ${'d'.repeat(1024)}`))).not.toContain(
      'error:description.too_long',
    );
    expect(codes(fm(`name: a\ndescription: ${'d'.repeat(1025)}`))).toContain(
      'error:description.too_long',
    );
  });

  it('version.invalid / metadata.not_map / metadata.non_string', () => {
    for (const bad of ['"1.0"', 'v1.0.0', '1.0.0-beta', 'latest'])
      expect(
        codes(fm(`name: a\ndescription: d\nmetadata:\n  studio-version: ${bad}`)),
        bad,
      ).toContain('error:version.invalid');
    expect(codes(fm('name: a\ndescription: d\nmetadata: just text'))).toContain(
      'error:metadata.not_map',
    );
    expect(codes(fm('name: a\ndescription: d\nmetadata: [a, b]'))).toContain(
      'error:metadata.not_map',
    );
    expect(codes(fm('name: a\ndescription: d\nmetadata:\n  studio-version: 1.0'))).toContain(
      'error:metadata.non_string',
    );
    expect(codes(fm('name: a\ndescription: d\nmetadata:\n  studio-tags: [a, b]'))).toContain(
      'error:metadata.non_string',
    );
    expect(codes(fm('name: a\ndescription: d\nmetadata:\n  count: 3'))).toContain(
      'error:metadata.non_string',
    );
    expect(codes(fm('name: a\ndescription: d\nmetadata:'))).toEqual([]);
  });

  it('body.empty', () => {
    expect(codes('---\nname: a\ndescription: d\n---\n')).toContain('error:body.empty');
    expect(codes('---\nname: a\ndescription: d\n---\n\n  \n\n')).toContain('error:body.empty');
    expect(codes('---\nname: a\ndescription: d\n---')).toContain('error:body.empty');
  });

  it('tools.unknown (error) and agents / task types / capabilities (warnings)', () => {
    expect(codes(fm('name: a\ndescription: d\nallowed-tools: skill.read Bash'))).toEqual([
      'error:tools.unknown',
    ]);
    expect(codes(fm('name: a\ndescription: d\nallowed-tools: [skill.read, Read]'))).toEqual([
      'error:tools.unknown',
    ]);
    expect(codes(fm('name: a\ndescription: d\nallowed-tools: {a: 1}'))).toEqual([
      'error:tools.unknown',
    ]);
    expect(codes(fm('name: a\ndescription: d\nallowed-tools: skill.read browser.open'))).toEqual(
      [],
    );

    const meta = fm(
      'name: a\ndescription: d\nmetadata:\n  studio-supported-agents: "known-agent, ghost-agent, Bad Name"\n  studio-task-types: "ui_test, made_up"\n  studio-required-capabilities: "ui_testing, telepathy"',
    );
    expect(codes(meta, { knownAgents: ['known-agent'] }).sort()).toEqual([
      'warning:agents.unknown',
      'warning:agents.unknown',
      'warning:capabilities.unknown',
      'warning:task_types.unknown',
    ]);
    // Without an agent catalogue only malformed ids are reported.
    expect(codes(meta).filter((c) => c === 'warning:agents.unknown')).toHaveLength(1);
    expect(hasErrors(issuesOf(meta))).toBe(false);
  });

  it('workflow.missing / workflow.empty / size.large / frontmatter.unknown_key', () => {
    expect(codes(fm('name: a\ndescription: d', '# T\n\n## Amaç\nx\n'))).toEqual([
      'warning:workflow.missing',
    ]);
    expect(codes(fm('name: a\ndescription: d', '## İş akışı\n- madde\n'))).toEqual([
      'warning:workflow.empty',
    ]);
    const long = fm('name: a\ndescription: d', `## İş akışı\n1. **A**\n${'satır\n'.repeat(500)}`);
    expect(codes(long)).toEqual(['warning:size.large']);
    const issues = issuesOf(fm('name: a\ndescription: d\nmodel: opus\nuser-invocable: false'));
    expect(issues.map((i) => [i.severity, i.code, i.line])).toEqual([
      ['warning', 'frontmatter.unknown_key', 4],
      ['warning', 'frontmatter.unknown_key', 5],
    ]);
  });

  it('reports the rich fixture exactly', () => {
    expect(codes(RICH_SKILL, { dirName: 'form-validation' })).toEqual([
      'warning:frontmatter.unknown_key',
      'warning:link.missing',
    ]);
  });
});

describe('parseSkill: very long lines', () => {
  const N = 200_000;
  const hostile: Record<string, string> = {
    heading: `## ${' \t'.repeat(N / 2)}x`,
    'heading with hashes': `## a${' #'.repeat(N / 2)}x`,
    brackets: '['.repeat(N),
    'link targets': '[a]('.repeat(N / 4),
    'step head': `1. **a** ${' '.repeat(N)}(`,
    'step colon': `1. **${' '.repeat(N)}x**`,
  };

  it.each(Object.keys(hostile))('a 200 000 character line is not scanned: %s', (key) => {
    const markdown = skillMd('long-line', {
      body: `## İş akışı\n\n${hostile[key]!}\n\n## Kurallar\n\n- kural [ref](references/a.md)`,
    });
    const started = performance.now();
    const parsed = parseSkill(markdown);
    const issues = validateSkill(parsed);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(500);
    // The rest of the file is still read as usual, and the text is kept byte for byte.
    expect(parsed.lines.join('')).toBe(markdown);
    expect(parsed.document.sections.map((section) => section.heading)).toEqual([
      'Amaç',
      'İş akışı',
      'Kurallar',
      'İş akışı',
    ]);
    expect(parsed.document.links).toEqual([{ path: 'references/a.md', exists: false }]);
    expect(SkillDocument.safeParse(parsed.document).success).toBe(true);
    const long = issues.filter((issue) => issue.code === 'line.too_long');
    expect(long).toHaveLength(1);
    expect(long[0]).toMatchObject({ severity: 'warning' });
  });

  it('a line at the limit is scanned as before and not reported', () => {
    const heading = `## ${'a'.repeat(1990)}`;
    const parsed = parseSkill(skillMd('edge', { body: `${heading}\n\nmetin` }));
    expect(parsed.sections.map((section) => section.heading.length)).toContain(200);
    expect(parsed.sections).toHaveLength(3);
    expect(parsed.issues.some((issue) => issue.code === 'line.too_long')).toBe(false);
  });
});
