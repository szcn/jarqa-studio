/**
 * FAZ 7.1: what `jira.issue.get` tells the model, without a Jira server (stub port).
 *  - E-01: "Sonraki adımlar" follow the QA Orchestrator's 11-step flow (agent and skill
 *    selection, the missing-skill question), "0 open questions" does not read as "nothing to
 *    ask", and questions are not steered into `jira.criteria.propose`.
 *  - G-02 / #140: under `local_only` the model never sees the Jira site's host or address.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { JiraIssueRead } from '@studio/contracts';
import type { JiraContentPolicy } from '@studio/contracts';
import type { ToolRunContext } from '../src/agents/ports.ts';
import { buildJiraTools } from '../src/jira/tools.ts';
import type { JiraToolPort } from '../src/jira/tools.ts';

const READ_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTION = '22222222-2222-4222-8222-222222222222';
const SITE = 'jira.sirket.local';

function makeRead(questions = 0): JiraIssueRead {
  return JiraIssueRead.parse({
    id: READ_ID,
    connectionId: CONNECTION,
    issueKey: 'MOB-1',
    conversationId: null,
    readAt: '2026-12-19T10:00:00.000Z',
    jiraUpdated: '2026-12-10T09:00:00.000+0000',
    contentHash: 'a'.repeat(64),
    issue: {
      connectionId: CONNECTION,
      key: 'MOB-1',
      projectKey: 'MOB',
      url: `https://${SITE}/browse/MOB-1`,
      issueId: '10001',
      sourceId: `jira:${SITE}:10001`,
      summary: 'Sepet özeti',
      description: 'Sepet açıklaması',
      descriptionFormat: 'adf',
      status: 'To Do',
      issueType: 'Story',
      priority: 'Medium',
      labels: [],
      components: [],
      fixVersions: [],
      created: null,
      updated: '2026-12-10T09:00:00.000+0000',
      attachments: [],
      counts: { subtasks: 0, links: 0, attachments: 0 },
      redactions: 0,
      truncated: false,
    },
    criteria: [
      {
        id: 'AC-0000000001',
        issueKey: 'MOB-1',
        kind: 'explicit',
        sourceField: 'description',
        sourceLabel: 'Açıklama › Kabul kriterleri',
        text: 'Sepete ürün eklenir',
        order: 1,
        rationale: null,
      },
    ],
    questions: Array.from({ length: questions }, (_, n) => ({
      id: `Q-${String(n + 1).padStart(10, '0')}`,
      kind: 'expected_behaviour',
      text: `soru ${n + 1}`,
      criterionId: null,
      origin: 'server',
      quotes: [],
    })),
    environment: { status: 'not_requested', requested: null, environmentId: null, candidates: [] },
    previousReadId: null,
    changedSincePrevious: false,
  });
}

function port(read: JiraIssueRead, policy: JiraContentPolicy): JiraToolPort {
  return {
    readIssue: async () => read,
    analysisFor: () => null,
    contentPolicy: () => policy,
    regressionCandidatesFor: () => [],
  } as unknown as JiraToolPort;
}

const context = {
  conversationId: 'c1',
  messageId: null,
  runId: 'r1',
  rootRunId: 'r1',
  agentId: 'qa-orchestrator',
  depth: 0,
  signal: new AbortController().signal,
} as unknown as ToolRunContext;

async function getText(policy: JiraContentPolicy, questions = 0): Promise<string> {
  const tools = buildJiraTools(context, port(makeRead(questions), policy));
  const result = await tools['jira.issue.get']().run({ ref: 'MOB-1' });
  expect(result.isError ?? false).toBe(false);
  return result.text;
}

const POLICIES: JiraContentPolicy[] = ['external_model_allowed', 'local_only'];

describe('E-01: jira.issue.get next steps follow the orchestrator flow', () => {
  for (const policy of POLICIES)
    it(`${policy}: steps 4–11 in order, with agent and skill selection and the skill question`, async () => {
      const text = await getText(policy);
      const steps = text.slice(text.indexOf('Sonraki adımlar'));
      const at = (marker: string): number => {
        const index = steps.indexOf(marker);
        expect(index, marker).toBeGreaterThanOrEqual(0);
        return index;
      };
      const order = [
        at('4. Gereksinimleri analiz et'),
        at('5. Kabul kriterlerini ayır'),
        at('6. Eksik bilgiyi belirle ve bir kez sor'),
        at('7. Uzmanları seç (agent.list)'),
        at('8. Skill seç (skill.list)'),
        at('9. Koşuyu açmadan ÖNCE plan.submit'),
        at('10. Test istendiyse'),
        at('11. Sonuçları raporla'),
      ];
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      // #383 (K-302): the flow follows the selection mode; several experts → a task graph.
      expect(steps).toContain('tek ajan kipi (`single_agent`)');
      expect(steps).toContain('görev grafiği kipi (`task_graph`)');
      const step10 = steps.slice(at('10. Test istendiyse'), at('11. Sonuçları raporla'));
      expect(step10).toContain('Tek ajan kipinde run.start');
      expect(step10).toContain('Görev grafiği kipinde run.start ÇAĞIRMA: graph.submit');
      expect(step10).toContain('KENDİ koşusunu açar ve kapatır');
      expect(step10).toContain('testPlanDraftId');
      expect(steps).toContain('"Skill Architect ile yeni skill oluştur" / "Skill\'siz devam et"');
      expect(steps).toContain('Eksik araç ya da yetenek bu sorunun yerine geçmez');
      // Questions go to the user, not into the proposal tool.
      expect(steps).toContain('jira.criteria.propose kullanıcıya SORMAZ');
      expect(steps).not.toContain('önce jira.criteria.propose ile kaydet ve dönen kimliği kullan');
      // "0 open questions" must not read as "nothing to ask".
      expect(text).not.toMatch(/Açık soru: 0 \(yok\)/);
      expect(text).toContain(
        'Kayıttan türetilen açık soru: 0. Bu, sorulacak bir şey olmadığı anlamına GELMEZ',
      );
    });

  it('with open questions the count and kinds are given', async () => {
    const text = await getText('external_model_allowed', 2);
    expect(text).toContain('Kayıttan türetilen açık soru: 2 (expected_behaviour).');
  });

  it('the orchestrator definition says the same: step 8 asks, the env rule is step 6', () => {
    const md = readFileSync(
      path.resolve(import.meta.dirname, '../../../library/agents/qa-orchestrator/AGENT.md'),
      'utf8',
    );
    expect(md).toContain('version: 2.13.1');
    // K-330 / K-330b: the skill-mode guidance (pass the request through verbatim) is there.
    expect(md).toContain(
      "kullanıcının iletisini AYNEN ve skill'in adını tek bir `agent.run` ile QA uzmanına ver",
    );
    expect(md).toContain('(bölüm 2a, adım 6)');
    // #440 (K-312): planning tasks plan; the execution tools come only by name.
    const graph = md.slice(md.indexOf('## 6a.'), md.indexOf('## Ajan seçimi'));
    expect(graph).toContain('planlama görevi test koşusu açmaz, planı yazar');
    expect(graph).toContain("`kind: 'execution'`");
    // K-313: a task's question is `task.needs_input`, not `user.ask`.
    expect(graph).toContain("`user.ask` yazma, görev sorusu `task.needs_input`'tur");
    // #383 (K-302): §2a follows the selection mode; several experts → `graph.submit` (§6a).
    const jira = md.slice(md.indexOf('## 2a.'), md.indexOf('## 3.'));
    expect(jira).toContain('görev grafiği kipi (`task_graph`)');
    expect(jira).toContain('Görev grafiği kipinde `run.start` ÇAĞIRMA');
    expect(jira).toContain('`graph.submit`');
    expect(md).not.toContain('(bölüm 2a, adım 4)');
    expect(md).toContain('bu sorunun yerine GEÇMEZ');
  });
});

describe('G-02 / #140: local_only carries no Jira site host', () => {
  it('the envelope names the source by a connection alias, never by the site', async () => {
    const text = await getText('local_only');
    expect(text).toContain('JiraAgentEnvelope');
    expect(text).toContain('"sourceRef": "jira:conn-22222222:10001"');
    expect(text).not.toContain(SITE);
    expect(text).not.toContain('sourceId');
    expect(text).not.toMatch(/https?:\/\/jira\./);
    // Content stays local too (the existing K-115 rule, checked here on the same text).
    expect(text).not.toContain('Sepet açıklaması');
    expect(text).not.toContain('Sepete ürün eklenir');
  });
});
