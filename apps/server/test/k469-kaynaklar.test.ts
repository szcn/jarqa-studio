/**
 * K-469 (the last review): the sources of an issue. Each test here failed before its fix.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TestRun } from '@studio/contracts';
import { solidPng } from '../../../tests/fixtures/design-mock/server.ts';
import { JiraError } from '../src/jira/errors.ts';
import { readAttachment } from '../src/sources/attachment.ts';
import { inline } from '../src/sources/design-http.ts';
import { FigmaClient, figmaNodeText } from '../src/sources/figma.ts';
import { htmlText } from '../src/sources/html.ts';
import { DesignTokens, SourcesService } from '../src/sources/service.ts';
import type { SourceReading, SourcesServiceDeps } from '../src/sources/service.ts';
import type {
  IssueAttachment,
  IssueSourceMaterial,
  IssueSourcesPort,
  ReadOutcome,
} from '../src/sources/types.ts';
import { ZeplinClient, zeplinLayerText } from '../src/sources/zeplin.ts';
import { CASE, rig, VISIBLE } from './execution-fakes.ts';
import { onCleanup, tempDir, waitFor } from './helpers.ts';
import {
  FAST_CLIENT,
  MOCK_EMAIL,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  startJiraMock,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';
import { docxOf, pdfOf, wp } from './sources-helpers.ts';

const pdf = pdfOf('x');
const file = (id: string, filename: string, sizeBytes = pdf.length): IssueAttachment => ({
  id,
  filename,
  sizeBytes,
});

function stub(options: {
  attachments?: IssueAttachment[];
  links?: IssueSourceMaterial['links'];
  download?: IssueSourceMaterial['download'];
  targets?: string[];
  jira?: () => IssueSourcesPort | null;
  figma?: SourcesServiceDeps['figma'];
  limits?: SourcesServiceDeps['limits'];
}) {
  const readings: Array<{ reading: SourceReading; targets: readonly string[] }> = [];
  const secrets = new MemoryJiraSecrets();
  const port: IssueSourcesPort = {
    sourceMaterial: async (issueKey) => ({
      issueKey,
      connectionId: 'c1',
      withheld: false,
      attachments: options.attachments ?? [],
      links: options.links ?? [],
      incomplete: false,
      download: options.download ?? (async () => pdf),
    }),
  };
  const sources = new SourcesService({
    jira: options.jira ?? (() => port),
    figma:
      options.figma ??
      (() =>
        new FigmaClient({
          apiBase: 'https://api.figma.com',
          testMode: false,
          token: async () => null,
        })),
    zeplin: () =>
      new ZeplinClient({
        apiBase: 'https://api.zeplin.dev',
        shortBase: 'https://zpl.io',
        testMode: false,
        token: async () => null,
      }),
    tokens: new DesignTokens(secrets),
    runs: {
      sourceTargets: () => options.targets ?? [],
      attachSources: (reading, _caller, targets) => {
        readings.push({ reading, targets });
        return targets.length;
      },
    },
    publish: () => undefined,
    logger: { info: () => undefined, warn: () => undefined } as never,
    readAttachment: async (data, filename) => readAttachment(data, filename),
    limits: options.limits,
  });
  const workspace = tempDir();
  return {
    sources,
    readings,
    secrets,
    workspace,
    port,
    collect: (agentRunId = 'run-1', at = workspace) =>
      sources.collect({ issueKey: 'LIM-1', agentRunId, conversationId: null, workspace: at }),
  };
}

describe('K-469 (1): the workspace went away while the sources were read', () => {
  it('what was read until then, and a note, are on the run the reading began in', async () => {
    const workspace = path.join(tempDir(), 'ws');
    mkdirSync(workspace);
    let downloads = 0;
    const { collect, readings } = stub({
      attachments: [file('1', 'a.pdf'), file('2', 'b.pdf'), file('3', 'c.pdf')],
      download: async () => {
        downloads += 1;
        // The agent run ends while the second file is coming: its workspace goes with it.
        if (downloads === 2) rmSync(workspace, { recursive: true, force: true });
        return pdf;
      },
      targets: ['run-A'],
    });
    // The helper that asked hears that the files could not be written; the directory stays gone.
    await expect(collect('run-1', workspace)).rejects.toThrow('ENOENT');
    expect(existsSync(workspace)).toBe(false);
    // Nothing is downloaded for a workspace that is gone.
    expect(downloads).toBe(2);
    expect(readings).toHaveLength(1);
    expect(readings[0]!.targets).toEqual(['run-A']);
    expect(readings[0]!.reading.sources.map(({ name, state }) => [name, state])).toEqual([
      ['a.pdf', 'read'],
    ]);
    expect(readings[0]!.reading.note).toEqual({
      issueKey: 'LIM-1',
      state: 'incomplete',
      reason: null,
    });
  });
});

describe('K-469 (3): a picture of a document has one number', () => {
  it('the number in the text is the number in the file name; a skipped one is named as skipped', () => {
    const screen = Buffer.concat([solidPng(4, 4, [9, 0, 0]), Buffer.alloc(4096, 9)]);
    const icon = solidPng(2, 2, [1, 1, 1]);
    expect(icon.length).toBeLessThan(2048);
    const shown = (id: string): string =>
      `<w:p><w:r><w:t>Ekran: </w:t></w:r><w:r><w:drawing><a:blip r:embed="${id}"/></w:drawing></w:r></w:p>`;
    const data = docxOf(wp('Sepet') + shown('rLogo') + shown('rEkran'), [
      [
        'word/_rels/document.xml.rels',
        '<Relationships><Relationship Id="rLogo" Target="media/image1.png"/><Relationship Id="rEkran" Target="media/image2.png"/></Relationships>',
      ],
      ['word/media/image1.png', icon],
      ['word/media/image2.png', screen],
    ]);
    const outcome = readAttachment(data, 'Sepet.docx');
    const text = outcome.files[0]!.data as string;
    expect(text.match(/Ekran: \[görsel [^\]]*\]/g)).toEqual([
      'Ekran: [görsel 1]',
      'Ekran: [görsel 2]',
    ]);
    // The one that was not written stays in the text, and is said to have been skipped.
    expect(text).toContain('atlandı: [görsel 1].');
    expect(outcome.files.map(({ name }) => name)).toEqual([
      'Sepet.docx.md',
      'Sepet-docx-gorsel-2.png',
    ]);
    expect(Buffer.compare(outcome.files[1]!.data as Buffer, screen)).toBe(0);
    // The line about the pictures points at a file that exists.
    expect(text).toContain('…-gorsel-2');
    expect(text).not.toContain('…-gorsel-1');
  });
});

describe('K-469 (4): a bare "<" in the text of a page', () => {
  it('is text, as a browser shows it; what follows it is not swallowed', () => {
    const page = htmlText(
      '<p>Tutar < 1000 TL ise komisyon alınmaz</p><p>a<b olmayan</p><p>Sonraki paragraf</p>',
      't',
    );
    expect(page.text).toContain('Tutar < 1000 TL ise komisyon alınmaz');
    expect(page.text).toContain('Sonraki paragraf');
    // A tag is still a tag, and a dropped element is still dropped.
    const other = htmlText('<p>x <= 3</p><script>gizli()</script><b>kalın</b></p >', 't');
    expect(other.text).toContain('x <= 3');
    expect(other.text).toContain('kalın');
    expect(other.text).not.toContain('gizli');
    expect(other.text).not.toContain('<b>');
  });
});

describe('K-469 (5): a design’s texts and names go through the secret masker', () => {
  const token = 'abcdef1234567890abcdef';
  const secret = `Authorization: Bearer ${token}`;

  it('Figma: a text layer and a layer’s name', () => {
    const { lines } = figmaNodeText({
      type: 'FRAME',
      name: `token: ${token}`,
      children: [{ type: 'TEXT', name: 'x', characters: secret }],
    });
    const text = lines.join('\n');
    expect(text).toContain('Authorization');
    expect(text).not.toContain(token);
  });

  it('Zeplin: a text layer and a layer’s name', () => {
    const { lines } = zeplinLayerText({
      layers: [
        { type: 'text', name: 'x', content: `şifre: ${token}` },
        { type: 'shape', name: secret },
      ],
    });
    expect(lines.join('\n')).not.toContain(token);
  });

  it('the name of a design (the record, the index, the file name) is masked too', async () => {
    expect(inline(`Ödeme ${secret}`, 120)).not.toContain(token);
    const outcome: ReadOutcome = {
      kind: 'figma',
      name: `Ödeme ${secret}`,
      files: [{ name: 'figma-1-x.md', data: `- "${secret}"` }],
      sizeBytes: 0,
      truncated: false,
    };
    const { collect, secrets, readings, workspace } = stub({
      links: [
        {
          origin: 'description',
          link: { kind: 'figma', fileKey: 'UydurmaDosya1234567890', nodeId: '1:2', title: 'A' },
        },
      ],
      figma: () => ({ read: async () => outcome }) as never,
    });
    secrets.values.set('figma-api-token', 'uydurma');
    const index = await collect();
    expect(index).toContain('OKUNDU');
    expect(index).not.toContain(token);
    expect(JSON.stringify(readings)).not.toContain(token);
    expect(
      readFileSync(path.join(workspace, 'kaynaklar', 'LIM-1', 'figma-1-x.md'), 'utf8'),
    ).not.toContain(token);
  });
});

describe('K-469 (6): beyond the ceiling of a run’s sources nothing is fetched', () => {
  it('no download, no file; the index names what was not read', async () => {
    let downloads = 0;
    const { collect, workspace, readings } = stub({
      attachments: [
        ...Array.from({ length: 100 }, (_, i) =>
          file(String(100 + i), `Test Raporu ${i + 1}.html`, 10),
        ),
        file('999', 'gereksinim.pdf'),
        file('998', 'ikinci.pdf'),
      ],
      links: [{ origin: 'description', link: { kind: 'google', product: 'docs' } as never }],
      download: async () => ((downloads += 1), pdf),
    });
    const index = await collect();
    expect(downloads).toBe(0);
    expect(readdirSync(path.join(workspace, 'kaynaklar', 'LIM-1'))).toEqual(['DIZIN.md']);
    expect(index).toContain('Kaynak sayısı sınırı (100) aşıldı: 3 kaynak listeye alınmadı.');
    expect(index).toContain('Okunmayanlar: gereksinim.pdf; ikinci.pdf; Google Docs belgesi.');
    expect(readings[0]!.reading.sources).toHaveLength(100);
    expect(readings[0]!.reading.note).toMatchObject({ state: 'incomplete' });
  });
});

describe('K-469 (7): a reading that did not finish is not the run’s answer for good', () => {
  it('a source Jira did not give is asked for again by the next call', async () => {
    let calls = 0;
    const { collect } = stub({
      attachments: [file('1', 'a.pdf')],
      download: async () => {
        calls += 1;
        if (calls === 1) throw new JiraError('jira_unavailable', 'yanıt yok');
        return pdf;
      },
    });
    expect(await collect()).toContain('1. a.pdf · Diğer · Ek · OKUNAMADI');
    const again = await collect();
    expect(calls).toBe(2);
    expect(again).toContain('1. a.pdf · PDF · Ek · OKUNDU');
    expect(again).not.toContain('daha önce okundu');
    // A whole reading is the answer of every later call.
    expect(await collect()).toContain('daha önce okundu');
    expect(calls).toBe(2);
  });

  it('a reading cut by the time limit is read again', async () => {
    let calls = 0;
    const { collect } = stub({
      attachments: [file('1', 'a.pdf')],
      limits: { timeoutMs: 40 },
      download: (_a, _max, signal) => {
        calls += 1;
        if (calls > 1) return Promise.resolve(pdf);
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('kesildi'))),
        );
      },
    });
    expect(await collect()).toContain('Okuma süresi doldu');
    expect(await collect()).toContain('1. a.pdf · PDF · Ek · OKUNDU');
    expect(calls).toBe(2);
  });

  it('"Jira is not connected" is not remembered once it is', async () => {
    let connected = false;
    const box = stub({
      attachments: [file('1', 'a.pdf')],
      jira: () => (connected ? box.port : null),
    });
    expect(await box.collect()).toContain('Jira bağlı değil');
    connected = true;
    expect(await box.collect()).toContain('1. a.pdf · PDF · Ek · OKUNDU');
  });
});

describe('K-469 (9): a link in the workspace is not followed', () => {
  it('the issue’s directory linked to another place: nothing is written there', async () => {
    const outside = tempDir();
    const { collect, workspace, readings } = stub({ attachments: [file('1', 'a.pdf')] });
    mkdirSync(path.join(workspace, 'kaynaklar'));
    symlinkSync(outside, path.join(workspace, 'kaynaklar', 'LIM-1'));
    await expect(collect()).rejects.toThrow('çalışma dizininin dışını');
    expect(readdirSync(outside)).toEqual([]);
    expect(readings.at(-1)!.reading.note).toMatchObject({ state: 'incomplete' });
  });

  it('the sources directory itself linked to another place: nothing is made there', async () => {
    const outside = tempDir();
    const { collect, workspace } = stub({ attachments: [file('1', 'a.pdf')] });
    symlinkSync(outside, path.join(workspace, 'kaynaklar'));
    await expect(collect()).rejects.toThrow('çalışma dizininin dışını');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('a file’s name linked to another place: that file is not written over', async () => {
    const outside = tempDir();
    const target = path.join(outside, 'hedef.txt');
    writeFileSync(target, 'dokunma');
    const { collect, workspace } = stub({ attachments: [file('1', 'a.pdf')] });
    const dir = path.join(workspace, 'kaynaklar', 'LIM-1');
    mkdirSync(dir, { recursive: true });
    symlinkSync(target, path.join(dir, '01-a.pdf'));
    await expect(collect()).rejects.toThrow('çalışma dizininin dışını');
    expect(readFileSync(target, 'utf8')).toBe('dokunma');
  });

  it('the index file linked to another place: not written over either', async () => {
    const outside = tempDir();
    const target = path.join(outside, 'hedef.txt');
    writeFileSync(target, 'dokunma');
    const { collect, workspace } = stub({ attachments: [] });
    const dir = path.join(workspace, 'kaynaklar', 'LIM-1');
    mkdirSync(dir, { recursive: true });
    symlinkSync(target, path.join(dir, 'DIZIN.md'));
    expect(await collect()).toContain('# Kaynaklar · LIM-1');
    expect(readFileSync(target, 'utf8')).toBe('dokunma');
  });
});

/* ------------------------------------------------------ the real server and a mock Jira */

type Issue = Parameters<JiraMock['addIssue']>[0];

async function server() {
  const jira = await startJiraMock({ port: 0 });
  onCleanup(() => jira.close());
  const built = await rig({
    jira: { secrets: new MemoryJiraSecrets(), testMode: true, client: FAST_CLIENT },
  });
  const post = (url: string, payload: object) => built.app.inject({ method: 'POST', url, payload });
  const connect = async (baseUrl: string): Promise<string> => {
    const connected = await post('/api/jira/connections', {
      baseUrl,
      deployment: 'cloud',
      authMethod: 'api_token',
      accountLabel: 'Uydurma bağlantı',
      email: MOCK_EMAIL,
      token: MOCK_TOKEN,
    });
    expect(connected.statusCode, connected.body).toBe(201);
    return (connected.json() as { id: string }).id;
  };
  const connectionId = await connect(jira.url);
  const addIssue = (key: string, more: Partial<Issue> = {}): void =>
    jira.addIssue({
      key,
      summary: `${key} özeti`,
      description: null,
      status: 'To Do',
      issueType: 'Story',
      priority: 'Medium',
      labels: [],
      components: [],
      fixVersions: [],
      created: '2026-12-01T09:00:00.000+0000',
      updated: '2026-12-10T09:00:00.000+0000',
      comments: [],
      subtasks: [],
      links: [],
      attachments: [],
      ...more,
    });
  const conversationId = randomUUID();
  const now = new Date().toISOString();
  built.app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'Sohbet', 'auto', 'claude-local', ?, ?)`,
    )
    .run(conversationId, now, now);
  const read = async (ref: string, connection?: string): Promise<string> => {
    const res = await post('/api/jira/issues/read', {
      ref,
      conversationId,
      ...(connection ? { connectionId: connection } : {}),
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { issueKey: string }).issueKey;
  };
  return {
    ...built,
    jira,
    connect,
    connectionId,
    addIssue,
    conversationId,
    read,
    workspace: tempDir(),
  };
}

describe('K-469 (2): an issue Jira moved to another project', () => {
  it('its sources are kept under the key Jira answers with: the run’s own', async () => {
    const s = await server();
    s.addIssue('ESKI-1', {
      responseKey: 'YENI-1',
      attachments: [
        {
          id: '41001',
          filename: 'gereksinim.pdf',
          mimeType: 'application/pdf',
          size: pdf.length,
          created: '2026-12-05T10:00:00.000+0000',
        },
      ],
    });
    s.jira.setAttachmentFile('41001', pdf);
    expect(await s.read('ESKI-1')).toBe('YENI-1');
    const { conversationId, workspace } = s;
    const jiraService = s.app.studio.jira.service;
    expect((await jiraService.sourceMaterial('ESKI-1', { conversationId })).issueKey).toBe(
      'YENI-1',
    );

    // The person and the agent write the old key; no test run is open yet.
    const index = await s.app.studio.sources.service.collect({
      issueKey: 'ESKI-1',
      agentRunId: randomUUID(),
      conversationId,
      workspace,
    });
    expect(index).toContain('# Kaynaklar · YENI-1');
    expect(index).toContain('ESKI-1');
    expect(index).toContain('kaynaklar/YENI-1/01-gereksinim.pdf');
    expect(existsSync(path.join(workspace, 'kaynaklar', 'YENI-1', '01-gereksinim.pdf'))).toBe(true);

    // What waits in the conversation goes to the run that is opened for the issue.
    const by = s.caller({ conversationId });
    const runId = await s.startRun(by);
    await waitFor(() => s.execution.runs.get(runId).jiraKey === 'YENI-1');
    const run = TestRun.parse(s.execution.runs.get(runId));
    expect(run.sources?.map(({ issueKey, name }) => [issueKey, name])).toEqual([
      ['YENI-1', 'gereksinim.pdf'],
    ]);

    // The report does not say that the sources were never asked for.
    await s.tools.beginCase(runId, CASE, by);
    await s.tools.open(runId, '/login', by);
    await s.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, by);
    await s.tools.endCase(runId, {}, by);
    await s.tools.finish(runId, { summary: 'bitti' }, by);
    const report = await s.app.inject({ method: 'GET', url: `/api/test-runs/${runId}/report` });
    expect((report.json() as { run: { sourceNotes?: unknown } }).run.sourceNotes).toBeUndefined();
    const html = (await s.app.inject({ method: 'GET', url: `/api/test-runs/${runId}/report.html` }))
      .body;
    expect(html).toContain('gereksinim.pdf');
    expect(html).not.toContain('kaynak okuma çağrılmadı');
  });
});

describe('K-469 (8): two Jira sites', () => {
  it('the sources of an issue read in the conversation come from the site it was read on', async () => {
    const s = await server();
    // A second site (never reached: nothing listens for it here).
    await s.connect('http://127.0.0.1:8902');
    s.addIssue('IKI-1');
    s.addIssue('IKI-2');
    await s.read('IKI-2', s.connectionId);
    // The conversation is about IKI-1 now; IKI-2 was read in it, on the first site.
    await s.read('IKI-1', s.connectionId);
    const material = await s.app.studio.jira.service.sourceMaterial('IKI-2', {
      conversationId: s.conversationId,
    });
    expect(material.connectionId).toBe(s.connectionId);
    // An issue nobody read here still cannot be placed.
    await expect(
      s.app.studio.jira.service.sourceMaterial('IKI-3', { conversationId: s.conversationId }),
    ).rejects.toMatchObject({ jiraCode: 'jira_site_ambiguous' });
  });
});
