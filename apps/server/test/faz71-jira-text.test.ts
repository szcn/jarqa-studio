/**
 * FAZ 7.1: what `jira.issue.get` tells the model, without a Jira server (stub port).
 *  - E-01: "Sonraki adımlar" follow the QA Orchestrator's 11-step flow (agent and skill
 *    selection), and questions are not steered into `jira.criteria.propose`.
 *  - K-428: what Studio or the issue already holds is settled by the agent, not asked.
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
    vaultNames: async () => null,
    focusedIssueKey: () => read.issueKey,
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
    it(`${policy}: steps 4–11 in order, with agent and skill selection`, async () => {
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
        // K-428: under `local_only` the agent sees no issue text, so what is missing is asked.
        at(
          policy === 'local_only'
            ? '6. Eksik bilgiyi belirle ve bir kez sor'
            : '6. Eksik bilgiyi kendin kapat',
        ),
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
      // K-428: a missing skill is a line at the end of the report. It was a question in every
      // run without a matching skill, with "go on without one" as the usual answer.
      expect(steps).toContain('Uygun skill YOKSA kullanıcıya SORMA');
      expect(steps).not.toContain('Skill Architect ile yeni skill oluştur');
      // K-428: "0 open questions" now means it; the text used to tell the agent to ask anyway.
      expect(text).toContain(
        'Kayıttan türetilen açık soru: 0. Kullanıcıya sorulacak bir şey yok: eksik kalanı',
      );
      if (policy === 'local_only') {
        // Questions go to the user, not into the proposal tool.
        expect(steps).toContain('jira.criteria.propose kullanıcıya SORMAZ');
      } else {
        const step6 = steps.slice(at('6. Eksik bilgiyi kendin kapat'), at('7. Uzmanları seç'));
        for (const rule of [
          'Ortam ve hesap: yukarıdaki STUDIO ORTAM KAYDI',
          'makul bir eşiği `assumption` olarak kaydet',
          'davranış ikisinden birine uyuyorsa test KALDI değil, notlu GEÇTİ sayılır',
          'Uygun test verisi bulunamaması koşuyu durdurmaz',
          'hiçbiri yoksa soru sormadan sürdür',
        ])
          expect(step6).toContain(rule);
      }
    });

  it('with open questions the count and kinds are given', async () => {
    const text = await getText('external_model_allowed', 2);
    expect(text).toContain('Kayıttan türetilen açık soru: 2 (expected_behaviour).');
  });

  it('K-428: without criteria the agent derives them, shows a short list and goes on', async () => {
    const stepFive = async (questions: number) => {
      const read = JiraIssueRead.parse({ ...makeRead(questions), criteria: [] });
      const tools = buildJiraTools(context, port(read, 'external_model_allowed'));
      const { text } = await tools['jira.issue.get']().run({ ref: 'MOB-1' });
      return text.slice(text.indexOf('\n5. '), text.indexOf('\n6. '));
    };
    const derived = await stepFive(0);
    expect(derived).toContain('bunu kullanıcıya SORMA');
    expect(derived).toContain('jira.issue.related (yorum, alt iş, bağlı kayıt)');
    expect(derived).toContain('knowledge.recall (Confluence ve bilgi bankası)');
    expect(derived).toContain('"ajan çıkarımı"');
    expect(derived).toContain('onay BEKLEMEDEN sonraki adıma geç');
    // Nothing in the issue: the knowledge bank first, then the question.
    const nothing = await stepFive(1);
    expect(nothing).toContain('Önce knowledge.recall');
    expect(nothing).toContain('Orada da yoksa beklenen davranışı 6. adımda sor');
  });

  it('the orchestrator definition says the same: nothing known is asked, the env rule is step 6', () => {
    const md = readFileSync(
      path.resolve(import.meta.dirname, '../../../library/agents/qa-orchestrator/AGENT.md'),
      'utf8',
    );
    expect(md).toContain('version: 2.14.1');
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
    // K-428: the same rule as the tool's text; a copy that still asks would win at the agent.
    expect(jira).toContain('Kayıtta kriter yoksa bunu kullanıcıya sorma, kriterleri sen çıkar');
    expect(jira).toContain('**Hesabı kasadan seç:**');
    expect(jira).toContain('Uygun skill YOKSA kullanıcıya sorma');
    expect(md).not.toContain("Skill'siz devam et");
    for (const expert of ['ui-test-expert', 'api-test-expert'])
      expect(
        readFileSync(
          path.resolve(import.meta.dirname, `../../../library/agents/${expert}/AGENT.md`),
          'utf8',
        ),
      ).toContain('Önce kendin bul (K-428)');
  });

  it('K-428: in skill mode neither the lead nor the built-in test skill asks for what is known', () => {
    const read = (file: string): string =>
      readFileSync(path.resolve(import.meta.dirname, '../../../library', file), 'utf8');
    const agent = read('agents/qa-orchestrator/AGENT.md');
    const mode = agent.slice(agent.indexOf('## Skill kipi (K-330)'), agent.indexOf('## 1. Talebi'));
    expect(mode).toContain('**Soru sorma**: ortam, hesap ve kapsam sorulmaz');
    // The derived criteria go with the hand-over, not before it, and never into the task (K-330b).
    expect(mode).toContain('`agent.run` ile AYNI turda, ondan önce `jira.criteria.propose`');
    expect(mode).toContain('Görev metnine ekleme');
    // Studio draws the list in the chat; written by the agent too it stood there twice.
    expect(mode).toContain('Studio listeyi sohbette kendisi gösterir: yeniden yazma');
    const skill = read('skills/qa-test-akisi/SKILL.md');
    expect(skill).toContain('Ortam ve hesap kullanıcıya SORULMAZ');
    expect(skill).toContain('**Kayıtta kabul kriteri yoksa kullanıcıya sorma, sen çıkar:**');
    expect(skill).toContain('aynı işi gören birden çok hesap varsa ilkini al');
    expect(skill).toContain('kaynaklardan birine uyuyorsa sonuç `geçti`dir (notuyla)');
    expect(skill).not.toContain('tahmin etme.');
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
