import { describe, expect, it } from 'vitest';
import {
  JIRA_CONTENT_HASH_VERSION,
  JIRA_MARKDOWN_MAX,
  JiraSourceDocument,
  SourceRef,
} from '@studio/contracts';
import type { JiraIssue, JiraIssueRead } from '@studio/contracts';
import {
  adfToMarkdown,
  cutMarkdown,
  descriptionToMarkdown,
  escapeMarkdown,
  plainToMarkdown,
  textToMarkdown,
  wikiToMarkdown,
} from '../src/jira/markdown.ts';
import { PersonMasker } from '../src/jira/pii.ts';
import {
  contentChanged,
  contentHashOf,
  jiraSourceRef,
  toSourceDocument,
} from '../src/jira/source.ts';
import { adfToText, sanitizeJiraText } from '../src/jira/text.ts';
import { CANARY, RICH_ADF, RICH_WIKI, doc, h, p, ul } from './jira-helpers.ts';

type Adf = Record<string, unknown>;
const text = (value: string, marks: Adf[] = []): Adf => ({ type: 'text', text: value, marks });
const para = (...content: Adf[]): Adf => ({ type: 'paragraph', content });
const md = (...content: Adf[]): string => adfToMarkdown(doc(...content)).markdown;

describe('ADF → Markdown', () => {
  it('başlık düzeyleri, sondaki # kaçışı', () => {
    expect(md(h('Bir', 1), h('Altı', 6), h('Fazla', 9))).toBe(
      '# Bir\n\n###### Altı\n\n###### Fazla',
    );
    expect(md(h('C #'))).toBe('### C \\#');
  });

  it('iç içe madde ve sıralı listeler, görev listesi', () => {
    expect(adfToMarkdown(RICH_ADF).markdown).toContain(
      '- Birinci madde\n  1. İç madde\n- 1\\. sayı ile başlayan madde',
    );
    expect(
      md({
        type: 'orderedList',
        attrs: { order: 3 },
        content: [
          { type: 'listItem', content: [p('üç')] },
          { type: 'listItem', content: [p('dört'), ul('alt')] },
        ],
      }),
    ).toBe('3. üç\n4. dört\n   - alt');
    expect(
      md({
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { state: 'DONE' }, content: [text('bitti')] },
          { type: 'taskItem', attrs: { state: 'TODO' }, content: [text('[x] sahte kutu')] },
        ],
      }),
    ).toBe('- [x] bitti\n- [ ] \\[x\\] sahte kutu');
  });

  it('tablo: başlık satırı, ayraç, hücredeki | kaçışı, eksik hücre', () => {
    const table = {
      type: 'table',
      content: [
        {
          type: 'tableRow',
          content: [
            { type: 'tableHeader', content: [p('A')] },
            { type: 'tableHeader', content: [p('B')] },
          ],
        },
        { type: 'tableRow', content: [{ type: 'tableCell', content: [p('x | y'), p('ikinci')] }] },
      ],
    };
    expect(md(table)).toBe('| A | B |\n| --- | --- |\n| x \\| y ikinci |  |');
  });

  it('kod: dil, ters tırnak çiti, geçersiz dil atılır, içerik kaçışsız ama maskeli', () => {
    const code = (language: string, value: string): Adf => ({
      type: 'codeBlock',
      attrs: { language },
      content: [text(value)],
    });
    expect(md(code('ts', 'let a = *b*;'))).toBe('```ts\nlet a = *b*;\n```');
    expect(md(code('x"onload', '``` içerik'))).toBe('````\n``` içerik\n````');
    const secret = md(code('sh', `curl -H "Authorization: Bearer ${CANARY.token}"`));
    expect(secret).not.toContain(CANARY.token);
    expect(md(para(text('a`b', [{ type: 'code' }])))).toBe('a\\`b');
  });

  it('bahsetme, durum, tarih, ek, kart', () => {
    expect(
      md(
        para(
          { type: 'mention', attrs: { id: '1', text: '@Ayşe' } },
          text(' '),
          { type: 'mention', attrs: { id: '2' } },
          text(' '),
          { type: 'status', attrs: { text: 'ONAY' } },
          text(' '),
          { type: 'date', attrs: { timestamp: '1765843200000' } },
          text(' '),
          { type: 'mediaInline', attrs: {} },
          text(' '),
          { type: 'inlineCard', attrs: { url: 'https://kart.example.test/a' } },
        ),
      ),
    ).toBe(
      // K-116: a mention without the issue's people is `[maskeli:kişi]`; the name never survives.
      '@\\[maskeli:kişi\\] @kullanıcı \\[ONAY\\] 2025-12-16 (ek) [https://kart.example.test/a](https://kart.example.test/a)',
    );
  });

  it('paneller ve genişletmeler alıntı / kalın başlık olur', () => {
    expect(md({ type: 'panel', attrs: { panelType: 'error' }, content: [p('Bozuk')] })).toBe(
      '> **Hata:**\n>\n> Bozuk',
    );
    expect(md({ type: 'panel', attrs: { panelType: '<b>x</b>' }, content: [p('a')] })).toBe(
      '> **Not:**\n>\n> a',
    );
    expect(md({ type: 'expand', attrs: { title: 'Ayrıntı *' }, content: [p('iç')] })).toBe(
      '**Ayrıntı \\***\n\niç',
    );
    expect(md({ type: 'blockquote', content: [p('a'), p('b')] })).toBe('> a\n>\n> b');
  });

  it('Jira metnindeki Markdown işaretleri kaçışlanır: ham HTML, resim, bağlantı, başlık, liste', () => {
    const out = md(
      p('# başlık değil'),
      p('1. liste değil'),
      p('- madde değil'),
      p('> alıntı değil'),
      p(
        '<img src=x onerror=alert(1)> ![r](https://x.test/a.png) [b](https://x.test) &lt; | ~~ _ `',
      ),
      p('==='),
    );
    expect(out).toBe(
      [
        '\\# başlık değil',
        '1\\. liste değil',
        '\\- madde değil',
        '\\> alıntı değil',
        '\\<img src=x onerror=alert(1)\\> !\\[r\\](https://x.test/a.png) \\[b\\](https://x.test) \\&lt; \\| \\~\\~ \\_ \\`',
        '\\===',
      ].join('\n\n'),
    );
    expect(escapeMarkdown('a*b_c')).toBe('a\\*b\\_c');
  });

  it('bağlantı yalnız http(s): javascript, data, mailto metin kalır; adres temizlenir ve kodlanır', () => {
    const link = (href: string, label = 'tık'): string =>
      md(para(text(label, [{ type: 'link', attrs: { href } }])));
    expect(link('javascript:alert(1)')).toBe('tık');
    expect(link('data:text/html,<b>')).toBe('tık');
    expect(link('mailto:a@b.test')).toBe('tık');
    expect(link('https://x.test/a b(c)')).toBe('[tık](https://x.test/a%20b%28c%29)');
    expect(link(`https://x.test/?token=${CANARY.token}`)).not.toContain(CANARY.token);
    expect(link('https://x.test/', '')).toBe('');
    expect(
      md(para(text('', []), { type: 'inlineCard', attrs: { url: 'javascript:alert(1)' } })),
    ).toBe('javascript:alert(1)');
  });

  it('iki biçimli parçaya bölünmüş gizli değer de maskelenir (blok düz metne düşer)', () => {
    const out = adfToMarkdown(
      doc(
        para(text('password: '), text(CANARY.password, [{ type: 'strong' }])),
        para(text(`Hesap ${CANARY.email}`)),
        para(text('api token='), text(CANARY.token, [{ type: 'em' }])),
      ),
    );
    expect(out.markdown).not.toContain(CANARY.password);
    expect(out.markdown).not.toContain(CANARY.email);
    expect(out.markdown).not.toContain(CANARY.token);
    expect(out.redactions).toBeGreaterThanOrEqual(3);
  });

  it('görünmez ve yön değiştiren karakterler silinir', () => {
    expect(md(p('Gizli\u200b karakter\u202e içeren \u{E0041}\u{E0042}satır\uFE0F'))).toBe(
      'Gizli karakter içeren satır',
    );
  });

  it('kötü niyetli girdi: derin iç içelik yığını taşırmaz, düğüm bütçesi aşılınca kesilir', () => {
    let deep: Adf = p('dip');
    for (let i = 0; i < 5000; i += 1) deep = { type: 'blockquote', content: [deep] };
    const result = adfToMarkdown(doc(deep));
    expect(result.truncated).toBe(true);
    const wide = doc(...Array.from({ length: 30_000 }, (_, i) => p(`p${i}`)));
    const started = performance.now();
    const many = adfToMarkdown(wide);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(many.truncated).toBe(true);
    expect(adfToMarkdown(null).markdown).toBe('');
    expect(
      adfToMarkdown({ type: 'doc', content: [null, 3, 'x', { type: 'paragraph', content: 'x' }] })
        .markdown,
    ).toBe('');
  });

  it('büyük girdi: çıktı JIRA_MARKDOWN_MAX ile sınırlı, açık kod çiti kapatılır', () => {
    const big = adfToMarkdown(
      doc(p('giriş'), { type: 'codeBlock', attrs: {}, content: [text('x\n'.repeat(60_000))] }),
    );
    expect(big.truncated).toBe(true);
    expect(big.markdown.length).toBeLessThanOrEqual(JIRA_MARKDOWN_MAX);
    expect(big.markdown.endsWith('```\n\n…')).toBe(true);
    const fences = big.markdown.split('\n').filter((line) => line.startsWith('```'));
    expect(fences).toHaveLength(2);
    const huge = adfToMarkdown(doc(p('a'.repeat(1_000_000))));
    expect(huge.truncated).toBe(true);
    expect(huge.markdown.length).toBeLessThanOrEqual(JIRA_MARKDOWN_MAX);
  });
});

describe('Wiki → Markdown', () => {
  it('başlık, liste, tablo, kod, panel, alıntı, bahsetme, ek, bağlantılar', () => {
    const out = wikiToMarkdown(RICH_WIKI).markdown;
    expect(out).toContain('## Özet # başlık');
    expect(out).toContain(
      '**Kalın** ve *eğik*, `kod`, [belge](https://docs.example.test/odeme), kötü @kullanıcı',
    );
    expect(out).not.toContain('javascript');
    expect(out).toContain('- Birinci madde\n    1. İç madde');
    expect(out).toContain(
      '| Alan | Değer |\n| --- | --- |\n| Tutar | [bağ](https://x.example.test/) |',
    );
    expect(out).toContain('````js\nconst a = "```";\n````');
    expect(out).toContain('> **Dikkat**\n>\n> Canlıda denemeyin.');
    expect(
      wikiToMarkdown(
        'bq. alıntı\n{quote}\nuzun alıntı\n{quote}\n----\n!ekran.png|thumbnail! -silindi- +altı+ ??kaynak??',
      ).markdown,
    ).toBe('> alıntı\n\n> uzun alıntı\n\n---\n\n(ek: ekran.png) ~~silindi~~ altı *kaynak*');
    expect(wikiToMarkdown('satır bir\\\\satır iki\n\\*yıldız\\* e-posta 2026-12-10').markdown).toBe(
      'satır bir\\\nsatır iki\\\n\\*yıldız\\* e-posta 2026-12-10',
    );
    expect(wikiToMarkdown('*** çok derin seviye\n* bir').markdown).toBe(
      '- çok derin seviye\n- bir',
    );
  });

  it('kötü niyetli wiki girdisi doğrusal sürede biter', () => {
    const patterns = [
      '*a '.repeat(300_000),
      '['.repeat(1_000_000),
      '{{'.repeat(500_000),
      '!x '.repeat(300_000),
      `* ${' '.repeat(500_000)}\u2028x`,
      `h1. ${' '.repeat(500_000)}\u2028x`,
      '{code:'.repeat(150_000),
      '|'.repeat(1_000_000),
      '-'.repeat(1_000_000),
      '_*-+'.repeat(250_000),
    ];
    for (const input of patterns) {
      const started = performance.now();
      const out = wikiToMarkdown(input);
      expect(performance.now() - started, input.slice(0, 12)).toBeLessThan(1500);
      expect(out.markdown.length).toBeLessThanOrEqual(JIRA_MARKDOWN_MAX);
    }
  });

  it('kod bloğundaki ve metindeki gizli değerler maskelenir', () => {
    const out = wikiToMarkdown(
      `{code}\nexport TOKEN=${CANARY.atlassianToken}\n{code}\nŞifre: ${CANARY.password} [bağ|https://x.test/?password=${CANARY.password}]`,
    );
    expect(out.markdown).not.toContain(CANARY.atlassianToken);
    expect(out.markdown).not.toContain(CANARY.password);
  });
});

describe('Markdown kişisel veri maskelemesi (K-116, kol C ile aynı maskeleyiciler)', () => {
  // Valid by their check digits (pii.ts): TCKN 10000000146, IBAN TR33 0006 1005 1978 6457 8413 26.
  const PII = {
    phone: '0532 123 45 67',
    plate: '34 ABC 123',
    tckn: '10000000146',
    iban: 'TR33 0006 1005 1978 6457 8413 26',
    email: 'ayse.yilmaz@ornek.test',
  };
  const piiLine = `Tel ${PII.phone}, plaka ${PII.plate}, TCKN ${PII.tckn}, IBAN ${PII.iban}, ${PII.email}`;
  const expectMasked = (out: string): void => {
    for (const value of Object.values(PII)) expect(out, value).not.toContain(value);
    for (const kind of ['telefon', 'plaka', 'tckn', 'iban', 'e-posta'])
      expect(out, kind).toContain(`\\[maskeli:${kind}\\]`);
  };

  it('ADF: telefon, plaka, TCKN, IBAN, e-posta düz metinle aynı maskelenir (biçimli parçalar da)', () => {
    const out = adfToMarkdown(
      doc(
        para(text(piiLine)),
        para(text('Tel '), text('0532 123', [{ type: 'strong' }]), text(' 45 67')),
        { type: 'codeBlock', attrs: {}, content: [text(`iban=${PII.iban}`)] },
        h(`Başlık ${PII.tckn}`),
      ),
    );
    expectMasked(out.markdown);
    expect(out.markdown).not.toContain('0532 123');
    expect(out.markdown).toContain('iban=[maskeli:iban]');
    expect(out.redactions).toBeGreaterThanOrEqual(8);
  });

  it('wiki ve Cloud düz metni de aynı maskelenir', () => {
    expectMasked(wikiToMarkdown(`h2. Müşteri\n* ${piiLine}\n|| A ||\n| ${PII.tckn} |`).markdown);
    expectMasked(plainToMarkdown(piiLine).markdown);
  });

  it('bahsetme: kişi maskeleyicisiyle düz metindeki aynı `Kişi-…`; adı geçen ad da maskelenir', () => {
    const description = doc(
      para(
        text('Sorumlu '),
        { type: 'mention', attrs: { id: 'a1', text: '@Ayşe Test Yılmaz' } },
        text(' — '),
        text('Ayşe Test Yılmaz', [{ type: 'strong' }]),
        text(' onayladı'),
      ),
      {
        type: 'table',
        content: [
          { type: 'tableRow', content: [{ type: 'tableCell', content: [p('Ayşe Test Yılmaz')] }] },
        ],
      },
    );
    const salt = 'bağlantı\nMOB-1';
    const plainPeople = new PersonMasker(salt);
    const plain = sanitizeJiraText(adfToText(description, plainPeople), 20_000, {
      people: plainPeople,
    }).text;
    const people = new PersonMasker(salt);
    const out = adfToMarkdown(description, people).markdown;
    expect(out).not.toContain('Ayşe');
    expect(out).not.toContain('Yılmaz');
    const token = plain.match(/Kişi-[0-9a-f]{6}/)![0];
    expect(out).toContain(`@${token}`);
    expect(out.split(token).length - 1).toBe(plain.split(token).length - 1);
    // Without the masker the name still never appears.
    const bare = adfToMarkdown(description).markdown;
    expect(bare).toContain('@\\[maskeli:kişi\\]');
    expect(bare).not.toContain('@Ayşe');
    // Wiki `[~user]` is never a name.
    expect(wikiToMarkdown('[~ayse.yilmaz] bakacak', people).markdown).toBe('@kullanıcı bakacak');
    expect(descriptionToMarkdown(description, 'adf', people).markdown).toBe(out);
  });
});

describe('Düz metin ve açıklama', () => {
  it('Cloud düz metni kaçışlı, satırlar sert kırılım', () => {
    expect(plainToMarkdown('# a\n*b*\n\n1. c').markdown).toBe('\\# a\\\n\\*b\\*\n\n1\\. c');
    expect(descriptionToMarkdown(null, 'none').markdown).toBe('');
    expect(descriptionToMarkdown('x', 'adf').markdown).toBe('');
    expect(textToMarkdown('<b>\n')).toBe('\\<b\\>');
    expect(textToMarkdown('*'.repeat(25_000)).length).toBeLessThanOrEqual(JIRA_MARKDOWN_MAX);
  });

  it('cutMarkdown satırda keser, alıntı içindeki açık çiti kapatır', () => {
    const quoted = `> \`\`\`\n${'> x\n'.repeat(100)}`;
    const cut = cutMarkdown(quoted, 300);
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut.endsWith('> ```\n\n…')).toBe(true);
    expect(cutMarkdown('kısa', 300)).toBe('kısa');
  });
});

/* ------------------------------------------------------ özet sürümü + kaynak */

const issue: JiraIssue = {
  connectionId: '11111111-1111-4111-8111-111111111111',
  key: 'MOB-1',
  projectKey: 'MOB',
  url: 'https://ornek.atlassian.net/browse/MOB-1',
  summary: 'Giriş',
  description: 'Açıklama',
  descriptionFormat: 'adf' as const,
  status: 'To Do',
  issueType: 'Story',
  priority: 'High',
  labels: ['a'],
  components: [],
  fixVersions: [],
  created: '2026-12-01T09:00:00.000+0000',
  updated: '2026-12-10T09:00:00.000+0000',
  attachments: [],
  counts: { subtasks: 1, links: 0, attachments: 0 },
  relatedKeys: { subtasks: [], links: [] },
  redactions: 0,
  truncated: false,
  issueId: '10042',
  sourceId: 'jira:ornek.atlassian.net:10042',
  project: { key: 'MOB', id: '10000', name: 'Mobil' },
  resolution: null,
  resolutionDate: null,
  parent: { key: 'MOB-5', isEpic: true },
  customFields: [{ id: 'customfield_10060', name: 'Not', text: 'n' }],
  descriptionMarkdown: 'Açıklama',
  accessScope: {
    connectionId: '11111111-1111-4111-8111-111111111111',
    siteOrigin: 'https://ornek.atlassian.net',
    projectKey: 'MOB',
    securityLevel: null,
    commentVisibilityFiltered: false,
  },
};
const criterion = {
  id: 'AC-0123456789',
  issueKey: 'MOB-1',
  kind: 'explicit' as const,
  sourceField: 'description',
  sourceLabel: 'Açıklama',
  text: 'Giriş yapılır',
  order: 0,
  rationale: null,
};
function readOf(
  over: Partial<JiraIssueRead> = {},
  issueOver: Partial<JiraIssue> = {},
): JiraIssueRead {
  const i = { ...issue, ...issueOver };
  const hash = contentHashOf(i, [criterion]);
  return {
    id: '22222222-2222-4222-8222-222222222222',
    connectionId: issue.connectionId,
    issueKey: 'MOB-1',
    conversationId: null,
    readAt: '2026-12-19T10:00:00.000Z',
    jiraUpdated: i.updated,
    contentHash: hash,
    issue: i,
    criteria: [criterion],
    questions: [],
    environment: { status: 'not_requested', requested: null, environmentId: null, candidates: [] },
    previousReadId: null,
    changedSincePrevious: false,
    focusChangedFrom: null,
    revision: {
      jiraUpdated: i.updated,
      contentHash: hash,
      readId: '22222222-2222-4222-8222-222222222222',
      previousReadId: null,
      hashVersion: JIRA_CONTENT_HASH_VERSION,
    },
    ...over,
  };
}

describe('İçerik özeti (K-118)', () => {
  it('yalnız Jira kaynaklı anlamsal alanlar: Markdown, sayaç, adres, erişim kapsamı özeti değiştirmez', () => {
    const base = contentHashOf(issue, [criterion]);
    expect(
      contentHashOf(
        {
          ...issue,
          descriptionMarkdown: 'başka',
          redactions: 5,
          truncated: true,
          url: 'https://x/browse/MOB-1',
          accessScope: { ...issue.accessScope!, securityLevel: 'x' },
          connectionId: '33333333-3333-4333-8333-333333333333',
          updated: '2027-01-01T00:00:00.000+0000',
        },
        [criterion],
      ),
    ).toBe(base);
    for (const change of [
      { summary: 'Yeni' },
      { resolution: { name: 'Done' } },
      { parent: { key: 'MOB-9', isEpic: true } },
      { customFields: [] },
      { labels: [] },
    ])
      expect(contentHashOf({ ...issue, ...change }, [criterion]), JSON.stringify(change)).not.toBe(
        base,
      );
    expect(contentHashOf(issue, [{ ...criterion, text: 'başka' }])).not.toBe(base);
  });

  it('sürümleri farklı okumalar Jira updated ile karşılaştırılır', () => {
    const now = readOf();
    const old = readOf({ contentHash: 'd'.repeat(64), revision: null });
    expect(contentChanged(old, now)).toBe(false);
    expect(JIRA_CONTENT_HASH_VERSION).toBe(4);
    // v1 (pre-0011), v2 (FAZ7-B, unmasked personal data) and v3 (before G-03's wider masking)
    // reads against a v4 read: not comparable by hash, Jira `updated` decides — the same stamp
    // is "not changed".
    for (const hashVersion of [1, 2, 3]) {
      const legacy = readOf({
        contentHash: 'd'.repeat(64),
        revision: { ...now.revision!, contentHash: 'd'.repeat(64), hashVersion },
      });
      expect(contentChanged(legacy, now), `v${hashVersion}`).toBe(false);
      expect(contentChanged(now, legacy), `v${hashVersion} ters`).toBe(false);
      expect(
        contentChanged({ ...legacy, jiraUpdated: '2026-12-01T00:00:00.000+0000' }, now),
        `v${hashVersion} güncellendi`,
      ).toBe(true);
    }
    expect(
      contentChanged(
        readOf({
          contentHash: 'd'.repeat(64),
          revision: null,
          jiraUpdated: '2026-12-01T00:00:00.000+0000',
        }),
        now,
      ),
    ).toBe(true);
    expect(contentChanged(now, readOf({}, { summary: 'Yeni' }))).toBe(true);
    expect(contentChanged(now, readOf())).toBe(false);
  });
});

describe('toSourceDocument (saf)', () => {
  const connection = { id: issue.connectionId, contentPolicy: 'local_only' as const };

  it('okumadan sözleşmeye uyan belge; ilişkiler verilirse eklenir, kısıtlı yorum kapsamı işaretler', () => {
    const r = readOf();
    const doc = toSourceDocument(r, connection, {
      connectionId: issue.connectionId,
      issueKey: 'MOB-1',
      comments: [],
      commentsTotal: 2,
      subtasks: [
        {
          key: 'MOB-2',
          summary: 's',
          status: null,
          issueType: null,
          relation: 'subtask',
          direction: 'subtask',
        },
      ],
      links: [
        {
          key: 'MOB-3',
          summary: 's',
          status: null,
          issueType: null,
          relation: 'blocks',
          direction: 'outward',
        },
      ],
      truncated: { comments: false, subtasks: false, links: false },
      questions: [],
      redactions: 0,
      restrictedCommentsHidden: 2,
    });
    expect(JiraSourceDocument.parse(doc)).toEqual(doc);
    expect(doc).toMatchObject({
      sourceId: issue.sourceId,
      contentPolicy: 'local_only',
      accessScope: { commentVisibilityFiltered: true },
      links: {
        subtasks: [{ key: 'MOB-2', relation: 'subtask', direction: 'subtask' }],
        related: [{ key: 'MOB-3', relation: 'blocks', direction: 'outward' }],
      },
      acceptanceCriteria: [{ id: criterion.id, text: criterion.text, origin: 'explicit' }],
    });
    expect(doc.markdown).toBe(
      [
        '# MOB-1 · Giriş',
        [
          '- Proje: Mobil (MOB)',
          '- Tür: Story',
          '- Durum: To Do',
          '- Öncelik: High',
          '- Üst kayıt: MOB-5 (epic)',
          '- Etiketler: a',
          '- Güncellendi: 2026-12-10T09:00:00.000+0000',
          '- Kaynak: https://ornek.atlassian.net/browse/MOB-1',
        ].join('\n'),
        '## Açıklama\n\nAçıklama',
        '## Kabul kriterleri\n\n1. Giriş yapılır (AC-0123456789, explicit)',
        '## Özel alanlar\n\n- **Not:** n',
      ].join('\n\n'),
    );
    // Another issue's related data is ignored.
    expect(toSourceDocument(r, connection, undefined).links).toEqual({ subtasks: [], related: [] });
  });

  it('okuma ortak kaynak başvurusu (SourceRef) olur ve belgeye eklenir (K-160)', () => {
    const r = readOf();
    const ref = jiraSourceRef(r)!;
    expect(SourceRef.parse(ref)).toEqual(ref);
    expect(ref).toEqual({
      kind: 'jira',
      id: issue.sourceId,
      title: 'MOB-1 · Giriş',
      uri: 'https://ornek.atlassian.net/browse/MOB-1',
      revision: r.contentHash,
      retrievedAt: r.readAt,
    });
    expect(toSourceDocument(r, connection).ref).toEqual(ref);
    // No stable identity: no reference. A non-http address is not a link.
    expect(jiraSourceRef(readOf({}, { sourceId: null }))).toBeNull();
    expect(jiraSourceRef(readOf({}, { url: 'javascript:alert(1)' }))!.uri).toBeUndefined();
    expect(jiraSourceRef(readOf({}, { summary: 'x'.repeat(400) }))!.title).toHaveLength(300);
  });

  it('kaynak kimliği olmayan okuma ya da başka bağlantı reddedilir', () => {
    expect(() => toSourceDocument(readOf({}, { sourceId: null }), connection)).toThrow(
      /yeniden okuyun/,
    );
    expect(() =>
      toSourceDocument(readOf(), { ...connection, id: '44444444-4444-4444-8444-444444444444' }),
    ).toThrow();
  });
});
