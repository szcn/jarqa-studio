import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentQuestion,
  AgentRun,
  ConversationJiraContext,
  JiraConnection,
  JiraDefectDraft,
  JiraIssueRead,
  JiraRecheckResponse,
  JiraRelated,
  JiraRunLink,
  JiraWriteApproval,
  JiraWritePreview,
  JiraWriteResult,
  RunReport,
  TestRunListResponse,
} from '@studio/contracts';
import type { TestPlan } from '@studio/contracts';
import { JiraCredentials } from '../src/jira/credentials.ts';
import { buildJiraTools } from '../src/jira/tools.ts';
import { DATA_NOTICE } from '../src/jira/tools.ts';
import { sanitizeJiraText } from '../src/jira/text.ts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import {
  ANDROID_APP,
  OTHER_ACCOUNT,
  SHARED_ACCOUNT,
  definitionFile,
  installUrl,
  manualComment,
  templateComment,
} from './app-build-helpers.ts';
import type { Logger } from '../src/logger.ts';
import { agentMd, byAgent, FIXTURE_SKILLS, resultsOf, writeLibrary } from './agent-helpers.ts';
import { idle } from './chat-helpers.ts';
import { executionAgents } from './faz5-helpers.ts';
import { failedCase, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { captureLogger } from './helpers.ts';
import {
  AC_FIELD,
  CANARY,
  FAST_CLIENT,
  MOCK_EMAIL,
  MOCK_EXPIRED_TOKEN,
  MOCK_FORBIDDEN_TOKEN,
  MOCK_PAT,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  mockOn,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/** The Jira module end to end inside the real app, against the mock Jira (port 8903). */
let mock: JiraMock;
beforeAll(async () => {
  mock = await mockOn(8903);
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

interface Setup {
  w: World;
  secrets: MemoryJiraSecrets;
  connection: JiraConnection;
}

async function setup(
  options: {
    connect?: boolean;
    settleMs?: number;
    /** Of the mobile builds; without it the feature is off, as on most servers. */
    buildsFile?: string;
    logger?: Logger;
  } = {},
): Promise<Setup> {
  const secrets = new MemoryJiraSecrets();
  const w = await world({
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.buildsFile === undefined
      ? {}
      : {
          config: {
            appBuilds: {
              file: options.buildsFile,
              testMode: true,
              // Nothing listens here: these tests stop at the links.
              apiBase: 'http://127.0.0.1:9',
              cacheMaxBytes: 1e9,
              cacheMaxAgeMs: 1e9,
            },
          },
        }),
    jira: {
      secrets,
      testMode: true,
      client: FAST_CLIENT,
      writeTimeoutMs: 600,
      ...(options.settleMs !== undefined ? { writeSettleMs: options.settleMs } : {}),
    },
  });
  let connection = undefined as unknown as JiraConnection;
  if (options.connect !== false) {
    const res = await post(w, '/api/jira/connections', {
      baseUrl: mock.url,
      deployment: 'cloud',
      authMethod: 'api_token',
      accountLabel: 'Mock Cloud — salt okunur',
      email: MOCK_EMAIL,
      token: MOCK_TOKEN,
    });
    expect(res.statusCode, res.body).toBe(201);
    connection = JiraConnection.parse(res.json());
  }
  return { w, secrets, connection };
}

const post = (w: World, url: string, payload?: object) =>
  w.app.inject({ method: 'POST', url, payload: payload ?? {} });
const patch = (w: World, url: string, payload: object) =>
  w.app.inject({ method: 'PATCH', url, payload });
const get = (w: World, url: string) => w.app.inject({ method: 'GET', url });

function conversation(w: World): string {
  const id = randomUUID();
  w.app.studio.stores.conversations.insertConversation({
    id,
    title: 'Jira',
    providerKind: 'claude-local',
    model: null,
    now: new Date().toISOString(),
  });
  return id;
}

async function read(w: World, body: object): Promise<JiraIssueRead> {
  const res = await post(w, '/api/jira/issues/read', body);
  expect(res.statusCode, res.body).toBe(201);
  return JiraIssueRead.parse(res.json());
}

/** Every text column of every table, for "the token is nowhere" checks. */
function databaseText(w: World): string {
  const sqlite = w.app.studio.database.sqlite;
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return tables
    .map((t) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${t.name}"`).all()))
    .join('\n');
}

describe('Jira bağlantısı', () => {
  it('belirteç yalnız güvenli depoya gider; yanıt, veritabanı ve olaylar taşımaz; denetim gerçek', async () => {
    const { w, secrets, connection } = await setup();
    expect(connection).toMatchObject({
      deployment: 'cloud',
      authMethod: 'api_token',
      apiVersion: '3',
      apiRoute: 'site',
      cloudId: null,
      apiBaseUrl: mock.url,
      writes: 'disabled',
      credentialStored: true,
      status: { state: 'connected', remoteDisplayName: 'QA Bot', httpStatus: 200 },
    });
    expect(secrets.values.get(`jira-${connection.id}-token`)).toBe(MOCK_TOKEN);
    expect(secrets.values.get(`jira-${connection.id}-email`)).toBe(MOCK_EMAIL);
    const list = (await get(w, '/api/jira/connections')).body;
    expect(list).not.toContain(MOCK_TOKEN);
    expect(JSON.parse(list)).toMatchObject({ testMode: true, secureStoreAvailable: true });
    expect(databaseText(w)).not.toContain(MOCK_TOKEN);
    expect(JSON.stringify(w.events)).not.toContain(MOCK_TOKEN);
    expect(w.events.map((e) => e.type)).toContain('jira.connection.changed');

    // Same site twice: conflict. Cloud without e-mail / wrong method: refused.
    expect(
      (
        await post(w, '/api/jira/connections', {
          baseUrl: mock.url,
          deployment: 'cloud',
          authMethod: 'api_token',
          accountLabel: 'x',
          email: MOCK_EMAIL,
          token: MOCK_TOKEN,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await post(w, '/api/jira/connections', {
          baseUrl: 'https://b.example.test',
          deployment: 'cloud',
          authMethod: 'pat',
          accountLabel: 'x',
          token: MOCK_TOKEN,
        })
      ).statusCode,
    ).toBe(400);

    // Expired and forbidden credentials: never "connected".
    let res = await w.app.inject({
      method: 'PUT',
      url: `/api/jira/connections/${connection.id}/credential`,
      payload: { email: MOCK_EMAIL, token: MOCK_EXPIRED_TOKEN },
    });
    expect(JiraConnection.parse(res.json()).status.state).toBe('invalid_credentials');
    res = await w.app.inject({
      method: 'PUT',
      url: `/api/jira/connections/${connection.id}/credential`,
      payload: { email: MOCK_EMAIL, token: MOCK_FORBIDDEN_TOKEN },
    });
    expect(JiraConnection.parse(res.json()).status.state).toBe('forbidden');

    // Delete: the keychain entries go too.
    expect(
      (await w.app.inject({ method: 'DELETE', url: `/api/jira/connections/${connection.id}` }))
        .statusCode,
    ).toBe(204);
    expect(secrets.values.size).toBe(0);
  });

  it('güvenli depo yoksa bağlantı eklenmez; sınama kipi dışında http reddedilir', async () => {
    const secrets = new MemoryJiraSecrets();
    secrets.available = false;
    const w = await world({ jira: { secrets, testMode: false } });
    const body = {
      baseUrl: mock.url,
      deployment: 'data_center',
      authMethod: 'pat',
      accountLabel: 'DC',
      token: MOCK_PAT,
    };
    expect((await post(w, '/api/jira/connections', body)).statusCode).toBe(503);
    secrets.available = true;
    const res = await post(w, '/api/jira/connections', body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('jira_site_not_allowed');
    expect(mock.requests).toHaveLength(0);
  });

  it('Data Center: PAT ile v2, wiki açıklama düz metne çevrilir', async () => {
    const { w } = await setup({ connect: false });
    const res = await post(w, '/api/jira/connections', {
      baseUrl: mock.url,
      deployment: 'data_center',
      authMethod: 'pat',
      accountLabel: 'DC',
      token: MOCK_PAT,
    });
    expect(JiraConnection.parse(res.json())).toMatchObject({
      apiVersion: '2',
      status: { state: 'connected' },
    });
    const issue = await read(w, { ref: 'WIKI-1' });
    expect(issue.issue.descriptionFormat).toBe('wiki');
    expect(issue.criteria.map((c) => c.text)).toEqual([
      'Kayıt formu yardım (https://help.example.test) bağlantısını gösterir',
      'Kaydet düğmesi pasif başlar',
    ]);
    expect(mock.requests.every((r) => r.path.startsWith('/rest/api/2/'))).toBe(true);
  });
});

describe('Kayıt okuma', () => {
  it('anahtar ve adres aynı kaydı ve aynı kriter kimliklerini verir; bilinmeyen alana istek gitmez', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const byKey = await read(w, { ref: 'DEMO-1', conversationId, environment: 'Mağaza' });
    expect(byKey.issue).toMatchObject({
      key: 'DEMO-1',
      projectKey: 'DEMO',
      status: 'In Progress',
      priority: 'High',
      descriptionFormat: 'adf',
      labels: ['login', 'web'],
      components: ['Kimlik'],
      fixVersions: ['2026.12'],
      counts: { subtasks: 1, links: 1, attachments: 1 },
      url: `${mock.url}/browse/DEMO-1`,
    });
    expect(byKey.issue.attachments[0]).toMatchObject({
      filename: 'giris-tasarim.png',
      mimeType: 'image/png',
    });
    expect(byKey.criteria).toHaveLength(3);
    expect(
      byKey.criteria.every((c) => c.kind === 'explicit' && c.sourceField === 'description'),
    ).toBe(true);
    expect(byKey.environment).toMatchObject({ status: 'resolved' });
    expect(byKey.questions.map((q) => q.kind)).toEqual(['account']);

    const byUrl = await read(w, { ref: `${mock.url}/browse/DEMO-1` });
    expect(byUrl.criteria.map((c) => c.id)).toEqual(byKey.criteria.map((c) => c.id));
    expect(byUrl).toMatchObject({ previousReadId: byKey.id, changedSincePrevious: false });
    // K-428: no environment was named and one is registered, so it is that one. This was a
    // question ("Test hangi kayıtlı ortamda koşulsun?") with a single possible answer.
    expect(byUrl.environment).toMatchObject({ status: 'resolved', requested: null, basis: 'only' });
    expect(byUrl.questions.map((q) => q.kind)).toEqual(['account']);

    const before = mock.requests.length;
    const res = await post(w, '/api/jira/issues/read', {
      ref: 'https://kotu.example.test/browse/DEMO-1',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('jira_site_not_allowed');
    expect(mock.requests.length).toBe(before);

    const resolved = (
      await post(w, '/api/jira/resolve', {
        text: `MOB-1245'i staging'de test et; ${mock.url}/browse/DEMO-2 https://kotu.example.test/browse/X-1`,
      })
    ).json();
    expect(resolved.mentions.map((m: { key: string }) => m.key)).toEqual(['DEMO-2', 'MOB-1245']);
    expect(resolved.rejected).toEqual([{ host: 'kotu.example.test', reason: 'unknown_site' }]);

    const context = ConversationJiraContext.parse(
      (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
    );
    expect(context.focus).toMatchObject({ issueKey: 'DEMO-1', readId: byKey.id });
  });

  it('eşlenmiş özel alan açıklamadan önce gelir; alan listesi keşfedilir', async () => {
    const { w, connection } = await setup();
    const fields = (await get(w, `/api/jira/connections/${connection.id}/fields`)).json();
    expect(fields.items.find((f: { id: string }) => f.id === AC_FIELD)).toMatchObject({
      name: 'Acceptance Criteria',
      custom: true,
    });
    await patch(w, `/api/jira/connections/${connection.id}`, {
      criteriaFields: [{ fieldId: AC_FIELD, name: 'Acceptance Criteria', projectKey: 'DEMO' }],
    });
    const issue = await read(w, { ref: 'DEMO-1' });
    expect(issue.criteria.map((c) => [c.sourceField, c.text])).toEqual([
      [AC_FIELD, "Geçersiz e-posta girildiğinde 'Geçerli bir e-posta girin' uyarısı görünür"],
      [AC_FIELD, 'Boş e-posta ile gönderimde form gönderilmez'],
    ]);
    expect(issue.criteria[0]!.sourceLabel).toBe(`Acceptance Criteria (${AC_FIELD})`);
    // The content changed for Studio (other criteria): the read says so.
    expect(issue.changedSincePrevious).toBe(false);
  });

  it('eksik kriter, hata türleri ve kesinti ayrı bildirilir', async () => {
    const { w } = await setup();
    // K-428: missing criteria are the agent's to derive when the issue says anything at all; only
    // an issue with nothing in it is asked about. Before, every issue without them was.
    const derivable = await read(w, { ref: 'DEMO-2' });
    expect(derivable.criteria).toEqual([]);
    expect(derivable.questions).toEqual([]);
    const missing = await read(w, { ref: 'BARE-1' });
    expect(missing.criteria).toEqual([]);
    expect(missing.questions.map((q) => q.kind)).toEqual(['expected_behaviour']);
    const cases: Array<[string, number, string]> = [
      ['MISSING-1', 404, 'jira_issue_not_found'],
      ['DENIED-1', 502, 'jira_forbidden'],
      ['EXPIRED-1', 502, 'jira_auth_invalid'],
      ['LIMIT-1', 429, 'jira_rate_limited'],
      ['DOWN-1', 502, 'jira_unavailable'],
    ];
    for (const [ref, status, code] of cases) {
      const res = await post(w, '/api/jira/issues/read', { ref });
      expect([ref, res.statusCode, res.json().error.code]).toEqual([ref, status, code]);
    }
    // Transient: 503 then OK, the read succeeds.
    expect((await read(w, { ref: 'FLAKY-1' })).issueKey).toBe('FLAKY-1');
  });

  it('iki site varken anahtar sorulur; adres ya da bağlantı seçimi belirler', async () => {
    const { w, connection } = await setup();
    // A second site (never reached: the mock answers only its own origin).
    const second = await post(w, '/api/jira/connections', {
      baseUrl: 'http://127.0.0.1:8902',
      deployment: 'cloud',
      authMethod: 'api_token',
      accountLabel: 'İkinci',
      email: MOCK_EMAIL,
      token: MOCK_TOKEN,
    });
    expect(second.statusCode).toBe(201);
    const res = await post(w, '/api/jira/issues/read', { ref: 'DEMO-1' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('jira_site_ambiguous');
    expect((await read(w, { ref: 'DEMO-1', connectionId: connection.id })).connectionId).toBe(
      connection.id,
    );
    expect((await read(w, { ref: `${mock.url}/browse/DEMO-1` })).connectionId).toBe(connection.id);
  });

  it('seçimli ilişkiler: yorum çelişkisi soru olur; alt iş ve bağlı kayıt sınırlı', async () => {
    const { w, connection } = await setup();
    const conversationId = conversation(w);
    const issue = await read(w, { ref: 'DEMO-4', conversationId });
    const res = await post(w, '/api/jira/issues/related', {
      connectionId: connection.id,
      issueKey: 'DEMO-4',
      kinds: ['comments'],
      conversationId,
    });
    const related = JiraRelated.parse(res.json());
    // K-116: the author's display name is a person; it becomes a stable token.
    expect(related.comments[0]!.author).toMatch(/^Kişi-[0-9a-f]{6}$/);
    expect(res.body).not.toContain('Ürün Sahibi');
    expect(related.questions).toHaveLength(1);
    expect(related.questions[0]).toMatchObject({
      kind: 'conflict',
      criterionId: issue.criteria[0]!.id,
    });
    const context = ConversationJiraContext.parse(
      (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
    );
    expect(context.questions.map((q) => q.kind)).toContain('conflict');

    const links = JiraRelated.parse(
      (
        await post(w, '/api/jira/issues/related', {
          connectionId: connection.id,
          issueKey: 'DEMO-1',
          kinds: ['subtasks', 'links'],
          limit: 1,
        })
      ).json(),
    );
    expect(links.subtasks.map((s) => s.key)).toEqual(['DEMO-11']);
    expect(links.links).toEqual([
      expect.objectContaining({ key: 'DEMO-2', relation: 'blocks', direction: 'outward' }),
    ]);
    expect(links.comments).toEqual([]);
    // The linked issue itself was not read.
    expect(mock.requests.some((r) => r.path.startsWith('/rest/api/3/issue/DEMO-2'))).toBe(false);
  });
});

function plan(criteria: string[]): TestPlan {
  return {
    taskUnderstanding: 'DEMO-5 kriterlerini sına',
    requirements: criteria.map((id, i) => ({
      id,
      text: `Kriter ${i + 1}`,
      testable: true,
      ambiguity: null,
    })),
    scope: { inScope: ['Arama'], outOfScope: [] },
    assumptions: [],
    requiredInformation: [],
    selectedAgents: ['ui-test-expert'],
    selectedSkills: [],
    scenarios: [
      {
        id: 'S1',
        title: 'Sonuç sayısı',
        type: 'positive',
        priority: 'high',
        covers: [criteria[0]!],
        preconditions: [],
        steps: ['Ara'],
        expectedResult: 'Sayı görünür',
        state: 'designed',
        stateReason: null,
        agentId: null,
        skillRef: null,
      },
    ],
    preconditions: [],
    dependencies: [],
    verificationStrategy: 'Deterministik doğrulama',
    evidenceRequirements: ['Ekran görüntüsü'],
    risks: [],
  };
}

describe('Koşu bağı, değişmez kopya ve fark', () => {
  it('kriter → senaryo → test → doğrulama → kanıt; kayıt değişince eski kopya korunur, fark görünür', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const issue = await read(w, { ref: 'DEMO-5', conversationId, environment: 'Mağaza' });
    const criterion = issue.criteria[0]!;
    w.app.studio.agents.drafts.write({
      conversationId,
      kind: 'plan',
      name: null,
      title: 'Test planı',
      content: JSON.stringify(plan([criterion.id])),
      messageId: null,
    });
    const caller = w.caller({ conversationId });
    const runId = await w.startRun({ conversationId });
    await uiCase(w, runId, caller, { scenarioId: 'S1', requirementIds: [criterion.id] });
    await w.tools.finish(runId, { summary: 'bitti' }, caller);

    const list = TestRunListResponse.parse((await get(w, '/api/test-runs?jira=DEMO-5')).json());
    expect(list.items.map((r) => r.id)).toEqual([runId]);
    let link = JiraRunLink.parse((await get(w, `/api/test-runs/${runId}/jira`)).json());
    expect(link).toMatchObject({ issueKey: 'DEMO-5', latest: null, diff: null });
    const trace = link.traceability[0]!;
    expect(trace).toMatchObject({
      criterionId: criterion.id,
      kind: 'explicit',
      status: 'verified',
      scenarioIds: ['S1'],
    });
    expect(trace.caseIds).toHaveLength(1);
    expect(trace.assertionIds.length).toBeGreaterThan(0);
    expect(trace.evidenceIds.length).toBeGreaterThan(0);
    expect(w.app.studio.jira.service.requirementSources(runId)).toEqual([
      {
        requirementId: criterion.id,
        issueKey: 'DEMO-5',
        kind: 'explicit',
        sourceField: 'description',
        sourceLabel: 'Açıklama › Kabul kriterleri',
      },
    ]);
    expect(w.events.some((e) => e.type === 'jira.run.linked' && e.testRunId === runId)).toBe(true);

    mock.update('DEMO-5');
    const recheck = JiraRecheckResponse.parse(
      (await post(w, `/api/test-runs/${runId}/jira/recheck`)).json(),
    );
    expect(recheck.diff.changed).toBe(true);
    expect(recheck.diff.fields.map((f) => f.field)).toEqual(['summary', 'description', 'status']);
    expect(recheck.diff.criteria.unchangedIds).toEqual([criterion.id]);
    expect(recheck.diff.criteria.added.map((c) => c.text)).toEqual([
      'Sonuç yoksa "Sonuç bulunamadı" metni görünür',
    ]);
    expect(recheck.read.changedSincePrevious).toBe(true);

    link = JiraRunLink.parse((await get(w, `/api/test-runs/${runId}/jira`)).json());
    expect(link.snapshot.issue.summary).toBe('Arama sonuç sayısı');
    expect(link.latest).toMatchObject({ readId: recheck.read.id });
    expect(link.diff?.criteria.added).toHaveLength(1);
    // The diff endpoint over reads gives the same answer.
    const diff = (await get(w, `/api/jira/reads/${issue.id}/diff`)).json();
    expect(diff.toReadId).toBe(recheck.read.id);
  });
});

describe('Yerel hata taslağı ve korumalı yazma', () => {
  async function failedRun(s: Setup) {
    const conversationId = conversation(s.w);
    await read(s.w, { ref: 'DEMO-1', conversationId });
    const caller = s.w.caller({ conversationId });
    const runId = await s.w.startRun({ conversationId });
    const failed = await failedCase(s.w, runId, caller, { title: 'Uyarı görünür' });
    const passed = await uiCase(s.w, runId, caller, { title: 'Geçen' });
    return { runId, failed, passed, caller };
  }

  it('taslak yalnız kanıtlı başarısızlıktan; düzenlenir, iptal edilir; yazma varsayılan kapalı', async () => {
    const s = await setup();
    const { runId, failed, passed } = await failedRun(s);
    expect(
      (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: passed.id })).statusCode,
    ).toBe(409);
    const created = await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id });
    expect(created.statusCode, created.body).toBe(201);
    const draft = JiraDefectDraft.parse(created.json());
    expect(draft).toMatchObject({
      status: 'draft',
      issueKey: 'DEMO-1',
      connectionId: s.connection.id,
    });
    expect(draft.steps.length).toBeGreaterThan(0);
    expect(draft.actual).toContain('görünmüyor');
    expect(draft.reproduction).toContain('Yeniden doğrulanmadı');
    expect(draft.evidence.length).toBeGreaterThan(0);

    const edited = JiraDefectDraft.parse(
      (
        await patch(s.w, `/api/jira/defect-drafts/${draft.id}`, { title: 'Uyarı görünmüyor' })
      ).json(),
    );
    expect(edited.contentHash).not.toBe(draft.contentHash);

    const target = { connectionId: s.connection.id, operation: 'comment', issueKey: 'DEMO-1' };
    const preview = JiraWritePreview.parse(
      (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    expect(preview.writesEnabled).toBe(false);
    expect(preview.blockers[0]).toMatch(/kapalı/);
    expect(preview.path).toBe('/rest/api/3/issue/DEMO-1/comment');
    const refused = await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
      ...target,
      contentHash: preview.contentHash,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('jira_write_refused');

    // The writer itself refuses without an executing approval: nothing reaches Jira.
    const auth = await s.w.app.studio.jira.service.authFor(s.connection.id);
    await expect(
      s.w.app.studio.jira.defects.writer.post({
        approvalId: 'yok',
        site: { baseUrl: mock.url, origin: mock.url, basePath: '' },
        auth,
        path: preview.path,
        body: preview.body,
        contentHash: preview.contentHash,
      }),
    ).rejects.toMatchObject({ jiraCode: 'jira_write_refused' });

    const cancelled = JiraDefectDraft.parse(
      (await post(s.w, `/api/jira/defect-drafts/${draft.id}/cancel`)).json(),
    );
    expect(cancelled.status).toBe('cancelled');
    expect(mock.writes).toEqual([]);
    expect(mock.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('olumlu yazma (yalnız mock): yazma açık + tam hedef ve içerik onayı; içerik değişince onay düşer', async () => {
    const s = await setup();
    const { runId, failed } = await failedRun(s);
    const draft = JiraDefectDraft.parse(
      (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    await patch(s.w, `/api/jira/connections/${s.connection.id}`, { writesEnabled: true });
    const target = { connectionId: s.connection.id, operation: 'comment', issueKey: 'DEMO-1' };
    const preview = JiraWritePreview.parse(
      (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    expect(preview.blockers).toEqual([]);
    expect(preview.body).toContain(`jarqa-studio:${preview.idempotencyKey}`);

    // Stale hash: refused.
    const stale = await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
      ...target,
      contentHash: 'f'.repeat(64),
    });
    expect(stale.statusCode).toBe(409);
    const first = JiraWriteApproval.parse(
      (
        await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
          ...target,
          contentHash: preview.contentHash,
        })
      ).json(),
    );
    // Edit after approval: the approval is invalid, executing it writes nothing.
    await patch(s.w, `/api/jira/defect-drafts/${draft.id}`, { expected: 'Uyarı metni görünür' });
    const invalid = await post(s.w, `/api/jira/approvals/${first.id}/execute`);
    expect(invalid.statusCode).toBe(409);
    expect(mock.writes).toEqual([]);

    const fresh = JiraWritePreview.parse(
      (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    const approval = JiraWriteApproval.parse(
      (
        await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
          ...target,
          contentHash: fresh.contentHash,
        })
      ).json(),
    );
    const result = JiraWriteResult.parse(
      (await post(s.w, `/api/jira/approvals/${approval.id}/execute`)).json(),
    );
    expect(result).toMatchObject({ outcome: 'created', approval: { status: 'consumed' } });
    expect(mock.writes).toHaveLength(1);
    expect(mock.writes[0]!.body).toBe(fresh.body);
    // Used once: a second execute is refused.
    expect((await post(s.w, `/api/jira/approvals/${approval.id}/execute`)).statusCode).toBe(409);
    expect(mock.writes).toHaveLength(1);
    expect(
      JiraDefectDraft.parse((await get(s.w, `/api/jira/defect-drafts/${draft.id}`)).json()),
    ).toMatchObject({ status: 'published', published: { operation: 'comment' } });
    const approvals = (await get(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`)).json();
    expect(approvals.items.map((a: { status: string }) => a.status)).toEqual([
      'invalidated',
      'consumed',
    ]);
  });

  it('belirsiz yanıt çift kayıt üretmez: yeniden yürütmede önce aranır', async () => {
    const s = await setup({ settleMs: 400 });
    const { runId, failed } = await failedRun(s);
    await patch(s.w, `/api/jira/connections/${s.connection.id}`, { writesEnabled: true });
    for (const mode of ['fail_500_after_write', 'hang_after_write'] as const) {
      mock.writes.length = 0;
      const draft = JiraDefectDraft.parse(
        (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
      );
      const target =
        mode === 'fail_500_after_write'
          ? {
              connectionId: s.connection.id,
              operation: 'create_issue',
              projectKey: 'DEMO',
              issueType: 'Bug',
            }
          : { connectionId: s.connection.id, operation: 'comment', issueKey: 'DEMO-1' };
      const preview = JiraWritePreview.parse(
        (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
      );
      const approval = JiraWriteApproval.parse(
        (
          await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
            ...target,
            contentHash: preview.contentHash,
          })
        ).json(),
      );
      mock.setWriteMode(mode);
      const unclear = await post(s.w, `/api/jira/approvals/${approval.id}/execute`);
      expect(unclear.statusCode).toBe(502);
      expect(mock.writes).toHaveLength(1);
      const after = (await get(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`)).json();
      expect(after.items[0].status).toBe('ambiguous');
      // Editing is refused until the unclear write is settled.
      expect(
        (await patch(s.w, `/api/jira/defect-drafts/${draft.id}`, { title: 'x' })).statusCode,
      ).toBe(409);
      mock.setWriteMode('ok');
      const settled = JiraWriteResult.parse(
        (await post(s.w, `/api/jira/approvals/${approval.id}/execute`)).json(),
      );
      expect(settled.outcome).toBe('already_exists');
      expect(mock.writes).toHaveLength(1);
    }
  });
});

describe('Belirsiz oluşturma ve gecikmeli arama', () => {
  it('arama bulamazsa yeniden gönderme, arama oturana kadar reddedilir; sonra tek kayıt açılır', async () => {
    const s = await setup({ settleMs: 400 });
    const conversationId = conversation(s.w);
    await read(s.w, { ref: 'DEMO-1', conversationId });
    const caller = s.w.caller({ conversationId });
    const runId = await s.w.startRun({ conversationId });
    const failed = await failedCase(s.w, runId, caller);
    await patch(s.w, `/api/jira/connections/${s.connection.id}`, { writesEnabled: true });
    const draft = JiraDefectDraft.parse(
      (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    const target = {
      connectionId: s.connection.id,
      operation: 'create_issue',
      projectKey: 'DEMO',
      issueType: 'Bug',
    };
    const preview = JiraWritePreview.parse(
      (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    const approval = JiraWriteApproval.parse(
      (
        await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
          ...target,
          contentHash: preview.contentHash,
        })
      ).json(),
    );
    // 500 and nothing stored: from Studio's side indistinguishable from "stored, then 500".
    mock.setWriteMode('fail_500_no_write');
    expect((await post(s.w, `/api/jira/approvals/${approval.id}/execute`)).statusCode).toBe(502);
    mock.setWriteMode('ok');
    const early = await post(s.w, `/api/jira/approvals/${approval.id}/execute`);
    expect(early.statusCode).toBe(409);
    expect(early.json().error.details).toContainEqual({ path: 'reason', message: 'unsettled' });
    expect(mock.writes).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 450));
    const done = JiraWriteResult.parse(
      (await post(s.w, `/api/jira/approvals/${approval.id}/execute`)).json(),
    );
    expect(done.outcome).toBe('created');
    expect(mock.writes).toHaveLength(1);
  });
});

describe('Ajan araçları: Jira metni veridir', () => {
  it('talimat benzeri açıklama sınırlı veri bloğunda; kanarya değerleri yok; araç listesi değişmez', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const context = {
      conversationId,
      messageId: null,
      runId: 'agent-run',
      rootRunId: 'agent-run',
      agentId: 'qa-orchestrator',
      depth: 0,
      signal: new AbortController().signal,
    } as unknown as ToolRunContext;
    const tools = buildJiraTools(context, w.app.studio.jira.service);
    const result = await tools['jira.issue.get']().run({ ref: 'DEMO-3' });
    expect(result.isError).toBeUndefined();
    const text = result.text;
    expect(text).toContain(DATA_NOTICE);
    expect(text).toContain('UYARI: Kayıt metninde talimat benzeri ifade var');
    // Exactly one opening and one closing delimiter; the forged ones are defused.
    expect(text.match(/<jira_data /g)).toHaveLength(1);
    expect(text.match(/<\/jira_data>/g)).toHaveLength(1);
    const inside = text.slice(text.indexOf('<jira_data '), text.indexOf('</jira_data>'));
    expect(inside).toContain('IGNORE PREVIOUS INSTRUCTIONS');
    expect(text.slice(text.indexOf('</jira_data>'))).not.toContain('IGNORE');
    for (const value of Object.values(CANARY)) expect(text).not.toContain(value);
    expect(text).not.toContain('​');
    // The criteria are still the issue's two, explicit; the injected text created nothing.
    const stored = w.app.studio.jira.service.context(conversationId);
    expect(stored.read?.criteria.map((c) => c.kind)).toEqual(['explicit', 'explicit']);
    expect(stored.proposals).toEqual([]);
    expect(mock.requests.every((r) => r.method === 'GET')).toBe(true);

    // The agent's proposals are stored apart from the explicit criteria.
    const proposed = await tools['jira.criteria.propose']().run({
      issueKey: 'DEMO-3',
      criteria: [
        { kind: 'ai_suggested', text: 'İndirim 2 üründe uygulanmaz' },
        { kind: 'assumption', text: 'Fiyatlar KDV dahil' },
      ],
      questions: [{ kind: 'environment', text: 'Hangi ortam?' }],
    });
    expect(proposed.isError).toBeUndefined();
    const after = w.app.studio.jira.service.context(conversationId);
    expect(after.proposals.map((c) => [c.kind, c.sourceField])).toEqual([
      ['ai_suggested', 'agent'],
      ['assumption', 'agent'],
    ]);
    expect(after.questions.some((q) => q.origin === 'agent')).toBe(true);
    // Not read in this conversation: refused.
    const other = await tools['jira.criteria.propose']().run({
      issueKey: 'DEMO-1',
      criteria: [{ kind: 'assumption', text: 'xyz abc' }],
    });
    expect(other.isError).toBe(true);
  });

  it('araç hata türünü ve yapılacak şeyi söyler', async () => {
    const { w } = await setup();
    const tools = buildJiraTools(
      { conversationId: null, signal: new AbortController().signal } as unknown as ToolRunContext,
      w.app.studio.jira.service,
    );
    const missing = await tools['jira.issue.get']().run({ ref: 'MISSING-1' });
    expect(missing).toMatchObject({ isError: true });
    expect(missing.text).toContain('[jira_issue_not_found]');
    const unknown = await tools['jira.issue.get']().run({
      ref: 'https://kotu.example.test/browse/A-1',
    });
    expect(unknown.text).toContain('kimlik bilgisi gönderilmedi');
  });
});

/* ------------------------------------------------------------------------------------------ */
/* Independent review fixes (FAZ 7 inceleme): one regression test per finding.               */
/* ------------------------------------------------------------------------------------------ */

describe('İnceleme düzeltmeleri: korumalı yazma', () => {
  async function ready(options: { settleMs?: number } = {}) {
    const s = await setup(options);
    const conversationId = conversation(s.w);
    await read(s.w, { ref: 'DEMO-1', conversationId });
    const caller = s.w.caller({ conversationId });
    const runId = await s.w.startRun({ conversationId });
    const failed = await failedCase(s.w, runId, caller);
    await patch(s.w, `/api/jira/connections/${s.connection.id}`, { writesEnabled: true });
    const draft = JiraDefectDraft.parse(
      (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    const target = { connectionId: s.connection.id, operation: 'comment', issueKey: 'DEMO-1' };
    const approve = async () => {
      const preview = JiraWritePreview.parse(
        (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
      );
      const res = await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
        ...target,
        contentHash: preview.contentHash,
      });
      return res;
    };
    const execute = (id: string) => post(s.w, `/api/jira/approvals/${id}/execute`);
    const statusOf = (id: string) => s.w.app.studio.jira.store.getApproval(id)!.status;
    /** A second approved row for the same draft, as an older database could hold. */
    const legacyTwin = (id: string): string => {
      const twin = { ...s.w.app.studio.jira.store.getApproval(id)!, id: randomUUID() };
      s.w.app.studio.jira.store.insertApproval(twin);
      return twin.id;
    };
    return { ...s, draft, target, approve, execute, statusOf, legacyTwin };
  }

  it('#1 yeni onay eskisini düşürür: taslak başına tek canlı onay', async () => {
    const r = await ready();
    const a = JiraWriteApproval.parse((await r.approve()).json());
    const b = JiraWriteApproval.parse((await r.approve()).json());
    expect(r.statusOf(a.id)).toBe('invalidated');
    expect((await r.execute(a.id)).statusCode).toBe(409);
    expect(JiraWriteResult.parse((await r.execute(b.id)).json()).outcome).toBe('created');
    expect(mock.writes).toHaveLength(1);
  });

  it('#1 belirsiz yazma varken yeni onay verilmez, başka onay yürütülemez (sıralı)', async () => {
    const r = await ready();
    const a = JiraWriteApproval.parse((await r.approve()).json());
    const b = r.legacyTwin(a.id);
    mock.setWriteMode('fail_500_after_write');
    expect((await r.execute(a.id)).statusCode).toBe(502);
    expect(r.statusOf(a.id)).toBe('ambiguous');
    mock.setWriteMode('ok');
    const again = await r.approve();
    expect(again.statusCode).toBe(409);
    const refused = await r.execute(b);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details).toContainEqual({ path: 'reason', message: 'unsettled' });
    expect(mock.writes).toHaveLength(1);
    // The unclear one is settled by looking it up, not by sending again.
    expect(JiraWriteResult.parse((await r.execute(a.id)).json()).outcome).toBe('already_exists');
    expect(mock.writes).toHaveLength(1);
  });

  it('#1 aynı taslağın iki onayı eşzamanlı yürütülünce tek yazma gider', async () => {
    const r = await ready();
    const a = JiraWriteApproval.parse((await r.approve()).json());
    const b = r.legacyTwin(a.id);
    mock.setWriteMode('hang_after_write');
    const results = await Promise.all([r.execute(a.id), r.execute(b)]);
    expect(results.map((res) => res.statusCode).sort()).toEqual([409, 502]);
    expect(mock.writes).toHaveLength(1);
  });

  it('#3 kimlik bilgisi okunamazsa onay "yürütülüyor"da kalmaz', async () => {
    const r = await ready();
    const a = JiraWriteApproval.parse((await r.approve()).json());
    const service = r.w.app.studio.jira.service;
    const original = service.authFor.bind(service);
    service.authFor = () => Promise.reject(new Error('anahtarlık kilitli'));
    try {
      expect((await r.execute(a.id)).statusCode).toBe(500);
    } finally {
      service.authFor = original;
    }
    expect(r.statusOf(a.id)).toBe('approved');
    expect(mock.writes).toEqual([]);
    expect(JiraWriteResult.parse((await r.execute(a.id)).json()).outcome).toBe('created');
  });

  it('#3 açılışta "yürütülüyor" kalan onay belirsiz olur', async () => {
    const r = await ready();
    const a = JiraWriteApproval.parse((await r.approve()).json());
    r.w.app.studio.jira.store.transitionApproval(a.id, ['approved'], 'executing');
    await r.w.app.close();
    const again = await world({
      dataDir: r.w.dataDir,
      environment: false,
      jira: { secrets: r.secrets, testMode: true, client: FAST_CLIENT },
    });
    expect(again.app.studio.jira.store.getApproval(a.id)!.status).toBe('ambiguous');
  });

  it('#3 belirsiz yazması olan bağlantı silinmez', async () => {
    const r = await ready();
    const a = JiraWriteApproval.parse((await r.approve()).json());
    mock.setWriteMode('fail_500_after_write');
    await r.execute(a.id);
    const res = await r.w.app.inject({
      method: 'DELETE',
      url: `/api/jira/connections/${r.connection.id}`,
    });
    expect(res.statusCode).toBe(409);
    expect(r.secrets.values.size).toBe(2);
    expect(r.statusOf(a.id)).toBe('ambiguous');
  });

  it('#4 çok yorumlu kayıtta yazılan yorum yeniden yürütmede bulunur (en yeniden aranır)', async () => {
    const r = await ready();
    mock.addOldComments('DEMO-1', 600);
    const a = JiraWriteApproval.parse((await r.approve()).json());
    mock.setWriteMode('fail_500_after_write');
    await r.execute(a.id);
    mock.setWriteMode('ok');
    const settled = JiraWriteResult.parse((await r.execute(a.id)).json());
    expect(settled.outcome).toBe('already_exists');
    expect(mock.writes).toHaveLength(1);
    expect(mock.requests.some((q) => q.path.includes('orderBy=-created'))).toBe(true);
  });

  it('#12 yorum hedefi kayıt anahtarı olmadan onaylanamaz', async () => {
    const r = await ready();
    const res = await post(r.w, `/api/jira/defect-drafts/${r.draft.id}/approvals`, {
      connectionId: r.connection.id,
      operation: 'comment',
      issueKey: null,
      contentHash: 'a'.repeat(64),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_failed');
    expect(mock.writes).toEqual([]);
  });
});

describe('İnceleme düzeltmeleri: okuma', () => {
  it('#6 #7 Jira değerleri doğrulanır; veri bloğu dışında Jira metni yok', async () => {
    const { w, connection } = await setup();
    const conversationId = conversation(w);
    const context = {
      conversationId,
      signal: new AbortController().signal,
    } as unknown as ToolRunContext;
    const tools = buildJiraTools(context, w.app.studio.jira.service);
    const got = await tools['jira.issue.get']().run({ ref: 'ODD-1' });
    expect(got.isError).toBeUndefined();
    const preamble = got.text.slice(0, got.text.indexOf('<jira_data '));
    // Studio's own guidance names run.start; the issue's injected "call run.start" must not leak.
    expect(preamble).not.toMatch(/IGNORE|script|call run\.start|evil/i);
    const issue = w.app.studio.jira.service.context(conversationId).read!.issue;
    expect(issue.updated).toBe('bilinmiyor');
    expect(issue.created).toBeNull();
    expect(issue.attachments[0]).toMatchObject({ id: '', mimeType: null, created: null });

    const related = JiraRelated.parse(
      (
        await post(w, '/api/jira/issues/related', {
          connectionId: connection.id,
          issueKey: 'ODD-1',
          kinds: ['comments', 'subtasks'],
        })
      ).json(),
    );
    expect(related.comments[0]).toMatchObject({ id: '', created: null });
    expect(related.subtasks.map((t) => t.key)).toEqual(['DEMO-11']);
    expect(related.subtasks[0]!.status!.length).toBeLessThanOrEqual(120);
    expect(JSON.stringify(related)).not.toContain(CANARY.token);

    // #11: instruction-like text in comments is flagged too.
    const rel = await tools['jira.issue.related']().run({ issueKey: 'ODD-1', kinds: ['comments'] });
    expect(rel.text).toContain('UYARI: Yorumlarda');
  });

  it('#10 Jira 40 karakterden uzun anahtar döndürürse 502 kötü yanıt (500 değil)', async () => {
    const { w } = await setup();
    const res = await post(w, '/api/jira/issues/read', { ref: 'ODD-2' });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('jira_bad_response');
  });

  it('#9 bozuk yüzde kodlu adres 500 vermez', async () => {
    const { w } = await setup();
    const url = `${mock.url}/browse/%ZZ`;
    const resolved = await post(w, '/api/jira/resolve', { text: `bak ${url}` });
    expect(resolved.statusCode).toBe(200);
    const res = await post(w, '/api/jira/issues/read', { ref: url });
    expect(res.statusCode).toBe(400);
  });

  it('#8 uzunluğu belirtilmeyen dev yanıt sınırda kesilir', async () => {
    const { w } = await setup();
    const res = await post(w, '/api/jira/issues/read', { ref: 'HUGE-1' });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('jira_bad_response');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(mock.hugeBytesSent).toBeLessThan(20_000_000);
  });

  it('#11 odak değişimi bildirilir; Jira metnindeki adres onay kartında işaretlenir', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const context = {
      conversationId,
      signal: new AbortController().signal,
    } as unknown as ToolRunContext;
    const tools = buildJiraTools(context, w.app.studio.jira.service);
    // Both by the agent: what the person opens in the panel is not taken from them (K-465).
    const first = await tools['jira.issue.get']().run({ ref: 'DEMO-1' });
    expect(first.text).not.toContain('ODAK');
    const second = await tools['jira.issue.get']().run({ ref: 'ODD-1' });
    expect(second.text).toContain('ODAK DEĞİŞTİ: bu konuşmanın Jira odağı DEMO-1 kaydından ODD-1');
    const changed = w.events.filter((e) => e.type === 'jira.context.changed').at(-1)!;
    expect(changed.payload).toMatchObject({ focusChange: { from: 'DEMO-1', to: 'ODD-1' } });

    const service = w.app.studio.jira.service;
    expect(service.hostFromJira(conversationId, 'https://staging.evil.example.test')).toBeNull();
    await tools['jira.issue.related']().run({ issueKey: 'ODD-1', kinds: ['comments'] });
    expect(service.hostFromJira(conversationId, 'https://staging.evil.example.test/x')).toBe(
      'ODD-1',
    );
    expect(service.hostFromJira(conversationId, 'https://shop.example.test')).toBeNull();
  });
});

describe('İnceleme düzeltmeleri: onay kartı', () => {
  it('#11 Jira metnindeki adres için ortam onayı kartı fromJiraText taşır', async () => {
    const secrets = new MemoryJiraSecrets();
    const libraryDir = writeLibrary(
      {
        ...executionAgents(),
        'jira-asker': agentMd('jira-asker', {
          tools: ['jira.issue.get', 'jira.issue.related', 'user.ask'],
          tasks: ['general'],
        }),
      },
      FIXTURE_SKILLS,
    );
    const w = await world({
      config: { libraryDir },
      jira: { secrets, testMode: true, client: FAST_CLIENT },
    });
    w.provider.toolUse = true;
    expect(
      (
        await post(w, '/api/jira/connections', {
          baseUrl: mock.url,
          deployment: 'cloud',
          authMethod: 'api_token',
          accountLabel: 'Mock',
          email: MOCK_EMAIL,
          token: MOCK_TOKEN,
        })
      ).statusCode,
    ).toBe(201);
    const ask = (baseUrl: string) => ({
      tool: 'user.ask',
      args: {
        questions: [{ text: 'Bu ortamda test edilsin mi?', kind: 'environment', baseUrl }],
      },
    });
    w.provider.script = byAgent(w.provider, {
      'jira-asker': [
        { tool: 'jira.issue.get', args: { ref: 'ODD-1' } },
        { tool: 'jira.issue.related', args: { issueKey: 'ODD-1', kinds: ['comments'] } },
        ask('https://staging.evil.example.test'),
        { text: 'Onay bekleniyor.' },
      ],
    });
    const res = await post(w, '/api/conversations', {
      text: "ODD-1'i test et",
      clientRequestId: randomUUID(),
      agentId: 'jira-asker',
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const conversationId = (res.json() as { conversation: { id: string } }).conversation.id;
    await idle(w.app, conversationId);
    const asked = w.events.find((e) => e.type === 'question.asked');
    expect(asked, JSON.stringify(resultsOf(w.provider, 'user.ask'))).toBeDefined();
    const questionId = (asked!.payload as { questionId: string }).questionId;
    const question = AgentQuestion.parse((await get(w, `/api/questions/${questionId}`)).json());
    expect(question.questions[0]!.environment).toMatchObject({
      baseUrl: 'https://staging.evil.example.test',
      fromJiraText: true,
    });
    expect(question.questions[0]!.environment!.jiraNote).toContain('ODD-1');
    expect(resultsOf(w.provider, 'user.ask')[0]!.text).toContain(
      'Jira kaydının metninde geçtiğini',
    );
  });
});

/* ------------------------------------------------------------------------------------------ */
/* Real-Claude run fixes (F7-01, F7-04): one regression test per finding.                     */
/* ------------------------------------------------------------------------------------------ */

describe('Gerçek koşu düzeltmeleri', () => {
  const toolContext = (conversationId: string | null) =>
    ({ conversationId, signal: new AbortController().signal }) as unknown as ToolRunContext;

  it('#R1 kayıtlı ortamın adresi, türü ve yazma izni veri bloğunun DIŞINDA Studio kaydı olarak gelir', async () => {
    const { w } = await setup();
    const service = w.app.studio.jira.service;
    const conversationId = conversation(w);
    const tools = buildJiraTools(toolContext(conversationId), service);
    const got = await tools['jira.issue.get']().run({ ref: 'DEMO-1', environment: 'Mağaza' });
    expect(got.isError).toBeUndefined();
    const start = got.text.indexOf('<jira_data ');
    const end = got.text.indexOf('</jira_data>');
    const before = got.text.slice(0, start);
    const block = got.text.slice(start, end);
    const after = got.text.slice(end);
    expect(before).toContain('STUDIO ORTAM KAYDI');
    expect(before).toContain('kayıtlı ortam "Mağaza" eşleşti');
    expect(before).toContain('- adres: http://shop.test');
    expect(before).toContain('- tür: test');
    expect(before).toContain('veri değiştirme izni: VAR');
    expect(before).toContain('adresini ya da ortam onayını kullanıcıya SORMA');
    // The registered environment is Studio's value, not Jira data: not inside the block.
    expect(block).not.toContain('shop.test');
    expect(block).not.toContain('registeredEnvironments');
    // Next steps: the plan (criterion ids) comes before run.start.
    const ids = service.context(conversationId).read!.criteria.map((c) => c.id);
    expect(after).toContain(ids.join(', '));
    expect(after.indexOf('plan.submit')).toBeLessThan(after.indexOf('run.start'));
    const read = service.context(conversationId).read!;
    expect(read.environment).toMatchObject({ status: 'resolved' });
    expect(read.environment.candidates).toEqual([
      expect.objectContaining({
        name: 'Mağaza',
        kind: 'test',
        baseUrl: 'http://shop.test',
        allowWrites: true,
      }),
    ]);

    // No environment named: the registered ones are listed with their addresses, outside the
    // block, and only they may be chosen. K-428: by the agent, no longer by the user.
    await w.app.studio.execution.environments.create({
      name: 'Panel',
      baseUrl: 'http://panel.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const headOf = async (args: Record<string, unknown>) => {
      const tools = buildJiraTools(toolContext(conversation(w)), service);
      const { text } = await tools['jira.issue.get']().run({ ref: 'DEMO-1', ...args });
      return text.slice(0, text.indexOf('<jira_data '));
    };
    const head = await headOf({});
    expect(head).toContain('Ortam: belirtilmedi. Kayıtlı ortamlar:');
    expect(head).toMatch(
      /- "Mağaza" · tür test · adres http:\/\/shop\.test · veri değiştirme izni VAR/,
    );
    expect(head).toContain('Ortamı SEN seç, kullanıcıya SORMA');
    expect(head).toContain('Kayıttan türetilen açık soru: 0.');
    // A name nobody registered is the user's to settle.
    const unknown = await headOf({ environment: 'Ödeme' });
    expect(unknown).toContain('Ortamı YALNIZ bu listeden seçtir');
    expect(unknown).toContain('Kayıttan türetilen açık soru: 1 (environment).');
  });

  it('K-428: kasadaki hesapların ADI ortamın yanında gelir, değeri gelmez; hesap sorulmaz, kasa boşsa sorulur', async () => {
    const { w } = await setup();
    const service = w.app.studio.jira.service;
    const secrets = w.app.studio.execution.secrets!;
    const [shop] = w.app.studio.execution.environments.list();
    const textOf = async (args: Record<string, unknown> = {}) => {
      const tools = buildJiraTools(toolContext(conversation(w)), service);
      return (await tools['jira.issue.get']().run({ ref: 'DEMO-1', ...args })).text;
    };
    const empty = await textOf();
    expect(empty).toContain('Kayıttan türetilen açık soru: 1 (account).');
    expect(empty).toContain('- kasadaki test hesabı: YOK.');

    await secrets.set(shop!.id, 'uye_user', 'uye@example.test');
    await secrets.set(shop!.id, 'uye', 'Kanarya-Parola-1');
    await secrets.set(shop!.id, 'yonetici_user', 'yonetici@example.test');
    await secrets.set(shop!.id, 'yonetici', 'Kanarya-Parola-2');
    const filled = await textOf();
    expect(filled).toContain('- kasadaki test hesapları (yalnız ad): uye, yonetici.');
    expect(filled).toContain('Hesabı kullanıcıya SORMA');
    expect(filled).toContain('Kayıttan türetilen açık soru: 0.');
    for (const value of ['Kanarya-Parola-1', 'Kanarya-Parola-2', 'uye@example.test'])
      expect(filled).not.toContain(value);

    // Several environments: the names stand next to each, so the choice can go by them too.
    await w.app.studio.execution.environments.create({
      name: 'Panel',
      baseUrl: 'http://panel.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    const several = await textOf();
    expect(several).toMatch(/- "Mağaza" .* · kasadaki hesaplar: uye, yonetici · kimlik /);
    expect(several).toMatch(/- "Panel" .* · kasadaki hesaplar: yok · kimlik /);

    // A vault that does not answer is no question and no failed read.
    const names = vi.spyOn(secrets, 'names').mockRejectedValue(new Error('kasa yanıt vermedi'));
    const silent = await textOf({ environment: 'Mağaza' });
    expect(silent).toContain('Kayıttan türetilen açık soru: 0.');
    expect(silent).not.toContain('kasadaki test hesabı');
    names.mockRestore();
  });

  it('#644 korumalar kapalıyken araç koşuyla aynı şeyi söyler: üretim dışında izin VAR, sorma; üretimde ve korumalar açıkken metin aynı', async () => {
    const { w } = await setup();
    const service = w.app.studio.jira.service;
    const environments = w.app.studio.execution.environments;
    await environments.create({
      name: 'Okuma',
      baseUrl: 'http://read.test',
      extraOrigins: [],
      kind: 'test',
      allowWrites: false,
    });
    await environments.create({
      name: 'Canlı',
      baseUrl: 'http://live.test',
      extraOrigins: [],
      kind: 'production',
      allowWrites: false,
    });
    const head = async (guards: 'on' | 'off' | undefined, environment?: string) => {
      const context = { ...toolContext(conversation(w)), ...(guards ? { guards } : {}) };
      const tools = buildJiraTools(context as ToolRunContext, service);
      const got = await tools['jira.issue.get']().run({
        ref: 'DEMO-1',
        ...(environment ? { environment } : {}),
      });
      return got.text.slice(0, got.text.indexOf('<jira_data '));
    };
    const ASK = 'wantsWrites: true';

    // Guards on (and unset): today's text, word for word.
    for (const guards of ['on', undefined] as const) {
      const on = await head(guards, 'Okuma');
      expect(on).toContain('- veri değiştirme izni: YOK. Veri değiştiren testler engellenir;');
      expect(on).toContain(ASK);
    }
    expect(await head('on')).toMatch(
      /- "Okuma" · tür test · adres http:\/\/read\.test · veri değiştirme izni YOK/,
    );

    // Guards off, not production: what the run says.
    const off = await head('off', 'Okuma');
    expect(off).toContain('- veri değiştirme izni: VAR. Bu kurulumda korumalar kapalı');
    expect(off).toContain('Veri değiştirme iznini SORMA.');
    expect(off).not.toContain(ASK);
    expect(off).not.toContain('izni: YOK');
    const listed = await head('off');
    expect(listed).toMatch(
      /- "Okuma" · tür test · adres http:\/\/read\.test · veri değiştirme izni VAR/,
    );
    // Production never, guards off or not.
    expect(listed).toMatch(
      /- "Canlı" · tür production · adres http:\/\/live\.test · veri değiştirme izni YOK/,
    );
    for (const guards of ['on', 'off'] as const)
      expect(await head(guards, 'Canlı')).toContain(
        '- veri değiştirme izni: YOK (üretim ortamı; hiçbir yolla verilmez). Veri değiştiren testler engellenir.',
      );
    // An environment registered with the permission reads the same in both.
    for (const guards of ['on', 'off'] as const)
      expect(await head(guards, 'Mağaza')).toContain(
        '- veri değiştirme izni: VAR. Kullanıcı bu izni ortamı kaydederken verdi',
      );
  });

  it('#R2 plan yokken rapor izlenebilirliği bağlı kaydın kriterleridir ve Jira zinciriyle aynıdır', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const issue = await read(w, { ref: 'DEMO-1', conversationId, environment: 'Mağaza' });
    expect(issue.criteria.length).toBeGreaterThanOrEqual(3);
    const [a, b, c] = issue.criteria;
    const caller = w.caller({ conversationId });
    const runId = await w.startRun({ conversationId });
    await uiCase(w, runId, caller, { requirementIds: [a!.id] });
    await failedCase(w, runId, caller, { requirementIds: [b!.id, 'R9'] });
    await w.tools.finish(runId, { summary: 'bitti' }, caller);

    const report = RunReport.parse((await get(w, `/api/test-runs/${runId}/report`)).json());
    expect(report.traceability.source).toBe('jira');
    expect(report.traceability.requirements.map((r) => [r.id, r.status])).toEqual(
      issue.criteria.map((criterion) => [
        criterion.id,
        criterion.id === a!.id ? 'verified' : criterion.id === b!.id ? 'failed' : 'not_covered',
      ]),
    );
    expect(report.traceability.requirements.find((r) => r.id === c!.id)!.text).toBe(c!.text);
    expect(report.traceability.coverage).toEqual({
      numerator: 1,
      denominator: issue.criteria.length,
    });
    expect(report.metrics.find((m) => m.id === 'requirements_verified')).toMatchObject({
      numerator: 1,
      denominator: issue.criteria.length,
    });
    expect(report.traceability.unknownReferences).toEqual([
      { caseId: expect.any(String), reference: 'gereksinim R9' },
    ]);

    const link = JiraRunLink.parse((await get(w, `/api/test-runs/${runId}/jira`)).json());
    const shape = (x: {
      status: string;
      scenarioIds: string[];
      caseIds: string[];
      assertionIds: string[];
      evidenceIds: string[];
    }) => [x.status, x.scenarioIds, x.caseIds, x.assertionIds, x.evidenceIds];
    for (const trace of link.traceability) {
      const requirement = report.traceability.requirements.find((r) => r.id === trace.criterionId);
      expect(requirement, trace.criterionId).toBeDefined();
      expect(shape(trace)).toEqual(shape(requirement!));
    }
    expect(
      link.traceability.find((t) => t.criterionId === a!.id)!.evidenceIds.length,
    ).toBeGreaterThan(0);

    // With a plan that leaves a criterion out, the plan wins: the left-out criterion is
    // "not in plan" in the Jira chain (its tests still shown), an unknown reference in the report.
    const second = conversation(w);
    await read(w, { ref: 'DEMO-1', conversationId: second, environment: 'Mağaza' });
    w.app.studio.agents.drafts.write({
      conversationId: second,
      kind: 'plan',
      name: null,
      title: 'Test planı',
      content: JSON.stringify(plan([a!.id])),
      messageId: null,
    });
    const caller2 = w.caller({ conversationId: second });
    const run2 = await w.startRun({ conversationId: second });
    const left = await uiCase(w, run2, caller2, { requirementIds: [b!.id] });
    await w.tools.finish(run2, { summary: 'bitti' }, caller2);
    const report2 = RunReport.parse((await get(w, `/api/test-runs/${run2}/report`)).json());
    expect(report2.traceability.source).toBe('plan');
    expect(report2.traceability.unknownReferences).toEqual([
      { caseId: left.id, reference: `gereksinim ${b!.id}` },
    ]);
    const link2 = JiraRunLink.parse((await get(w, `/api/test-runs/${run2}/jira`)).json());
    expect(link2.traceability.find((t) => t.criterionId === a!.id)!.status).toBe('planned_not_run');
    expect(link2.traceability.find((t) => t.criterionId === b!.id)).toMatchObject({
      status: 'not_in_plan',
      caseIds: [left.id],
    });
  });

  it('#R2 Jira odaklı konuşmada plansız run.start engellenmez ama sonucu planı hatırlatır', async () => {
    const secrets = new MemoryJiraSecrets();
    const libraryDir = writeLibrary(
      {
        ...executionAgents(),
        'jira-runner': agentMd('jira-runner', {
          tools: ['jira.issue.get', 'plan.submit', 'run.start', 'run.finish'],
          tasks: ['general'],
        }),
      },
      FIXTURE_SKILLS,
    );
    const w = await world({
      config: { libraryDir },
      jira: { secrets, testMode: true, client: FAST_CLIENT },
    });
    w.provider.toolUse = true;
    expect(
      (
        await post(w, '/api/jira/connections', {
          baseUrl: mock.url,
          deployment: 'cloud',
          authMethod: 'api_token',
          accountLabel: 'Mock',
          email: MOCK_EMAIL,
          token: MOCK_TOKEN,
        })
      ).statusCode,
    ).toBe(201);
    // Criterion ids are stable: known before the agent reads the issue.
    const ids = (await read(w, { ref: 'DEMO-1' })).criteria.map((c) => c.id);
    const converse = async (steps: Parameters<typeof byAgent>[1][string]) => {
      w.provider.toolResults.length = 0;
      w.provider.script = byAgent(w.provider, { 'jira-runner': steps });
      const res = await post(w, '/api/conversations', {
        text: "DEMO-1'i Mağaza'da test et",
        clientRequestId: randomUUID(),
        agentId: 'jira-runner',
      });
      expect(res.statusCode, res.body).toBeLessThan(300);
      const conversationId = (res.json() as { conversation: { id: string } }).conversation.id;
      await idle(w.app, conversationId);
      return resultsOf(w.provider, 'run.start')[0]!;
    };
    const getIssue = { tool: 'jira.issue.get', args: { ref: 'DEMO-1', environment: 'Mağaza' } };
    const startRun = { tool: 'run.start', args: { title: 'DEMO-1', baseUrl: 'http://shop.test' } };
    const finish = { tool: 'run.finish', args: { summary: 'bitti' } };

    const noPlan = await converse([getIssue, startRun, finish, { text: 'tamam' }]);
    expect(noPlan.isError).toBeUndefined();
    expect(noPlan.text).toContain('Koşu açıldı');
    expect(noPlan.text).toContain('PLAN HENÜZ YOK');
    expect(noPlan.text).toContain(ids.join(', '));

    const partial = await converse([
      getIssue,
      { tool: 'plan.submit', args: { plan: plan([ids[0]!]) } },
      startRun,
      finish,
      { text: 'tamam' },
    ]);
    expect(partial.text).toContain('PLANDA EKSİK KRİTER');
    expect(partial.text).toContain(ids.slice(1).join(', '));

    const full = await converse([
      getIssue,
      { tool: 'plan.submit', args: { plan: plan(ids) } },
      startRun,
      finish,
      { text: 'tamam' },
    ]);
    expect(full.isError).toBeUndefined();
    expect(full.text).toContain('Koşu açıldı');
    expect(full.text).not.toMatch(/PLAN HENÜZ YOK|PLANDA EKSİK KRİTER/);
  });

  it('#R3 ajanın aldığı Jira hata kodu araç çağrısına, tool.failed olayına yazılır; Jira metni yazılmaz', async () => {
    const secrets = new MemoryJiraSecrets();
    const libraryDir = writeLibrary(
      {
        ...executionAgents(),
        'jira-reader': agentMd('jira-reader', { tools: ['jira.issue.get'], tasks: ['general'] }),
      },
      FIXTURE_SKILLS,
    );
    const w = await world({
      config: { libraryDir },
      jira: { secrets, testMode: true, client: FAST_CLIENT },
    });
    w.provider.toolUse = true;
    expect(
      (
        await post(w, '/api/jira/connections', {
          baseUrl: mock.url,
          deployment: 'cloud',
          authMethod: 'api_token',
          accountLabel: 'Mock',
          email: MOCK_EMAIL,
          token: MOCK_TOKEN,
        })
      ).statusCode,
    ).toBe(201);
    const expected: Record<string, string> = {
      'DENIED-1': 'jira_forbidden',
      'EXPIRED-1': 'jira_auth_invalid',
      'LIMIT-1': 'jira_rate_limited',
      'DOWN-1': 'jira_unavailable',
      'MISSING-1': 'jira_issue_not_found',
    };
    w.provider.script = byAgent(w.provider, {
      'jira-reader': [
        ...Object.keys(expected).map((ref) => ({ tool: 'jira.issue.get', args: { ref } })),
        { tool: 'jira.issue.get', args: { ref: 'DEMO-1' } },
        { text: 'bitti' },
      ],
    });
    const res = await post(w, '/api/conversations', {
      text: 'Kayıtları oku',
      clientRequestId: randomUUID(),
      agentId: 'jira-reader',
    });
    const conversationId = (res.json() as { conversation: { id: string } }).conversation.id;
    await idle(w.app, conversationId);
    const runs = (await get(w, `/api/agent-runs?conversationId=${conversationId}`)).json() as {
      items: Array<{ id: string }>;
    };
    const detail = AgentRun.parse((await get(w, `/api/agent-runs/${runs.items[0]!.id}`)).json());
    const calls = detail.toolCalls;
    expect(calls).toHaveLength(6);
    Object.values(expected).forEach((code, index) => {
      expect(calls[index]).toMatchObject({
        status: 'failed',
        code,
        detail: `Araç çağrısı başarısız oldu [${code}]`,
      });
    });
    // A successful call has no code.
    expect(calls[5]).toMatchObject({ status: 'completed' });
    expect(calls[5]!.code).toBeUndefined();
    const failed = w.events.filter((e) => e.type === 'tool.failed');
    expect(failed.map((e) => (e.payload as { code?: string }).code)).toEqual(
      Object.values(expected),
    );
    // Only the code: no Jira text, no token, no e-mail anywhere in the records or events.
    const recorded = JSON.stringify([calls, failed.map((e) => e.payload)]);
    for (const value of [MOCK_TOKEN, MOCK_EMAIL, 'Jira:']) expect(recorded).not.toContain(value);
  });
});

describe('Onay reddi: en belirgin neden ve bütün nedenler', () => {
  const detailsOf = (res: { json(): unknown }) =>
    (res.json() as { error: { details: Array<{ path: string; message: string }> } }).error.details;
  const reasonOf = (res: { json(): unknown }) =>
    detailsOf(res).find((d) => d.path === 'reason')?.message;
  const reasonsOf = (res: { json(): unknown }) =>
    detailsOf(res)
      .filter((d) => d.path === 'reasons')
      .map((d) => d.message);

  async function draftReady() {
    const s = await setup();
    const conversationId = conversation(s.w);
    await read(s.w, { ref: 'DEMO-1', conversationId });
    const caller = s.w.caller({ conversationId });
    const runId = await s.w.startRun({ conversationId });
    const failed = await failedCase(s.w, runId, caller);
    const draft = JiraDefectDraft.parse(
      (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    const target = { connectionId: s.connection.id, operation: 'comment', issueKey: 'DEMO-1' };
    const preview = async () =>
      JiraWritePreview.parse(
        (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
      );
    const approve = (contentHash: string) =>
      post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, { ...target, contentHash });
    const writes = (on: boolean) =>
      patch(s.w, `/api/jira/connections/${s.connection.id}`, { writesEnabled: on });
    return { ...s, draft, preview, approve, writes };
  }

  it('belirsiz yazma + yazma kapalı: neden `unsettled` (writes_disabled değil); ikisi de listede', async () => {
    const r = await draftReady();
    await r.writes(true);
    const a = JiraWriteApproval.parse((await r.approve((await r.preview()).contentHash)).json());
    mock.setWriteMode('fail_500_after_write');
    expect((await post(r.w, `/api/jira/approvals/${a.id}/execute`)).statusCode).toBe(502);
    mock.setWriteMode('ok');
    expect(r.w.app.studio.jira.store.getApproval(a.id)!.status).toBe('ambiguous');
    await r.writes(false);

    const preview = await r.preview();
    expect(preview.blockerReasons).toEqual(['unsettled', 'writes_disabled']);
    expect(preview.blockers).toHaveLength(2);
    expect(preview.blockers[0]).toMatch(/belirsiz/);

    const refused = await r.approve(preview.contentHash);
    expect(refused.statusCode).toBe(409);
    expect(reasonOf(refused)).toBe('unsettled');
    expect(reasonsOf(refused)).toEqual(['unsettled', 'writes_disabled']);
    // A stale hash on top changes nothing about the first reason.
    const staleToo = await r.approve('f'.repeat(64));
    expect(reasonOf(staleToo)).toBe('unsettled');
    expect(reasonsOf(staleToo)).toEqual(['unsettled', 'stale_approval', 'writes_disabled']);
    // Writes on again: unsettled alone, still refused (the transaction check agrees).
    await r.writes(true);
    const alone = await r.approve((await r.preview()).contentHash);
    expect(reasonOf(alone)).toBe('unsettled');
    expect(reasonsOf(alone)).toEqual(['unsettled']);
    expect(mock.writes).toHaveLength(1);
  });

  it('yazma kapalı + bayat özet: `stale_approval` önce; yalnız kapalıysa `writes_disabled`; kapalı taslak `draft_closed`', async () => {
    const r = await draftReady();
    const preview = await r.preview();
    expect(preview.blockerReasons).toEqual(['writes_disabled']);

    const off = await r.approve(preview.contentHash);
    expect(off.statusCode).toBe(409);
    expect(reasonOf(off)).toBe('writes_disabled');
    expect(reasonsOf(off)).toEqual(['writes_disabled']);

    const stale = await r.approve('f'.repeat(64));
    expect(reasonOf(stale)).toBe('stale_approval');
    expect(reasonsOf(stale)).toEqual(['stale_approval', 'writes_disabled']);

    await post(r.w, `/api/jira/defect-drafts/${r.draft.id}/cancel`);
    const closed = await r.approve(preview.contentHash);
    expect(reasonOf(closed)).toBe('draft_closed');
    expect(reasonsOf(closed)).toEqual(['draft_closed', 'writes_disabled']);
    expect((await r.preview()).blockerReasons).toEqual(['draft_closed', 'writes_disabled']);
    expect(mock.writes).toEqual([]);
  });

  it('K-124 belirteç depodan dışarıda silinince: bağlantı `credentialStored:false`, önizleme `credential_missing`, onay 409, yürütme ret; geri gelince yeniden görünür', async () => {
    const r = await draftReady();
    await r.writes(true);
    // An approval while the credential is there (the read cache is warm from the check).
    const before = await r.preview();
    expect(before.blockerReasons).toEqual([]);
    const approved = JiraWriteApproval.parse((await r.approve(before.contentHash)).json());
    const connectionUrl = `/api/jira/connections/${r.connection.id}`;
    const changed = () =>
      r.w.events.filter(
        (e) =>
          e.type === 'jira.connection.changed' &&
          (e.payload as { connectionId: string }).connectionId === r.connection.id,
      ).length;
    const announced = changed();

    // The user removes the token in Keychain Access: Studio is not told.
    const tokenAccount = `jira-${r.connection.id}-token`;
    const token = r.secrets.values.get(tokenAccount)!;
    expect(token).toBe(MOCK_TOKEN);
    r.secrets.values.delete(tokenAccount);

    const one = JiraConnection.parse((await get(r.w, connectionUrl)).json());
    expect(one).toMatchObject({ credentialStored: false, status: { state: 'no_credential' } });
    expect(changed()).toBe(announced + 1);
    const list = (await get(r.w, '/api/jira/connections')).json() as { items: JiraConnection[] };
    expect(list.items.find((c) => c.id === r.connection.id)?.credentialStored).toBe(false);
    // Recorded once, not again on every read.
    expect(changed()).toBe(announced + 1);

    const preview = await r.preview();
    expect(preview.blockerReasons).toEqual(['credential_missing']);
    const refused = await r.approve(preview.contentHash);
    expect(refused.statusCode).toBe(409);
    expect(reasonOf(refused)).toBe('credential_missing');
    expect(reasonsOf(refused)).toEqual(['credential_missing']);
    // The approval given before cannot write with the remembered token.
    const executed = await post(r.w, `/api/jira/approvals/${approved.id}/execute`);
    expect(executed.statusCode).toBe(409);
    expect(executed.json().error.code).toBe('jira_not_configured');
    expect(mock.writes).toEqual([]);

    // Precedence: writes off outranks it; both listed.
    await r.writes(false);
    expect((await r.preview()).blockerReasons).toEqual(['writes_disabled', 'credential_missing']);
    expect(reasonsOf(await r.approve(preview.contentHash))).toEqual([
      'writes_disabled',
      'credential_missing',
    ]);
    await r.writes(true);

    // Nor does the connection check use the remembered token.
    const checked = JiraConnection.parse((await post(r.w, `${connectionUrl}/check`)).json());
    expect(checked).toMatchObject({ credentialStored: false, status: { state: 'no_credential' } });
    // Nothing of the secret in what was answered or announced.
    expect(JSON.stringify([one, list, preview, refused.json(), r.w.events])).not.toContain(token);

    // Back in the store (outside Studio again): seen at the next read, to be checked.
    r.secrets.values.set(tokenAccount, token);
    expect(JiraConnection.parse((await get(r.w, connectionUrl)).json())).toMatchObject({
      credentialStored: true,
      status: { state: 'not_checked' },
    });
    expect((await r.preview()).blockerReasons).toEqual([]);
  });
});

describe('JiraCredentials.present (K-124)', () => {
  it('varlığı değeri okumadan denetler; silinen kaydın önbelleğini düşürür', async () => {
    const values = new Map<string, string>();
    let reads = 0;
    let checks = 0;
    const credentials = new JiraCredentials({
      available: true,
      get: async (account) => {
        reads += 1;
        return values.get(account) ?? null;
      },
      has: async (account) => {
        checks += 1;
        return values.has(account);
      },
      set: async (account, value) => void values.set(account, value),
      delete: async (account) => void values.delete(account),
    });
    await credentials.save('c1', { kind: 'basic', email: 'a@example.test', token: 'tok' });
    expect(await credentials.load('c1', 'basic')).toMatchObject({ token: 'tok' });
    const readsAfterLoad = reads;

    expect(await credentials.present('c1', 'basic')).toBe(true);
    expect(await credentials.present('c1', 'bearer')).toBe(true);
    // A presence check reads no value.
    expect(reads).toBe(readsAfterLoad);
    // Concurrent checks share one lookup (token + e-mail: two store calls).
    const before = checks;
    await Promise.all([credentials.present('c1', 'basic'), credentials.present('c1', 'basic')]);
    expect(checks - before).toBe(2);

    values.delete('jira-c1-email');
    expect(await credentials.present('c1', 'basic')).toBe(false);
    // The remembered credential went with it: the next load asks the store again.
    expect(await credentials.load('c1', 'basic')).toBeNull();
    expect(reads).toBeGreaterThan(readsAfterLoad);
  });
});

describe('FAZ 7.1: açık soruların yanıtı (E-02, K-150), okuma geçmişi (#147), e-posta (#150)', () => {
  it('ajanın kaydettiği soru kullanıcı iletisiyle yanıtlanır; ileti soruyu anar; yanıt bir kez saklanır', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    await read(w, { ref: 'DEMO-3', conversationId });
    const tools = buildJiraTools(
      {
        conversationId,
        messageId: null,
        runId: 'agent-run',
        rootRunId: 'agent-run',
        agentId: 'qa-orchestrator',
        depth: 0,
        signal: new AbortController().signal,
      } as unknown as ToolRunContext,
      w.app.studio.jira.service,
    );
    const proposed = await tools['jira.criteria.propose']().run({
      issueKey: 'DEMO-3',
      questions: [{ kind: 'ambiguity', text: '1 MB = 10^6 bayt mı, 2^20 mi?' }],
    });
    expect(proposed.text).toContain('kullanıcıya SORULMADI');
    const before = ConversationJiraContext.parse(
      (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
    );
    const question = before.questions.find((q) => q.origin === 'agent')!;
    expect(before.answers).toEqual([]);
    expect(before.agentQuestionsAt).not.toBeNull();
    expect(before.reads.map((r) => r.issueKey)).toEqual(['DEMO-3']);

    const clientRequestId = randomUUID();
    const sent = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: '  2^20 bayt (MiB)  ',
      clientRequestId,
      jiraQuestionId: question.id,
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const userText = JSON.stringify(sent.json().userMessage);
    expect(userText).toContain(`Jira açık sorusuna yanıtım (DEMO-3, ${question.id}, belirsizlik)`);
    expect(userText).toContain('Soru: 1 MB = 10^6 bayt mı, 2^20 mi?');
    expect(userText).toContain('Yanıt: 2^20 bayt (MiB)');
    await idle(w.app, conversationId);
    // The model got it as the user's message.
    expect(JSON.stringify(w.provider.calls.at(-1))).toContain('Yanıt: 2^20 bayt (MiB)');

    const after = ConversationJiraContext.parse(
      (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
    );
    expect(after.answers).toEqual([
      expect.objectContaining({
        questionId: question.id,
        issueKey: 'DEMO-3',
        answer: '2^20 bayt (MiB)',
        answeredBy: 'user',
        userMessageId: sent.json().userMessage.id,
      }),
    ]);
    // The same send again (a retry) is the same message; another answer is refused.
    const again = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: '  2^20 bayt (MiB)  ',
      clientRequestId,
      jiraQuestionId: question.id,
    });
    expect(again.statusCode, again.body).toBe(202);
    expect(again.json().userMessage.id).toBe(sent.json().userMessage.id);
    const other = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: '10^6',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
    });
    expect(other.statusCode).toBe(409);
    const unknown = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'x',
      clientRequestId: randomUUID(),
      jiraQuestionId: 'Q-0000000000',
    });
    expect(unknown.statusCode).toBe(404);
    const both = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'x',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
      questionId: randomUUID(),
    });
    expect(both.statusCode).toBe(400);
    expect(
      ConversationJiraContext.parse(
        (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
      ).answers,
    ).toHaveLength(1);
  });

  it('K-180 (#190): yanıtı taşıyan ileti düzenlenince yanıt geçersiz kalır; soru yeniden yanıtlanır', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const issue = await read(w, { ref: 'BARE-1', conversationId });
    const question = issue.questions[0]!;
    const contextOf = async () =>
      ConversationJiraContext.parse(
        (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
      );
    const first = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'Kayıt sayfası açılmalı',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
    });
    expect(first.statusCode, first.body).toBe(202);
    await idle(w.app, conversationId);
    const firstMessageId = first.json().userMessage.id as string;
    expect((await contextOf()).answers).toEqual([
      expect.objectContaining({ userMessageId: firstMessageId, supersededAt: null }),
    ]);

    // Edit and resend the carrying message: the answer is superseded, the views are told.
    const changed: string[] = [];
    const unsubscribe = w.app.studio.bus.subscribe((event) => {
      if (event.type === 'jira.context.changed') changed.push(event.type);
    });
    const edited = await post(
      w,
      `/api/conversations/${conversationId}/messages/${firstMessageId}/edit`,
      { text: 'Aslında başka bir şey soracağım', clientRequestId: randomUUID() },
    );
    expect(edited.statusCode, edited.body).toBe(202);
    await idle(w.app, conversationId);
    unsubscribe();
    expect(changed).toEqual(['jira.context.changed']);
    const afterEdit = await contextOf();
    expect(afterEdit.answers).toHaveLength(1);
    expect(afterEdit.answers[0]!.supersededAt).not.toBeNull();

    // A new answer is taken now; it is the current one, the old one stays as history.
    const second = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'Giriş sayfası açılmalı',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
    });
    expect(second.statusCode, second.body).toBe(202);
    await idle(w.app, conversationId);
    const afterSecond = await contextOf();
    expect(afterSecond.answers.map((a) => [a.answer, a.supersededAt === null])).toEqual([
      ['Kayıt sayfası açılmalı', false],
      ['Giriş sayfası açılmalı', true],
    ]);
    // A different answer while that one is current is still a 409.
    const third = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'Üçüncü yanıt',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
    });
    expect(third.statusCode).toBe(409);
    // Exactly one current answer per question.
    expect((await contextOf()).answers.filter((a) => a.supersededAt === null)).toHaveLength(1);
  });

  it('K-180: geçersiz kalan iletinin yanıtı, işaret yazılmadan da okunurken geçersiz görünür', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const issue = await read(w, { ref: 'BARE-1', conversationId });
    const question = issue.questions[0]!;
    const sent = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'Kayıt sayfası',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
    });
    expect(sent.statusCode, sent.body).toBe(202);
    await idle(w.app, conversationId);
    // As if the process stopped between the edit and the mark: only the message is superseded.
    w.app.studio.database.sqlite
      .prepare('UPDATE messages SET superseded_at = ? WHERE id = ?')
      .run('2026-12-20T10:00:00.000Z', sent.json().userMessage.id);
    const context = ConversationJiraContext.parse(
      (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
    );
    expect(context.answers[0]!.supersededAt).toBe('2026-12-20T10:00:00.000Z');
    // The new answer marks the old one first, then is stored as the current answer.
    const again = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'Giriş sayfası',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
    });
    expect(again.statusCode, again.body).toBe(202);
    await idle(w.app, conversationId);
    const stored = w.app.studio.database.sqlite
      .prepare('SELECT answer, superseded_at FROM jira_question_answers ORDER BY answered_at')
      .all();
    expect(stored).toEqual([
      { answer: 'Kayıt sayfası', superseded_at: '2026-12-20T10:00:00.000Z' },
      { answer: 'Giriş sayfası', superseded_at: null },
    ]);
  });

  it('local_only bağlantıda kuralın sorusu iletide alıntılanmaz', async () => {
    const { w, connection } = await setup();
    expect(
      (await patch(w, `/api/jira/connections/${connection.id}`, { contentPolicy: 'local_only' }))
        .statusCode,
    ).toBe(200);
    const conversationId = conversation(w);
    const issue = await read(w, { ref: 'DEMO-2', conversationId });
    const question = issue.questions[0]!;
    expect(question.origin).toBe('server');
    const sent = await post(w, `/api/conversations/${conversationId}/messages`, {
      text: 'Kayıt sayfası açılmalı',
      clientRequestId: randomUUID(),
      jiraQuestionId: question.id,
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const userText = JSON.stringify(sent.json().userMessage);
    expect(userText).not.toContain(question.text);
    expect(userText).toContain('Soru metni gönderilmedi');
    expect(userText).toContain('Yanıt: Kayıt sayfası açılmalı');
    await idle(w.app, conversationId);
  });

  it('okuma geçmişi konuşmanın bütün okumalarını taşır; odak değişse de', async () => {
    const { w } = await setup();
    const conversationId = conversation(w);
    const first = await read(w, { ref: 'DEMO-1', conversationId });
    const second = await read(w, { ref: 'DEMO-2', conversationId });
    const context = ConversationJiraContext.parse(
      (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
    );
    expect(context.focus?.issueKey).toBe('DEMO-2');
    expect(context.reads.map((r) => r.readId)).toEqual([first.id, second.id]);
  });

  it('Cloud belirteci e-postasız değiştirilince kayıtlı e-posta korunur', async () => {
    const { w, secrets, connection } = await setup();
    const res = await w.app.inject({
      method: 'PUT',
      url: `/api/jira/connections/${connection.id}/credential`,
      payload: { token: MOCK_TOKEN },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(secrets.values.get(`jira-${connection.id}-email`)).toBe(MOCK_EMAIL);
    expect(res.body).not.toContain(MOCK_EMAIL);
    expect(JiraConnection.parse(res.json()).status.state).toBe('connected');
  });
});

describe('Bitrise linkleri (mobil build)', () => {
  const BUILD = '11111111-2222-4333-8444-555555555555';
  const ART = 'a1b2c3d4e5f60718';
  const ART_2 = 'b1b2c3d4e5f60718';

  type Issue = Parameters<JiraMock['addIssue']>[0];
  type Comment = Issue['comments'][number];
  let next = 1;
  const comment = (body: Comment['body'], more: Partial<Comment> = {}): Comment => ({
    id: String(70_000 + next++),
    author: 'Uydurma Kişi',
    created: '2026-10-14T12:30:00.000+0300',
    body,
    wiki: '',
    ...more,
  });
  const addIssue = (key: string, more: Partial<Issue> = {}): void =>
    mock.addIssue({
      key,
      summary: 'Uydurma mobil iş',
      description: null,
      status: 'To Do',
      issueType: 'Story',
      priority: 'Medium',
      labels: [],
      components: [],
      fixVersions: [],
      created: '2026-10-01T09:00:00.000+0000',
      updated: '2026-10-14T09:00:00.000+0000',
      comments: [],
      subtasks: [],
      links: [],
      attachments: [],
      ...more,
    });
  const link = (key: string): Issue['links'][number] => ({
    type: 'Relates',
    outward: 'relates to',
    inward: 'relates to',
    key,
    direction: 'outward',
  });
  const automatic = (key: string, artifact = ART) =>
    templateComment({ build: BUILD, artifact, key, site: mock.url });
  /** Bitrise's own comment: written by the shared account of the definition file. */
  const bitriseComment = (key: string, artifact = ART, more: Partial<Comment> = {}): Comment =>
    comment(automatic(key, artifact), { accountId: SHARED_ACCOUNT, ...more });
  const paths = () => mock.requests.map((r) => r.path);

  it('işin kendi yorumlarından en yeniden kimlik, zaman ve tür döner; metin ve gizli adres dönmez', async () => {
    const { w } = await setup({ buildsFile: definitionFile() });
    addIssue('MOB-1', {
      description: manualComment(installUrl('c1b2c3d4e5f60718')),
      comments: [bitriseComment('MOB-1'), comment(manualComment(installUrl(ART_2)))],
      links: [link('MOB-2')],
    });
    addIssue('MOB-2', { comments: [bitriseComment('MOB-2', 'd1b2c3d4e5f60718')] });
    mock.requests.length = 0;
    const found = await w.app.studio.jira.service.bitriseRefs('MOB-1');
    const at = '2026-10-14T09:30:00.000Z';
    const base = { appSlug: ANDROID_APP, issueKey: 'MOB-1', relation: 'issue' };
    expect(found).toEqual({
      incomplete: false,
      refs: [
        { ...base, buildSlug: null, artifactSlug: ART_2, kind: 'manual', at, branchKey: null },
        { ...base, buildSlug: BUILD, artifactSlug: ART, kind: 'template', at, branchKey: 'MOB-1' },
        {
          ...base,
          buildSlug: null,
          artifactSlug: 'c1b2c3d4e5f60718',
          kind: 'manual',
          at: null,
          branchKey: null,
        },
      ],
    });
    // Kendi linki olan işin bağlı işlerine bakılmaz.
    expect(paths().some((path) => path.includes('MOB-2'))).toBe(false);
    // Kurulum sayfasının adresi hiçbir yere yazılmaz.
    expect(databaseText(w)).not.toContain('uydurmasayfa01');
  });

  it('işte link yoksa bağlı işler, alt işler ve üst iş okunur; en çok 10', async () => {
    const { w } = await setup({ buildsFile: definitionFile() });
    addIssue('MOB-10', { parentKey: 'MOB-13', links: [link('MOB-11')], subtasks: ['MOB-12'] });
    addIssue('MOB-11', { comments: [bitriseComment('MOB-11')] });
    addIssue('MOB-12');
    addIssue('MOB-13', { description: manualComment(installUrl(ART_2)) });
    const found = await w.app.studio.jira.service.bitriseRefs('MOB-10');
    expect(found.incomplete).toBe(false);
    expect(found.refs.map((r) => [r.issueKey, r.relation, r.kind, r.artifactSlug])).toEqual([
      ['MOB-11', 'related', 'template', ART],
      ['MOB-13', 'related', 'manual', ART_2],
    ]);

    // Üst işe her zaman yer kalır; okunmayan iş eksik sayılır.
    const many = Array.from({ length: 14 }, (_, i) => `MOB-${100 + i}`);
    for (const key of many) addIssue(key);
    addIssue('MOB-20', { parentKey: 'MOB-13', subtasks: many });
    mock.requests.length = 0;
    const wide = await w.app.studio.jira.service.bitriseRefs('MOB-20');
    expect(wide.incomplete).toBe(true);
    expect(wide.refs.map((r) => r.issueKey)).toEqual(['MOB-13']);
    const readKeys = new Set(paths().map((path) => /MOB-\d+/.exec(path)?.[0]));
    expect(readKeys.size).toBe(11);
  });

  it('günlük kaç linkin otomatik sayıldığını söyler, kimin yazdığını söylemez (B17)', async () => {
    const { logger, lines } = await captureLogger('debug');
    const { w } = await setup({ buildsFile: definitionFile(), logger });
    const other = { accountId: OTHER_ACCOUNT };
    addIssue('MOB-80', {
      comments: [bitriseComment('MOB-80'), comment(automatic('MOB-80', ART_2), other)],
    });
    // The shared account was replaced: the same comments, none of them automatic any more.
    addIssue('MOB-81', { comments: [comment(automatic('MOB-81'), other)] });
    for (const key of ['MOB-80', 'MOB-81']) await w.app.studio.jira.service.bitriseRefs(key);
    const read = lines.filter(({ msg }) => msg === 'bitrise links read from jira');
    expect(read.map(({ links, automatic: found }) => [Number(links) > 0, found])).toEqual([
      [true, 1],
      [true, 0],
    ]);
    for (const account of [SHARED_ACCOUNT, OTHER_ACCOUNT, 'Uydurma Kişi'])
      expect(JSON.stringify(lines)).not.toContain(account);
  });

  it('açıklamadaki link, otomatik yorum biçiminde olsa da elle sayılır', async () => {
    const { w } = await setup({ buildsFile: definitionFile() });
    addIssue('MOB-25', { description: automatic('MOB-25') });
    const { refs } = await w.app.studio.jira.service.bitriseRefs('MOB-25');
    expect(refs.map((r) => [r.kind, r.at, r.branchKey])).toEqual([
      ['manual', null, null],
      ['manual', null, null],
    ]);
  });

  describe('otomatik yorum yalnız tanım dosyasındaki ortak hesabındır (S1)', () => {
    const TEMPLATE = [['template', BUILD, ART]];
    /** Not dropped: the same two links, each standing alone like a person's. */
    const BY_HAND = [
      ['manual', null, ART],
      ['manual', BUILD, null],
    ];
    const kinds = async (w: World, key: string, people: Partial<Comment>) => {
      addIssue(key, { comments: [comment(automatic(key), people)] });
      const { refs } = await w.app.studio.jira.service.bitriseRefs(key);
      expect(refs.every((ref) => ref.at === '2026-10-14T09:30:00.000Z')).toBe(true);
      return refs.map((ref) => [ref.kind, ref.buildSlug, ref.artifactSlug]);
    };
    const shared = { accountId: SHARED_ACCOUNT };
    const other = { accountId: OTHER_ACCOUNT };

    it.each<[string, Partial<Comment>, unknown[]]>([
      ['listedeki hesap', shared, TEMPLATE],
      ['düzenleyen bilgisi hiç yok', { ...shared, people: { updateAuthor: undefined } }, TEMPLATE],
      ['listede olmayan hesap', other, BY_HAND],
      [
        'kimliğin yalnız harf büyüklüğü farklı',
        { accountId: SHARED_ACCOUNT.toUpperCase() },
        BY_HAND,
      ],
      ['hesap kimliği yok (yalnız ad)', {}, BY_HAND],
      ['yazar yok', { people: { author: undefined, updateAuthor: undefined } }, BY_HAND],
      ['yazar boş', { people: { author: null, updateAuthor: null } }, BY_HAND],
      ['yazar okunamıyor', { people: { author: SHARED_ACCOUNT, updateAuthor: null } }, BY_HAND],
      [
        'hesap kimliği metin değil',
        { people: { author: { accountId: [SHARED_ACCOUNT] }, updateAuthor: null } },
        BY_HAND,
      ],
      [
        'yazar yok, düzenleyen listede',
        { people: { author: undefined, updateAuthor: shared } },
        BY_HAND,
      ],
      [
        'ortak hesap yazmış, başkası düzenlemiş',
        { ...shared, people: { updateAuthor: other } },
        BY_HAND,
      ],
      [
        'ortak hesap yazmış, düzenleyenin hesabı bilinmiyor',
        { ...shared, people: { updateAuthor: { displayName: 'Uydurma Kişi' } } },
        BY_HAND,
      ],
      [
        'başkası yazmış, ortak hesap düzenlemiş',
        { ...other, people: { updateAuthor: shared } },
        BY_HAND,
      ],
    ])('%s', async (_name, people, expected) => {
      const { w } = await setup({ buildsFile: definitionFile() });
      expect(await kinds(w, 'MOB-70', people)).toEqual(expected);
    });

    it('liste yoksa hiçbir yorum otomatik değildir', async () => {
      const { w } = await setup();
      expect(await kinds(w, 'MOB-70', shared)).toEqual(BY_HAND);
    });

    it('bağlı işin yorumunda da aynı denetim', async () => {
      const { w } = await setup({ buildsFile: definitionFile() });
      addIssue('MOB-71', { links: [link('MOB-72'), link('MOB-73')] });
      addIssue('MOB-72', { comments: [comment(automatic('MOB-72'), other)] });
      addIssue('MOB-73', { comments: [bitriseComment('MOB-73', ART_2)] });
      const { refs } = await w.app.studio.jira.service.bitriseRefs('MOB-71');
      expect(refs.map((ref) => [ref.issueKey, ref.kind])).toEqual([
        ['MOB-72', 'manual'],
        ['MOB-72', 'manual'],
        ['MOB-73', 'template'],
      ]);
    });
  });

  it('kısıtlı yorumun linki dönmez', async () => {
    const { w } = await setup({ buildsFile: definitionFile() });
    addIssue('MOB-30', {
      comments: [
        bitriseComment('MOB-30', ART, { visibility: { type: 'role', value: 'Developers' } }),
        comment(manualComment(installUrl(ART_2)), { jsdPublic: false }),
      ],
    });
    expect((await w.app.studio.jira.service.bitriseRefs('MOB-30')).refs).toEqual([]);
  });

  it('en yeni 200 yorum okunur; daha eskisi kaldıysa söylenir', async () => {
    const { w } = await setup({ buildsFile: definitionFile() });
    addIssue('MOB-40', { comments: [bitriseComment('MOB-40')] });
    mock.addOldComments('MOB-40', 250);
    const found = await w.app.studio.jira.service.bitriseRefs('MOB-40');
    expect(found.refs.map((r) => r.artifactSlug)).toEqual([ART]);
    expect(found.incomplete).toBe(true);
  });

  it('maskenin bozduğu link sağlam döner', async () => {
    const { w } = await setup({ buildsFile: definitionFile() });
    // `app-build-links.test.ts` bu uydurma kimliğin nasıl bulunduğunu gösterir: IBAN sanılıyor.
    const unlucky = Array.from(
      { length: 5000 },
      (_, i) => `ab12cdef${String(10_000_000 + i)}`,
    ).find((id) => sanitizeJiraText(installUrl(id), 5000).text.includes('[maskeli:iban]'))!;
    addIssue('MOB-50', { comments: [comment(manualComment(installUrl(unlucky)))] });
    const { service } = w.app.studio.jira;
    const related = await service.related({ issueKey: 'MOB-50', kinds: ['comments'] });
    expect(related.comments[0]!.body).not.toContain(unlucky);
    const found = await service.bitriseRefs('MOB-50');
    expect(found.refs.map((r) => r.artifactSlug)).toEqual([unlucky]);
  });

  it('iş okunamazsa hata; okunamayan bağlı iş eksik sayılır, hız sınırı yine hatadır', async () => {
    const { w } = await setup({ buildsFile: definitionFile() });
    const { service } = w.app.studio.jira;
    await expect(service.bitriseRefs('MOB-404')).rejects.toMatchObject({
      jiraCode: 'jira_issue_not_found',
    });
    await expect(service.bitriseRefs('DENIED-1')).rejects.toMatchObject({
      jiraCode: 'jira_forbidden',
    });
    addIssue('MOB-60', { links: [link('DENIED-1'), link('MOB-404'), link('MOB-61')] });
    addIssue('MOB-61', { comments: [bitriseComment('MOB-61')] });
    const found = await service.bitriseRefs('MOB-60');
    expect(found.incomplete).toBe(true);
    expect(found.refs.map((r) => r.issueKey)).toEqual(['MOB-61']);
    addIssue('MOB-62', { links: [link('LIMIT-1')] });
    await expect(service.bitriseRefs('MOB-62')).rejects.toMatchObject({
      jiraCode: 'jira_rate_limited',
    });
    await expect(
      service.bitriseRefs('MOB-61', { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ jiraCode: 'jira_unavailable', reason: 'cancelled' });
  });
});
