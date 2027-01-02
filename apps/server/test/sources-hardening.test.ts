import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { ExecutionEventInput, RunSource } from '@studio/contracts';
import { solidPng } from '../../../tests/fixtures/design-mock/server.ts';
import { readAttachment } from '../src/sources/attachment.ts';
import { AttachmentReader, ReaderFailure } from '../src/sources/attachment-reader.ts';
import type { ReadAttachment } from '../src/sources/attachment-reader.ts';
import { FigmaClient } from '../src/sources/figma.ts';
import { fetchImage, guardedLookup, isPublicAddress } from '../src/sources/design-http.ts';
import type { AddressResolver } from '../src/sources/design-http.ts';
import { DesignTokens, SourcesService } from '../src/sources/service.ts';
import type { SourceReading, SourcesServiceDeps } from '../src/sources/service.ts';
import { SourceError } from '../src/sources/types.ts';
import type { IssueAttachment, IssueSourceMaterial } from '../src/sources/types.ts';
import { STRINGS_MAX } from '../src/sources/xlsx.ts';
import { xmlEvents, XML_TAG_MAX } from '../src/sources/xml.ts';
import { ZeplinClient } from '../src/sources/zeplin.ts';
import { onCleanup, tempDir } from './helpers.ts';
import { MemoryJiraSecrets } from './jira-helpers.ts';
import { docxOf, pdfOf, wp, xlsxOf, zipOf } from './sources-helpers.ts';

/*
 * The review of the sources module (K-442, K-443): a hostile or broken file costs its own source
 * and a bounded time, never the server's thread and never the issue's other sources.
 */

const HANGING = new URL('./sources-hanging-reader.ts', import.meta.url);

const timed = async <T>(work: () => Promise<T> | T): Promise<{ ms: number; value: T | Error }> => {
  const startedAt = performance.now();
  let value: T | Error;
  try {
    value = await work();
  } catch (err) {
    value = err as Error;
  }
  return { ms: performance.now() - startedAt, value };
};

const events = (xml: string) => [...xmlEvents(xml)];

describe('Y1: the XML tokenizer takes linear time', () => {
  it('reads attributes as before: both quotes, spaces around "=", prefixes, entities', () => {
    expect(
      events(`<w:p w:val="a&amp;b" x = 'c "d"' r:id="rId1" bare e="" / ><t xml:space="preserve"/>`),
    ).toEqual([
      {
        type: 'open',
        name: 'p',
        attrs: { val: 'a&b', x: 'c "d"', id: 'rId1', e: '' },
        empty: false,
      },
      { type: 'open', name: 't', attrs: { space: 'preserve' }, empty: true },
      { type: 'close', name: 't' },
    ]);
    // An open quote ends the attributes; a name without a quoted value is skipped.
    expect(events('<a b=c d="1" e="open>')[0]).toMatchObject({ attrs: { d: '1' } });
  });

  it('a tag body just under the limit is read in a few milliseconds, whatever it holds', () => {
    for (const filler of ['a', 'a ', ' ', 'a=', 'a = ', '/', "a='", 'a="x" ']) {
      const body = filler.repeat(Math.floor((XML_TAG_MAX - 16) / filler.length));
      const { ms, value } = timedSync(() => events(`<c ${body}>`));
      expect(value, filler).not.toBeInstanceOf(Error);
      expect(ms, `dolgu ${JSON.stringify(filler)}`).toBeLessThan(500);
    }
  });

  it('a 200 KB tag body ends at once, as a damaged document', () => {
    const { ms, value } = timedSync(() => events(`<c ${'a'.repeat(200_000)}>`));
    expect(ms).toBeLessThan(500);
    expect(value).toBeInstanceOf(SourceError);
    expect((value as SourceError).reason).toBe('damaged');
    // The same for an end tag and a processing instruction.
    expect(() => events(`</c${' '.repeat(XML_TAG_MAX)}>`)).toThrow(SourceError);
    expect(() => events(`<?x ${'a'.repeat(XML_TAG_MAX)}?>`)).toThrow(SourceError);
  });
});

function timedSync<T>(work: () => T): { ms: number; value: T | Error } {
  const startedAt = performance.now();
  let value: T | Error;
  try {
    value = work();
  } catch (err) {
    value = err as Error;
  }
  return { ms: performance.now() - startedAt, value };
}

/** A workbook whose first sheet holds one cell tag with a body of `bytes` and no "=". */
const hostileWorkbook = (bytes: number): Buffer =>
  zipOf([
    ['[Content_Types].xml', '<?xml version="1.0"?><Types/>'],
    [
      'xl/workbook.xml',
      '<workbook xmlns:r="r"><sheets><sheet name="Sayfa" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ],
    [
      'xl/_rels/workbook.xml.rels',
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    ],
    [
      'xl/worksheets/sheet1.xml',
      `<worksheet><sheetData><row r="1"><c ${'a'.repeat(bytes)}><v>1</v></c></row></sheetData></worksheet>`,
    ],
  ]);

describe('Y1: attachments are read in a worker thread with a time limit', () => {
  it('the outcome crosses the thread whole: text, pictures, a PDF as it is', async () => {
    const reader = new AttachmentReader();
    const picture = Buffer.concat([solidPng(8, 8, [10, 20, 30]), Buffer.alloc(4096, 7)]);
    const document = docxOf(wp('Gereksinimler', 'Heading1') + wp('Kupon bir kez kullanılır.'));
    const here = readAttachment(document, 'Sepet.docx');
    const there = await reader.read(document, 'Sepet.docx');
    expect(there).toEqual(here);
    expect(typeof there.files[0]!.data).toBe('string');

    const pdf = pdfOf('Sozlesme');
    const handed = await reader.read(pdf, 'sozlesme.pdf');
    expect(Buffer.isBuffer(handed.files[0]!.data)).toBe(true);
    expect(Buffer.compare(handed.files[0]!.data as Buffer, pdf)).toBe(0);
    // The caller's bytes are still its own.
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const workbook = xlsxOf([{ name: 'A', rows: [['x']] }], [['xl/media/image1.png', picture]]);
    const sheet = await reader.read(workbook, 'tablo.xlsx');
    expect(sheet.files.map((file) => file.name)).toEqual([
      'tablo.xlsx.md',
      'tablo-xlsx-gorsel-1.png',
    ]);
    expect(Buffer.compare(sheet.files[1]!.data as Buffer, picture)).toBe(0);
    expect(reader.active).toBe(0);
  });

  it('a reason code crosses the thread as a SourceError', async () => {
    const reader = new AttachmentReader();
    const refused = await timed(() => reader.read(zipOf([['a.txt', 'a']]), 'tablo.xlsx'));
    expect(refused.value).toBeInstanceOf(SourceError);
    expect(refused.value).toMatchObject({ reason: 'unsupported_type', format: 'zip' });
  });

  it('a workbook with a 1 MB tag body ends as damaged, well within the limit', async () => {
    // Just under the megabyte above which the archive's ratio check would refuse the part.
    const data = hostileWorkbook(1_000_000);
    // It deflates to about a kilobyte: no size check sees it.
    expect(data.length).toBeLessThan(8 * 1024);
    const { ms, value } = await timed(() => new AttachmentReader().read(data, 'tablo.xlsx'));
    expect(value).toBeInstanceOf(SourceError);
    expect((value as SourceError).reason).toBe('damaged');
    expect(ms).toBeLessThan(10_000);
  });

  it('a reader that never returns is terminated at the time limit: damaged', async () => {
    const reader = new AttachmentReader({ entry: HANGING, timeoutMs: 400 });
    const { ms, value } = await timed(() => reader.read(Buffer.from('x'), 'a.txt'));
    expect(value).toBeInstanceOf(SourceError);
    expect((value as SourceError).reason).toBe('damaged');
    expect(ms).toBeGreaterThanOrEqual(390);
    expect(ms).toBeLessThan(5000);
    expect(reader.active).toBe(0);
  });

  it('two threads at most: the third file waits for one of them', async () => {
    const reader = new AttachmentReader({ entry: HANGING, timeoutMs: 500 });
    const startedAt = performance.now();
    const ended: number[] = [];
    const reads = [1, 2, 3].map((n) =>
      reader.read(Buffer.from('x'), `${n}.txt`).catch((err: unknown) => {
        ended.push(performance.now() - startedAt);
        return err;
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([reader.active, reader.waiting]).toEqual([2, 1]);
    const results = await Promise.all(reads);
    expect(results.every((err) => err instanceof SourceError && err.reason === 'damaged')).toBe(
      true,
    );
    // The third one's limit began when a thread was free, not when it was asked for.
    expect(ended[0]!).toBeGreaterThanOrEqual(490);
    expect(ended[2]!).toBeGreaterThanOrEqual(980);
    expect([reader.active, reader.waiting]).toEqual([0, 0]);
  });

  it('a cancelled reading ends its thread and leaves the queue', async () => {
    const reader = new AttachmentReader({ entry: HANGING, timeoutMs: 10_000, maxWorkers: 1 });
    const control = new AbortController();
    const first = timed(() => reader.read(Buffer.from('x'), '1.txt', control.signal));
    const second = timed(() => reader.read(Buffer.from('x'), '2.txt', control.signal));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([reader.active, reader.waiting]).toEqual([1, 1]);
    control.abort();
    const [a, b] = await Promise.all([first, second]);
    expect((a.value as Error).name).toBe('AbortError');
    expect((b.value as Error).name).toBe('AbortError');
    expect(a.ms).toBeLessThan(5000);
    expect([reader.active, reader.waiting]).toEqual([0, 0]);
  });

  it('a thread that dies without an answer is a ReaderFailure that names no content', async () => {
    const reader = new AttachmentReader({
      entry: new URL('./sources-no-such-reader.ts', import.meta.url),
    });
    const { value } = await timed(() => reader.read(Buffer.from('gizli içerik'), 'a.txt'));
    expect(value).toBeInstanceOf(ReaderFailure);
    expect((value as Error).message).toBe('reader_failed');
  });
});

/* ------------------------------------------------------------------ O1 */

const FIGMA_LINK = {
  link: { kind: 'figma' as const, fileKey: 'AbCdEfGh1234', nodeId: '1:2', title: 'Ödeme' },
  origin: 'description' as const,
};
const ZEPLIN_LINK = {
  link: { kind: 'zeplin' as const, projectId: 'a'.repeat(24), screenId: 'b'.repeat(24) },
  origin: 'comment' as const,
};

function stubService(options: {
  attachments?: IssueAttachment[];
  links?: IssueSourceMaterial['links'];
  download?: IssueSourceMaterial['download'];
  readAttachment?: ReadAttachment;
  figma?: SourcesServiceDeps['figma'];
  zeplin?: SourcesServiceDeps['zeplin'];
  /** Stands in for Jira's answer about the issue. */
  material?: (signal: AbortSignal | undefined) => Promise<Partial<IssueSourceMaterial>>;
  jira?: null;
  limits?: SourcesServiceDeps['limits'];
  /** The live runs of the caller, asked when a reading begins and when it ends. */
  targets?: () => string[];
}) {
  const logged: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
  const published: ExecutionEventInput[] = [];
  const taken: RunSource[][] = [];
  const readings: Array<{ reading: SourceReading; targets: readonly string[] }> = [];
  const secrets = new MemoryJiraSecrets();
  secrets.values.set('figma-api-token', 'uydurma-figma');
  secrets.values.set('zeplin-api-token', 'uydurma-zeplin');
  const log =
    (level: string) =>
    (fields: Record<string, unknown>, message: string): void =>
      void logged.push({ level, fields, message });
  const sources = new SourcesService({
    jira: () =>
      options.jira === null
        ? null
        : {
            sourceMaterial: async (issueKey, o) => ({
              issueKey,
              connectionId: 'c1',
              withheld: false,
              attachments: options.attachments ?? [],
              links: options.links ?? [],
              incomplete: false,
              download: options.download ?? (async () => pdfOf('x')),
              ...(await options.material?.(o?.signal)),
            }),
          },
    figma:
      options.figma ??
      (() =>
        new FigmaClient({
          apiBase: 'https://api.figma.com',
          testMode: false,
          token: async () => null,
        })),
    zeplin:
      options.zeplin ??
      (() =>
        new ZeplinClient({
          apiBase: 'https://api.zeplin.dev',
          shortBase: 'https://zpl.io',
          testMode: false,
          token: async () => null,
        })),
    tokens: new DesignTokens(secrets),
    runs: {
      sourceTargets: () => options.targets?.() ?? [],
      attachSources: (reading, _caller, targets) => {
        taken.push(reading.sources);
        readings.push({ reading, targets });
        return targets.length;
      },
    },
    publish: (event) => void published.push(event),
    logger: { info: log('info'), warn: log('warn') } as never,
    readAttachment: options.readAttachment,
    limits: options.limits,
  });
  const workspace = tempDir();
  return {
    sources,
    logged,
    published,
    taken,
    readings,
    collect: (conversationId: string | null = null, agentRunId = 'run-1') =>
      sources.collect({ issueKey: 'SAG-1', agentRunId, conversationId, workspace }),
  };
}

const file = (id: string, filename: string): IssueAttachment => ({ id, filename, sizeBytes: 10 });

describe('O1: a reader that breaks costs its own source only', () => {
  it('a document with a list level below zero is read', () => {
    const body =
      wp('Kurallar', 'Heading1') +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="-1"/></w:numPr></w:pPr><w:r><w:t>Kupon bir kez</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="-9e99"/></w:numPr></w:pPr><w:r><w:t>İkinci</w:t></w:r></w:p>';
    const outcome = readAttachment(docxOf(body), 'kurallar.docx');
    expect(outcome.files[0]!.data).toContain('\n- Kupon bir kez\n- İkinci\n');
  });

  it('an attachment whose reader throws is damaged; the others are read; one warning, no content', async () => {
    const CONTENT = 'GIZLI-ICERIK-9f2c';
    const { collect, logged, published, taken } = stubService({
      attachments: [file('1', 'a.pdf'), file('2', 'bozuk.docx'), file('3', 'c.pdf')],
      readAttachment: async (data, filename) => {
        if (filename === 'bozuk.docx') throw new RangeError(`Invalid count value: ${CONTENT}`);
        return readAttachment(data, filename);
      },
    });
    const index = await collect();
    expect(index).toContain('1. a.pdf · PDF · Ek · OKUNDU');
    expect(index).toContain('2. bozuk.docx · ');
    expect(index).toMatch(/2\. bozuk\.docx · .* · OKUNAMADI · /);
    expect(index).toContain('3. c.pdf · PDF · Ek · OKUNDU');
    expect(taken[0]!.map(({ state, reason }) => [state, reason])).toEqual([
      ['read', null],
      ['unreadable', 'damaged'],
      ['read', null],
    ]);
    const warnings = logged.filter(({ level }) => level === 'warn');
    expect(warnings).toEqual([
      {
        level: 'warn',
        fields: { issueKey: 'SAG-1', stage: 'attachment', error: 'RangeError' },
        message: 'source reader failed',
      },
    ]);
    const everything = JSON.stringify([logged, published, taken, index]);
    expect(everything).not.toContain(CONTENT);
    expect(everything).not.toContain('Invalid count');
  });

  it('a download that fails in an unknown way is that attachment only: unavailable', async () => {
    const { collect, taken, logged } = stubService({
      attachments: [file('1', 'a.pdf'), file('2', 'b.pdf')],
      download: async (attachment) => {
        if (attachment.id === '1') throw new TypeError('fetch failed https://x.invalid/?token=T-1');
        return pdfOf('x');
      },
      readAttachment: async (data, filename) => readAttachment(data, filename),
    });
    await collect();
    expect(taken[0]!.map(({ state, reason }) => [state, reason])).toEqual([
      ['unreadable', 'unavailable'],
      ['read', null],
    ]);
    expect(JSON.stringify(logged)).not.toContain('T-1');
    expect(logged.filter(({ level }) => level === 'warn')[0]!.fields).toEqual({
      issueKey: 'SAG-1',
      stage: 'download',
      error: 'TypeError',
    });
  });

  it('a design reader that throws is that design only: unavailable, no address in the log', async () => {
    const png = solidPng(2, 2, [1, 2, 3]);
    const { collect, taken, logged, published } = stubService({
      attachments: [file('1', 'a.pdf')],
      links: [FIGMA_LINK, ZEPLIN_LINK],
      readAttachment: async (data, filename) => readAttachment(data, filename),
      figma: () =>
        ({
          read: async () => {
            throw new TypeError('Invalid URL https://files.invalid/x.png?X-Amz-Signature=IMZA-77');
          },
        }) as never,
      zeplin: () =>
        ({
          read: async () => ({
            kind: 'zeplin',
            name: 'Sepet',
            files: [{ name: 'zeplin-1-Sepet.png', data: png }],
            sizeBytes: png.length,
            truncated: false,
          }),
        }) as never,
    });
    const index = await collect();
    expect(taken[0]!.map(({ kind, state, reason }) => [kind, state, reason])).toEqual([
      ['pdf', 'read', null],
      ['figma', 'unreadable', 'unavailable'],
      ['zeplin', 'read', null],
    ]);
    expect(logged.filter(({ level }) => level === 'warn').map(({ fields }) => fields)).toEqual([
      { issueKey: 'SAG-1', stage: 'design', error: 'TypeError' },
    ]);
    const everything = JSON.stringify([logged, published, taken, index]);
    expect(everything).not.toContain('IMZA-77');
    expect(everything).not.toContain('files.invalid');
  });

  it('a cancelled reading is not a source: it goes on to the caller', async () => {
    const attachments = stubService({
      attachments: [file('1', 'a.pdf')],
      readAttachment: async () => {
        throw new DOMException('This operation was aborted', 'AbortError');
      },
    });
    await expect(attachments.collect()).rejects.toMatchObject({ name: 'AbortError' });
    expect(attachments.taken).toEqual([]);
    const designs = stubService({
      links: [FIGMA_LINK],
      figma: () =>
        ({
          read: async () => {
            throw new DOMException('This operation was aborted', 'AbortError');
          },
        }) as never,
    });
    await expect(designs.collect()).rejects.toMatchObject({ name: 'AbortError' });
  });
});

/* ------------------------------------------------------------------ O-1 (7), D-6 (10), D-7 (11) */

const here: ReadAttachment = async (data, filename) => readAttachment(data, filename);

describe('O-1: a reading that fails for the whole issue leaves a note on the run', () => {
  it('Jira is not set up: one note, with the reason', async () => {
    const { collect, readings } = stubService({ jira: null });
    expect(await collect()).toContain('Bu sunucuda Jira bağlı değil.');
    expect(readings.map(({ reading }) => reading)).toEqual([
      {
        issueKey: 'SAG-1',
        sources: [],
        note: { issueKey: 'SAG-1', state: 'failed', reason: 'not_connected' },
      },
    ]);
  });

  it('the content policy withholds the issue: a note, not silence', async () => {
    const { collect, readings } = stubService({ material: async () => ({ withheld: true }) });
    await collect();
    expect(readings[0]!.reading.note).toEqual({
      issueKey: 'SAG-1',
      state: 'failed',
      reason: 'content_policy',
    });
  });

  it('Jira refuses the issue (rate limit): the call fails as before AND the run hears why', async () => {
    const { JiraError } = await import('../src/jira/errors.ts');
    let fail = true;
    const { collect, readings, logged } = stubService({
      attachments: [file('1', 'a.pdf')],
      readAttachment: here,
      material: async () => {
        if (fail) throw new JiraError('jira_rate_limited', 'Jira hız sınırı');
        return {};
      },
    });
    await expect(collect()).rejects.toMatchObject({ jiraCode: 'jira_rate_limited' });
    expect(readings[0]!.reading).toEqual({
      issueKey: 'SAG-1',
      sources: [],
      note: { issueKey: 'SAG-1', state: 'failed', reason: 'rate_limited' },
    });
    expect(logged.at(-1)).toMatchObject({
      level: 'info',
      fields: { issueKey: 'SAG-1', state: 'failed', reason: 'rate_limited' },
    });
    // The next call tries again; a whole reading clears the note.
    fail = false;
    expect(await collect()).toContain('1 kaynak: 1 okundu');
    expect(readings[1]!.reading.note).toBeNull();
  });

  it('an incomplete issue reaches the run, not only the index', async () => {
    const { collect, readings } = stubService({
      attachments: [file('1', 'a.pdf')],
      readAttachment: here,
      material: async () => ({ incomplete: true }),
    });
    expect(await collect()).toContain('tamamı okunamadı');
    expect(readings[0]!.reading.note).toEqual({
      issueKey: 'SAG-1',
      state: 'incomplete',
      reason: null,
    });
  });
});

describe('D-6: what is cut is said', () => {
  it('more sources than a run keeps: the index and the run say so', async () => {
    const { collect, readings } = stubService({
      attachments: Array.from({ length: 103 }, (_, i) => file(String(i + 1), 'Test Raporu.html')),
    });
    const index = await collect();
    expect(index).toContain('Kaynak sayısı sınırı (100) aşıldı: 3 kaynak listeye alınmadı.');
    expect(readings[0]!.reading.sources).toHaveLength(100);
    expect(readings[0]!.reading.note).toMatchObject({ state: 'incomplete' });
  });

  it('a workbook with more shared strings than are kept is read as cut', () => {
    // Each one different: a repeated string would be refused as a zip bomb before it is counted.
    const strings = `<sst>${Array.from({ length: STRINGS_MAX }, (_, i) => `<si><t>${i.toString(36)}</t></si>`).join('')}<si><t>SONRAKI</t></si></sst>`;
    const book = zipOf([
      [
        'xl/workbook.xml',
        '<workbook xmlns:r="r"><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>',
      ],
      [
        'xl/_rels/workbook.xml.rels',
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      ],
      ['xl/sharedStrings.xml', strings],
      [
        'xl/worksheets/sheet1.xml',
        `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>${STRINGS_MAX}</v></c></row></sheetData></worksheet>`,
      ],
    ]);
    const outcome = readAttachment(book, 'cok.xlsx');
    expect(outcome.truncated).toBe(true);
    const text = outcome.files[0]!.data as string;
    expect(text).toContain(
      `> Kesildi: çalışma kitabındaki metinlerin ilk ${STRINGS_MAX} tanesi okundu`,
    );
    expect(text).not.toContain('SONRAKI');
  });
});

describe('D-7: Studio’s own time limit is called what it is', () => {
  it('sources still to be read when the limit passes: "Okuma süresi doldu", not Jira’s silence', async () => {
    const { collect, readings } = stubService({
      attachments: [file('1', 'a.pdf'), file('2', 'b.pdf'), file('3', 'c.pdf')],
      links: [FIGMA_LINK],
      readAttachment: here,
      limits: { timeoutMs: 60 },
      download: async (attachment, _max, signal) => {
        if (attachment.id === '1') return pdfOf('x');
        // As the Jira client does when its signal is aborted.
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        const { JiraError } = await import('../src/jira/errors.ts');
        throw new JiraError('jira_unavailable', 'Jira yanıt vermedi');
      },
    });
    const index = await collect();
    expect(readings[0]!.reading.sources.map(({ state, reason }) => [state, reason])).toEqual([
      ['read', null],
      ['unreadable', 'time_limit'],
      ['unreadable', 'time_limit'],
      ['unreadable', 'time_limit'],
    ]);
    expect(index).toContain('2. b.pdf · Diğer · Ek · OKUNAMADI · Okuma süresi doldu');
    expect(index).not.toContain('Jira yanıt vermedi');
    expect(index).toContain('Okuma süresi doldu: kalan kaynaklar okunmadı.');
    expect(readings[0]!.reading.note).toMatchObject({ state: 'incomplete' });
  });

  it('the limit passes while Jira is asked about the issue: said so, and noted on the run', async () => {
    const { collect, readings } = stubService({
      limits: { timeoutMs: 40 },
      material: async (signal) => {
        await new Promise((resolve) => signal!.addEventListener('abort', resolve, { once: true }));
        const { JiraError } = await import('../src/jira/errors.ts');
        throw new JiraError('jira_unavailable', 'Jira yanıt vermedi');
      },
    });
    const failure = await collect().catch((err: Error) => err);
    expect((failure as Error).message).toBe(
      'SAG-1 kaynakları okunamadı: okuma süresi doldu. Yeniden denenebilir.',
    );
    expect(readings[0]!.reading.note).toEqual({
      issueKey: 'SAG-1',
      state: 'failed',
      reason: 'time_limit',
    });
  });
});

/* ------------------------------------------------------------------ O-2 (8) */

describe('O-2: a reading belongs to the run it began in', () => {
  it('a reading that began in a run is handed to that run, also when it ended meanwhile', async () => {
    let open = ['run-A'];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { sources, collect, readings } = stubService({
      attachments: [file('1', 'a.pdf')],
      readAttachment: here,
      targets: () => open,
      download: async () => {
        await gate;
        return pdfOf('x');
      },
    });
    const reading = collect('conv-1');
    // The run closes and the agent opens another one while the file is still coming.
    await new Promise((resolve) => setTimeout(resolve, 20));
    open = ['run-B'];
    release();
    await reading;
    expect(readings).toHaveLength(1);
    expect(readings[0]!.targets).toEqual(['run-A']);
    expect(readings[0]!.reading.sources).toHaveLength(1);
    // Nothing of it waits for another run: not the agent run's next one, not the conversation's.
    expect(
      sources.takeFor({ agentRunId: 'run-1', conversationId: 'conv-1', issueKey: 'SAG-1' }),
    ).toEqual({ sources: [], notes: [] });
  });

  it('a reading whose run is still open also stays with the agent run, as before', async () => {
    const { sources, collect } = stubService({
      attachments: [file('1', 'a.pdf')],
      readAttachment: here,
      targets: () => ['run-A'],
    });
    await collect('conv-1');
    expect(sources.takeFor({ agentRunId: 'run-1', conversationId: null }).sources).toHaveLength(1);
    // It was taken by its run: nothing waits in the conversation.
    expect(
      sources.takeFor({ agentRunId: 'other', conversationId: 'conv-1', issueKey: 'SAG-1' }).sources,
    ).toEqual([]);
  });

  it('what waits in a conversation goes only to a run for the same issue; the rest stays', async () => {
    const { sources, collect } = stubService({
      attachments: [file('1', 'a.pdf')],
      readAttachment: here,
      material: async () => ({ incomplete: true }),
    });
    await collect('conv-1');
    const take = (issueKey: string | null) =>
      sources.takeFor({ agentRunId: 'other', conversationId: 'conv-1', issueKey });
    expect(take('BASKA-9')).toEqual({ sources: [], notes: [] });
    expect(take(null)).toEqual({ sources: [], notes: [] });
    const mine = take('SAG-1');
    expect(mine.sources.map(({ name }) => name)).toEqual(['a.pdf']);
    expect(mine.notes).toEqual([{ issueKey: 'SAG-1', state: 'incomplete', reason: null }]);
    expect(take('SAG-1')).toEqual({ sources: [], notes: [] });
  });
});

/* ------------------------------------------------------------------ D2 */

describe('D2: a picture is fetched only from an address that is public when connected to', () => {
  it('private, loopback and link-local addresses are not public, in IPv4 and IPv6', () => {
    for (const address of ['8.8.8.8', '151.101.1.1', '2606:4700::1111', '::ffff:8.8.8.8'])
      expect(isPublicAddress(address), address).toBe(true);
    for (const address of [
      '10.1.2.3',
      '127.0.0.1',
      '127.8.9.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::',
      '::1',
      'fe80::1',
      'fd00::1',
      'fc00::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '0:0:0:0:0:ffff:a00:1',
      '::ffff:169.254.169.254',
      '64:ff9b::a00:1',
      '2002:7f00:1::',
      'localhost',
      '',
    ])
      expect(isPublicAddress(address), address).toBe(false);
  });

  const resolver =
    (answers: Array<{ address: string; family: number }>, asked: string[] = []): AddressResolver =>
    (hostname, _options, callback) => {
      asked.push(hostname);
      callback(null, answers);
    };

  it('the connection’s lookup refuses a name when ANY of its addresses is not public', () => {
    const ask = (answers: Array<{ address: string; family: number }>, all: boolean) =>
      new Promise<{ err: NodeJS.ErrnoException | null; address: unknown }>((resolve) =>
        guardedLookup(resolver(answers))('files.example.com', { all }, ((
          err: NodeJS.ErrnoException | null,
          address: unknown,
        ) => resolve({ err, address })) as never),
      );
    return Promise.all([
      ask([{ address: '151.101.1.1', family: 4 }], false),
      ask([{ address: '151.101.1.1', family: 4 }], true),
      ask([{ address: '10.0.0.7', family: 4 }], false),
      ask(
        [
          { address: '151.101.1.1', family: 4 },
          { address: '::ffff:127.0.0.1', family: 6 },
        ],
        true,
      ),
      ask([], true),
    ]).then(([one, all, internal, mixed, none]) => {
      expect(one).toEqual({ err: null, address: '151.101.1.1' });
      expect(all).toEqual({ err: null, address: [{ address: '151.101.1.1', family: 4 }] });
      for (const refused of [internal, mixed, none]) {
        expect(refused.err?.code).toBe('EADDRNOTPUBLIC');
        // The error names neither the host nor the address.
        expect(refused.err?.message).toBe('address not public');
      }
    });
  });

  async function localImageServer() {
    const hits: string[] = [];
    const server = createServer((request, response) => {
      hits.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'image/png' }).end(solidPng(2, 2, [9, 9, 9]));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onCleanup(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return { hits, port: (server.address() as AddressInfo).port };
  }

  it('a public-looking name that resolves to this machine is refused in the lookup, before any request', async () => {
    const asked: string[] = [];
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '::1', '::ffff:127.0.0.1']) {
      const failure = await fetchImage('https://bucket.example-cdn.com/a.png?sig=GIZLI', {
        testMode: false,
        maxBytes: 1024,
        timeoutMs: 3000,
        resolve: resolver([{ address, family: address.includes(':') ? 6 : 4 }], asked),
      }).catch((err: unknown) => err);
      expect(failure, address).toBeInstanceOf(SourceError);
      expect((failure as SourceError).reason).toBe('render_failed');
      expect((failure as Error).message).not.toContain('GIZLI');
    }
    // The check ran where the connection is made: the resolver was asked for each request.
    expect(asked).toEqual(Array.from({ length: 5 }, () => 'bucket.example-cdn.com'));
  });

  it('test mode still reaches its loopback mock, and only test mode does', async () => {
    const { hits, port } = await localImageServer();
    const address = `http://127.0.0.1:${port}/img/x.png`;
    const picture = await fetchImage(address, { testMode: true, maxBytes: 4096 });
    expect(picture.readUInt32BE(0)).toBe(0x89504e47);
    expect(hits).toEqual(['/img/x.png']);
    await expect(fetchImage(address, { testMode: false, maxBytes: 4096 })).rejects.toMatchObject({
      reason: 'render_failed',
    });
    // Too large for the limit, as before.
    await expect(fetchImage(address, { testMode: true, maxBytes: 10 })).rejects.toMatchObject({
      reason: 'too_large',
    });
    // Test mode opens the mock's address, not the guard: a name that resolves here stays refused.
    await expect(
      fetchImage('https://bucket.example-cdn.com/a.png', {
        testMode: true,
        maxBytes: 4096,
        timeoutMs: 3000,
        resolve: resolver([{ address: '127.0.0.1', family: 4 }]),
      }),
    ).rejects.toMatchObject({ reason: 'render_failed' });
    expect(hits).toHaveLength(2);
  });
});
