import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConversationJiraContext, JiraConnection, JiraDefectDraft } from '@studio/contracts';
import { agentMd, byAgent, FIXTURE_SKILLS, writeLibrary } from './agent-helpers.ts';
import { idle } from './chat-helpers.ts';
import { executionAgents } from './faz5-helpers.ts';
import { failedCase, uiCase, world } from './faz6-helpers.ts';
import { captureLogger, waitFor } from './helpers.ts';
import {
  CANARY,
  FAST_CLIENT,
  LOCAL_CANARY,
  PII_SAMPLES,
  MOCK_EMAIL,
  MOCK_TOKEN,
  MemoryJiraSecrets,
  NOTE_FIELD,
  mockOn,
} from './jira-helpers.ts';
import type { JiraMock } from './jira-helpers.ts';

/**
 * Privacy canary: DEMO-3 on the mock carries a password, a token, a person's e-mail, a session
 * cookie and an Atlassian API token in its description and comment. None of them, and not the
 * connection's own token, may reach the chat, the event log, the server log, anything sent to the
 * model, the database, or the FAZ 6 report exports. Port 8919.
 */
let mock: JiraMock;
beforeAll(async () => {
  mock = await mockOn(8919);
});
afterAll(async () => {
  await mock.close();
});

const SECRETS = [...Object.values(CANARY), MOCK_TOKEN];

function clean(label: string, text: string): void {
  for (const secret of SECRETS)
    expect(text.includes(secret), `${label} içinde gizli değer: ${secret.slice(0, 6)}…`).toBe(
      false,
    );
}

describe('Jira gizlilik kanaryası', () => {
  it('kanarya değerleri hiçbir çıkışa sızmaz', { timeout: 30_000 }, async () => {
    const { logger, lines } = await captureLogger('debug');
    const secrets = new MemoryJiraSecrets();
    const libraryDir = writeLibrary(
      {
        ...executionAgents(),
        'jira-reader': agentMd('jira-reader', {
          title: 'Jira Reader',
          tools: ['jira.issue.get', 'jira.issue.related', 'jira.criteria.propose'],
          tasks: ['general'],
        }),
      },
      FIXTURE_SKILLS,
    );
    const w = await world({
      logger,
      config: { libraryDir, logLevel: 'debug' },
      jira: { secrets, testMode: true, client: FAST_CLIENT },
    });
    w.provider.toolUse = true;

    const created = await w.app.inject({
      method: 'POST',
      url: '/api/jira/connections',
      payload: {
        baseUrl: mock.url,
        deployment: 'cloud',
        authMethod: 'api_token',
        accountLabel: 'Kanarya',
        email: MOCK_EMAIL,
        token: MOCK_TOKEN,
      },
    });
    const connection = JiraConnection.parse(created.json());
    expect(connection.status.state).toBe('connected');

    // The agent reads the poisoned issue and its comments in a real conversation turn.
    w.provider.script = byAgent(w.provider, {
      'jira-reader': [
        { tool: 'jira.issue.get', args: { ref: 'DEMO-3', environment: 'Mağaza' } },
        { tool: 'jira.issue.related', args: { issueKey: 'DEMO-3', kinds: ['comments'] } },
        { text: 'DEMO-3 okundu; kriterler hazır.' },
      ],
    });
    const res = await w.app.inject({
      method: 'POST',
      url: '/api/conversations',
      payload: {
        text: `DEMO-3'ü test et (${mock.url}/browse/DEMO-3)`,
        clientRequestId: crypto.randomUUID(),
        agentId: 'jira-reader',
      },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    const conversationId = (res.json() as { conversation: { id: string } }).conversation.id;
    await idle(w.app, conversationId);
    const results = w.provider.toolResults.filter((r) => r.tool.startsWith('jira.'));
    expect(results.map((r) => [r.tool, r.result?.isError ?? false])).toEqual([
      ['jira.issue.get', false],
      ['jira.issue.related', false],
    ]);
    // The tool really returned the issue (masked), not an empty answer.
    expect(results[0]!.result!.text).toContain('Sepet indirimi');

    // A run in that conversation: linked to DEMO-3, one failed case, then a defect draft.
    const caller = w.caller({ conversationId });
    const runId = await w.startRun({ conversationId });
    await uiCase(w, runId, caller, { title: 'İndirim görünür' });
    const failed = await failedCase(w, runId, caller, { title: 'İndirim tutarı' });
    await w.tools.finish(runId, { summary: 'bitti' }, caller);
    await waitFor(() => w.events.some((e) => e.type === 'jira.run.linked'));
    const draft = await w.app.inject({
      method: 'POST',
      url: '/api/jira/defect-drafts',
      payload: { runId, caseId: failed.id },
    });
    expect(draft.statusCode, draft.body).toBe(201);
    JiraDefectDraft.parse(draft.json());
    const link = await w.app.inject({ method: 'GET', url: `/api/test-runs/${runId}/jira` });
    expect(link.json()).toMatchObject({ issueKey: 'DEMO-3' });

    // The report narrative sends a digest to the model: it is model-bound context too.
    const callsBefore = w.provider.calls.length;
    await w.app.inject({
      method: 'POST',
      url: `/api/test-runs/${runId}/report/narrative`,
      payload: {},
    });
    await waitFor(() => w.provider.calls.length > callsBefore, 5000).catch(() => undefined);

    // ---- the sinks ----
    const get = async (url: string) => (await w.app.inject({ method: 'GET', url })).body;
    clean('sohbet mesajları', await get(`/api/conversations/${conversationId}/messages`));
    clean('sohbet ayrıntısı', await get(`/api/conversations/${conversationId}`));
    clean('Jira bağlamı (arayüz)', await get(`/api/conversations/${conversationId}/jira`));
    clean('koşu bağı', link.body);
    clean('hata taslağı', draft.body);
    const sqlite = w.app.studio.database.sqlite;
    clean('olay günlüğü (events)', JSON.stringify(sqlite.prepare('SELECT * FROM events').all()));
    clean('canlı olaylar', JSON.stringify(w.events));
    expect(lines.length).toBeGreaterThan(0);
    clean('sunucu günlüğü', JSON.stringify(lines));
    clean('modele giden araç sonuçları', JSON.stringify(w.provider.toolResults));
    clean(
      'modele giden istekler',
      JSON.stringify(w.provider.calls, (_k, v) => (typeof v === 'function' ? undefined : v)),
    );
    clean('rapor (JSON)', await get(`/api/test-runs/${runId}/report`));
    clean('rapor dışa aktarımı (JSON)', await get(`/api/test-runs/${runId}/report.json`));
    clean('rapor dışa aktarımı (HTML)', await get(`/api/test-runs/${runId}/report.html`));
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    for (const { name } of tables)
      clean(`veritabanı: ${name}`, JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()));

    // The only place the connection token exists: the (in-memory) secure store.
    expect([...secrets.values.values()]).toContain(MOCK_TOKEN);
    // And the Jira side got only GETs.
    expect(mock.writes).toEqual([]);
  });
});

/**
 * K-115/K-120 canary (FAZ7-C): PRIV-1 carries a unique canary in its summary, description,
 * criterion, comment, an allowlisted custom field and a Markdown-only construct (a code block's
 * language, which the plain text drops). On a `local_only` connection the tools and the report narrative are
 * driven through the scripted provider, and no canary may appear in anything handed to the
 * provider (its requests and the tool results the model would read). After switching the same
 * connection to `external_model_allowed` the content does go (today's behaviour) — the custom
 * field short and masked, the Markdown never (the model gets the description as text). Personal
 * data (K-116) never leaves Studio under either policy, and is masked in the Markdown and the
 * custom fields too.
 */
describe('Jira içerik politikası kanaryası (K-115, K-120)', () => {
  const CANARIES = Object.values(LOCAL_CANARY);
  const PERSONAL = Object.values(PII_SAMPLES);
  /** Everything the provider boundary saw: requests and the tool results returned to the model. */
  const payload = (w: { provider: { calls: unknown[]; toolResults: unknown[] } }): string =>
    JSON.stringify([w.provider.calls, w.provider.toolResults], (_k, v) =>
      typeof v === 'function' ? undefined : v,
    );

  it(
    'local_only: kanarya modele hiç gitmez; external_model_allowed: gider; kişisel veri hiç gitmez',
    { timeout: 60_000 },
    async () => {
      await mock.reset();
      const libraryDir = writeLibrary(
        {
          ...executionAgents(),
          'jira-reader': agentMd('jira-reader', {
            title: 'Jira Reader',
            tools: ['jira.issue.get', 'jira.issue.related', 'jira.criteria.propose'],
            tasks: ['general'],
          }),
        },
        FIXTURE_SKILLS,
      );
      const { logger, lines } = await captureLogger('debug');
      const w = await world({
        logger,
        config: { libraryDir, logLevel: 'debug' },
        jira: { secrets: new MemoryJiraSecrets(), testMode: true, client: FAST_CLIENT },
      });
      w.provider.toolUse = true;
      const created = await w.app.inject({
        method: 'POST',
        url: '/api/jira/connections',
        payload: {
          baseUrl: mock.url,
          deployment: 'cloud',
          authMethod: 'api_token',
          accountLabel: 'Yerel',
          email: MOCK_EMAIL,
          token: MOCK_TOKEN,
          contentPolicy: 'local_only',
          extraFields: [NOTE_FIELD],
        },
      });
      const connection = JiraConnection.parse(created.json());
      expect(connection.contentPolicy).toBe('local_only');

      const script = byAgent(w.provider, {
        'jira-reader': [
          { tool: 'jira.issue.get', args: { ref: 'PRIV-1', environment: 'Mağaza' } },
          {
            tool: 'jira.issue.related',
            args: { issueKey: 'PRIV-1', kinds: ['comments', 'subtasks', 'links'] },
          },
          {
            tool: 'jira.criteria.propose',
            args: {
              issueKey: 'PRIV-1',
              criteria: [{ kind: 'assumption', text: 'İndirim KDV dahil hesaplanır' }],
              questions: [{ kind: 'expected_behaviour', text: 'Tutar yuvarlanır mı?' }],
            },
          },
          { text: 'PRIV-1 okundu.' },
        ],
      });

      /** One conversation turn + one linked run with a case on the first criterion + narrative. */
      const drive = async (label: string) => {
        w.provider.script = script;
        const res = await w.app.inject({
          method: 'POST',
          url: '/api/conversations',
          payload: {
            text: `PRIV-1 kaydını test et (${label})`,
            clientRequestId: crypto.randomUUID(),
            agentId: 'jira-reader',
          },
        });
        expect(res.statusCode, res.body).toBeLessThan(300);
        const conversationId = (res.json() as { conversation: { id: string } }).conversation.id;
        await idle(w.app, conversationId);
        const context = ConversationJiraContext.parse(
          (
            await w.app.inject({ method: 'GET', url: `/api/conversations/${conversationId}/jira` })
          ).json(),
        );
        const caller = w.caller({ conversationId });
        const runId = await w.startRun({ conversationId });
        await uiCase(w, runId, caller, {
          title: 'İndirim satırı',
          requirementIds: [context.read!.criteria[0]!.id],
        });
        await w.tools.finish(runId, { summary: 'bitti' }, caller);
        await waitFor(() =>
          w.events.some((e) => e.type === 'jira.run.linked' && e.testRunId === runId),
        );
        const before = w.provider.calls.length;
        const narrative = await w.app.inject({
          method: 'POST',
          url: `/api/test-runs/${runId}/report/narrative`,
          payload: {},
        });
        expect(narrative.statusCode, narrative.body).toBeLessThan(300);
        await waitFor(() =>
          w.provider.calls.slice(before).some((call) => call.conversationId === `report-${runId}`),
        );
        await w.app.studio.reports.narrative.settled(runId);
        const narrativeCall = w.provider.calls.find(
          (call) => call.conversationId === `report-${runId}`,
        )!;
        return { conversationId, context, runId, narrativeCall };
      };

      // ---- local_only ----
      const local = await drive('yerel');
      const results = w.provider.toolResults.filter((r) => r.tool.startsWith('jira.'));
      expect(results.map((r) => [r.tool, r.result?.isError ?? false])).toEqual([
        ['jira.issue.get', false],
        ['jira.issue.related', false],
        ['jira.criteria.propose', false],
      ]);
      const getText = results[0]!.result!.text;
      // The tool really answered: the validated envelope, the ids and the Studio environment.
      expect(getText).toContain('"contentWithheld": true');
      expect(getText).toContain('İÇERİK POLİTİKASI local_only');
      for (const c of local.context.read!.criteria) expect(getText).toContain(c.id);
      expect(getText).toContain('STUDIO ORTAM KAYDI');
      expect(getText).toContain('Kural tabanlı analiz');
      expect(getText).not.toContain('<jira_data');
      const relatedText = results[1]!.result!.text;
      expect(relatedText).toContain('1 yorum');
      expect(relatedText).toContain('DEMO-11');
      expect(relatedText).not.toContain('blocks');
      // The content exists locally (UI), so the canary test is not vacuous …
      const contextJson = JSON.stringify(local.context);
      for (const canary of CANARIES.filter((c) => c !== LOCAL_CANARY.comment))
        expect(contextJson).toContain(canary);
      const localIssue = local.context.read!.issue;
      expect(localIssue.customFields.map((f) => f.id)).toEqual([NOTE_FIELD]);
      expect(localIssue.customFields[0]!.text).toContain(LOCAL_CANARY.customField);
      expect(localIssue.customFields[0]!.text).toMatch(/@Kişi-[0-9a-f]{6}/);
      expect(localIssue.customFields[0]!.text).toContain('[maskeli:telefon]');
      expect(localIssue.descriptionMarkdown).toContain(`\`\`\`${LOCAL_CANARY.markdown}`);
      expect(localIssue.description).not.toContain(LOCAL_CANARY.markdown);
      // The same person has the same token in the plain text and the Markdown.
      const token = localIssue.description.match(/Kişi-[0-9a-f]{6}/)![0];
      expect(localIssue.descriptionMarkdown).toContain(`@${token}`);
      expect(localIssue.descriptionMarkdown).toContain('\\[maskeli:telefon\\]');
      // … and the panel's deterministic analysis is filled.
      expect(local.context.analysis).not.toBeNull();
      expect(local.context.analysis!.scope.outOfScope.map((i) => i.text)).toContain('iade akışı');
      expect(local.context.analysis!.risk.factors.map((f) => f.code)).toEqual(
        expect.arrayContaining(['priority', 'issue_type']),
      );
      // The narrative named the requirement by id only.
      expect(local.narrativeCall.prompt).toContain(local.context.read!.criteria[0]!.id);
      expect(local.narrativeCall.prompt).toContain('"textWithheld": true');
      // THE assertion: nothing from PRIV-1's content crossed the provider boundary.
      const localPayload = payload(w);
      for (const canary of CANARIES)
        expect(localPayload.includes(canary), `local_only sızıntı: ${canary}`).toBe(false);

      // ---- external_model_allowed (the default; today's behaviour) ----
      const patched = await w.app.inject({
        method: 'PATCH',
        url: `/api/jira/connections/${connection.id}`,
        payload: { contentPolicy: 'external_model_allowed' },
      });
      expect(JiraConnection.parse(patched.json()).contentPolicy).toBe('external_model_allowed');
      const external = await drive('dış');
      const all = w.provider.toolResults.filter((r) => r.tool.startsWith('jira.'));
      const externalGet = all[3]!.result!.text;
      expect(externalGet).toContain('<jira_data');
      expect(externalGet).toContain(LOCAL_CANARY.summary);
      expect(externalGet).toContain(LOCAL_CANARY.description);
      expect(externalGet).toContain(LOCAL_CANARY.criterion);
      expect(externalGet).toContain('iade akışı');
      expect(all[4]!.result!.text).toContain(LOCAL_CANARY.comment);
      // The allowlisted custom field goes, masked; the Markdown never does.
      expect(externalGet).toContain(LOCAL_CANARY.customField);
      expect(externalGet).toContain('"customFields"');
      expect(payload(w).includes(LOCAL_CANARY.markdown), 'Markdown modele gitti').toBe(false);
      expect(external.narrativeCall.prompt).toContain(LOCAL_CANARY.criterion);
      expect(external.narrativeCall.prompt).not.toContain('textWithheld');

      // ---- personal data: masked on import, so it is nowhere (K-116) ----
      expect(externalGet).toMatch(/@Kişi-[0-9a-f]{6}/);
      expect(externalGet).toContain('[maskeli:telefon]');
      expect(externalGet).toContain('[maskeli:plaka]');
      expect(externalGet).toContain('[maskeli:tckn]');
      expect(externalGet).toContain('[maskeli:iban]');
      expect(externalGet).toContain('[maskeli:kart]');
      // No false positive on the dates, versions and prices of the second criterion.
      expect(externalGet).toContain('Sürüm 1.2.3 ile 19.12.2026 tarihinde 1.250,00 TL');
      const sinks: [string, string][] = [
        ['sağlayıcı sınırı', payload(w)],
        ['Jira bağlamı', JSON.stringify(external.context)],
        ['sunucu günlüğü', JSON.stringify(lines)],
        ['canlı olaylar', JSON.stringify(w.events)],
      ];
      const sqlite = w.app.studio.database.sqlite;
      const tables = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      for (const { name } of tables)
        sinks.push([
          `veritabanı: ${name}`,
          JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all()),
        ]);
      for (const [label, text] of sinks)
        for (const value of PERSONAL)
          expect(text.includes(value), `${label} içinde kişisel veri: ${value}`).toBe(false);
      await w.app.close();
    },
  );
});
