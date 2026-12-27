import { describe, expect, it } from 'vitest';
import { JiraAgentEnvelope, JiraIssueAnalysis, JiraIssueRead } from '@studio/contracts';
import type { JiraCriterion, JiraOpenQuestion } from '@studio/contracts';
import {
  analyzeIssue,
  outOfScopeStatements,
  RISK_THRESHOLDS,
  riskScore,
} from '../src/jira/analysis.ts';
import { agentEnvelope, allowsExternalModel, analysisLine } from '../src/jira/policy.ts';

const READ_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTION = '22222222-2222-4222-8222-222222222222';

function criterion(n: number, text: string, sourceField = 'description'): JiraCriterion {
  return {
    id: `AC-${String(n).padStart(10, '0')}`,
    issueKey: 'MOB-1',
    kind: 'explicit',
    sourceField,
    sourceLabel: 'Açıklama › Kabul kriterleri',
    text,
    order: n,
    rationale: null,
  };
}

function question(n: number, kind: JiraOpenQuestion['kind']): JiraOpenQuestion {
  return {
    id: `Q-${String(n).padStart(10, '0')}`,
    kind,
    text: `soru ${n}`,
    criterionId: null,
    origin: 'server',
    quotes: [],
  };
}

function makeRead(overrides: {
  criteria?: JiraCriterion[];
  questions?: JiraOpenQuestion[];
  description?: string;
  priority?: string | null;
  issueType?: string | null;
  components?: string[];
  counts?: { subtasks: number; links: number; attachments: number };
}): JiraIssueRead {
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
      url: 'https://ornek.atlassian.net/browse/MOB-1',
      summary: 'Sepet GİZLİ-ÖZET',
      description: overrides.description ?? '',
      descriptionFormat: 'adf',
      status: 'To Do',
      issueType: overrides.issueType === undefined ? 'Story' : overrides.issueType,
      priority: overrides.priority === undefined ? 'Medium' : overrides.priority,
      labels: ['web'],
      components: overrides.components ?? [],
      fixVersions: [],
      created: null,
      updated: '2026-12-10T09:00:00.000+0000',
      attachments: [],
      counts: overrides.counts ?? { subtasks: 0, links: 0, attachments: 0 },
      redactions: 0,
      truncated: false,
    },
    criteria: overrides.criteria ?? [],
    questions: overrides.questions ?? [],
    environment: { status: 'not_requested', requested: null, environmentId: null, candidates: [] },
    previousReadId: null,
    changedSincePrevious: false,
  });
}

describe('Kapsam dışı ifadeleri', () => {
  it('başlıklı bölümün maddeleri ve satır içi ifadeler', () => {
    expect(
      outOfScopeStatements(
        [
          'Sepet indirimi yapılacak.',
          '',
          '### Kapsam dışı',
          '- Kupon kodları',
          '2. Mobil uygulama',
          'Devam metni',
          'Out of scope: admin panel changes',
          '- Ödeme sayfası bu işin kapsamı dışında değil', // negation: in scope
          '- Kargo hesabı kapsam dışındadır',
          'Fatura ekranı bu işin kapsamının dışında.',
          'Kapsam dışı kalanlar:',
          '* Raporlama',
        ].join('\n'),
      ),
    ).toEqual([
      'Kupon kodları',
      'Mobil uygulama',
      'admin panel changes',
      'Kargo hesabı kapsam dışındadır',
      'Fatura ekranı bu işin kapsamının dışında.',
      'Raporlama',
    ]);
    expect(outOfScopeStatements('Hiçbir sınır yok.')).toEqual([]);
  });
});

describe('Deterministik analiz (K-121)', () => {
  it('kapsam: kriterler, bileşenler, kapsam dışı; dayanak; aynı okuma aynı sonucu verir', () => {
    const read = makeRead({
      criteria: [
        criterion(1, 'Sepet sayfasında indirim satırı görünür'),
        criterion(2, 'Kupon alanı bu sürümde kapsam dışı'),
      ],
      components: ['Sepet', 'Ödeme'],
      description: 'Kapsam dışı: iade akışı',
      counts: { subtasks: 2, links: 1, attachments: 1 },
      questions: [question(1, 'environment')],
    });
    const analysis = JiraIssueAnalysis.parse(analyzeIssue(read));
    expect(analysis.readId).toBe(READ_ID);
    expect(analysis.scope.inScope).toEqual([
      {
        source: 'criterion',
        ref: 'AC-0000000001',
        text: 'Sepet sayfasında indirim satırı görünür',
        criterionIds: ['AC-0000000001'],
      },
      { source: 'component', ref: 'Sepet', text: 'Sepet', criterionIds: ['AC-0000000001'] },
      { source: 'component', ref: 'Ödeme', text: 'Ödeme', criterionIds: [] },
    ]);
    expect(analysis.scope.outOfScope.map((item) => [item.source, item.ref, item.text])).toEqual([
      ['criterion', 'AC-0000000002', 'Kupon alanı bu sürümde kapsam dışı'],
      ['description', 'description', 'iade akışı'],
    ]);
    expect(analysis.scope.basis.map((b) => b.source)).toEqual([
      'criterion',
      'component',
      'issue_type',
      'priority',
      'label',
      'subtask',
      'link',
      'attachment',
      'question',
      'description',
    ]);
    expect(analyzeIssue(read)).toEqual(analysis);
  });

  it('düşük risk: açık kriterli, orta öncelikli hikâye', () => {
    const risk = analyzeIssue(makeRead({ criteria: [criterion(1, 'a b c')] })).risk;
    expect(risk).toEqual({ level: 'low', factors: [] });
  });

  it('yüksek risk: kriter yok + kritik hata + çok bağ + çelişki; ağırlıklar ve sıra', () => {
    const read = makeRead({
      priority: 'Highest',
      issueType: 'Bug',
      components: ['A', 'B', 'C'],
      counts: { subtasks: 3, links: 6, attachments: 0 },
      questions: [
        question(1, 'expected_behaviour'), // folded into missing_criteria
        question(2, 'environment'),
      ],
    });
    const conflicts = [question(3, 'conflict'), question(4, 'conflict')];
    const risk = analyzeIssue(read, { questions: [...read.questions, ...conflicts] }).risk;
    expect(risk.factors.map((f) => [f.code, f.weight])).toEqual([
      ['missing_criteria', 30],
      ['open_questions', 25],
      ['priority', 20],
      ['linked_issues', 15],
      ['components', 10],
      ['issue_type', 10],
      ['subtasks', 10],
    ]);
    expect(riskScore(risk)).toBe(100);
    expect(risk.level).toBe('high');
  });

  it('eşikler: 25 orta, 50 yüksek; Türkçe öncelik ve tür adları', () => {
    expect(RISK_THRESHOLDS).toEqual({ medium: 25, high: 50 });
    const medium = analyzeIssue(
      makeRead({ criteria: [criterion(1, 'x y z')], priority: 'Kritik', issueType: 'Hata' }),
    ).risk;
    expect(medium.factors.map((f) => [f.code, f.weight])).toEqual([
      ['priority', 20],
      ['issue_type', 10],
    ]);
    expect(medium.level).toBe('medium');
    const many = Array.from({ length: 15 }, (_, i) => criterion(i + 1, `kriter ${i}`));
    expect(analyzeIssue(makeRead({ criteria: many, priority: 'Yüksek' })).risk).toMatchObject({
      level: 'medium',
      factors: [
        { code: 'criteria_count', weight: 15 },
        { code: 'priority', weight: 10 },
      ],
    });
  });

  it('ajan önerileri kapsama girer, açık kriter sayılmaz', () => {
    const proposal: JiraCriterion = {
      ...criterion(9, 'Öneri metni'),
      kind: 'ai_suggested',
      sourceField: 'agent',
    };
    const analysis = analyzeIssue(makeRead({}), { proposals: [proposal] });
    expect(analysis.scope.inScope.map((i) => i.ref)).toEqual(['AC-0000000009']);
    expect(analysis.risk.factors.map((f) => f.code)).toContain('missing_criteria');
  });
});

describe('İçerik politikası zarfı (K-115, K-120)', () => {
  it('zarf katıdır ve içerik taşımaz', () => {
    const read = makeRead({
      criteria: [criterion(1, 'GİZLİ-KRİTER'), criterion(2, 'öbür', 'customfield_10050')],
      questions: [question(1, 'ambiguity')],
      description: 'GİZLİ-AÇIKLAMA',
      counts: { subtasks: 1, links: 2, attachments: 3 },
    });
    const envelope = agentEnvelope(read, { comments: 4 });
    expect(JiraAgentEnvelope.parse(envelope)).toEqual(envelope);
    expect(envelope).toMatchObject({
      key: 'MOB-1',
      readId: READ_ID,
      criteria: [
        { id: 'AC-0000000001', origin: 'explicit', field: 'description' },
        { id: 'AC-0000000002', origin: 'explicit', field: 'customfield_10050' },
      ],
      counts: { criteria: 2, comments: 4, subtasks: 1, links: 2, attachments: 3 },
      questions: [{ id: 'Q-0000000001', kind: 'ambiguity', criterionId: null }],
      contentWithheld: true,
      policy: 'local_only',
    });
    const json = JSON.stringify(envelope);
    for (const secret of ['GİZLİ', 'Sepet', 'soru 1', 'Kabul kriterleri'])
      expect(json).not.toContain(secret);
    // An unknown key (leaked content) is refused by the strict schema.
    expect(() => JiraAgentEnvelope.parse({ ...envelope, summary: 'x' })).toThrow();
    // A source field of an unknown shape fails closed.
    expect(() =>
      agentEnvelope(makeRead({ criteria: [criterion(1, 'x', 'summary text')] })),
    ).toThrow();
  });

  it('yalnız external_model_allowed içerik gönderir; bilinmeyen değer kapalıdır', () => {
    expect(allowsExternalModel('external_model_allowed')).toBe(true);
    expect(allowsExternalModel('local_only')).toBe(false);
    expect(allowsExternalModel(null)).toBe(false);
    expect(allowsExternalModel(undefined)).toBe(false);
  });

  it('analiz satırı yalnız kod, ağırlık ve sayı taşır', () => {
    const read = makeRead({
      priority: 'Highest',
      components: ['GİZLİ-BİLEŞEN'],
      description: 'Kapsam dışı: GİZLİ-SINIR',
    });
    const line = analysisLine(analyzeIssue(read));
    expect(line).toBe(
      'Kural tabanlı analiz (model değil): risk high (puan 50: missing_criteria 30, priority 20); kapsamda 0 kriter, 1 bileşen; kapsam dışı 1.',
    );
    expect(line).not.toContain('GİZLİ');
    expect(line).not.toContain('Highest');
  });
});
