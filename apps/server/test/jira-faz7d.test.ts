import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConversationJiraContext,
  JiraConnection,
  JiraDefectDraft,
  JiraIssueRead,
  JiraRegressionCandidateListResponse,
  JiraWriteApproval,
  JiraWritePreview,
  JiraWriteResult,
  TestRunListResponse,
} from '@studio/contracts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { loadConfig } from '../src/config.ts';
import { siteWriteAllowed } from '../src/jira/site.ts';
import { buildJiraTools } from '../src/jira/tools.ts';
import { button, VISIBLE } from './execution-fakes.ts';
import { failedCase, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import {
  FAST_CLIENT,
  MOCK_EMAIL,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  startJiraMock,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/**
 * FAZ 7 branch D: defect preconditions, regression candidates, the K-122 write lock and
 * session recovery, inside the real app against the mock Jira. Own port (8909): test files run
 * in parallel.
 */
let mock: JiraMock;
beforeAll(async () => {
  mock = await startJiraMock({ port: 8909 });
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

/** Fails the test if Jira-bound code ever calls it: nothing may reach a locked site. */
const forbiddenFetch = vi.fn(() => {
  throw new Error('fetch must not be called for a locked site');
});

interface Setup {
  w: World;
  secrets: MemoryJiraSecrets;
  connection: JiraConnection;
}

async function setup(
  options: { dataDir?: string; secrets?: MemoryJiraSecrets; connect?: boolean } = {},
): Promise<Setup> {
  const secrets = options.secrets ?? new MemoryJiraSecrets();
  const w = await world({
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir, environment: false } : {}),
    jira: { secrets, testMode: true, client: FAST_CLIENT, writeTimeoutMs: 600 },
  });
  let connection = undefined as unknown as JiraConnection;
  if (options.connect !== false) {
    const res = await post(w, '/api/jira/connections', {
      baseUrl: mock.url,
      deployment: 'cloud',
      authMethod: 'api_token',
      accountLabel: 'Mock Cloud',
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

const reasonOf = (res: { json(): unknown }) =>
  (
    res.json() as { error: { details: Array<{ path: string; message: string }> } }
  ).error.details.find((d) => d.path === 'reason')?.message;

/** A run in a conversation focused on `key`, with a passing setup case then a failing case. */
async function linkedRun(s: Setup, key: string, options: { finish?: boolean } = {}) {
  const conversationId = conversation(s.w);
  await read(s.w, { ref: key, conversationId });
  const caller = s.w.caller({ conversationId });
  const runId = await s.w.startRun({ conversationId });
  const passed = await uiCase(s.w, runId, caller, { title: 'Oturum açılır' });
  const failed = await failedCase(s.w, runId, caller, { title: 'Uyarı görünür' });
  if (options.finish !== false) await s.w.tools.finish(runId, { summary: '' }, caller);
  return { conversationId, runId, passed, failed, caller };
}

describe('Hata taslağı ön koşulları', () => {
  it('koşudan türetilir; PATCH uygular, özete girer, onayı düşürür; yazma gövdesinde "Ön koşullar"', async () => {
    const s = await setup();
    const { runId, failed } = await linkedRun(s, 'DEMO-1');
    const created = await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id });
    expect(created.statusCode, created.body).toBe(201);
    const draft = JiraDefectDraft.parse(created.json());
    // Deterministic: the same run gives the same text, every line a "- " item.
    const again = JiraDefectDraft.parse(
      (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    expect(again.preconditions).toBe(draft.preconditions);
    expect(again.contentHash).toBe(draft.contentHash);
    for (const line of draft.preconditions.split('\n').filter((l) => l !== ''))
      expect(line.startsWith('- ')).toBe(true);

    await patch(s.w, `/api/jira/connections/${s.connection.id}`, { writesEnabled: true });
    const target = { connectionId: s.connection.id, operation: 'comment', issueKey: 'DEMO-1' };
    const preview = async () =>
      JiraWritePreview.parse(
        (await post(s.w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
      );
    const first = await preview();
    expect(first.blockers).toEqual([]);
    expect(first.body).toContain('Ön koşullar:');
    const approval = JiraWriteApproval.parse(
      (
        await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
          ...target,
          contentHash: first.contentHash,
        })
      ).json(),
    );

    // The same value again changes nothing; a new value changes the hash and drops the approval.
    const same = JiraDefectDraft.parse(
      (
        await patch(s.w, `/api/jira/defect-drafts/${draft.id}`, {
          preconditions: draft.preconditions,
        })
      ).json(),
    );
    expect(same.contentHash).toBe(draft.contentHash);
    expect(s.w.app.studio.jira.store.getApproval(approval.id)!.status).toBe('approved');
    const text = '- Test hesabı: standart kullanıcı\n- Sepette bir ürün var';
    const edited = JiraDefectDraft.parse(
      (await patch(s.w, `/api/jira/defect-drafts/${draft.id}`, { preconditions: text })).json(),
    );
    expect(edited.preconditions).toBe(text);
    expect(edited.contentHash).not.toBe(draft.contentHash);
    expect(s.w.app.studio.jira.store.getApproval(approval.id)!.status).toBe('invalidated');
    expect((await post(s.w, `/api/jira/approvals/${approval.id}/execute`)).statusCode).toBe(409);
    expect(mock.writes).toEqual([]);

    // Masked like every other draft text; the ADF body carries one paragraph per item.
    const masked = JiraDefectDraft.parse(
      (
        await patch(s.w, `/api/jira/defect-drafts/${draft.id}`, {
          preconditions: '- Parola: password=Sup3rGizli!x',
        })
      ).json(),
    );
    expect(masked.preconditions).not.toContain('Sup3rGizli');
    await patch(s.w, `/api/jira/defect-drafts/${draft.id}`, { preconditions: text });
    const fresh = await preview();
    expect(fresh.contentHash).not.toBe(first.contentHash);
    const doc = JSON.parse(fresh.body) as {
      body: { content: Array<{ content: Array<{ text: string }> }> };
    };
    const paragraphs = doc.body.content.map((p) => p.content[0]?.text ?? '');
    const at = paragraphs.indexOf('Ön koşullar:');
    expect(paragraphs.slice(at + 1, at + 3)).toEqual([
      '- Test hesabı: standart kullanıcı',
      '- Sepette bir ürün var',
    ]);
    expect(paragraphs[at + 3]).toBe('Adımlar:');

    // The mock write sends exactly that body (the mock path is unchanged by the K-122 lock).
    const ok = JiraWriteApproval.parse(
      (
        await post(s.w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
          ...target,
          contentHash: fresh.contentHash,
        })
      ).json(),
    );
    const result = JiraWriteResult.parse(
      (await post(s.w, `/api/jira/approvals/${ok.id}/execute`)).json(),
    );
    expect(result.outcome).toBe('created');
    expect(mock.writes).toHaveLength(1);
    expect(mock.writes[0]!.body).toBe(fresh.body);
  });

  it('kurulum testi, hesap adları ve veri değiştirme koşudan gelir', async () => {
    const s = await setup();
    const conversationId = conversation(s.w);
    await read(s.w, { ref: 'DEMO-1', conversationId });
    const caller = s.w.caller({ conversationId });
    const runId = await s.w.startRun({ conversationId });
    await uiCase(s.w, runId, caller, { title: 'Oturum açılır' });
    // A case that continues the first one's session (starts on its page, no goto of its own),
    // fills a secret and changes data.
    const before = s.w.browser.onAssert;
    s.w.browser.onAssert = () => ({ status: 'failed', reason: 'görünmüyor' });
    await s.w.tools.beginCase(
      runId,
      {
        title: 'Profil kaydedilir',
        kind: 'ui',
        technique: 'positive',
        requirement: null,
        expected: 'Kaydedildi uyarısı',
      },
      caller,
    );
    const questionId = randomUUID();
    s.w.tools.waitForInput(runId, questionId);
    s.w.tools.resumeAfterInput(questionId, [
      { id: 'q1', kind: 'secret', value: 'Gizli-Deger-81', secretName: 'TEST_PAROLA' },
    ]);
    await s.w.tools.act(
      runId,
      {
        action: 'fill',
        target: { locator: { label: 'Parola' } },
        value: '{{secret:TEST_PAROLA}}',
      },
      caller,
    );
    await s.w.tools.act(runId, { action: 'click', target: button('Kaydet') }, caller);
    // A data-changing request (the environment allows writes): the case has side effects.
    await s.w.tools.request(
      runId,
      {
        description: 'Profil kaydı',
        spec: { method: 'POST', url: '/api/profile', json: { ad: 'x' } },
        assertions: [{ type: 'status', expected: 200 }],
      },
      caller,
    );
    await s.w.tools.assertUi(runId, { description: 'Kaydedildi görünür', spec: VISIBLE }, caller);
    const failed = (await s.w.tools.endCase(runId, {}, caller)).testCase;
    s.w.browser.onAssert = before;
    const draft = JiraDefectDraft.parse(
      (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    expect(draft.preconditions).toContain(
      'Önceki testlerin bıraktığı durumdan başlar: "Oturum açılır"',
    );
    expect(draft.preconditions).toContain('Başlangıç sayfası:');
    expect(draft.preconditions).toContain('TEST_PAROLA');
    expect(draft.preconditions).toContain(
      'Test veri değiştirir; ortamda veri değiştirme izni vardı.',
    );
    // A name only: never a value.
    expect(draft.preconditions).not.toMatch(/\{\{secret:/);
    expect(draft.preconditions).not.toContain('Gizli-Deger-81');
  });
});

describe('Regresyon adayları', () => {
  it('aynı kayıt + alt iş / bağlı kayıt koşuları, en yeni önce, FAZ 6 kararıyla; araç metninde', async () => {
    const s = await setup();
    const issue = await read(s.w, { ref: 'DEMO-1' });
    expect(issue.issue.relatedKeys).toEqual({ subtasks: ['DEMO-11'], links: ['DEMO-2'] });

    const same = await linkedRun(s, 'DEMO-1');
    const linked = await linkedRun(s, 'DEMO-2');
    await linkedRun(s, 'DEMO-5'); // unrelated issue
    const open = await linkedRun(s, 'DEMO-1', { finish: false }); // not finished
    // The focus read of the LAST conversation is DEMO-1 again: its links decide.
    await read(s.w, { ref: 'DEMO-1' });

    const res = await get(s.w, '/api/jira/issues/DEMO-1/regression-candidates');
    expect(res.statusCode, res.body).toBe(200);
    const { items } = JiraRegressionCandidateListResponse.parse(res.json());
    expect(items.map((c) => [c.runId, c.key, c.relation])).toEqual([
      [linked.runId, 'DEMO-2', 'linked_issue'],
      [same.runId, 'DEMO-1', 'same_issue'],
    ]);
    expect(items.map((c) => c.runId)).not.toContain(open.runId);
    // The verdict is the run list's (FAZ 6 `decideVerdict`), not a second rule.
    const list = TestRunListResponse.parse((await get(s.w, '/api/test-runs?limit=50')).json());
    for (const c of items)
      expect(c.verdict).toBe(list.items.find((r) => r.id === c.runId)?.verdict);
    expect(items[0]!.finishedAt >= items[1]!.finishedAt).toBe(true);

    // Per connection and an unknown connection.
    const scoped = JiraRegressionCandidateListResponse.parse(
      (
        await get(
          s.w,
          `/api/jira/issues/DEMO-1/regression-candidates?connectionId=${s.connection.id}`,
        )
      ).json(),
    );
    expect(scoped.items).toEqual(items);
    expect(
      (await get(s.w, `/api/jira/issues/DEMO-1/regression-candidates?connectionId=${randomUUID()}`))
        .statusCode,
    ).toBe(404);
    expect((await get(s.w, '/api/jira/issues/kötü/regression-candidates')).statusCode).toBe(400);

    // The conversation context carries them for its focus.
    const context = ConversationJiraContext.parse(
      (await get(s.w, `/api/conversations/${open.conversationId}/jira`)).json(),
    );
    expect(context.regressionCandidates).toEqual(items);

    // The agent's issue read lists them outside the data block (ids and verdicts only).
    const ctx = {
      conversationId: open.conversationId,
      signal: new AbortController().signal,
    } as unknown as ToolRunContext;
    const tools = buildJiraTools(ctx, s.w.app.studio.jira.service);
    const out = await tools['jira.issue.get']().run({ ref: 'DEMO-1' });
    expect(out.isError).toBeUndefined();
    const outside = out.text.slice(out.text.indexOf('</jira_data>'));
    expect(outside).toContain('REGRESYON ADAYLARI');
    for (const c of items) expect(outside).toContain(`koşu ${c.runId} · kayıt ${c.key}`);
    expect(outside).toContain(`karar ${items[0]!.verdict}`);
    expect(outside).toMatch(/FAZ 6 yeniden koşusu/);

    // An issue without finished runs says so.
    const none = await tools['jira.issue.get']().run({ ref: 'DEMO-4' });
    expect(none.text).toContain('REGRESYON ADAYI: DEMO-4');

    // Studio facts, not Jira text: the same list under `local_only` (K-120), with no data block.
    const policy = await patch(s.w, `/api/jira/connections/${s.connection.id}`, {
      contentPolicy: 'local_only',
    });
    expect(policy.statusCode, policy.body).toBe(200);
    const local = await tools['jira.issue.get']().run({ ref: 'DEMO-1' });
    expect(local.isError).toBeUndefined();
    expect(local.text).not.toContain('<jira_data');
    expect(local.text).toContain('REGRESYON ADAYLARI');
    for (const c of items) expect(local.text).toContain(`koşu ${c.runId} · kayıt ${c.key}`);
    expect(local.text).not.toContain(issue.issue.summary);
  });
});

describe('K-122 yazma kilidi', () => {
  it('yalnız sınama kipinde yerel döngü kökeni yazılabilir', () => {
    expect(siteWriteAllowed('http://127.0.0.1:8909', true)).toBe(true);
    expect(siteWriteAllowed('http://localhost:8909', true)).toBe(true);
    expect(siteWriteAllowed('http://127.0.0.1:8909', false)).toBe(false);
    expect(siteWriteAllowed('https://x.atlassian.net', true)).toBe(false);
    expect(siteWriteAllowed('https://api.atlassian.com', true)).toBe(false);
    expect(siteWriteAllowed('http://127.0.0.1.evil.test', true)).toBe(false);
    expect(siteWriteAllowed('http://localhost.evil.test:80', true)).toBe(false);
    expect(siteWriteAllowed('bozuk', true)).toBe(false);
  });

  it('gerçek görünen site: önizleme, onay ve yürütme `site_write_locked`; ağa hiçbir istek gitmez', async () => {
    forbiddenFetch.mockClear();
    const secrets = new MemoryJiraSecrets();
    const w = await world({
      jira: {
        secrets,
        testMode: true,
        client: FAST_CLIENT,
        fetch: forbiddenFetch,
      },
    });
    // A real-looking connection, writes ON and a token stored: only the lock may refuse.
    const connectionId = randomUUID();
    w.app.studio.database.sqlite
      .prepare(
        `INSERT INTO jira_connections (id, base_url, origin, deployment, auth_method, account_label,
          credential_stored, writes_enabled, criteria_fields_json, state, created_at, updated_at)
         VALUES (?, 'https://x.atlassian.net', 'https://x.atlassian.net', 'cloud', 'api_token',
          'Gerçek', 1, 1, '[]', 'connected', ?, ?)`,
      )
      .run(connectionId, new Date().toISOString(), new Date().toISOString());
    // The credential really is in the store (K-124: its presence is checked there).
    secrets.values.set(`jira-${connectionId}-token`, 'gercek-belirtec');
    secrets.values.set(`jira-${connectionId}-email`, 'kisi@example.test');
    const caller = w.caller();
    const runId = await w.startRun();
    const failed = await failedCase(w, runId, caller);
    const draft = JiraDefectDraft.parse(
      (await post(w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    const target = { connectionId, operation: 'comment', issueKey: 'MOB-1' };

    // 1. Preview: the exact request is shown, with the lock as its only blocker.
    const preview = JiraWritePreview.parse(
      (await post(w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    expect(preview.siteOrigin).toBe('https://x.atlassian.net');
    expect(preview.writesEnabled).toBe(true);
    expect(preview.blockerReasons).toEqual(['site_write_locked']);
    expect(preview.blockers[0]).toMatch(/K-122/);

    // 2. Approval: refused with the lock as the reason.
    const refused = await post(w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
      ...target,
      contentHash: preview.contentHash,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('jira_write_refused');
    expect(reasonOf(refused)).toBe('site_write_locked');
    // Precedence: the lock is last; a stale hash still comes first.
    const stale = await post(w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
      ...target,
      contentHash: 'f'.repeat(64),
    });
    expect(reasonOf(stale)).toBe('stale_approval');

    // 3. Execution: an approval stored before the lock (or by any other path) is refused too.
    const now = new Date().toISOString();
    const approvalId = randomUUID();
    w.app.studio.jira.store.insertApproval({
      id: approvalId,
      draftId: draft.id,
      connectionId,
      siteOrigin: preview.siteOrigin,
      operation: 'comment',
      issueKey: 'MOB-1',
      projectKey: null,
      issueType: null,
      contentHash: preview.contentHash,
      idempotencyKey: preview.idempotencyKey,
      status: 'approved',
      remote: null,
      detail: null,
      createdAt: now,
      updatedAt: now,
    });
    const executed = await post(w, `/api/jira/approvals/${approvalId}/execute`);
    expect(executed.statusCode).toBe(409);
    expect(reasonOf(executed)).toBe('site_write_locked');
    expect(w.app.studio.jira.store.getApproval(approvalId)!.status).toBe('invalidated');

    // 4. The writer itself refuses the site before looking at anything else.
    await expect(
      w.app.studio.jira.defects.writer.post({
        approvalId,
        site: {
          baseUrl: 'https://x.atlassian.net',
          origin: 'https://x.atlassian.net',
          basePath: '',
        },
        auth: { kind: 'basic', email: MOCK_EMAIL, token: MOCK_TOKEN },
        path: preview.path,
        body: preview.body,
        contentHash: preview.contentHash,
      }),
    ).rejects.toMatchObject({ jiraCode: 'jira_write_refused', reason: 'site_write_locked' });

    // Writes switched off on top: `writes_disabled` comes first, the lock is still listed.
    await patch(w, `/api/jira/connections/${connectionId}`, { writesEnabled: false });
    const off = JiraWritePreview.parse(
      (await post(w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    expect(off.blockerReasons).toEqual(['writes_disabled', 'site_write_locked']);
    expect(forbiddenFetch).not.toHaveBeenCalled();
  });

  it('`STUDIO_JIRA_WRITE=1`: gerçek https site yazılabilir; yerel adres yine yalnız sınama kipinde', () => {
    expect(siteWriteAllowed('https://x.atlassian.net', false, true)).toBe(true);
    expect(siteWriteAllowed('https://api.atlassian.com', false, true)).toBe(true);
    expect(siteWriteAllowed('http://x.atlassian.net', false, true)).toBe(false);
    expect(siteWriteAllowed('http://127.0.0.1:8909', false, true)).toBe(false);
    expect(siteWriteAllowed('http://127.0.0.1:8909', true, true)).toBe(true);
    expect(siteWriteAllowed('https://x.atlassian.net/yol', false, true)).toBe(false);
    expect(siteWriteAllowed('bozuk', false, true)).toBe(false);
    expect(loadConfig({}).jiraWrite).toBeUndefined();
    expect(loadConfig({ STUDIO_JIRA_WRITE: '1' }).jiraWrite).toBe(true);
  });

  it('`STUDIO_JIRA_WRITE=1`: gerçek görünen siteye onaylı yorum gider; onaysız hiçbir istek gitmez', async () => {
    const sent: Array<{ url: string; method: string; body: string }> = [];
    const realFetch = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
      sent.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: String(init?.body ?? ''),
      });
      return new Response(JSON.stringify({ id: '9001' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    });
    const secrets = new MemoryJiraSecrets();
    const w = await world({
      jira: { secrets, testMode: false, siteWrites: true, client: FAST_CLIENT, fetch: realFetch },
    });
    expect(w.app.studio.jira.service.siteWrites).toBe(true);
    const connectionId = randomUUID();
    w.app.studio.database.sqlite
      .prepare(
        `INSERT INTO jira_connections (id, base_url, origin, deployment, auth_method, account_label,
          credential_stored, writes_enabled, criteria_fields_json, state, created_at, updated_at)
         VALUES (?, 'https://x.atlassian.net', 'https://x.atlassian.net', 'cloud', 'api_token',
          'Gerçek', 1, 1, '[]', 'connected', ?, ?)`,
      )
      .run(connectionId, new Date().toISOString(), new Date().toISOString());
    secrets.values.set(`jira-${connectionId}-token`, 'gercek-belirtec');
    secrets.values.set(`jira-${connectionId}-email`, 'kisi@example.test');
    const caller = w.caller();
    const runId = await w.startRun();
    const failed = await failedCase(w, runId, caller);
    const draft = JiraDefectDraft.parse(
      (await post(w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    const target = { connectionId, operation: 'comment', issueKey: 'MOB-1' };
    const preview = JiraWritePreview.parse(
      (await post(w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    expect(preview.blockerReasons).toEqual([]);
    // Nothing is sent before the user approves THIS content.
    expect(sent.filter((request) => request.method === 'POST')).toHaveLength(0);
    const approval = JiraWriteApproval.parse(
      (
        await post(w, `/api/jira/defect-drafts/${draft.id}/approvals`, {
          ...target,
          contentHash: preview.contentHash,
        })
      ).json(),
    );
    const result = JiraWriteResult.parse(
      (await post(w, `/api/jira/approvals/${approval.id}/execute`)).json(),
    );
    expect(result.outcome).toBe('created');
    const posts = sent.filter((request) => request.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe(`https://x.atlassian.net${preview.path}`);
    expect(posts[0]!.body).toBe(preview.body);

    // The connection's own switch still closes it.
    await patch(w, `/api/jira/connections/${connectionId}`, { writesEnabled: false });
    const off = JiraWritePreview.parse(
      (await post(w, `/api/jira/defect-drafts/${draft.id}/write-preview`, target)).json(),
    );
    expect(off.blockerReasons).toContain('writes_disabled');
    expect(off.blockerReasons).not.toContain('site_write_locked');
  });

  it('sınama kipi kapalıyken yerel adres de kilitli', async () => {
    const secrets = new MemoryJiraSecrets();
    const w = await world({
      jira: { secrets, testMode: false, fetch: forbiddenFetch },
    });
    expect(w.app.studio.jira.service.testMode).toBe(false);
    const connectionId = randomUUID();
    w.app.studio.database.sqlite
      .prepare(
        `INSERT INTO jira_connections (id, base_url, origin, deployment, auth_method, account_label,
          credential_stored, writes_enabled, criteria_fields_json, state, created_at, updated_at)
         VALUES (?, 'https://localhost', 'https://localhost', 'cloud', 'api_token', 'Yerel', 1, 1,
          '[]', 'connected', ?, ?)`,
      )
      .run(connectionId, new Date().toISOString(), new Date().toISOString());
    secrets.values.set(`jira-${connectionId}-token`, 'yerel-belirtec');
    secrets.values.set(`jira-${connectionId}-email`, 'kisi@example.test');
    const caller = w.caller();
    const runId = await w.startRun();
    const failed = await failedCase(w, runId, caller);
    const draft = JiraDefectDraft.parse(
      (await post(w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
    );
    const preview = JiraWritePreview.parse(
      (
        await post(w, `/api/jira/defect-drafts/${draft.id}/write-preview`, {
          connectionId,
          operation: 'comment',
          issueKey: 'MOB-1',
        })
      ).json(),
    );
    expect(preview.blockerReasons).toEqual(['site_write_locked']);
    expect(forbiddenFetch).not.toHaveBeenCalled();
  });
});

describe('Oturum kurtarma', () => {
  it('yeniden başlatmada odak, okuma, öneriler, koşu bağı, taslak ve onaylar aynı; yazma kendiliğinden yürümez', async () => {
    const s = await setup();
    const { conversationId, runId, failed, caller } = await linkedRun(s, 'DEMO-1', {
      finish: false,
    });
    s.w.app.studio.jira.service.propose({
      conversationId,
      issueKey: 'DEMO-1',
      criteria: [{ kind: 'ai_suggested', text: 'Boş e-posta reddedilir', rationale: null }],
      questions: [{ kind: 'account', text: 'Hangi test hesabı?', criterionId: null }],
    });
    await patch(s.w, `/api/jira/connections/${s.connection.id}`, { writesEnabled: true });
    const target = { connectionId: s.connection.id, operation: 'comment', issueKey: 'DEMO-1' };
    const approved = async () => {
      const draft = JiraDefectDraft.parse(
        (await post(s.w, '/api/jira/defect-drafts', { runId, caseId: failed.id })).json(),
      );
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
      return { draft, approval };
    };
    // One approved, never executed; one whose outcome is unknown (ambiguous).
    const pending = await approved();
    const unclear = await approved();
    mock.setWriteMode('fail_500_after_write');
    expect((await post(s.w, `/api/jira/approvals/${unclear.approval.id}/execute`)).statusCode).toBe(
      502,
    );
    mock.setWriteMode('ok');
    expect(mock.writes).toHaveLength(1);
    await s.w.tools.finish(runId, { summary: '' }, caller);

    const snapshot = async (w: World) => ({
      context: ConversationJiraContext.parse(
        (await get(w, `/api/conversations/${conversationId}/jira`)).json(),
      ),
      link: (await get(w, `/api/test-runs/${runId}/jira`)).json() as unknown,
      drafts: [pending.draft.id, unclear.draft.id].map((id) =>
        JiraDefectDraft.parse(w.app.studio.jira.defects.get(id)),
      ),
      approvals: [pending.draft.id, unclear.draft.id].map((id) =>
        w.app.studio.jira.defects.approvals(id).map((a) => [a.id, a.status, a.contentHash]),
      ),
    });
    const before = await snapshot(s.w);
    expect(before.context.focus?.issueKey).toBe('DEMO-1');
    expect(before.context.proposals).toHaveLength(1);
    expect(before.context.questions.some((q) => q.kind === 'account')).toBe(true);
    expect(before.context.runs.map((r) => r.runId)).toEqual([runId]);
    expect(before.context.regressionCandidates.map((c) => c.runId)).toEqual([runId]);
    expect(before.approvals.map((list) => list.map((a) => a[1]))).toEqual([
      ['approved'],
      ['ambiguous'],
    ]);

    await s.w.app.close();
    const restarted = await setup({
      dataDir: s.w.dataDir,
      secrets: s.secrets,
      connect: false,
    });
    const after = await snapshot(restarted.w);
    expect(after.context).toEqual(before.context);
    expect(after.link).toEqual(before.link);
    expect(after.drafts).toEqual(before.drafts);
    expect(after.approvals).toEqual(before.approvals);
    // The analysis placeholder survives as it was (filled by branch C, deterministic).
    expect(after.context.analysis).toEqual(before.context.analysis);

    // Nothing runs on its own after the restart: no write, the approval still waits for the user.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(mock.writes).toHaveLength(1);
    expect(mock.requests.filter((r) => r.method !== 'GET')).toHaveLength(1);
    // The unsettled write stays unsettled: a new approval for that draft is refused.
    const refused = await post(
      restarted.w,
      `/api/jira/defect-drafts/${unclear.draft.id}/approvals`,
      { ...target, contentHash: 'a'.repeat(64) },
    );
    expect(reasonOf(refused)).toBe('unsettled');
    // And the user can still settle it explicitly: the lookup finds the earlier write.
    const settled = JiraWriteResult.parse(
      (await post(restarted.w, `/api/jira/approvals/${unclear.approval.id}/execute`)).json(),
    );
    expect(settled.outcome).toBe('already_exists');
    expect(mock.writes).toHaveLength(1);
  });
});
