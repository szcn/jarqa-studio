import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  JIRA_CONTENT_HASH_VERSION,
  JiraConnection,
  JiraIssueDiff,
  JiraIssueRead,
  JiraProjectListResponse,
  JiraRelated,
  JiraSourceDocument,
} from '@studio/contracts';
import { JiraReadClient, jqlMinute } from '../src/jira/client.ts';
import { normalizeSite } from '../src/jira/site.ts';
import { world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import {
  CANARY,
  EPIC_LINK_FIELD,
  FAST_CLIENT,
  IMPACT_FIELD,
  MOCK_EMAIL,
  MOCK_EXPIRED_TOKEN,
  MOCK_PAT,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  NOTE_FIELD,
  SECRET_FIELD,
  mockOn,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/**
 * FAZ 7 güncel istem, bağlayıcı alanları: kaynak kimliği, proje, çözüm, epic / üst kayıt, ek
 * alanlar, Markdown, erişim kapsamı, kısıtlı yorumlar, içerik özeti sürümü, kaynak belgesi,
 * proje erişimi ve artımlı arama. Sahte Jira 8905'te (8909 `jira-faz7d.test.ts`'nin; dosyalar
 * paralel koşar).
 */
let mock: JiraMock;
beforeAll(async () => {
  mock = await mockOn(8905);
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

const post = (w: World, url: string, payload?: object) =>
  w.app.inject({ method: 'POST', url, payload: payload ?? {} });
const get = (w: World, url: string) => w.app.inject({ method: 'GET', url });

async function setup(
  deployment: 'cloud' | 'data_center' = 'cloud',
  extraFields: string[] = [NOTE_FIELD, IMPACT_FIELD],
): Promise<{ w: World; connection: JiraConnection }> {
  const w = await world({
    jira: { secrets: new MemoryJiraSecrets(), testMode: true, client: FAST_CLIENT },
  });
  const res = await post(w, '/api/jira/connections', {
    baseUrl: mock.url,
    deployment,
    authMethod: deployment === 'cloud' ? 'api_token' : 'pat',
    accountLabel: 'Mock',
    ...(deployment === 'cloud' ? { email: MOCK_EMAIL, token: MOCK_TOKEN } : { token: MOCK_PAT }),
    extraFields,
  });
  expect(res.statusCode, res.body).toBe(201);
  return { w, connection: JiraConnection.parse(res.json()) };
}

async function read(w: World, ref: string): Promise<JiraIssueRead> {
  const res = await post(w, '/api/jira/issues/read', { ref });
  expect(res.statusCode, res.body).toBe(201);
  return JiraIssueRead.parse(res.json());
}

function databaseText(w: World): string {
  const sqlite = w.app.studio.database.sqlite;
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return tables
    .map((t) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${t.name}"`).all()))
    .join('\n');
}

const host = (): string => new URL(mock.url).host;

describe('Kayıt alanları (K-114, K-117)', () => {
  it('Cloud: kimlik, kaynak kimliği, proje, çözüm, epic, güvenlik düzeyi, izinli ek alanlar, Markdown', async () => {
    const { w, connection } = await setup();
    const r = await read(w, 'DEMO-6');
    const issue = r.issue;
    expect(issue.issueId).toMatch(/^\d+$/);
    expect(issue.sourceId).toBe(`jira:${host()}:${issue.issueId}`);
    expect(issue.project).toEqual({
      key: 'DEMO',
      id: expect.stringMatching(/^\d+$/),
      name: 'Demo',
    });
    expect(issue.resolution).toEqual({ name: 'Done' });
    expect(issue.resolutionDate).toBe('2026-12-12T15:30:00.000+0000');
    expect(issue.parent).toEqual({ key: 'DEMO-7', summary: 'Ödeme epiği', isEpic: true });
    expect(issue.accessScope).toEqual({
      connectionId: connection.id,
      siteOrigin: mock.url,
      projectKey: 'DEMO',
      securityLevel: 'Yalnız QA',
      commentVisibilityFiltered: false,
    });
    // Only the allowlist, with display names from `expand=names`; values masked.
    expect(issue.customFields).toEqual([
      {
        id: NOTE_FIELD,
        name: 'Test ortamı notu',
        text: 'Staging hesabı: [maskeli:e-posta]\nKart: test kartı kullanılır',
      },
      { id: IMPACT_FIELD, name: 'Müşteri etkisi', text: 'Yüksek' },
    ]);
    expect(JSON.stringify(r)).not.toContain('GIZLI-ALAN-DEGERI');
    expect(JSON.stringify(r)).not.toContain(CANARY.email);
    // Markdown: structure kept, Jira text escaped, no raw HTML, only http(s) links.
    const md = issue.descriptionMarkdown;
    expect(md).toContain('## Özet # başlık');
    expect(md).toContain('**Kalın** ve *eğik*, `kod`, [belge](https://docs.example.test/odeme)');
    expect(md).toContain('\\<script\\>');
    expect(md).not.toContain('javascript:');
    expect(md).toContain('| Tutar | 10 \\| 20 |');
    expect(md).toContain('````js\nconst a = "```";');
    expect(md).toContain('> **Uyarı:**');
    expect(md).toContain('- 1\\. sayı ile başlayan madde');
    // The request asked only for what is needed: allowlisted extra fields, not the others.
    const issueRequest = mock.requests.find((q) => q.path.startsWith('/rest/api/3/issue/DEMO-6'))!;
    const query = new URL(issueRequest.path, mock.url).searchParams;
    const fields = query.get('fields')!.split(',');
    expect(fields).toEqual(
      expect.arrayContaining([NOTE_FIELD, IMPACT_FIELD, 'resolution', 'parent', 'security']),
    );
    expect(fields).not.toContain(SECRET_FIELD);
    expect(query.get('expand')).toBe('names');
    // Cloud does not need the field list for the epic.
    expect(mock.requests.some((q) => q.path.startsWith('/rest/api/3/field'))).toBe(false);
    // Stored with its identity (0011 columns).
    expect(
      w.app.studio.database.sqlite
        .prepare('SELECT issue_id, source_id FROM jira_issue_reads WHERE id = ?')
        .get(r.id),
    ).toEqual({ issue_id: issue.issueId, source_id: issue.sourceId });
    expect(r.revision).toMatchObject({
      readId: r.id,
      contentHash: r.contentHash,
      hashVersion: JIRA_CONTENT_HASH_VERSION,
    });
  });

  it('ek alan izin listesi boşsa özel alan istenmez, ad genişletmesi de yok', async () => {
    const { w } = await setup('cloud', []);
    const r = await read(w, 'DEMO-6');
    expect(r.issue.customFields).toEqual([]);
    const path = mock.requests.find((q) => q.path.startsWith('/rest/api/3/issue/DEMO-6'))!.path;
    expect(path).not.toContain('customfield_1006');
    expect(path).not.toContain('expand=');
  });

  it('Data Center: Epic Link alanı /field şemasından bulunur ve bağlantı başına bir kez istenir; alt işin üstü epic değildir', async () => {
    const { w } = await setup('data_center');
    const story = await read(w, 'DEMO-6');
    expect(story.issue.parent).toEqual({ key: 'DEMO-7', isEpic: true });
    expect(story.issue.descriptionFormat).toBe('wiki');
    expect(story.issue.descriptionMarkdown).toContain('**Kalın** ve *eğik*, `kod`');
    expect(story.issue.descriptionMarkdown).toContain('> **Dikkat**');
    expect(story.issue.customFields.map((f) => f.id)).toEqual([NOTE_FIELD, IMPACT_FIELD]);
    const sub = await read(w, 'DEMO-8');
    expect(sub.issue.parent).toEqual({ key: 'DEMO-6', summary: expect.any(String), isEpic: false });
    expect(mock.requests.filter((q) => q.path.startsWith('/rest/api/2/field'))).toHaveLength(1);
    const issueRequest = mock.requests.find((q) => q.path.startsWith('/rest/api/2/issue/DEMO-6'))!;
    expect(new URL(issueRequest.path, mock.url).searchParams.get('fields')).toContain(
      EPIC_LINK_FIELD,
    );
    expect(mock.requests.every((q) => q.method === 'GET')).toBe(true);
  });

  it('epic ve üst kaydı olmayan kayıtta alanlar boş; yanlış biçimli kimlik kaynak kimliği üretmez', async () => {
    const { w } = await setup();
    const r = await read(w, 'DEMO-1');
    expect(r.issue).toMatchObject({
      parent: null,
      resolution: null,
      resolutionDate: null,
      customFields: [],
      accessScope: { securityLevel: null },
    });
    expect(r.issue.descriptionMarkdown).toContain('### Kabul kriterleri');
  });
});

describe('Kısıtlı yorumlar', () => {
  it('rol / grup görünürlüklü ve iç (jsdPublic: false) yorumlar ayıklanır, yalnız sayılır', async () => {
    const { w, connection } = await setup();
    await read(w, 'DEMO-6');
    const res = await post(w, '/api/jira/issues/related', {
      connectionId: connection.id,
      issueKey: 'DEMO-6',
      kinds: ['comments'],
    });
    expect(res.statusCode, res.body).toBe(200);
    const related = JiraRelated.parse(res.json());
    expect(related.comments.map((c) => c.id)).toEqual(['10061']);
    expect(related.restrictedCommentsHidden).toBe(3);
    expect(related.commentsTotal).toBe(4);
    expect(related.truncated.comments).toBe(false);
    for (const hidden of ['KISITLI-ROL-YORUMU', 'KISITLI-GRUP-YORUMU', 'IC-NOT-YORUMU']) {
      expect(res.body).not.toContain(hidden);
      expect(databaseText(w)).not.toContain(hidden);
      expect(JSON.stringify(w.events)).not.toContain(hidden);
    }
  });
});

describe('İçerik özeti sürümü (K-118, #128)', () => {
  it('değişmemiş kaydın yeniden okuması "değişti" demez; Jira değişince der', async () => {
    const { w } = await setup();
    const first = await read(w, 'DEMO-5');
    const second = await read(w, 'DEMO-5');
    expect(second.changedSincePrevious).toBe(false);
    expect(second.contentHash).toBe(first.contentHash);
    mock.update('DEMO-5');
    const third = await read(w, 'DEMO-5');
    expect(third.changedSincePrevious).toBe(true);
    const diff = JiraIssueDiff.parse(
      (await get(w, `/api/jira/reads/${second.id}/diff?against=${third.id}`)).json(),
    );
    expect(diff.changed).toBe(true);
  });

  it('eski sürüm (v1, v2, v3) özetli okumadan sonra: Jira `updated` aynıysa değişmedi, farklıysa değişti', async () => {
    // v1: saved before 0011 (no revision); v2: FAZ7-B's field set over unmasked text (K-116);
    // v3: masked text before G-03 widened the masking (cards, IBAN/TCKN variants …).
    for (const hashVersion of [1, 2, 3]) {
      mock.reset();
      const { w } = await setup();
      const current = await read(w, 'DEMO-5');
      expect(current.revision!.hashVersion).toBe(JIRA_CONTENT_HASH_VERSION);
      // A read saved before this hash version: same Jira content, another hash.
      const store = w.app.studio.jira.store;
      const legacyId = '00000000-0000-4000-8000-000000000001';
      const legacy: JiraIssueRead = {
        ...current,
        id: legacyId,
        readAt: '2026-12-19T09:00:00.000Z',
        contentHash: 'c'.repeat(64),
        issue:
          hashVersion === 1
            ? {
                ...current.issue,
                issueId: null,
                sourceId: null,
                project: null,
                accessScope: null,
                descriptionMarkdown: '',
              }
            : current.issue,
        revision:
          hashVersion === 1
            ? null
            : {
                ...current.revision!,
                readId: legacyId,
                contentHash: 'c'.repeat(64),
                hashVersion,
              },
      };
      w.app.studio.database.sqlite.prepare('DELETE FROM jira_issue_reads').run();
      store.insertRead(legacy);
      expect(store.getRead(legacy.id)!.revision!.hashVersion).toBe(hashVersion);
      const again = await read(w, 'DEMO-5');
      expect(again.previousReadId).toBe(legacy.id);
      expect(again.changedSincePrevious, `v${hashVersion}`).toBe(false);
      const diff = JiraIssueDiff.parse(
        (await get(w, `/api/jira/reads/${legacy.id}/diff?against=${again.id}`)).json(),
      );
      expect(diff.changed).toBe(false);
      expect(diff.fields).toEqual([]);
      mock.update('DEMO-5');
      expect((await read(w, 'DEMO-5')).changedSincePrevious).toBe(true);
    }
  });
});

describe('Kaynak belgesi (K-114)', () => {
  it('GET /api/jira/reads/:id/source okumadan saf belge üretir; Jira’ya istek atmaz', async () => {
    const { w, connection } = await setup();
    const r = await read(w, 'DEMO-6');
    const before = mock.requests.length;
    const res = await get(w, `/api/jira/reads/${r.id}/source`);
    expect(res.statusCode, res.body).toBe(200);
    expect(mock.requests.length).toBe(before);
    const doc = JiraSourceDocument.parse(res.json());
    expect(doc).toMatchObject({
      sourceId: r.issue.sourceId,
      system: 'jira',
      issueId: r.issue.issueId,
      key: 'DEMO-6',
      project: r.issue.project,
      url: `${mock.url}/browse/DEMO-6`,
      title: r.issue.summary,
      updatedAt: r.issue.updated,
      revision: r.revision,
      accessScope: r.issue.accessScope,
      fields: { status: 'Done', resolution: { name: 'Done' }, parent: r.issue.parent },
      contentPolicy: connection.contentPolicy,
      links: { subtasks: [], related: [] },
    });
    expect(doc.acceptanceCriteria.map((c) => c.id)).toEqual(r.criteria.map((c) => c.id));
    expect(doc.markdown.startsWith('# DEMO-6 · Ödeme \\*özeti\\* \\[taslak\\]')).toBe(true);
    expect(doc.markdown).toContain('- Üst kayıt: DEMO-7 (epic) · Ödeme epiği');
    expect(doc.markdown).toContain('## Kabul kriterleri');
    expect(doc.markdown).toContain('## Özel alanlar');
    expect(doc.markdown).not.toContain('GIZLI-ALAN-DEGERI');
    // Nothing of it was stored.
    expect(databaseText(w)).not.toContain('## Özel alanlar');
  });

  it('kaynak kimliği olmayan (eski) okuma 409, bilinmeyen okuma 404', async () => {
    const { w } = await setup();
    const r = await read(w, 'DEMO-1');
    const legacy = {
      ...r,
      id: '00000000-0000-4000-8000-000000000002',
      issue: { ...r.issue, sourceId: null, issueId: null },
    };
    w.app.studio.jira.store.insertRead(legacy);
    expect((await get(w, `/api/jira/reads/${legacy.id}/source`)).statusCode).toBe(409);
    expect(
      (await get(w, '/api/jira/reads/00000000-0000-4000-8000-0000000000ff/source')).statusCode,
    ).toBe(404);
  });
});

describe('Proje erişimi', () => {
  it('Cloud: sayfalı /project/search; en çok 50 + truncated; bozuk girdiler atılır, adlar temizlenir', async () => {
    const { w, connection } = await setup();
    const first = JiraProjectListResponse.parse(
      (await get(w, `/api/jira/connections/${connection.id}/projects`)).json(),
    );
    expect(first.truncated).toBe(false);
    expect(first.items.map((p) => p.key)).toContain('DEMO');
    mock.setProjects([
      { id: '1', key: 'BAD KEY', name: 'x' },
      { id: 'not-a-number', key: 'BADID', name: 'x' },
      { id: 7, key: 'OK', name: `Ad ${CANARY.email}‮` },
      ...Array.from({ length: 70 }, (_, i) => ({
        id: String(20000 + i),
        key: `P${i}`,
        name: `P ${i}`,
      })),
    ]);
    mock.requests.length = 0;
    const res = await get(w, `/api/jira/connections/${connection.id}/projects`);
    expect(res.statusCode, res.body).toBe(200);
    const list = JiraProjectListResponse.parse(res.json());
    expect(list.items).toHaveLength(50);
    expect(list.truncated).toBe(true);
    expect(list.items[0]).toEqual({ key: 'OK', id: '7', name: 'Ad [maskeli:e-posta]' });
    expect(list.items.some((p) => p.key === 'BADID' || p.key === 'BAD KEY')).toBe(false);
    expect(mock.requests.length).toBeGreaterThan(1);
    expect(
      mock.requests.every(
        (q) => q.method === 'GET' && q.path.startsWith('/rest/api/3/project/search'),
      ),
    ).toBe(true);
  });

  it('Data Center: /project listesi; hata kodları eşlenir', async () => {
    const { w, connection } = await setup('data_center');
    const list = JiraProjectListResponse.parse(
      (await get(w, `/api/jira/connections/${connection.id}/projects`)).json(),
    );
    expect(list.items.length).toBeGreaterThan(3);
    expect(mock.requests.at(-1)!.path).toBe('/rest/api/2/project');
    const put = await w.app.inject({
      method: 'PUT',
      url: `/api/jira/connections/${connection.id}/credential`,
      payload: { token: MOCK_EXPIRED_TOKEN },
    });
    expect(put.statusCode).toBe(200);
    const failed = await get(w, `/api/jira/connections/${connection.id}/projects`);
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ error: { code: 'jira_auth_invalid' } });
    expect(failed.body).not.toContain(MOCK_EXPIRED_TOKEN);
    expect(
      (await get(w, '/api/jira/connections/00000000-0000-4000-8000-0000000000ff/projects'))
        .statusCode,
    ).toBe(404);
  });
});

describe('Artımlı arama hazırlığı (yalnız istemci; hiçbir yer içe almaz)', () => {
  const client = (deployment: 'cloud' | 'data_center'): JiraReadClient =>
    new JiraReadClient({
      site: normalizeSite(mock.url, { testMode: true }),
      deployment,
      auth:
        deployment === 'cloud'
          ? { kind: 'basic', email: MOCK_EMAIL, token: MOCK_TOKEN }
          : { kind: 'bearer', token: MOCK_PAT },
      ...FAST_CLIENT,
    });

  async function drain(
    c: JiraReadClient,
    updatedSince: string | null,
  ): Promise<{
    keys: string[];
    pages: number;
    next: { updatedSince: string | null; pageToken: string | null };
  }> {
    let cursor = { projectKey: 'DEMO', updatedSince, pageToken: null as string | null };
    const keys: string[] = [];
    for (let pages = 1; pages < 20; pages += 1) {
      const page = await c.searchUpdatedSince(cursor, { pageSize: 3 });
      keys.push(...page.issues.map((i) => i.key));
      if (page.done) return { keys, pages, next: page.next };
      expect(page.next.pageToken).not.toBeNull();
      cursor = page.next;
    }
    throw new Error('paging did not end');
  }

  for (const deployment of ['cloud', 'data_center'] as const)
    it(`${deployment}: sayfalar updated sırasıyla gelir; son sayfa sonraki eşitlemenin imlecini verir`, async () => {
      const c = client(deployment);
      const all = await drain(c, null);
      expect(all.pages).toBeGreaterThan(2);
      expect(new Set(all.keys).size).toBe(all.keys.length);
      expect(all.keys).toEqual(expect.arrayContaining(['DEMO-1', 'DEMO-6', 'DEMO-8', 'DEMO-11']));
      expect(all.keys.at(-1)).toBe('DEMO-8');
      expect(all.next).toMatchObject({
        updatedSince: '2026-12-13T08:00:00.000+0000',
        pageToken: null,
      });
      const since = await drain(c, all.next.updatedSince);
      expect(since.keys).toEqual(['DEMO-8']);
      const paths = mock.requests.map((q) => q.path);
      expect(
        paths.every((p) =>
          deployment === 'cloud'
            ? p.startsWith('/rest/api/3/search/jql?')
            : p.startsWith('/rest/api/2/search?'),
        ),
      ).toBe(true);
      const jql = new URL(paths.at(-1)!, mock.url).searchParams.get('jql');
      expect(jql).toBe(
        'project = "DEMO" AND updated >= "2026-12-13 08:00" ORDER BY updated ASC, key ASC',
      );
      expect(mock.requests.every((q) => q.method === 'GET')).toBe(true);
    });

  it('JQL tarihi hesabın saat diliminde, dakikaya yuvarlanır; geçersiz imleç reddedilir', async () => {
    expect(jqlMinute('2026-12-10T09:00:59.999+0000', 'UTC')).toBe('2026-12-10 09:00');
    expect(jqlMinute('2026-12-10T22:30:00.000Z', 'Europe/Istanbul')).toBe('2026-12-11 01:30');
    expect(() => jqlMinute('dün', 'UTC')).toThrow(RangeError);
    await expect(
      client('data_center').searchUpdatedSince({
        projectKey: 'DEMO',
        updatedSince: null,
        pageToken: 'abc',
      }),
    ).rejects.toMatchObject({ jiraCode: 'jira_bad_response' });
    await expect(
      client('cloud').searchUpdatedSince({
        projectKey: 'demo',
        updatedSince: null,
        pageToken: null,
      }),
    ).rejects.toThrow();
  });
});
