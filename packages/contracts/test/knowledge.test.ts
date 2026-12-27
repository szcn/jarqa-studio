import { describe, expect, it } from 'vitest';
import {
  AgentQuestion,
  CreateKnowledgeSourceRequest,
  ExecutionEvent,
  KnowledgeAccessScope,
  KnowledgeDocumentId,
  knowledgeBankId,
  KnowledgeSourceLocation,
  UpdateKnowledgeSourceRequest,
} from '../src/index.ts';

describe('bilgi sözleşmesi (FAZ 7.3)', () => {
  it('belge kimliği: dört biçim, site makine adı değil özet', () => {
    for (const id of [
      'jira/s1a2b3c4d5/10042',
      'confluence/s0011aabb/98765',
      'git/favorites-service/docs/api.md',
      'markdown/kb-portal/kb/glossary/zone.md',
      'markdown/kb-portal/dizin adı/ölçüt.md',
    ])
      expect(KnowledgeDocumentId.safeParse(id).success, id).toBe(id !== 'jira/s1a2b3c4d5/10042');
    expect(KnowledgeDocumentId.safeParse('jira/s1a2b3c4e/10042').success).toBe(true);
    // Makine adı site yerine geçmez.
    expect(KnowledgeDocumentId.safeParse('jira/acme.atlassian.net/10042').success).toBe(false);
    expect(KnowledgeDocumentId.safeParse('markdown/KB/x.md').success).toBe(false);
    expect(KnowledgeDocumentId.safeParse('other/x/y').success).toBe(false);
  });

  it('fiziksel banka erişim kapsamı + politika ile ayrılır', () => {
    expect(knowledgeBankId('jqs', 'kb-portal', 'external_model_allowed')).toBe('jqs-kb-portal');
    expect(knowledgeBankId('jqs', 'kb-portal', 'local_only')).toBe('jqs-kb-portal-local');
    expect(KnowledgeAccessScope.safeParse('Kb').success).toBe(false);
    expect(KnowledgeAccessScope.safeParse('-kb').success).toBe(false);
    expect(KnowledgeAccessScope.safeParse('company').success).toBe(true);
  });

  it('kaynak oluşturma: içerik politikasının varsayılanı yok', () => {
    const base = {
      kind: 'markdown',
      name: 'KB',
      location: { type: 'directory', path: '/x/y' },
      collection: 'kb-x',
      scope: 'kb-x',
      area: 'domain_knowledge',
    };
    expect(CreateKnowledgeSourceRequest.safeParse(base).success).toBe(false);
    const parsed = CreateKnowledgeSourceRequest.parse({
      ...base,
      contentPolicy: 'external_model_allowed',
    });
    expect(parsed.enabled).toBe(true);
    expect(KnowledgeSourceLocation.safeParse({ type: 'directory', path: 'rel/x' }).success).toBe(
      false,
    );
    expect(UpdateKnowledgeSourceRequest.safeParse({}).success).toBe(false);
  });

  it('eşitleme olayı yalnız sayı taşır', () => {
    const event = ExecutionEvent.parse({
      v: 1,
      id: 'e1',
      timestamp: '2026-12-20T10:00:00.000Z',
      sequence: 1,
      sessionId: null,
      runId: null,
      agentId: null,
      stepId: null,
      type: 'knowledge.sync.changed',
      payload: { runId: 'r', sourceId: 's', status: 'running', done: 1, total: 3, failed: 0 },
    });
    expect(event.type).toBe('knowledge.sync.changed');
  });

  it('kayıt onayı: geçersiz kalan karar (decisionSupersededAt) eklemeli', () => {
    const question = {
      id: 'q',
      conversationId: 'c',
      messageId: 'm',
      agentId: 'qa-agent',
      questions: [
        {
          id: 'i',
          text: 'Kaydedeyim mi?',
          options: ['Kaydet', 'Kaydetme'],
          multiple: false,
          approval: {
            kind: 'skill',
            draftId: 'd',
            name: 'x',
            iteration: 1,
            decision: 'approve',
            decisionSupersededAt: '2026-12-20T10:00:00.000Z',
          },
        },
      ],
      status: 'answered',
      answerMessageId: 'u',
      createdAt: '2026-12-20T09:00:00.000Z',
    };
    const parsed = AgentQuestion.safeParse(question);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data?.questions[0]?.approval?.decisionSupersededAt).toBe(
      '2026-12-20T10:00:00.000Z',
    );
  });
});
