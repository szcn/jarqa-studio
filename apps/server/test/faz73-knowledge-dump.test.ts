/**
 * FAZ 7.3 Jira and Confluence DUMP adapters (K-196 – K-199): converters, area mapping, dump
 * completeness, and the whole flow through the routes against the in-process fake Hindsight
 * (`knowledge-fakes.ts`). Every record here is SYNTHETIC ("Favoriler"), shaped like the
 * `dokum.py` output; no company data.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  KnowledgeDocumentListResponse,
  KnowledgeSource,
  KnowledgeSourceListResponse,
  KnowledgeSyncPlan,
  KnowledgeSyncRun,
} from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { parseKnowledgeDumpRoots } from '../src/config.ts';
import { adfToMarkdown } from '../src/jira/markdown.ts';
import { knowledgeSiteId } from '../src/knowledge/adapter.ts';
import type { AdapterSource } from '../src/knowledge/adapter.ts';
import {
  confluenceArea,
  confluenceDocument,
  ConfluenceDumpAdapter,
} from '../src/knowledge/confluence-dump.ts';
import { estimateCost } from '../src/knowledge/estimate.ts';
import { jiraArea, jiraDocument, JiraDumpAdapter } from '../src/knowledge/jira-dump.ts';
import { storageToMarkdown } from '../src/knowledge/storage.ts';
import { expectApiError, post } from './chat-helpers.ts';
import { startApp, tempDir } from './helpers.ts';
import { FAKE_KEY, FakeHindsight, FakeProbe } from './knowledge-fakes.ts';

/* ------------------------------------------------------------ fixtures */

const SITE = 'https://favoriler-ornek.atlassian.net';
const SITE_ID = knowledgeSiteId(SITE);
type Rec = Record<string, unknown>;

const text = (value: string, marks?: Rec[]): Rec => ({
  type: 'text',
  text: value,
  ...(marks ? { marks } : {}),
});
const para = (...content: Rec[]): Rec => ({ type: 'paragraph', content });
const doc = (...content: Rec[]): Rec => ({ type: 'doc', version: 1, content });
const cell = (type: 'tableHeader' | 'tableCell', value: string, attrs: Rec = {}): Rec => ({
  type,
  attrs,
  content: [para(text(value))],
});

const DESCRIPTION = doc(
  { type: 'heading', attrs: { level: 2 }, content: [text('Amaç')] },
  para(
    text('Kullanıcı en fazla '),
    text('500', [{ type: 'strong' }]),
    text(' ilanı favoriye ekler; ayrıntı '),
    text('belgede', [{ type: 'link', attrs: { href: 'https://wiki.example.com/fav?a=1|2' } }]),
    text('. Sorumlu: '),
    { type: 'mention', attrs: { id: 'acc-1', text: '@Ayşe Yılmaz' } },
  ),
  { type: 'heading', attrs: { level: 3 }, content: [text('Acceptance Criteria')] },
  {
    type: 'bulletList',
    content: [
      { type: 'listItem', content: [para(text('501. ilanda uyarı görünür'))] },
      {
        type: 'listItem',
        content: [
          para(text('Liste sıralı')),
          {
            type: 'orderedList',
            attrs: { order: 3 },
            content: [{ type: 'listItem', content: [para(text('en yeni önce'))] }],
          },
        ],
      },
    ],
  },
  {
    type: 'table',
    content: [
      {
        type: 'tableRow',
        content: [
          cell('tableHeader', 'Durum'),
          cell('tableHeader', 'Sonuç'),
          cell('tableHeader', 'Not'),
        ],
      },
      {
        type: 'tableRow',
        content: [
          cell('tableCell', 'Yayında', { rowspan: 2 }),
          cell('tableCell', 'görünür | aktif', { colspan: 2 }),
        ],
      },
      { type: 'tableRow', content: [cell('tableCell', 'gizli'), cell('tableCell', 'x')] },
    ],
  },
  { type: 'codeBlock', attrs: { language: 'json' }, content: [text('{"limit": 500}')] },
  para(text('İletişim: destek@example.com')),
);

function hashOf(record: Rec): string {
  const { content_hash: _h, exported_at: _e, included_by: _i, ...rest } = record;
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

function issue(n: number, over: Rec = {}): Rec {
  const id = String(10000 + n);
  const record: Rec = {
    key: `FAV-${n}`,
    id,
    self: `${SITE}/rest/api/3/issue/${id}`,
    browse_url: `${SITE}/browse/FAV-${n}`,
    project: { key: 'FAV', name: 'Favoriler' },
    issuetype: 'Story',
    is_subtask: false,
    status: 'Done',
    status_category: 'done',
    resolution: 'Fixed',
    priority: 'Medium',
    summary: `Favori kuralı ${n}`,
    description: doc(para(text(`Favoriler açıklaması ${n}.`))),
    acceptance_criteria: {},
    parent_key: null,
    epic_key: 'FAV-1',
    components: ['Liste'],
    labels: [],
    fixVersions: [],
    created: '2026-01-01T10:00:00.000+0300',
    updated: '2026-02-01T10:00:00.000+0300',
    resolutiondate: null,
    subtasks: [],
    issuelinks: [],
    comments: [],
    comments_seen: 0,
    restricted_comments_skipped: 0,
    remote_links: [],
    included_by: ['N'],
    exported_at: '2026-12-20T10:00:00Z',
    attachments: [],
    ...over,
  };
  record.content_hash = hashOf(record);
  return record;
}

const STORAGE = `<h1>Favoriler mimarisi</h1>
<p>Servis <strong>PostgreSQL</strong> &amp; kuyruk kullanır &lt;önemli&gt;. <a href="https://wiki.example.com/x">Ayrıntı</a> · <ac:link><ri:user ri:account-id="557058:abc" /></ac:link></p>
<script>alert('x')</script><style>p{color:red}</style>
<ac:structured-macro ac:name="toc"><ac:parameter ac:name="maxLevel">2</ac:parameter></ac:structured-macro>
<ul><li>Bir<ul><li>İki <em>vurgulu</em></li></ul></li><li><p>Üç</p></li></ul>
<ol start="4"><li>dört</li></ol>
<table data-layout="default"><colgroup><col style="width: 100px;" /></colgroup><tbody>
<tr><th><p>Alan</p></th><th colspan="2"><p>Değer</p></th></tr>
<tr><td rowspan="2"><p>limit</p></td><td><p>500</p></td><td><p>a | b</p></td></tr>
<tr><td><p>uyarı</p></td><td><ul><li>x</li><li>y</li></ul></td></tr>
</tbody></table>
<ac:structured-macro ac:name="code" ac:schema-version="1"><ac:parameter ac:name="language">sql</ac:parameter><ac:plain-text-body><![CDATA[SELECT * FROM favorites WHERE user_id = 1 AND x < 5;]]></ac:plain-text-body></ac:structured-macro>
<ac:structured-macro ac:name="info"><ac:rich-text-body><p>Önbellek 5 dakika.</p></ac:rich-text-body></ac:structured-macro>
<ac:structured-macro ac:name="bilinmeyen-makro"><ac:parameter ac:name="gizli">PARAM</ac:parameter><ac:rich-text-body><p>Makro gövdesi</p></ac:rich-text-body></ac:structured-macro>
<p>Bağlı: <ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">FAV-12</ac:parameter></ac:structured-macro> <ac:structured-macro ac:name="status"><ac:parameter ac:name="title">ONAYLI</ac:parameter></ac:structured-macro></p>
<ac:layout><ac:layout-section ac:type="two_equal"><ac:layout-cell><h2>Sol</h2><p>sol metin</p></ac:layout-cell><ac:layout-cell><p>sağ metin<br/>ikinci satır</p></ac:layout-cell></ac:layout-section></ac:layout>
<p><ac:image ac:alt="şema"><ri:attachment ri:filename="sema.png" /></ac:image> # başlık değil * yıldız</p>
<hr/>`;

function page(n: number, over: Rec = {}): Rec {
  const id = String(500000 + n);
  const record: Rec = {
    id,
    title: `Favoriler sayfası ${n}`,
    status: 'current',
    space_id: '99',
    space_key: 'FAV',
    parent_id: '500000',
    version: { number: 3, createdAt: '2026-03-01T09:00:00.000Z' },
    body_storage: `<p>Favoriler sayfa metni ${n}.</p>`,
    labels: [],
    ancestors: [{ id: '500000', type: 'page' }],
    webui_url: `${SITE}/wiki/spaces/FAV/pages/${id}`,
    linked_from: ['FAV-2'],
    source_urls: [`${SITE}/wiki/spaces/FAV/pages/${id}`],
    exported_at: '2026-12-20T10:00:00Z',
    ...over,
  };
  record.content_hash = hashOf(record);
  return record;
}

interface DumpOptions {
  status?: string;
  /** Leave the manifest's output info out of step with the file. */
  staleManifest?: boolean;
  noManifest?: boolean;
}

function writeDump(dir: string, jira: Rec[], confluence: Rec[], options: DumpOptions = {}): void {
  mkdirSync(dir, { recursive: true });
  const outputs: Rec = {};
  for (const [name, records] of [
    ['jira.jsonl', jira],
    ['confluence.jsonl', confluence],
  ] as const) {
    const body = records.map((r) => `${JSON.stringify(r)}\n`).join('');
    writeFileSync(path.join(dir, name), body);
    outputs[name] = {
      sha256: createHash('sha256').update(body).digest('hex'),
      bytes: Buffer.byteLength(body),
      lines: records.length + (options.staleManifest ? 1 : 0),
    };
  }
  if (options.noManifest) return;
  writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      script: 'dokum.py',
      status: options.status ?? 'complete',
      counts: { truncated_by_max_issues: 0 },
      confluence: { truncated_by_max_pages: 0, stopped_with: null },
      outputs,
    }),
  );
}

const SOURCE = (kind: 'jira' | 'confluence', dir: string): AdapterSource => ({
  id: 'src-1',
  kind,
  name: kind,
  location: { type: 'dump', path: dir },
  collection: null,
  scope: 'dump-fav',
  area: 'company_general',
  contentPolicy: 'external_model_allowed',
  options: {
    include: [],
    exclude: [],
    maxFileBytes: 96_000,
    maskSecrets: false,
    stripCodeBlocks: false,
    cards: false,
    codeDocs: 'auto',
    codeInclude: [],
    codeDetail: false,
    maskPersonalData: false,
  },
});

/** Cells per GFM table row (unescaped bars outside code spans). */
function tableWidths(markdown: string): number[][] {
  const tables: number[][] = [];
  let current: number[] | null = null;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('|')) {
      let bars = 0;
      for (let i = 0; i < line.length; i += 1) {
        if (line[i] === '\\') i += 1;
        else if (line[i] === '|') bars += 1;
      }
      (current ??= []).push(bars - 1);
    } else if (current) {
      tables.push(current);
      current = null;
    }
  }
  if (current) tables.push(current);
  return tables;
}

/* ------------------------------------------------------------ converters */

describe('ADF → Markdown (verbatim, knowledge ingest)', () => {
  it('keeps headings, lists, tables (merged cells flattened), code and links; mentions as names; nothing masked', () => {
    const md = adfToMarkdown(DESCRIPTION, undefined, { verbatim: true }).markdown;
    expect(md).toContain('## Amaç');
    expect(md).toContain('**500**');
    expect(md).toContain('[belgede](https://wiki.example.com/fav?a=1%7C2)');
    expect(md).toContain('@Ayşe Yılmaz');
    expect(md).toContain('### Acceptance Criteria');
    expect(md).toContain('- 501\\. ilanda uyarı görünür');
    expect(md).toMatch(/- Liste sıralı\n {2}3\. en yeni önce/);
    expect(md).toContain('| Durum | Sonuç | Not |\n| --- | --- | --- |');
    expect(md).toContain('| Yayında | görünür \\| aktif |  |');
    expect(md).toContain('|  | gizli | x |');
    expect(md).toContain('```json\n{"limit": 500}\n```');
    // K-187: the engine detects and masks; the converter does not.
    expect(md).toContain('destek@example.com');
    for (const widths of tableWidths(md)) expect(new Set(widths).size).toBe(1);
  });

  it('the FAZ 7 (model-bound) mode still masks mentions and e-mail', () => {
    const md = adfToMarkdown(DESCRIPTION).markdown;
    expect(md).not.toContain('Ayşe');
    expect(md).not.toContain('destek@example.com');
  });
});

describe('Confluence storage XHTML → Markdown', () => {
  const md = storageToMarkdown(STORAGE, 96_000).markdown;

  it('keeps structure: headings, nested lists, ordered start, links, layouts, breaks', () => {
    expect(md).toContain('# Favoriler mimarisi');
    expect(md).toContain('**PostgreSQL** \\& kuyruk kullanır \\<önemli\\>');
    expect(md).toContain('[Ayrıntı](https://wiki.example.com/x)');
    expect(md).toContain('@kullanıcı');
    expect(md).not.toContain('557058');
    expect(md).toMatch(/- Bir\n {2}- İki \*vurgulu\*\n- Üç/);
    expect(md).toContain('4. dört');
    expect(md).toContain('## Sol');
    expect(md).toContain('sağ metin\\\nikinci satır');
    expect(md).toContain('(görsel) # başlık değil \\* yıldız');
    expect(md).toContain('---');
  });

  it('tables as GFM with the header row; merged cells flattened; consistent widths', () => {
    expect(md).toContain('| Alan | Değer |  |\n| --- | --- | --- |');
    expect(md).toContain('| limit | 500 | a \\| b |');
    expect(md).toContain('|  | uyarı | x y |');
    const widths = tableWidths(md);
    expect(widths).toHaveLength(1);
    expect(new Set(widths[0])).toEqual(new Set([3]));
  });

  it('code macros as fenced blocks; panels as quotes; jira/status macros; unknown macro keeps body text only', () => {
    expect(md).toContain('```sql\nSELECT * FROM favorites WHERE user_id = 1 AND x < 5;\n```');
    expect(md).toContain('> **Bilgi:**\n>\n> Önbellek 5 dakika.');
    expect(md).toContain('Makro gövdesi');
    expect(md).not.toContain('PARAM');
    expect(md).toContain('Bağlı: FAV-12 \\[ONAYLI\\]');
  });

  it('drops scripts, styles, the toc and every tag', () => {
    expect(md).not.toMatch(/alert|color:red|maxLevel/);
    const outsideCode = md.replace(/```[\s\S]*?```/g, '');
    expect(outsideCode).not.toMatch(/(?<!\\)<\/?[a-z]/i);
  });

  it('is tolerant of broken markup and bounded', () => {
    const broken = storageToMarkdown(
      '<p>açık <strong>kalın<p>ikinci</div> &bogus; &#x1F600;',
      96_000,
    );
    expect(broken.markdown).toContain('açık **kalın');
    expect(broken.markdown).toContain('\\&bogus;');
    expect(broken.markdown).toContain('😀');
    const big = storageToMarkdown(`<p>${'x'.repeat(50_000)}</p>`.repeat(4), 30_000);
    expect(big.truncated).toBe(true);
    expect(big.markdown.length).toBeLessThanOrEqual(30_000);
  });
});

/* ------------------------------------------------------------ area mapping */

describe('logical area mapping (K-197, K-198)', () => {
  it('Jira: defects → historical_defects; work items by AC; epic; other → source area', () => {
    for (const type of ['Bug', 'Defect', 'Hata', 'Production Bug', 'Regression'])
      expect(jiraArea(type, false)).toBe('historical_defects');
    expect(jiraArea('Bug', true)).toBe('historical_defects');
    expect(jiraArea('Story', true)).toBe('business_rules');
    expect(jiraArea('Task', true)).toBe('business_rules');
    expect(jiraArea('Improvement', true)).toBe('business_rules');
    expect(jiraArea('Story', false)).toBe('domain_knowledge');
    expect(jiraArea('Sub-task', false)).toBe('domain_knowledge');
    expect(jiraArea('Epic', true)).toBe('domain_knowledge');
    expect(jiraArea('Research', false)).toBeNull();
    expect(jiraArea(null, false)).toBeNull();
  });

  it('Jira: AC from the field or from a description section; resolved or not', () => {
    const fromSection = jiraDocument(issue(2, { description: DESCRIPTION }));
    expect(fromSection.hasCriteria).toBe(true);
    expect(fromSection.area).toBe('business_rules');
    const fromField = jiraDocument(
      issue(3, {
        issuetype: 'Task',
        acceptance_criteria: {
          customfield_10100: { name: 'Kabul Kriterleri', value: doc(para(text('Uyarı görünür'))) },
        },
      }),
    );
    expect(fromField.area).toBe('business_rules');
    expect(fromField.markdown).toContain('## Kabul kriterleri (Kabul Kriterleri)\n\nUyarı görünür');
    const openBug = jiraDocument(issue(4, { issuetype: 'Bug', resolution: null, status: 'Open' }));
    expect(openBug.area).toBe('historical_defects');
    expect(openBug.markdown).toContain('- **Çözüm:** Çözülmedi');
  });

  it('Confluence: architecture / technical spec → architecture; rules → business_rules; else domain', () => {
    expect(confluenceArea('Favoriler Mimarisi', [])).toBe('architecture');
    expect(confluenceArea('Favori API Teknik Tasarım', [])).toBe('architecture');
    expect(confluenceArea('Sayfa', ['architecture'])).toBe('architecture');
    expect(confluenceArea('Favori iş kuralları', [])).toBe('business_rules');
    expect(confluenceArea('FAVORİ GEREKSİNİMLERİ', [])).toBe('business_rules');
    expect(confluenceArea('Toplantı notları', [])).toBe('domain_knowledge');
  });
});

/* ------------------------------------------------------------ documents */

describe('jira and confluence documents', () => {
  it('Jira: header with source references, comments (visibility-restricted dropped), metadata extras', () => {
    const d = jiraDocument(
      issue(5, {
        issuetype: 'Bug',
        labels: ['favori'],
        parent_key: 'FAV-1',
        subtasks: ['FAV-6'],
        issuelinks: [
          { type: 'Blocks', direction: 'outward', relation: 'blocks', key: 'FAV-7' },
          { type: 'Relates', direction: 'inward', relation: 'relates to', key: 'FAV-8' },
        ],
        remote_links: [{ object: { title: 'Tasarım sayfası', url: `${SITE}/wiki/x/abc` } }],
        comments: [
          {
            id: '1',
            author: 'Mehmet Kaya',
            created: '2026-01-05T10:00:00.000+0300',
            body: doc(para(text('Canlıda tekrarlandı'))),
          },
          {
            id: '2',
            author: 'Gizli Kişi',
            created: '2026-01-06T10:00:00.000+0300',
            visibility: { type: 'role', value: 'Admins' },
            body: doc(para(text('iç not'))),
          },
        ],
      }),
    );
    expect(d.markdown).toMatch(/^# FAV-5 Favori kuralı 5\n/);
    expect(d.markdown).toContain('- **Tür:** Bug');
    expect(d.markdown).toContain('- **Bağlı kayıtlar:** blocks FAV-7; relates to FAV-8');
    expect(d.markdown).toContain('- **Alt görevler:** FAV-6');
    expect(d.markdown).toContain('### Mehmet Kaya · 2026-01-05\n\nCanlıda tekrarlandı');
    expect(d.markdown).not.toContain('iç not');
    expect(d.markdown).toContain('[Tasarım sayfası]');
    expect(d.extra).toMatchObject({
      issue_key: 'FAV-5',
      issue_type: 'Bug',
      status: 'Done',
      resolution: 'Fixed',
      labels: 'favori',
      epic: 'FAV-1',
      parent: 'FAV-1',
      links: 'Blocks:outward:FAV-7, Relates:inward:FAV-8',
    });
    expect(Object.values(d.extra).join(' ')).not.toMatch(/https?:|atlassian/);
    expect(d.sourceUrl).toBe(`${SITE}/browse/FAV-5`);
  });

  it('Confluence: breadcrumb from ancestors (titles from the dump), version, labels, linked issues', () => {
    const d = confluenceDocument(
      page(1, { labels: ['mimari'] }),
      new Map([['500000', 'Favoriler ana sayfa']]),
    );
    expect(d.breadcrumb).toEqual(['FAV', 'Favoriler ana sayfa', 'Favoriler sayfası 1']);
    expect(d.markdown).toContain('- **Konum:** FAV › Favoriler ana sayfa › Favoriler sayfası 1');
    expect(d.markdown).toContain('- **Sürüm:** 3 (2026-03-01)');
    expect(d.markdown).toContain('- **Bağlayan Jira kayıtları:** FAV-2');
    expect(d.area).toBe('architecture');
    expect(d.extra).toMatchObject({ space_key: 'FAV', labels: 'mimari', linked_from: 'FAV-2' });
    const unknown = confluenceDocument(page(2));
    expect(unknown.breadcrumb).toEqual(['FAV', 'sayfa 500000', 'Favoriler sayfası 2']);
  });
});

/* ------------------------------------------------------------ enumeration */

describe('dump enumeration: ids, completeness, restricted', () => {
  const signal = new AbortController().signal;

  it('ids from the self URL origin (not the host); hash and update time from the record', async () => {
    const root = tempDir('kb-dump-');
    const dir = path.join(root, 'd1');
    writeDump(dir, [issue(1), issue(2)], [page(1)]);
    const jira = new JiraDumpAdapter({ roots: [root] });
    const listed = await jira.enumerate(SOURCE('jira', dir), signal);
    expect(listed.complete).toBe(true);
    expect(listed.entries.map((e) => e.documentId)).toEqual([
      `jira/${SITE_ID}/10001`,
      `jira/${SITE_ID}/10002`,
    ]);
    expect(listed.entries[0]!.documentId).not.toContain('atlassian');
    expect(listed.entries[0]!.sourceHash).toBe(issue(1).content_hash);
    expect(listed.entries[0]!.updatedAt).toBe('2026-02-01T07:00:00.000Z');
    const conf = await new ConfluenceDumpAdapter({ roots: [root] }).enumerate(
      SOURCE('confluence', dir),
      signal,
    );
    expect(conf.entries.map((e) => e.documentId)).toEqual([`confluence/${SITE_ID}/500001`]);
    expect(conf.entries[0]!.updatedAt).toBe('2026-03-01T09:00:00.000Z');
  });

  it('incomplete: manifest status, missing manifest, stale manifest, cut-off last line, bad line', async () => {
    const root = tempDir('kb-dump-');
    const jira = new JiraDumpAdapter({ roots: [root] });
    const cases: [string, (dir: string) => void, string][] = [
      [
        'interrupted',
        (d) => writeDump(d, [issue(1)], [], { status: 'interrupted' }),
        'manifest_status',
      ],
      [
        'no manifest',
        (d) => writeDump(d, [issue(1)], [], { noManifest: true }),
        'manifest_missing',
      ],
      ['stale', (d) => writeDump(d, [issue(1)], [], { staleManifest: true }), 'manifest_mismatch'],
      [
        'cut',
        (d) => {
          writeDump(d, [issue(1)], []);
          appendFileSync(path.join(d, 'jira.jsonl'), JSON.stringify(issue(2)).slice(0, 40));
        },
        'line_unterminated',
      ],
      [
        'bad line',
        (d) => {
          writeDump(d, [issue(1)], []);
          appendFileSync(path.join(d, 'jira.jsonl'), '{bozuk\n');
        },
        'line_invalid',
      ],
    ];
    for (const [name, make, gap] of cases) {
      const dir = path.join(root, name.replace(/\s/g, '-'));
      make(dir);
      const listed = await jira.enumerate(SOURCE('jira', dir), signal);
      expect(listed.complete, name).toBe(false);
      expect(listed.gaps, name).toContain(gap);
      expect(
        listed.entries.map((e) => e.documentId),
        name,
      ).toEqual([`jira/${SITE_ID}/10001`]);
    }
  });

  it('restricted items are listed as skips; the last copy of a repeated id wins', async () => {
    const root = tempDir('kb-dump-');
    const dir = path.join(root, 'd');
    writeDump(
      dir,
      [
        issue(1),
        issue(2, { labels: ['Gizli'] }),
        issue(3, { security: { name: 'İç' } }),
        issue(1, { summary: 'yeni' }),
      ],
      [page(1, { restricted: true }), page(2, { status: 'draft' }), page(3, { body_storage: '' })],
    );
    const listed = await new JiraDumpAdapter({ roots: [root] }).enumerate(
      SOURCE('jira', dir),
      signal,
    );
    expect(listed.entries.map((e) => [e.documentId.split('/')[2], e.skip ?? null])).toEqual([
      ['10002', 'restricted'],
      ['10003', 'restricted'],
      ['10001', null],
    ]);
    expect(listed.entries.find((e) => e.documentId.endsWith('10001'))!.title).toBe('FAV-1 yeni');
    const confluence = new ConfluenceDumpAdapter({ roots: [root] });
    const pages = await confluence.enumerate(SOURCE('confluence', dir), signal);
    expect(pages.entries.map((e) => e.skip ?? null)).toEqual(['restricted', 'excluded', null]);
    const empty = await confluence.fetch(SOURCE('confluence', dir), pages.entries[2]!, signal);
    expect(empty).toEqual({ ok: false, skip: 'invalid' });
  });

  it('refuses a dump outside the dump roots, a missing file and a symlinked file', async () => {
    const root = tempDir('kb-dump-');
    const outside = tempDir('kb-out-');
    writeDump(outside, [issue(1)], []);
    const jira = new JiraDumpAdapter({ roots: [root] });
    await expect(jira.validate(SOURCE('jira', outside))).rejects.toMatchObject({
      code: 'source_forbidden',
    });
    mkdirSync(path.join(root, 'empty'));
    await expect(jira.validate(SOURCE('jira', path.join(root, 'empty')))).rejects.toMatchObject({
      code: 'source_unreachable',
    });
  });

  it('no dump root (the default, K-213): every dump is refused', async () => {
    const root = tempDir('kb-dump-');
    writeDump(path.join(root, 'd'), [issue(1)], [page(1)]);
    for (const adapter of [
      new JiraDumpAdapter({ roots: parseKnowledgeDumpRoots(undefined) }),
      new ConfluenceDumpAdapter({ roots: [] }),
    ])
      await expect(
        adapter.validate(SOURCE(adapter.kind, path.join(root, 'd'))),
      ).rejects.toMatchObject({ code: 'source_forbidden' });
  });

  it('fetch finds a record again when the dump was replaced after the plan', async () => {
    const root = tempDir('kb-dump-');
    const dir = path.join(root, 'd');
    writeDump(dir, [issue(1), issue(2)], []);
    const jira = new JiraDumpAdapter({ roots: [root] });
    const listed = await jira.enumerate(SOURCE('jira', dir), signal);
    writeDump(dir, [issue(2, { summary: 'taşındı' })], []);
    const fetched = await jira.fetch(SOURCE('jira', dir), listed.entries[1]!, signal);
    expect(fetched.ok && fetched.meta.title).toBe('FAV-2 taşındı');
    await expect(jira.fetch(SOURCE('jira', dir), listed.entries[0]!, signal)).rejects.toMatchObject(
      {
        code: 'item_unreadable',
      },
    );
  });

  it('STUDIO_KNOWLEDGE_DUMP_ROOTS: default EMPTY (K-213), ~ expanded, relative refused', () => {
    expect(parseKnowledgeDumpRoots(undefined, '/home/u')).toEqual([]);
    expect(parseKnowledgeDumpRoots('', '/home/u')).toEqual([]);
    expect(parseKnowledgeDumpRoots('~/a, /b/c', '/home/u')).toEqual(['/home/u/a', '/b/c']);
    expect(() => parseKnowledgeDumpRoots('rel/dir', '/home/u')).toThrow(
      /STUDIO_KNOWLEDGE_DUMP_ROOTS/,
    );
  });

  it('estimate scales by chunks when the text was read (K-199)', () => {
    expect(estimateCost('subscription', 2, 7)).toMatchObject({
      documents: 2,
      chunks: 7,
      subscriptionCalls: 12,
    });
    expect(estimateCost('subscription', 2)).toMatchObject({ chunks: null, subscriptionCalls: 4 });
  });
});

/* ------------------------------------------------------------ routes */

interface Ctx {
  app: FastifyInstance;
  hs: FakeHindsight;
  root: string;
  dir: string;
}

async function setup(): Promise<Ctx> {
  const root = tempDir('kb-dumps-');
  const dir = path.join(root, '7.3');
  const hs = new FakeHindsight();
  const { app } = await startApp({
    config: {
      knowledge: {
        enabled: true,
        url: 'http://127.0.0.1:8928',
        timeoutMs: 2000,
        roots: [tempDir('kb-md-')],
        dumpRoots: [root],
        bankPrefix: 'tst',
        concurrency: 1,
        maxDocsPerRun: 50,
        retainTimeoutMs: 60_000,
        profileProbe: 'off',
      },
    },
    knowledge: {
      apiKey: async () => FAKE_KEY,
      fetch: hs.fetch,
      profileProbe: new FakeProbe(),
      retry: { attempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
      sleep: async () => {},
    },
  });
  return { app, hs, root, dir };
}

async function create(ctx: Ctx, kind: 'jira' | 'confluence', dir = ctx.dir) {
  const res = await post(ctx.app, '/api/knowledge/sources', {
    kind,
    name: `Döküm ${kind}`,
    location: { type: 'dump', path: dir },
    scope: `dump-${kind}`,
    area: 'company_general',
    contentPolicy: 'external_model_allowed',
  });
  return res;
}

async function preview(ctx: Ctx, id: string): Promise<KnowledgeSyncPlan> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/preview`, {});
  expect(res.statusCode, res.body).toBe(200);
  return KnowledgeSyncPlan.parse(res.json());
}

async function sync(ctx: Ctx, id: string): Promise<KnowledgeSyncRun> {
  const res = await post(ctx.app, `/api/knowledge/sources/${id}/sync`, {});
  expect(res.statusCode, res.body).toBe(202);
  await ctx.app.studio.knowledge!.engine.settled();
  const run = await ctx.app.inject({
    method: 'GET',
    url: `/api/knowledge/runs/${KnowledgeSyncRun.parse(res.json()).id}`,
  });
  return KnowledgeSyncRun.parse(run.json());
}

async function documents(ctx: Ctx, sourceId: string) {
  const res = await ctx.app.inject({
    method: 'GET',
    url: `/api/knowledge/documents?sourceId=${sourceId}`,
  });
  return KnowledgeDocumentListResponse.parse(res.json()).items;
}

describe('knowledge: jira and confluence dumps through the routes', () => {
  it('lists the dump adapters and roots; refuses a dump outside the dump roots', async () => {
    const ctx = await setup();
    writeDump(ctx.dir, [issue(1)], [page(1)]);
    const list = KnowledgeSourceListResponse.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/sources' })).json(),
    );
    expect(list.adapters.filter((a) => a.available).map((a) => a.kind)).toEqual([
      'jira',
      'confluence',
      'markdown',
      'git',
    ]);
    expect(list.dumpRoots).toHaveLength(1);
    const outside = tempDir('kb-out-');
    writeDump(outside, [issue(1)], []);
    expectApiError(await create(ctx, 'jira', outside), 403, 'knowledge_location_forbidden');
    // Markdown may not read the dump directory (separate roots).
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'markdown',
        name: 'x',
        location: { type: 'directory', path: ctx.dir },
        collection: 'dump',
        scope: 'x-md',
        area: 'domain_knowledge',
        contentPolicy: 'external_model_allowed',
      }),
      403,
      'knowledge_location_forbidden',
    );
  });

  it('jira: preview (nothing written) → sync → update by content_hash → partial dump deletes nothing → complete dump deletes', async () => {
    const ctx = await setup();
    writeDump(
      ctx.dir,
      [
        issue(1, { description: DESCRIPTION }),
        issue(2, { issuetype: 'Bug' }),
        issue(3),
        issue(4, { labels: ['confidential'] }),
      ],
      [],
    );
    const res = await create(ctx, 'jira');
    expect(res.statusCode, res.body).toBe(201);
    const source = KnowledgeSource.parse(res.json());
    const bank = 'tst-dump-jira';

    const plan = await preview(ctx, source.id);
    expect(ctx.hs.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(plan.counts).toMatchObject({ new: 3, deleted: 0, skipped: { restricted: 1 } });
    expect(plan.contentInspected).toBe(true);
    expect(plan.found.personal).toBeGreaterThan(0);
    expect(plan.estimate.chunks).toBe(3);
    expect(plan.files).toEqual([]);

    const first = await sync(ctx, source.id);
    expect(first.status).toBe('completed');
    expect(ctx.hs.docIds(bank)).toEqual([
      `jira/${SITE_ID}/10001`,
      `jira/${SITE_ID}/10002`,
      `jira/${SITE_ID}/10003`,
    ]);
    const stored = ctx.hs.banks.get(bank)!.docs.get(`jira/${SITE_ID}/10001`)!;
    expect(stored.metadata).toMatchObject({
      source_type: 'jira',
      area: 'business_rules',
      issue_key: 'FAV-1',
      project: 'FAV',
    });
    expect(stored.metadata.source_url).toBeUndefined();
    expect(JSON.stringify(stored.metadata)).not.toContain('atlassian');
    expect(stored.text).toContain('| Durum | Sonuç | Not |');
    expect(stored.text).toContain('@Ayşe Yılmaz');
    expect(stored.tags).toContain('area:business_rules');
    expect(ctx.hs.banks.get(bank)!.docs.get(`jira/${SITE_ID}/10002`)!.metadata.area).toBe(
      'historical_defects',
    );
    const listed = await documents(ctx, source.id);
    expect(listed.find((d) => d.documentId.endsWith('10001'))!.sourceUrl).toBe(
      `${SITE}/browse/FAV-1`,
    );

    // A changed content_hash re-retains that issue only.
    const before = ctx.hs.retains().length;
    writeDump(
      ctx.dir,
      [
        issue(1, { description: DESCRIPTION }),
        issue(2, { issuetype: 'Bug', status: 'Reopened' }),
        issue(3),
        issue(4, { labels: ['confidential'] }),
      ],
      [],
    );
    const second = await sync(ctx, source.id);
    expect(second.counts).toMatchObject({ new: 0, changed: 1, unchanged: 2 });
    expect(ctx.hs.retains().length - before).toBe(1);
    expect(ctx.hs.banks.get(bank)!.docs.get(`jira/${SITE_ID}/10002`)!.text).toContain('Reopened');

    // FAV-3 gone, but the dump is incomplete: nothing is deleted.
    writeDump(
      ctx.dir,
      [issue(1, { description: DESCRIPTION }), issue(2, { issuetype: 'Bug', status: 'Reopened' })],
      [],
      { status: 'interrupted' },
    );
    const partialPlan = await preview(ctx, source.id);
    expect(partialPlan.counts.deleted).toBe(0);
    const third = await sync(ctx, source.id);
    expect(third.counts.deleted).toBe(0);
    expect(ctx.hs.docIds(bank)).toHaveLength(3);

    // The same dump, complete: FAV-3 is deleted.
    writeDump(
      ctx.dir,
      [issue(1, { description: DESCRIPTION }), issue(2, { issuetype: 'Bug', status: 'Reopened' })],
      [],
    );
    const fourth = await sync(ctx, source.id);
    expect(fourth.counts.deleted).toBe(1);
    expect(ctx.hs.docIds(bank)).toEqual([`jira/${SITE_ID}/10001`, `jira/${SITE_ID}/10002`]);

    // FAV-1 becomes restricted: revoked from the bank.
    writeDump(
      ctx.dir,
      [
        issue(1, { description: DESCRIPTION, labels: ['restricted'] }),
        issue(2, { issuetype: 'Bug', status: 'Reopened' }),
      ],
      [],
    );
    const fifth = await sync(ctx, source.id);
    expect(fifth.counts.skipped.restricted).toBe(1);
    expect(ctx.hs.docIds(bank)).toEqual([`jira/${SITE_ID}/10002`]);
  });

  it('jira_connection: not offered (the adapter reads dumps only) and refused with 400, not a 502', async () => {
    const ctx = await setup();
    const list = KnowledgeSourceListResponse.parse(
      (await ctx.app.inject({ method: 'GET', url: '/api/knowledge/sources' })).json(),
    );
    expect(list.adapters.find((a) => a.kind === 'jira')!.locations).toEqual(['dump']);
    expect(list.adapters.find((a) => a.kind === 'confluence')!.locations).toEqual(['dump']);
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'jira',
        name: 'Canlı Jira',
        location: {
          type: 'jira_connection',
          connectionId: '00000000-0000-4000-8000-000000000009',
          projectKeys: ['FAV'],
        },
        scope: 'jira-canli',
        area: 'company_general',
        contentPolicy: 'external_model_allowed',
      }),
      400,
      'knowledge_location_unsupported',
    );
    writeDump(ctx.dir, [issue(1)], []);
    const source = KnowledgeSource.parse((await create(ctx, 'jira')).json());
    expectApiError(
      await ctx.app.inject({
        method: 'PATCH',
        url: `/api/knowledge/sources/${source.id}`,
        payload: {
          location: {
            type: 'jira_connection',
            connectionId: '00000000-0000-4000-8000-000000000009',
            projectKeys: ['FAV'],
          },
        },
      }),
      400,
      'knowledge_location_unsupported',
    );
  });

  it('restricted records are counted and recorded like restricted Markdown files (preview, run, document rows)', async () => {
    const ctx = await setup();
    writeDump(
      ctx.dir,
      [issue(1), issue(2, { labels: ['confidential'] })],
      [page(1), page(2, { restricted: true })],
    );
    for (const kind of ['jira', 'confluence'] as const) {
      const source = KnowledgeSource.parse((await create(ctx, kind)).json());
      const plan = await preview(ctx, source.id);
      expect(plan.counts).toMatchObject({ new: 1, deleted: 0, skipped: { restricted: 1 } });
      const first = await sync(ctx, source.id);
      expect(first.counts.skipped.restricted).toBe(1);
      expect(first.progress).toMatchObject({ total: 2, done: 2, retained: 1, skipped: 1 });
      const rows = await documents(ctx, source.id);
      expect(rows).toHaveLength(2);
      expect(rows.find((d) => d.status === 'skipped')).toMatchObject({
        skipReason: 'restricted',
        bank: null,
      });
      // Unchanged: counted in the plan, no work for the run (as an unchanged Markdown file).
      const again = await sync(ctx, source.id);
      expect(again.counts.skipped.restricted).toBe(1);
      expect(again.progress).toMatchObject({ total: 0, skipped: 0 });
    }

    // Becoming restricted later: the copy leaves the bank; counted as skipped, not deleted.
    const jira = (
      await ctx.app.inject({ method: 'GET', url: '/api/knowledge/sources' })
    ).json() as {
      items: KnowledgeSource[];
    };
    const source = jira.items.find((s) => s.kind === 'jira')!;
    writeDump(
      ctx.dir,
      [issue(1, { restricted: true }), issue(2, { labels: ['confidential'] })],
      [page(1), page(2, { restricted: true })],
    );
    const revoked = await sync(ctx, source.id);
    expect(revoked.counts).toMatchObject({ deleted: 0, skipped: { restricted: 2 } });
    expect(revoked.progress).toMatchObject({ skipped: 1, deleted: 0 });
    expect(ctx.hs.docIds('tst-dump-jira')).toEqual([]);
  });

  it('duplicate after a scope move: the moving copy leaves its old bank, the holder keeps its own; it comes back when the holder goes', async () => {
    const ctx = await setup();
    writeDump(ctx.dir, [issue(1), issue(2)], []);
    const a = KnowledgeSource.parse((await create(ctx, 'jira')).json());
    const resB = await post(ctx.app, '/api/knowledge/sources', {
      kind: 'jira',
      name: 'Döküm jira B',
      location: { type: 'dump', path: ctx.dir },
      scope: 'dump-jira-b',
      area: 'company_general',
      contentPolicy: 'external_model_allowed',
    });
    expect(resB.statusCode, resB.body).toBe(201);
    const b = KnowledgeSource.parse(resB.json());
    await sync(ctx, a.id);
    await sync(ctx, b.id);
    const ids = [`jira/${SITE_ID}/10001`, `jira/${SITE_ID}/10002`];
    expect(ctx.hs.docIds('tst-dump-jira')).toEqual(ids);
    expect(ctx.hs.docIds('tst-dump-jira-b')).toEqual(ids);

    // B moves into A's bank: A already holds those ids there.
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/knowledge/sources/${b.id}`,
      payload: { scope: 'dump-jira' },
    });
    const moved = await sync(ctx, b.id);
    expect(moved.counts.skipped.duplicate).toBe(2);
    expect(ctx.hs.docIds('tst-dump-jira-b')).toEqual([]);
    expect(ctx.hs.docIds('tst-dump-jira')).toEqual(ids);
    for (const doc of await documents(ctx, b.id))
      expect(doc).toMatchObject({ status: 'skipped', skipReason: 'duplicate', bank: null });
    // A's copies were not touched by B's run.
    for (const doc of await documents(ctx, a.id))
      expect(doc).toMatchObject({ status: 'synced', bank: 'tst-dump-jira' });

    // A is removed: B's documents are no longer duplicates and come in.
    await ctx.app.inject({ method: 'DELETE', url: `/api/knowledge/sources/${a.id}` });
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.docIds('tst-dump-jira')).toEqual([]);
    const back = await sync(ctx, b.id);
    expect(back.counts).toMatchObject({ new: 2 });
    expect(ctx.hs.docIds('tst-dump-jira')).toEqual(ids);
  });

  it('confluence: storage pages ingested with area, breadcrumb, version; restricted and draft pages skipped', async () => {
    const ctx = await setup();
    writeDump(
      ctx.dir,
      [],
      [
        page(0, { title: 'Favoriler ana sayfa', ancestors: [], parent_id: null }),
        page(1, { title: 'Favoriler mimarisi', body_storage: STORAGE }),
        page(2, { labels: ['gizli'] }),
        page(3, { status: 'draft' }),
      ],
    );
    const res = await create(ctx, 'confluence');
    expect(res.statusCode, res.body).toBe(201);
    const source = KnowledgeSource.parse(res.json());
    const run = await sync(ctx, source.id);
    expect(run.status).toBe('completed');
    expect(run.counts).toMatchObject({ new: 2, skipped: { restricted: 1, excluded: 1 } });
    const bank = ctx.hs.banks.get('tst-dump-confluence')!;
    const arch = bank.docs.get(`confluence/${SITE_ID}/500001`)!;
    expect(arch.metadata).toMatchObject({
      source_type: 'confluence',
      area: 'architecture',
      version: '3',
      project: 'FAV',
      space_key: 'FAV',
      breadcrumb: 'FAV > Favoriler ana sayfa > Favoriler mimarisi',
    });
    expect(arch.text).toContain('```sql');
    expect(arch.text).toContain('| Alan | Değer |  |');
    expect(arch.text).not.toMatch(/<ac:|<\/p>/);
  });
});

/* ------------------------------------------------------------ filter (K-205) */

const STAGE1 = [
  { includedBy: ['N'] },
  { includedBy: ['T'], areas: ['historical_defects'] },
] as const;

const filtered = (kind: 'jira' | 'confluence', dir: string, filter: unknown): AdapterSource => {
  const base = SOURCE(kind, dir);
  return { ...base, options: { ...base.options, filter } as AdapterSource['options'] };
};

/** N: 1, 2 (bug); T: 3 (story), 4 (bug), 5 (bug, restricted); other project: 6 (T, bug). */
function filterDump(dir: string): void {
  writeDump(
    dir,
    [
      issue(1),
      issue(2, { issuetype: 'Bug', included_by: ['N', 'subtask:FAV-1'] }),
      issue(3, { included_by: ['T'] }),
      issue(4, { issuetype: 'Bug', included_by: ['T'] }),
      issue(5, { issuetype: 'Bug', included_by: ['T'], labels: ['gizli'] }),
      issue(6, {
        issuetype: 'Bug',
        included_by: ['T'],
        project: { key: 'OTO', name: 'Diğer' },
        key: 'OTO-6',
      }),
    ],
    [
      page(1, { linked_from: ['FAV-1'] }),
      page(2, { linked_from: ['FAV-3'] }),
      page(3, { linked_from: ['FAV-5'] }),
      page(4, { linked_from: ['FAV-3', 'FAV-4'] }),
    ],
  );
}

describe('dump filter (K-205)', () => {
  const signal = new AbortController().signal;
  const ids = (entries: { documentId: string }[]): string[] =>
    entries.map((e) => e.documentId.split('/')[2]!).sort();

  it('jira: clauses are OR-ed, fields AND-ed; the rest is listed as outside, not dropped', async () => {
    const root = tempDir('kb-dump-');
    const dir = path.join(root, 'd');
    filterDump(dir);
    const jira = new JiraDumpAdapter({ roots: [root] });
    const stage1 = await jira.enumerate(filtered('jira', dir, STAGE1), signal);
    expect(stage1.complete).toBe(true);
    expect(ids(stage1.entries)).toEqual(['10001', '10002', '10004', '10005', '10006']);
    expect(ids(stage1.outside ?? [])).toEqual(['10003']);
    // The restricted one is still a skip (revocation works inside the filter).
    expect(stage1.entries.find((e) => e.documentId.endsWith('10005'))!.skip).toBe('restricted');

    const project = await jira.enumerate(
      filtered('jira', dir, { includedBy: ['T'], projects: ['OTO'] }),
      signal,
    );
    expect(ids(project.entries)).toEqual(['10006']);
    const none = await jira.enumerate(SOURCE('jira', dir), signal);
    expect(ids(none.entries)).toHaveLength(6);
    expect(none.outside).toBeUndefined();
  });

  it('confluence: only pages linked from the filtered, unrestricted Jira records', async () => {
    const root = tempDir('kb-dump-');
    const dir = path.join(root, 'd');
    filterDump(dir);
    const confluence = new ConfluenceDumpAdapter({ roots: [root] });
    const listed = await confluence.enumerate(filtered('confluence', dir, STAGE1), signal);
    expect(listed.complete).toBe(true);
    expect(ids(listed.entries)).toEqual(['500001', '500004']);
    expect(ids(listed.outside ?? [])).toEqual(['500002', '500003']);
    // The Jira side incomplete: the linked set is partial, so nothing may be deleted.
    appendFileSync(path.join(dir, 'jira.jsonl'), '{bozuk\n');
    const partial = await confluence.enumerate(filtered('confluence', dir, STAGE1), signal);
    expect(partial.complete).toBe(false);
    expect(partial.gaps).toContain('linked_set_incomplete');
  });

  it('chunk size for the estimate is configurable (K-206), default 12 000', async () => {
    const { chunksOf, DEFAULT_CHUNK_CHARS } = await import('../src/knowledge/estimate.ts');
    expect(DEFAULT_CHUNK_CHARS).toBe(12_000);
    expect(chunksOf(11_999)).toBe(1);
    expect(chunksOf(12_001)).toBe(2);
    expect(chunksOf(12_001, 3000)).toBe(5);
    expect(estimateCost('subscription', 1, 2, 12_000).basis).toContain('12000');
  });
});

describe('knowledge: dump filter through the routes (K-205)', () => {
  const patch = (ctx: Ctx, id: string, payload: object) =>
    ctx.app.inject({ method: 'PATCH', url: `/api/knowledge/sources/${id}`, payload });

  it('widening adds without deleting; narrowing holds; confirmation deletes; restricted always leaves', async () => {
    const ctx = await setup();
    filterDump(ctx.dir);
    const res = await post(ctx.app, '/api/knowledge/sources', {
      kind: 'jira',
      name: 'Döküm jira',
      location: { type: 'dump', path: ctx.dir },
      scope: 'dump-jira',
      area: 'company_general',
      contentPolicy: 'external_model_allowed',
      options: { filter: STAGE1 },
    });
    expect(res.statusCode, res.body).toBe(201);
    const source = KnowledgeSource.parse(res.json());
    expect(source.options.filter).toEqual(STAGE1);
    const bank = 'tst-dump-jira';

    const plan = await preview(ctx, source.id);
    expect(plan.counts).toMatchObject({
      new: 4,
      filteredOut: 1,
      deleted: 0,
      skipped: { restricted: 1 },
    });
    const first = await sync(ctx, source.id);
    expect(first.status).toBe('completed');
    expect(ctx.hs.docIds(bank).map((d) => d.split('/')[2])).toEqual([
      '10001',
      '10002',
      '10004',
      '10006',
    ]);

    // Widened to everything: the outside record arrives; nothing is deleted.
    expect((await patch(ctx, source.id, { options: { filter: [{}] } })).statusCode).toBe(200);
    const wide = await preview(ctx, source.id);
    expect(wide.counts).toMatchObject({ new: 1, unchanged: 4, deleted: 0, deleteHeld: 0 });
    await sync(ctx, source.id);
    expect(ctx.hs.docIds(bank)).toHaveLength(5);

    // Narrowed to N only: the three T documents in the bank are held, not deleted.
    expect(
      (await patch(ctx, source.id, { options: { filter: { includedBy: ['N'] } } })).statusCode,
    ).toBe(200);
    const narrow = await preview(ctx, source.id);
    expect(narrow.counts).toMatchObject({
      deleted: 0,
      deleteHeld: 3,
      filteredOut: 4,
      unchanged: 2,
    });
    const held = await sync(ctx, source.id);
    expect(held.counts.deleted).toBe(0);
    expect(ctx.hs.docIds(bank)).toHaveLength(5);

    // An outside record becomes restricted: revoked without any confirmation.
    const records = [
      issue(1),
      issue(2, { issuetype: 'Bug', included_by: ['N', 'subtask:FAV-1'] }),
      issue(3, { included_by: ['T'], labels: ['restricted'] }),
      issue(4, { issuetype: 'Bug', included_by: ['T'] }),
      issue(5, { issuetype: 'Bug', included_by: ['T'], labels: ['gizli'] }),
      issue(6, {
        issuetype: 'Bug',
        included_by: ['T'],
        project: { key: 'OTO', name: 'Diğer' },
        key: 'OTO-6',
      }),
    ];
    writeDump(ctx.dir, records, []);
    const revoked = await sync(ctx, source.id);
    // K-213: a revocation counts as a restricted skip, not as a delete.
    expect(revoked.counts).toMatchObject({ deleted: 0, deleteHeld: 2 });
    expect(revoked.counts.skipped.restricted).toBe(1);
    expect(ctx.hs.docIds(bank)).toHaveLength(4);

    // Confirmed: the held documents leave.
    const confirmed = await post(ctx.app, `/api/knowledge/sources/${source.id}/sync`, {
      allowMassDelete: true,
    });
    expect(confirmed.statusCode, confirmed.body).toBe(202);
    await ctx.app.studio.knowledge!.engine.settled();
    expect(ctx.hs.docIds(bank).map((d) => d.split('/')[2])).toEqual(['10001', '10002']);
  });

  it('confluence follows the filtered Jira set; a filter on a directory source is refused', async () => {
    const ctx = await setup();
    filterDump(ctx.dir);
    const res = await post(ctx.app, '/api/knowledge/sources', {
      kind: 'confluence',
      name: 'Döküm confluence',
      location: { type: 'dump', path: ctx.dir },
      scope: 'dump-confluence',
      area: 'domain_knowledge',
      contentPolicy: 'external_model_allowed',
      options: { filter: STAGE1 },
    });
    expect(res.statusCode, res.body).toBe(201);
    const run = await sync(ctx, KnowledgeSource.parse(res.json()).id);
    expect(run.counts).toMatchObject({ new: 2, filteredOut: 2 });
    expect(ctx.hs.docIds('tst-dump-confluence').map((d) => d.split('/')[2])).toEqual([
      '500001',
      '500004',
    ]);
    expectApiError(
      await post(ctx.app, '/api/knowledge/sources', {
        kind: 'markdown',
        name: 'x',
        location: { type: 'directory', path: tempDir('kb-md2-') },
        collection: 'filt',
        scope: 'x-md',
        area: 'domain_knowledge',
        contentPolicy: 'external_model_allowed',
        options: { filter: { includedBy: ['N'] } },
      }),
      400,
      'validation_failed',
    );
  });
});
