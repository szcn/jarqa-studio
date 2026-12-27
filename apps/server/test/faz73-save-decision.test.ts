/**
 * FAZ 7.3 (UI request, K-180 rule for save approvals): `approval.decisionSupersededAt`.
 * The server sets it when the answer message carrying the decision is superseded; the save gate
 * ignores such a decision even if the message itself still looked current.
 */
import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { AgentQuestion } from '@studio/contracts';
import type { WorkspaceDraft } from '@studio/contracts';
import { QuestionsStore } from '../src/agents/drafts-store.ts';
import { saveApproval } from '../src/agents/save-approval.ts';
import { runMigrations } from '../src/db/migrator.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';

const draft = { id: 'd1', iteration: 1, updatedAt: '2026-01-01T00:00:01.000Z' } as WorkspaceDraft;

function approvalQuestion(extra: Record<string, unknown> = {}): AgentQuestion {
  return AgentQuestion.parse({
    id: 'q',
    conversationId: 'c',
    messageId: 'm0',
    agentId: 'skill-architect',
    questions: [
      {
        id: 'q1',
        text: 'Kaydedeyim mi?',
        options: ['Kaydet', 'Kaydetme'],
        multiple: false,
        approval: {
          kind: 'skill',
          draftId: 'd1',
          name: 'login-checks',
          iteration: 1,
          decision: 'approve',
          ...extra,
        },
      },
    ],
    status: 'answered',
    answerMessageId: 'm1',
    createdAt: '2026-01-01T00:00:00.500Z',
  });
}

describe('save gate: a superseded decision decides nothing', () => {
  const base = { draft, isCurrent: () => true, request: null, afterDraft: false };

  it('a current decision approves; the same decision marked superseded does not', () => {
    expect(saveApproval({ ...base, questions: [approvalQuestion()] })).toEqual({
      approved: true,
      via: 'question',
    });
    const superseded = approvalQuestion({ decisionSupersededAt: '2026-01-01T00:01:00.000Z' });
    expect(saveApproval({ ...base, questions: [superseded] })).toEqual({
      approved: false,
      reason: 'none',
    });
    // A superseded reject no longer blocks either; an older current approval decides.
    const reject = approvalQuestion({
      decision: 'reject',
      decisionSupersededAt: '2026-01-01T00:01:00.000Z',
    });
    expect(
      saveApproval({ ...base, questions: [approvalQuestion(), { ...reject, id: 'q2' }] }),
    ).toEqual({ approved: true, via: 'question' });
    // `null` is "not superseded".
    expect(
      saveApproval({ ...base, questions: [approvalQuestion({ decisionSupersededAt: null })] }),
    ).toEqual({ approved: true, via: 'question' });
  });
});

describe('QuestionsStore.supersedeDecisions', () => {
  function store(): { questions: QuestionsStore; sqlite: BetterSqlite3.Database } {
    const sqlite = new BetterSqlite3(':memory:');
    sqlite.pragma('foreign_keys = OFF');
    runMigrations(sqlite, MIGRATIONS_DIR);
    return { questions: new QuestionsStore(sqlite), sqlite };
  }

  it('marks only answered decisions carried by the superseded messages, once', () => {
    const { questions, sqlite } = store();
    questions.insert(approvalQuestion());
    questions.insert({ ...approvalQuestion(), id: 'other', answerMessageId: 'm9' });
    const changed = questions.supersedeDecisions('c', ['m1'], '2026-01-01T00:02:00.000Z');
    expect(changed.map((q) => q.id)).toEqual(['q']);
    expect(questions.get('q')!.questions[0]!.approval!.decisionSupersededAt).toBe(
      '2026-01-01T00:02:00.000Z',
    );
    expect(questions.get('q')!.questions[0]!.approval!.decision).toBe('approve');
    expect(questions.get('other')!.questions[0]!.approval!.decisionSupersededAt).toBeUndefined();
    // Again: nothing changes, the first time stays.
    expect(questions.supersedeDecisions('c', ['m1'], '2026-01-01T00:03:00.000Z')).toEqual([]);
    expect(questions.get('q')!.questions[0]!.approval!.decisionSupersededAt).toBe(
      '2026-01-01T00:02:00.000Z',
    );
    sqlite.close();
  });
});
