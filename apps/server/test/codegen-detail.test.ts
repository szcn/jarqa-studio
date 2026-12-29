/**
 * Detailed mode of the code-derived documents (source option `codeDetail`, 2026-12-27): split
 * until it fits, part + summary, exhaustive prompt, pages of at most 12 000 characters, the
 * `codeInclude` option and the larger read limits. SYNTHETIC code only; the model is a stub.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KnowledgeSourceOptions } from '@studio/contracts';
import { AGENT_DOCUMENT_MAX } from '../src/knowledge/gateway.ts';
import {
  CodegenCache,
  CODE_DOC_KINDS,
  CODEGEN_SYSTEM,
  postProcess,
} from '../src/knowledge/codegen.ts';
import type { CodeModel, ServiceTexts, SourceText } from '../src/knowledge/codegen.ts';
import {
  citationsOf,
  compactFiles,
  DETAIL_DOC_CHARS,
  DETAIL_SYSTEM,
  detailDocumentName,
  detailPartKey,
  detailPrompt,
  detailSourceHash,
  detailTitle,
  mergeBatches,
  paginate,
  partCoverage,
  planDetail,
  qualifyCitations,
  renderDetailPages,
  settleCitations,
  summaryCoverage,
  summaryPrompt,
  uniqueFileName,
  withOwners,
} from '../src/knowledge/codegen-detail.ts';
import { GitAdapter, SERVICE_BYTES_MAX, SERVICE_FILES_MAX } from '../src/knowledge/git.ts';
import type { AdapterSource, SourceEntry } from '../src/knowledge/adapter.ts';
import { git, makeRepo } from './git-fixture.ts';
import { tempDir } from './helpers.ts';

const texts = (code: SourceText[], tests: SourceText[] = []): ServiceTexts => ({
  manifests: [],
  code,
  tests,
  readme: null,
  paths: [...code, ...tests].map((f) => f.path),
});
/** A C# class with `count` rules, each four lines apart. */
const rules = (file: string, count: number): SourceText => ({
  path: file,
  text: [
    'namespace Synthetic {',
    `public class ${path.basename(file, '.cs')} {`,
    ...Array.from({ length: count }, (_, i) =>
      [
        `  // rule ${i}`,
        `  if (value${i} >= limit${i}) throw new SyntheticException("E${i}");`,
        '',
        '',
        '',
        '',
        '',
        '',
      ].join('\n'),
    ),
    '}',
    '}',
  ].join('\n'),
});
const KAPSAM_ALL = /eşleşen (\d+) kaynak dosyanın hepsinden/;

describe('detailed mode: split until it fits', () => {
  it('puts every matching line of every file in exactly one part, each within the budget', () => {
    const files = [
      ...Array.from({ length: 30 }, (_, i) => rules(`src/a/F${String(i).padStart(2, '0')}.cs`, 6)),
      ...Array.from({ length: 10 }, (_, i) => rules(`src/b/G${i}.cs`, 3)),
    ];
    const budget = 4000;
    const plan = planDetail('business-rules', texts(files), budget);
    expect(plan.matchedFiles).toBe(40);
    expect(plan.parts.length).toBeGreaterThan(3);
    for (const part of plan.parts) expect(part.text.length).toBeLessThanOrEqual(budget);
    // Every file is in a part: the gate "all matching files were seen" holds by construction.
    expect(new Set(plan.parts.flatMap((p) => p.files)).size).toBe(40);
    // Every matching line is inside a block of exactly one part.
    for (const file of files) {
      const lines = file.text.split('\n');
      const refs = plan.parts.flatMap((p) => p.refs.filter((r) => r.path === file.path));
      lines.forEach((line, i) => {
        if (!/if\s*\(/.test(line)) return;
        expect(refs.filter((r) => i + 1 >= r.start && i + 1 <= r.end)).toHaveLength(1);
      });
    }
    // Small files are not sliced, and the plan is deterministic.
    expect(plan.parts.flatMap((p) => p.sliced)).toEqual([]);
    expect(planDetail('business-rules', texts(files), budget)).toEqual(plan);
  });

  it('slices a file larger than a part over several parts and loses no line', () => {
    const big = rules('src/Big.cs', 300);
    const plan = planDetail('business-rules', texts([rules('src/A.cs', 2), big]), 3000);
    const mine = plan.parts.filter((p) => p.files.includes('src/Big.cs'));
    expect(mine.length).toBeGreaterThan(5);
    for (const part of mine) expect(part.sliced).toEqual(['src/Big.cs']);
    for (const part of plan.parts) expect(part.text.length).toBeLessThanOrEqual(3000);
    const refs = mine.flatMap((p) => p.refs.filter((r) => r.path === 'src/Big.cs'));
    big.text.split('\n').forEach((line, i) => {
      if (!/if\s*\(/.test(line)) return;
      expect(refs.filter((r) => i + 1 >= r.start && i + 1 <= r.end)).toHaveLength(1);
    });
    // Slices follow each other without overlapping.
    for (const [i, ref] of refs.entries())
      if (i > 0) expect(ref.start).toBeGreaterThan(refs[i - 1]!.end);
    // One contiguous window larger than the budget is cut between lines, not dropped.
    const wall = {
      path: 'src/Wall.cs',
      text: Array.from({ length: 400 }, (_, i) => `if (x${i} > 1) throw new E();`).join('\n'),
    };
    const cut = planDetail('error-handling', texts([wall]), 2000);
    expect(cut.parts.length).toBeGreaterThan(4);
    expect(cut.parts.flatMap((p) => p.refs).reduce((n, r) => n + (r.end - r.start + 1), 0)).toBe(
      400,
    );
  });

  it('does not take a plain declaration for a rule, and knows C# validations, views and tests', () => {
    const dto = {
      path: 'src/TicketRequest.cs',
      text: [
        'using System;',
        'namespace Synthetic.Dtos',
        '{',
        '  public class TicketRequest',
        '  {',
        '    public int Status { get; set; }',
        '    public int PhotoCount { get; set; }',
        '    public bool IsValid { get; set; }',
        '  }',
        '}',
      ].join('\n'),
    };
    expect(planDetail('business-rules', texts([dto]), 5000).parts).toEqual([]);
    expect(planDetail('validations', texts([dto]), 5000).parts).toEqual([]);
    // … but the overview lists every public member.
    const overview = planDetail('overview', texts([dto]), 5000);
    expect(overview.parts[0]!.text).toContain('public int PhotoCount { get; set; }');
    const attributed = {
      ...dto,
      text: dto.text.replace(
        '    public int Status',
        '    [Required]\n    [Range(1, 5)]\n    public int Status',
      ),
    };
    expect(planDetail('validations', texts([attributed]), 5000).parts[0]!.text).toContain(
      '[Range(1, 5)]',
    );
    const view = {
      path: 'Views/Ticket/Edit.cshtml',
      text: '@model TicketModel\n<form>\n<input name="Title" maxlength="60" required />\n</form>\n@using (Html.BeginForm("Save", "Ticket")) { }',
    };
    expect(planDetail('validations', texts([view]), 5000).matchedFiles).toBe(1);
    expect(planDetail('api-contracts', texts([view]), 5000).parts[0]!.text).toContain('BeginForm');
    const test = {
      path: 'tests/TicketTests.cs',
      text: 'public class TicketTests {\n  [Test]\n  public void Rejects_empty_title() {\n    Assert.Throws<E>(() => Save());\n  }\n}',
    };
    const scenarios = planDetail('test-scenarios', texts([], [test]), 5000);
    expect(scenarios.matchedFiles).toBe(1);
    expect(scenarios.parts[0]!.text).toContain('Rejects_empty_title');
  });

  it('shows the member a window lies in, and leaves `using` lines out of the dependencies', () => {
    const service = {
      path: 'src/TicketService.cs',
      text: [
        'using System.Linq;',
        'namespace Synthetic {',
        'public class TicketService {',
        '  private readonly ITicketRepository _ticketRepository;',
        '  [HttpPost]',
        '  [Route("publish")]',
        '  public Result Publish(int id) {',
        ...Array.from({ length: 30 }, (_, i) => `    var step${i} = Prepare(${i});`),
        '    if (ticket.PhotoCount >= 20) throw new SyntheticException("E1");',
        '    return Result.Ok();',
        '  }',
        '}',
        '}',
      ].join('\n'),
    };
    const lines = service.text.split('\n');
    // The rule is 31 lines below its method: the signature and its attributes come with it.
    expect(withOwners(lines, [[33, 40]])).toEqual([
      [5, 7],
      [33, 40],
    ]);
    // A window right under its owner is merged with it; windows stay sorted.
    expect(withOwners(lines, [[8, 9]])).toEqual([[5, 9]]);
    const rulesPlan = planDetail('business-rules', texts([service]), 5000);
    expect(rulesPlan.parts[0]!.text).toContain('7|   public Result Publish(int id) {');
    expect(rulesPlan.parts[0]!.text).toContain('5|   [HttpPost]');
    const deps = planDetail('dependencies', texts([service]), 5000).parts[0]!.text;
    expect(deps).toContain('private readonly ITicketRepository _ticketRepository;');
    expect(deps).not.toContain('--- src/TicketService.cs:1-');
    const mapping = {
      path: 'src/TicketMap.cs',
      text: 'using System;\npublic class TicketMap {\n  public TicketMap() {\n    ToTable("Ticket");\n    Property(x => x.Title).HasColumnName("Title");\n  }\n}',
    };
    expect(planDetail('dependencies', texts([mapping]), 5000).parts[0]!.text).toContain(
      'ToTable("Ticket")',
    );
  });

  it('accepts a citation that runs over two windows of a file only in the detailed mode', () => {
    const refs = [
      { path: 'src/A.cs', start: 10, end: 20 },
      { path: 'src/A.cs', start: 40, end: 50 },
    ];
    const raw = '## K\n\n1. x (A.cs:15-45)\n2. y (A.cs:15-60)\n3. z (A.cs:12)';
    expect(postProcess(raw, refs)).toMatchObject({ checked: 3, invalid: 2 });
    const loose = postProcess(raw, refs, { spanning: true });
    expect(loose).toMatchObject({ checked: 3, invalid: 1 });
    expect(loose.body).toContain('(A.cs:15-45)');
    expect(loose.body).toContain('(A.cs:15-60 (doğrulanamadı))');
  });

  it('keys a part by the lines it shows: another file changing does not rewrite it', () => {
    const files = [rules('src/A.cs', 4), rules('src/B.cs', 4)];
    const plan = planDetail('business-rules', texts(files), 700);
    expect(plan.parts.length).toBeGreaterThan(1);
    const service = { name: 'svc', dir: '' };
    const key = (objects: Record<string, string>) =>
      detailPartKey({
        model: 'claude:sonnet',
        kind: 'business-rules',
        service,
        budget: 700,
        part: plan.parts[0]!,
        objects: new Map(Object.entries(objects)),
      });
    const first = key({ 'src/A.cs': 'a1', 'src/B.cs': 'b1' });
    expect(plan.parts[0]!.files).toEqual(['src/A.cs']);
    expect(key({ 'src/A.cs': 'a1', 'src/B.cs': 'b2' })).toBe(first);
    expect(key({ 'src/A.cs': 'a2', 'src/B.cs': 'b1' })).not.toBe(first);
  });
});

describe('detailed mode: prompts and coverage', () => {
  it('asks for every item, not for a concise document', () => {
    expect(CODEGEN_SYSTEM).toContain('Be concise');
    expect(DETAIL_SYSTEM).not.toContain('Be concise');
    expect(DETAIL_SYSTEM).toContain('EXHAUSTIVE');
    expect(DETAIL_SYSTEM).toContain('List EVERY item');
    const plan = planDetail('validations', texts([rules('src/A.cs', 2)]), 5000);
    const loose = planDetail('business-rules', texts([rules('src/A.cs', 2)]), 5000);
    expect(plan.parts).toEqual([]);
    for (const kind of CODE_DOC_KINDS) {
      const prompt = detailPrompt({
        kind,
        service: 's',
        repository: 'r',
        part: loose.parts[0]!,
        parts: 3,
      });
      expect(prompt).toContain('EVERY');
      expect(prompt).toContain('parça 1/3');
      expect(prompt).toContain('- src/A.cs');
      expect(prompt).toContain('--- src/A.cs:');
    }
    const summary = summaryPrompt({
      kind: 'business-rules',
      service: 's',
      repository: 'r',
      items: [{ heading: 'parça 01/02 — A.cs', body: '## Kurallar\n\n1. x (A.cs:3)' }],
      final: true,
    });
    expect(summary).toContain('## Parça dizini');
    expect(summary).toContain('===== parça 01/02 — A.cs =====');
  });

  it('says "all matching files" only when nothing of the area was left unread', () => {
    const plan = planDetail(
      'business-rules',
      texts([rules('src/A.cs', 2), rules('src/B.cs', 2)]),
      320,
    );
    const part = plan.parts[0]!;
    const ok = partCoverage({ part, parts: plan.parts.length, matchedFiles: 2, unread: 0 });
    expect(plan.parts.length).toBeGreaterThan(1);
    expect(KAPSAM_ALL.exec(ok)?.[1]).toBe(String(part.files.length));
    expect(ok).toContain(`parça 1/${plan.parts.length}`);
    const bad = partCoverage({ part, parts: plan.parts.length, matchedFiles: 2, unread: 3 });
    expect(bad).not.toMatch(KAPSAM_ALL);
    expect(bad).toContain('okunamayan 3 dosya');
    expect(summaryCoverage({ parts: 4, matchedFiles: 9, unread: 0 })).toMatch(KAPSAM_ALL);
    expect(summaryCoverage({ parts: 4, matchedFiles: 9, unread: 1 })).not.toMatch(KAPSAM_ALL);
  });

  it('batches the parts of a summary without losing or reordering one', () => {
    const items = Array.from({ length: 7 }, (_, i) => ({ body: 'x'.repeat(40), n: i }));
    const batches = mergeBatches(items, 100);
    expect(batches.map((b) => b.length)).toEqual([2, 2, 2, 1]);
    expect(batches.flat().map((b) => b.n)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(mergeBatches([{ body: 'x'.repeat(500) }], 100)).toHaveLength(1);
  });
});

describe('detailed mode: pages of at most 12 000 characters', () => {
  const entry = (i: number) => `${i}. \`Field${i}\` — kural ${'açıklama '.repeat(8)}(A.cs:${i})`;
  const body = [
    '## Kurallar',
    '',
    '### A.cs',
    '',
    ...Array.from({ length: 60 }, (_, i) => entry(i + 1)),
    '',
    '### B.cs',
    '',
    '| Girdi | Kural | Kaynak |',
    '|---|---|---|',
    ...Array.from({ length: 60 }, (_, i) => `| g${i} | ${'k'.repeat(60)} | B.cs:${i + 1} |`),
    '',
    '## Belirsiz noktalar',
    '',
    '- yok',
  ].join('\n');

  it('splits between entries, repeats headings and table headers, and keeps every entry once', () => {
    const pages = paginate(body, 1500);
    expect(pages.length).toBeGreaterThan(5);
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(1500);
    const all = pages.join('\n');
    for (let i = 1; i <= 60; i += 1) {
      expect(all.split(entry(i)).length - 1).toBe(1);
      expect(all.split(`| g${i - 1} |`).length - 1).toBe(1);
    }
    // A continuation page says where it is.
    expect(pages[1]!.startsWith('## Kurallar (devam)\n\n### A.cs (devam)\n')).toBe(true);
    const table = pages.filter((p) => p.includes('| g'));
    expect(table.length).toBeGreaterThan(1);
    for (const page of table)
      expect(page).toContain('| Girdi | Kural | Kaynak |\n|---|---|---|\n| g');
    // No page ends with a heading, and entries keep their order.
    for (const page of pages) expect(page.trimEnd().split('\n').pop()).not.toMatch(/^#/);
    const order = [...all.matchAll(/^(\d+)\. `Field/gm)].map((m) => Number(m[1]));
    expect(order).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(all).toContain('## Belirsiz noktalar\n\n- yok');
    expect(paginate('## Kısa\n\n- a', 1500)).toEqual(['## Kısa\n\n- a']);
  });

  it('cuts an entry longer than a page instead of dropping it, and keeps nested lines together', () => {
    const long = `- ${'uzun '.repeat(900)}`;
    const pages = paginate(`## Bölüm\n\n${long}\n- kısa\n  - iç madde\n`, 1000);
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(1000);
    expect(pages.join('').replace(/## Bölüm \(devam\)|## Bölüm|\s/g, '').length).toBe(
      `${long}- kısa  - iç madde`.replace(/\s/g, '').length,
    );
    expect(pages[pages.length - 1]).toContain('- kısa\n  - iç madde');
  });

  it('renders no document longer than the agent limit, whatever the answer and the file list', () => {
    expect(DETAIL_DOC_CHARS).toBeLessThan(AGENT_DOCUMENT_MAX);
    const files = Array.from(
      { length: 180 },
      (_, i) => `v2/Synthetic.Core/Dtos/Requests/Tickets/TicketRequest${i}.cs`,
    );
    const pages = renderDetailPages({
      title: detailTitle({
        service: 'ilan-dto',
        kind: 'validations',
        unit: 3,
        parts: 12,
        label: 'TicketRequest0 … TicketRequest179',
      }),
      note: '> not',
      repository: 'ilan-dto',
      commit: 'c'.repeat(40),
      files,
      domain: 'ilan-dto',
      generatedAt: '2026-12-27T10:00:00.000Z',
      generator: 'Claude sonnet (abonelik, Claude Code)',
      body: `${body}\n${body}\n${body}`,
      coverage: '## Kapsam\n\nKonuyla eşleşen 180 kaynak dosyanın hepsinden alıntı görüldü.',
      nameOf: (page) => path.posix.basename(detailDocumentName('validations', 3, 12, page)),
    });
    expect(pages.length).toBeGreaterThan(2);
    for (const [i, page] of pages.entries()) {
      expect(page.markdown.length).toBeLessThanOrEqual(DETAIL_DOC_CHARS);
      expect(page.title).toBe(
        `ilan-dto · Doğrulamalar · parça 03/12 · TicketRequest0 … TicketRequest179 (sayfa ${i + 1}/${pages.length})`,
      );
      expect(page.markdown).toContain(
        '- Source files (180): v2/Synthetic.Core/Dtos/Requests/Tickets/{TicketRequest0.cs',
      );
      expect(page.markdown).toMatch(KAPSAM_ALL);
      expect(page.markdown).toContain(`bu sayfa ${i + 1}/${pages.length}. Sayfalar: 03.md`);
    }
    expect(pages[0]!.markdown).toContain('… (+');
  });

  it('names documents and lists files compactly', () => {
    expect(detailDocumentName('business-rules', 0, 12, 1)).toBe('business-rules.md');
    expect(detailDocumentName('business-rules', 0, 1, 2)).toBe('business-rules.p2.md');
    expect(detailDocumentName('business-rules', 3, 12, 1)).toBe('business-rules/03.md');
    expect(detailDocumentName('business-rules', 3, 120, 4)).toBe('business-rules/003.p4.md');
    expect(detailTitle({ service: 's', kind: 'overview', unit: 0, parts: 4, label: '' })).toBe(
      's · Genel bakış · özet (4 parça)',
    );
    expect(detailTitle({ service: 's', kind: 'overview', unit: 0, parts: 1, label: 'A' })).toBe(
      's · Genel bakış',
    );
    expect(compactFiles(['a/b/X.cs', 'a/b/Y.cs', 'a/c/Z.cs', 'W.cs'])).toBe(
      'a/b/{X.cs, Y.cs}; a/c/Z.cs; W.cs',
    );
    expect(compactFiles([])).toBe('—');
  });
});

describe('detailed mode: citations of files that share a name', () => {
  const AREA = [
    'Views/Listing/Index.cshtml',
    'Views/TicketDetail/Index.cshtml',
    'Areas/Garage/Views/TicketDetail/Index.cshtml',
    'Services/TicketService.cs',
  ];

  it('names a file by the shortest end of its path that is unique in the area', () => {
    expect(uniqueFileName('Services/TicketService.cs', AREA)).toBe('TicketService.cs');
    expect(uniqueFileName('Views/Listing/Index.cshtml', AREA)).toBe('Listing/Index.cshtml');
    expect(uniqueFileName('Views/TicketDetail/Index.cshtml', AREA)).toBe(
      'Views/TicketDetail/Index.cshtml',
    );
    expect(uniqueFileName('Areas/Garage/Views/TicketDetail/Index.cshtml', AREA)).toBe(
      'Garage/Views/TicketDetail/Index.cshtml',
    );
  });

  it("gives a part's bare citation its folders when the area has several files of that name", () => {
    const own = ['Views/Listing/Index.cshtml', 'Services/TicketService.cs'];
    expect(
      qualifyCitations(
        '1. Kural (Index.cshtml:39-51) ve (TicketService.cs:12), `Index.cshtml:86`.',
        own,
        AREA,
      ),
    ).toBe(
      '1. Kural (Listing/Index.cshtml:39-51) ve (TicketService.cs:12), `Listing/Index.cshtml:86`.',
    );
    // Not resolved among the part's own files (two of that name, or none): left as it is.
    const both = ['Views/Listing/Index.cshtml', 'Views/TicketDetail/Index.cshtml'];
    expect(qualifyCitations('(Index.cshtml:5)', both, AREA)).toBe('(Index.cshtml:5)');
    expect(qualifyCitations('(Other.cs:5)', own, AREA)).toBe('(Other.cs:5)');
    // Already told apart: unchanged.
    expect(qualifyCitations('(Listing/Index.cshtml:5)', own, AREA)).toBe(
      '(Listing/Index.cshtml:5)',
    );
  });

  it('settles a bare citation of the summary from what the parts cite', () => {
    const parts = [
      citationsOf('(Index.cshtml:39-51) (Index.cshtml:86)', ['Views/Listing/Index.cshtml']),
      citationsOf('(Index.cshtml:10) (Index.cshtml:200-240)', ['Views/TicketDetail/Index.cshtml']),
    ];
    // The same lines in one part only.
    expect(settleCitations('(Index.cshtml:86; parça 01)', parts, AREA)).toBe(
      '(Listing/Index.cshtml:86; parça 01)',
    );
    // A merged range: the lines lie inside what one file is cited for, and only one.
    expect(settleCitations('(Index.cshtml:210-230)', parts, AREA)).toBe(
      '(Views/TicketDetail/Index.cshtml:210-230)',
    );
    // Lines both files are cited around: not settled (the citation check marks it).
    expect(settleCitations('(Index.cshtml:40-45)', parts, AREA)).toBe('(Index.cshtml:40-45)');
    // Lines no part cites, and a name that is unique anyway: unchanged.
    expect(settleCitations('(Index.cshtml:900)', parts, AREA)).toBe('(Index.cshtml:900)');
    expect(settleCitations('(TicketService.cs:12)', parts, AREA)).toBe('(TicketService.cs:12)');
  });
});

describe('detailed mode: the hash a page is compared by', () => {
  it('is the key alone while the coverage is the one the unit was written with', () => {
    const key = 'a'.repeat(64);
    expect(detailSourceHash({ key, page: 1, written: null, coverage: 'K' })).toBe(`gen:${key}`);
    expect(detailSourceHash({ key, page: 1, written: 'K', coverage: 'K' })).toBe(`gen:${key}`);
    expect(detailSourceHash({ key, page: 3, written: 'K', coverage: 'K' })).toBe(`gen:${key}:p3`);
    const moved = detailSourceHash({ key, page: 1, written: 'K', coverage: 'K2' });
    expect(moved).toMatch(new RegExp(`^gen:${key}:c[0-9a-f]{12}$`));
    expect(detailSourceHash({ key, page: 2, written: 'K', coverage: 'K2' })).toBe(`${moved}:p2`);
    expect(detailSourceHash({ key, page: 1, written: 'K', coverage: 'K3' })).not.toBe(moved);
  });
});

/* ------------------------------------------------------------- adapter */

class CountingModel implements CodeModel {
  readonly model = 'stub-model';
  readonly label = 'stub-model (test)';
  readonly prompts: string[] = [];
  /** Entries each part answer carries (a long answer needs pages). */
  entries = 3;
  fail: string | null = null;
  /** The summary cites the LAST citation it was given, by the bare file name (folders dropped). */
  bareSummary = false;

  async generate(input: { system: string; prompt: string }): Promise<string> {
    if (this.fail !== null && input.prompt.includes(this.fail)) throw new Error('down');
    this.prompts.push(input.prompt);
    if (input.prompt.includes('===== ')) {
      const parts = [...input.prompt.matchAll(/^===== (parça \d+\/\d+) — /gm)].map((m) => m[1]);
      const all = [...input.prompt.matchAll(/\(([\w./]+\.cs:\d+)\)/g)].map((m) => m[1]!);
      const cite = this.bareSummary
        ? path.posix.basename(all[all.length - 1] ?? 'yok')
        : (all[0] ?? 'yok');
      return `## Parça dizini\n\n${parts.map((p) => `- ${p} — sentetik`).join('\n')}\n\n## Kurallar\n\n1. Özet kuralı (${cite}; parça 01)`;
    }
    const ref = /^--- ([^:]+):(\d+)-(\d+) ---$/m.exec(input.prompt);
    const file = ref ? path.posix.basename(ref[1]!) : 'yok';
    return `## Kurallar\n\n### ${file}\n\n${Array.from({ length: this.entries }, (_, i) => `${i + 1}. Sentetik kural ${'x'.repeat(80)} (${file}:${ref?.[2]})`).join('\n')}\n`;
  }
}

function source(dir: string, options: Record<string, unknown>): AdapterSource {
  return {
    id: 'src-d',
    kind: 'git',
    name: 'Sentetik ilan kodu',
    location: { type: 'directory', path: dir },
    collection: 'ilan',
    scope: 'git-ilan',
    area: 'domain_knowledge',
    contentPolicy: 'local_only',
    options: KnowledgeSourceOptions.parse({ codeDocs: 'always', jiraKeys: [], ...options }),
  };
}

function setup(files: Record<string, string>, partChars = 2500) {
  const root = tempDir('git-detail-');
  const repo = path.join(root, 'ilan');
  makeRepo(repo, files);
  const model = new CountingModel();
  const cache = new CodegenCache(null);
  const adapter = new GitAdapter({
    roots: [root],
    model,
    cache,
    allowGenerate: async () => true,
    detailPartChars: partChars,
    now: () => new Date('2026-12-27T10:00:00.000Z'),
  });
  return { repo, model, cache, adapter };
}

const signal = new AbortController().signal;
const name = (e: SourceEntry) =>
  e.documentId.replace('git/ilan/company-knowledge/services/ilan/', '');
const REPO: Record<string, string> = {
  ...Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [
      `src/Tickets/TicketRule${i}.cs`,
      rules(`src/Tickets/TicketRule${i}.cs`, 8).text,
    ]),
  ),
  'src/Members/MemberRule.cs': rules('src/Members/MemberRule.cs', 8).text,
  'src/Tickets/Views/TicketEdit.cshtml':
    '@model TicketModel\n@if (Model.Status >= 2) { <b>yayında</b> }\n',
};

describe('detailed mode: the git adapter', () => {
  it('writes a document per part, then the summary from them; every part saw all its files', async () => {
    const { repo, model, adapter } = setup(REPO);
    const src = source(repo, { codeDetail: true, codeInclude: ['src/**Ticket**'] });
    const en = await adapter.enumerate(src, signal);
    const rulesDocs = en.entries.filter((e) => name(e).startsWith('business-rules'));
    const parts = rulesDocs.filter((e) => /^business-rules\/\d+\.md$/.test(name(e)));
    expect(parts.length).toBeGreaterThan(2);
    // Parts first, the summary last: it is written from them.
    expect(name(rulesDocs[rulesDocs.length - 1]!)).toBe('business-rules.md');
    expect(rulesDocs.every((e) => e.derived === true)).toBe(true);
    // Nothing was generated to enumerate.
    expect(model.prompts).toHaveLength(0);

    const seen = new Set<string>();
    for (const entry of parts) {
      const doc = await adapter.fetch(src, entry, signal);
      if (!doc.ok) throw new Error('part not written');
      expect(doc.markdown).toMatch(KAPSAM_ALL);
      expect(doc.markdown.length).toBeLessThanOrEqual(DETAIL_DOC_CHARS);
      expect(doc.markdown).not.toContain('doğrulanamadı');
      expect(doc.meta.extra?.detail_unit).toMatch(/^part \d+\/\d+$/);
      for (const m of doc.markdown.matchAll(/TicketRule\d\.cs|TicketEdit\.cshtml|MemberRule\.cs/g))
        seen.add(m[0]);
    }
    // `codeInclude`: only the files of the area; the Razor view is code in this mode.
    expect([...seen].sort()).toEqual([
      'TicketEdit.cshtml',
      ...Array.from({ length: 6 }, (_, i) => `TicketRule${i}.cs`),
    ]);
    expect(model.prompts).toHaveLength(parts.length);
    expect(model.prompts.every((p) => !p.includes('MemberRule'))).toBe(true);

    const summary = await adapter.fetch(src, rulesDocs[rulesDocs.length - 1]!, signal);
    if (!summary.ok) throw new Error('summary not written');
    expect(model.prompts).toHaveLength(parts.length + 1);
    expect(summary.meta.title).toBe(`ilan · İş kuralları · özet (${parts.length} parça)`);
    expect(summary.markdown).toContain(`- parça 01/${parts.length} — sentetik`);
    expect(summary.markdown).toMatch(KAPSAM_ALL);
    expect(summary.markdown).not.toContain('doğrulanamadı');
    expect(summary.meta.extra?.detail_unit).toBe(`summary of ${parts.length} parts`);

    // Unchanged code: the same keys, nothing is written again.
    const again = await adapter.enumerate(src, signal);
    expect(again.entries.map((e) => [e.documentId, e.sourceHash])).toEqual(
      en.entries.map((e) => [e.documentId, e.sourceHash]),
    );
    await adapter.fetch(src, parts[0]!, signal);
    expect(model.prompts).toHaveLength(parts.length + 1);
  });

  it('writes the summary even when it is fetched first, and a kind nothing matches needs no model', async () => {
    const { repo, model, adapter } = setup(REPO);
    const src = source(repo, { codeDetail: true, codeInclude: ['src/**Ticket**'] });
    const en = await adapter.enumerate(src, signal);
    const parts = en.entries.filter((e) => /^business-rules\/\d+\.md$/.test(name(e)));
    const summary = en.entries.find((e) => name(e) === 'business-rules.md')!;
    expect((await adapter.fetch(src, summary, signal)).ok).toBe(true);
    expect(model.prompts).toHaveLength(parts.length + 1);
    const before = model.prompts.length;
    const tests = en.entries.find((e) => name(e) === 'test-scenarios.md')!;
    const empty = await adapter.fetch(src, tests, signal);
    expect(empty.ok && empty.markdown).toContain('Kodda görülmedi: bu serviste test dosyası yok.');
    expect(model.prompts).toHaveLength(before);
  });

  it('continues a long answer on further pages, listed once the unit is written', async () => {
    const { repo, model, adapter } = setup(
      { 'src/TicketRule.cs': rules('src/TicketRule.cs', 4).text },
      50_000,
    );
    model.entries = 400;
    const src = source(repo, { codeDetail: true });
    const first = await adapter.enumerate(src, signal);
    const one = first.entries.filter((e) => name(e).startsWith('business-rules'));
    expect(one.map(name)).toEqual(['business-rules.md']);
    const page1 = await adapter.fetch(src, one[0]!, signal);
    if (!page1.ok) throw new Error('not written');
    expect(page1.meta.title).toMatch(/^ilan · İş kuralları \(sayfa 1\/\d+\)$/);
    const second = await adapter.enumerate(src, signal);
    const pages = second.entries.filter((e) => name(e).startsWith('business-rules'));
    expect(pages.length).toBeGreaterThan(3);
    expect(pages.map(name).slice(0, 3)).toEqual([
      'business-rules.md',
      'business-rules.p2.md',
      'business-rules.p3.md',
    ]);
    // Page 1 keeps its hash (it is already in the bank); the others are new documents.
    expect(pages[0]!.sourceHash).toBe(one[0]!.sourceHash);
    let entries = 0;
    for (const entry of pages) {
      const doc = await adapter.fetch(src, entry, signal);
      if (!doc.ok) throw new Error('page missing');
      expect(doc.markdown.length).toBeLessThanOrEqual(DETAIL_DOC_CHARS);
      expect(doc.markdown).toMatch(KAPSAM_ALL);
      entries += doc.markdown.match(/^\d+\. Sentetik kural/gm)?.length ?? 0;
    }
    expect(entries).toBe(400);
    expect(model.prompts.filter((p) => p.includes('İş kuralları'))).toHaveLength(1);
    // A page the document does not have is not a document.
    const ghost = { ...pages[0]!, locator: pages[0]!.locator.replace('/0/1/', '/0/999/') };
    expect(await adapter.fetch(src, ghost, signal)).toEqual({ ok: false, skip: 'invalid' });
  });

  it('reads a code file larger than 96 000 bytes; the plain mode still does not', async () => {
    const big = rules('src/TicketBig.cs', 1400).text;
    expect(big.length).toBeGreaterThan(96_000);
    const { repo, model, adapter } = setup(
      { 'src/TicketBig.cs': big, 'src/TicketSmall.cs': rules('src/TicketSmall.cs', 2).text },
      50_000,
    );
    const detailed = source(repo, { codeDetail: true });
    const en = await adapter.enumerate(detailed, signal);
    const parts = en.entries.filter((e) => /^business-rules\/\d+\.md$/.test(name(e)));
    expect(parts.length).toBeGreaterThan(2);
    const doc = await adapter.fetch(detailed, parts[0]!, signal);
    expect(doc.ok && doc.markdown).toContain('TicketBig.cs');
    expect(doc.ok && doc.markdown).toMatch(KAPSAM_ALL);
    expect(doc.ok && doc.markdown).toContain('birden çok parçaya bölünen dosya: TicketBig.cs');
    // Plain mode: one document per kind, the old ids, the large file not read.
    const plain = await adapter.enumerate(source(repo, {}), signal);
    expect(plain.entries.map(name)).toEqual(CODE_DOC_KINDS.map((k) => `${k}.md`));
    const before = model.prompts.length;
    const old = await adapter.fetch(
      source(repo, {}),
      plain.entries.find((e) => name(e) === 'business-rules.md')!,
      signal,
    );
    expect(old.ok && old.markdown).toContain('TicketSmall.cs');
    expect(model.prompts.slice(before).join('\n')).not.toContain('TicketBig.cs');
  });

  it('reads a file saved in the Turkish Windows code page (not UTF-8); nothing is left unread', async () => {
    const { repo, model, adapter } = setup(
      { 'src/TicketRule.cs': rules('src/TicketRule.cs', 2).text },
      50_000,
    );
    // "İlan onaylandı" in windows-1254: İ = 0xDD, ı = 0xFD (invalid as UTF-8).
    const legacy = Buffer.concat([
      Buffer.from(
        'public class TicketLegacy {\n  void Check(int durum) {\n    if (durum > 3) throw new Exception("',
      ),
      Buffer.from([
        0xdd, 0x6c, 0x61, 0x6e, 0x20, 0x6f, 0x6e, 0x61, 0x79, 0x6c, 0x61, 0x6e, 0x64, 0xfd,
      ]),
      Buffer.from('");\n  }\n}\n'),
    ]);
    writeFileSync(path.join(repo, 'src/TicketLegacy.cs'), legacy);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'legacy');
    const src = source(repo, { codeDetail: true });
    const en = await adapter.enumerate(src, signal);
    const doc = await adapter.fetch(
      src,
      en.entries.find((e) => name(e) === 'business-rules.md')!,
      signal,
    );
    if (!doc.ok) throw new Error('not written');
    expect(doc.markdown).toMatch(KAPSAM_ALL);
    expect(doc.markdown).not.toContain('okunamayan');
    expect(model.prompts.join('\n')).toContain('throw new Exception("İlan onaylandı")');
    // The plain mode is unchanged: the file is not read there.
    const before = model.prompts.length;
    const plain = source(repo, {});
    const old = await adapter.enumerate(plain, signal);
    await adapter.fetch(
      plain,
      old.entries.find((e) => name(e) === 'business-rules.md')!,
      signal,
    );
    expect(model.prompts.slice(before).join('\n')).not.toContain('TicketLegacy');
  });

  it('the coverage follows the area: a file that becomes readable updates an unchanged unit without a model call', async () => {
    const { repo, model, adapter } = setup(
      { 'src/TicketRule.cs': rules('src/TicketRule.cs', 3).text },
      50_000,
    );
    // A file of the area that cannot be read (binary content).
    writeFileSync(path.join(repo, 'src/TicketBlob.cs'), Buffer.from([0x41, 0x00, 0x42, 0x00]));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'binary');
    const src = source(repo, { codeDetail: true });
    const pick = (list: SourceEntry[]) => list.find((e) => name(e) === 'business-rules.md')!;
    const first = pick((await adapter.enumerate(src, signal)).entries);
    const before = await adapter.fetch(src, first, signal);
    if (!before.ok) throw new Error('not written');
    expect(before.markdown).toContain('UYARI: alanda okunamayan 1 dosya var');
    expect(before.markdown).not.toMatch(KAPSAM_ALL);
    const written = model.prompts.length;
    // Nothing changed: the same hash (the key alone, as before this rule).
    expect(pick((await adapter.enumerate(src, signal)).entries).sourceHash).toBe(first.sourceHash);
    expect(first.sourceHash).toMatch(/^gen:[0-9a-f]{64}$/);

    // The file becomes readable; it holds no rule, so the unit's lines (its key) do not change.
    writeFileSync(path.join(repo, 'src/TicketBlob.cs'), '// metin\npublic class TicketBlob { }\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'readable');
    const second = pick((await adapter.enumerate(src, signal)).entries);
    // The engine sees a changed page: the key is the same, the coverage's hash joined it.
    expect(second.sourceHash).not.toBe(first.sourceHash);
    expect(second.sourceHash.startsWith(`${first.sourceHash}:c`)).toBe(true);
    const after = await adapter.fetch(src, second, signal);
    if (!after.ok) throw new Error('not read');
    expect(after.markdown).toMatch(KAPSAM_ALL);
    expect(after.markdown).not.toContain('okunamayan');
    // The model's text is the cached one: no call for this unit.
    expect(model.prompts.filter((p) => p.includes('İş kuralları'))).toHaveLength(
      model.prompts.slice(0, written).filter((p) => p.includes('İş kuralları')).length,
    );
    // Stable from here on.
    expect(pick((await adapter.enumerate(src, signal)).entries).sourceHash).toBe(second.sourceHash);
  });

  it('a summary cites files that share a name with their folders, also when the model drops them', async () => {
    const files = {
      'src/TicketA/Rule.cs': rules('src/TicketA/Rule.cs', 8).text,
      // The same file name in another folder; its rules stand on other lines.
      'src/TicketB/Rule.cs':
        `// ${'-'.repeat(20)}\n`.repeat(11) + rules('src/TicketB/Rule.cs', 8).text,
      'src/Ticket0/Other.cs': rules('src/Ticket0/Other.cs', 8).text,
    };
    for (const bare of [false, true]) {
      const { repo, model, adapter } = setup(files, 1500);
      model.bareSummary = bare;
      const src = source(repo, { codeDetail: true });
      const en = await adapter.enumerate(src, signal);
      const parts = en.entries.filter((e) => /^business-rules\/\d+\.md$/.test(name(e)));
      expect(parts.length).toBeGreaterThan(2);
      // Each part has one of the two files: there the bare name is enough.
      for (const entry of parts) {
        const doc = await adapter.fetch(src, entry, signal);
        if (!doc.ok) throw new Error('part not written');
        expect(doc.markdown).not.toContain('doğrulanamadı');
      }
      const summary = await adapter.fetch(
        src,
        en.entries.find((e) => name(e) === 'business-rules.md')!,
        signal,
      );
      if (!summary.ok) throw new Error('summary not written');
      const prompt = model.prompts[model.prompts.length - 1]!;
      // The parts' documents reach the summary with the folders that tell the files apart …
      expect(prompt).toMatch(/\(TicketA\/Rule\.cs:\d+\)/);
      expect(prompt).toMatch(/\(TicketB\/Rule\.cs:\d+\)/);
      expect(prompt).not.toMatch(/\(Rule\.cs:\d+\)/);
      expect(prompt).toMatch(/\(Other\.cs:\d+\)/);
      // … and the summary's citation names one file, checked, whatever the model wrote.
      expect(summary.markdown).not.toContain('doğrulanamadı');
      // (The stub cites the first citation it was given; with `bareSummary` the last one, which
      // is of `TicketB/Rule.cs`, by the bare name `Rule.cs`.)
      expect(summary.markdown).toMatch(
        bare ? /\(TicketB\/Rule\.cs:\d+; parça 01\)/ : /\(Other\.cs:\d+; parça 01\)/,
      );
      expect(summary.markdown).not.toMatch(/\(Rule\.cs:\d+/);
    }
  });

  it('a failed part fails the summary too and is written at the next try', async () => {
    const { repo, model, adapter } = setup(REPO);
    const src = source(repo, { codeDetail: true, codeInclude: ['src/**Ticket**'] });
    const en = await adapter.enumerate(src, signal);
    const summary = en.entries.find((e) => name(e) === 'business-rules.md')!;
    model.fail = 'parça 2/';
    await expect(adapter.fetch(src, summary, signal)).rejects.toMatchObject({
      code: 'item_unreadable',
    });
    const written = model.prompts.length;
    model.fail = null;
    expect((await adapter.fetch(src, summary, signal)).ok).toBe(true);
    // Part 1 was kept: only the failed part, the rest and the summary are written.
    expect(model.prompts.slice(written).some((p) => p.includes('parça 1/'))).toBe(false);
  });
});

describe('read limits of one service', () => {
  it('are 1000 files and 16 MiB', () => {
    expect(SERVICE_FILES_MAX).toBe(1000);
    expect(SERVICE_BYTES_MAX).toBe(16 * 1024 * 1024);
  });
});
