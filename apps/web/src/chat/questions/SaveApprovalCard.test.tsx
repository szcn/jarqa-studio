import type { Message } from '@studio/contracts';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { questionsApi } from '../../api/questions';
import { ToastProvider, TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { assistantMessage, resetChat, seedConversation, userMessage } from '../../test/chat';
import { agentDraft, agentQuestion, skillDraft } from '../../test/definitions';
import { useWorkspace } from '../../workspace/store';
import { QuestionPart } from '../parts/QuestionPart';
import { questionCardFor } from './index';
import {
  SAVE_ANSWER,
  SaveApprovalCard,
  saveApprovalOf,
  saveDecision,
  versionText,
} from './SaveApprovalCard';
import { questionCardKind } from './shared';

const REQUEST_ID = /^[0-9a-f-]{36}$/;

type Kind = 'skill' | 'agent';
const approvalQuestion = (kind: Kind = 'skill', over = {}) =>
  agentQuestion('q-save', {
    questions: [
      {
        id: 'onay',
        text: 'Taslağı kaydedeyim mi?',
        options: ['Kaydet', 'Kaydetme'],
        multiple: false,
        kind: 'text',
        approval: {
          kind,
          draftId: kind === 'skill' ? 'draft-skill' : 'draft-agent',
          name: kind === 'skill' ? 'ornek-skill' : 'ornek-ajan',
          iteration: 2,
        },
      },
    ],
    ...over,
  });
type Question = ReturnType<typeof approvalQuestion>;

const answered = (question: Question) => ({
  question: { ...question, status: 'answered' as const, answerMessageId: 'u2' },
  userMessageId: 'u2',
  assistantMessageId: 'a3',
});

function mountPart(question: Question, more: Message[] = []) {
  seedConversation([userMessage('u1', 'Merhaba'), assistantMessage('m1', 'Soru'), ...more]);
  queryClient.setQueryData(definitionKeys.question(question.id), question);
  render(
    <TooltipProvider>
      <ToastProvider closeLabel="Kapat">
        <QuestionPart part={{ type: 'question', questionId: question.id }} />
      </ToastProvider>
    </TooltipProvider>,
  );
  return userEvent.setup();
}

const seedDraft = (draft: ReturnType<typeof skillDraft>) =>
  queryClient.setQueryData(definitionKeys.draft(draft.id), draft);

beforeEach(() => resetChat());
afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
  useWorkspace.getState().reset();
});

describe('save approval: which card (#175, K-146)', () => {
  it('is its own card only for a question that is one save approval', () => {
    const question = approvalQuestion();
    expect(questionCardKind(question)).toBe('save_approval');
    expect(questionCardFor(question)).toBe(SaveApprovalCard);
    expect(saveApprovalOf(question)?.approval.name).toBe('ornek-skill');
    // An ordinary choice question, and an approval next to another item, stay as they were.
    expect(questionCardKind(agentQuestion())).toBeNull();
    const mixed = approvalQuestion('skill', {
      questions: [...approvalQuestion().questions, ...agentQuestion().questions],
    });
    expect(questionCardKind(mixed)).toBeNull();
    expect(saveApprovalOf(mixed)).toBeNull();
  });

  it("answers only with the two values the server takes and reads the decision from the server's field (K-179)", () => {
    expect(SAVE_ANSWER).toEqual({ approve: 'Kaydet', decline: 'Kaydetme' });
    expect(saveDecision({ decision: 'approve' })).toBe('approved');
    expect(saveDecision({ decision: 'reject' })).toBe('declined');
    // Answered before FAZ 7.2: no decision was stored, none is made up.
    expect(saveDecision({})).toBe('unknown');
  });

  it('says "old → new" from the revisions the server put on the question (K-179)', () => {
    const { approval } = saveApprovalOf(approvalQuestion())!;
    const fresh = { ...approval, targetRevision: 1, currentRevision: null };
    expect(versionText(fresh, undefined)).toBe('yeni · r1');
    expect(versionText(fresh, skillDraft())).toBe('yeni · r1');
    expect(versionText({ ...approval, targetRevision: 5, currentRevision: 4 }, skillDraft())).toBe(
      'r4 → r5',
    );
    // Once saved, the revision the save really made wins over the forecast.
    expect(
      versionText(
        { ...approval, targetRevision: 5, currentRevision: 4 },
        skillDraft('draft-skill', { baseRevision: 4, status: 'saved', savedRevision: 6 }),
      ),
    ).toBe(t('questions.saveApproval.versionSavedUpdate', { base: 4, saved: 6 }));
  });

  it('says new or update from the draft, and never guesses the revision a save will make', () => {
    const { approval } = saveApprovalOf(approvalQuestion())!;
    expect(versionText(approval, undefined)).toBe(
      t('questions.saveApproval.versionUnknown', { iteration: 2 }),
    );
    expect(versionText(approval, skillDraft())).toBe(
      t('questions.saveApproval.versionNew', { iteration: 2 }),
    );
    expect(versionText(approval, skillDraft('draft-skill', { baseRevision: 4 }))).toBe(
      t('questions.saveApproval.versionUpdate', { base: 4, iteration: 2 }),
    );
    expect(
      versionText(
        approval,
        skillDraft('draft-skill', { baseRevision: 4, status: 'saved', savedRevision: 5 }),
      ),
    ).toBe(t('questions.saveApproval.versionSavedUpdate', { base: 4, saved: 5 }));
    expect(
      versionText(approval, skillDraft('draft-skill', { status: 'saved', savedRevision: 1 })),
    ).toBe(t('questions.saveApproval.versionSavedNew', { saved: 1 }));
  });
});

describe('save approval card', () => {
  it('names the draft, its kind and version instead of the ordinary choice card', () => {
    seedDraft(skillDraft('draft-skill', { baseRevision: 3, iteration: 2 }));
    mountPart(approvalQuestion());
    const card = screen.getByTestId('save-approval');
    expect(card.dataset.kind).toBe('skill');
    expect(within(card).getByTestId('save-approval-name').textContent).toBe('ornek-skill');
    expect(within(card).getByTestId('save-approval-kind').textContent).toBe(
      t('questions.saveApproval.kind.skill'),
    );
    expect(within(card).getByTestId('save-approval-version').textContent).toBe(
      t('questions.saveApproval.versionUpdate', { base: 3, iteration: 2 }),
    );
    expect(within(card).getByTestId('save-approval-text').textContent).toBe(
      'Taslağı kaydedeyim mi?',
    );
    // Not the generic card: no radio options, no "Yanıtla".
    expect(screen.queryByTestId('question-option')).toBeNull();
    expect(screen.queryByTestId('question-answer')).toBeNull();
    expect(within(card).queryByTestId('save-approval-tools')).toBeNull();
    expect(card.dataset.stale).toBe('false');
  });

  it('lists the tool and skill names of the draft as plain text, from the question', () => {
    seedDraft(agentDraft('draft-agent', { iteration: 2 }));
    const base = approvalQuestion('agent');
    const question = {
      ...base,
      questions: [
        {
          ...base.questions[0]!,
          approval: {
            ...base.questions[0]!.approval!,
            targetRevision: 3,
            currentRevision: 2,
            tools: ['browser.open', '<b>http.request</b>'],
            skills: ['form-validation'],
          },
        },
      ],
    };
    mountPart(question);
    const card = screen.getByTestId('save-approval');
    expect(within(card).getByTestId('save-approval-version').textContent).toBe('r2 → r3');
    const tools = within(card).getByTestId('save-approval-tool-list');
    expect(tools.textContent).toBe('browser.open,<b>http.request</b>');
    expect(tools.querySelector('b')).toBeNull();
    expect(within(card).getByTestId('save-approval-skill-list').textContent).toBe(
      'form-validation',
    );
    expect(within(card).getByTestId('save-approval-tools').textContent).toBe(
      t('questions.saveApproval.agentToolsListed'),
    );
  });

  it('says "yok" for an empty tool list and has no skill row for a skill draft', () => {
    seedDraft(skillDraft());
    const base = approvalQuestion();
    mountPart({
      ...base,
      questions: [
        {
          ...base.questions[0]!,
          approval: { ...base.questions[0]!.approval!, targetRevision: 1, tools: [], skills: [] },
        },
      ],
    });
    expect(screen.getByTestId('save-approval-tool-list').textContent).toBe(
      t('questions.saveApproval.none'),
    );
    expect(screen.queryByTestId('save-approval-skill-list')).toBeNull();
  });

  it('sends "Kaydet" / "Kaydetme" whatever options the item carries', async () => {
    seedDraft(skillDraft());
    const base = approvalQuestion();
    const question = {
      ...base,
      questions: [{ ...base.questions[0]!, options: ['Evet, yaz', 'Hayır'] }],
    };
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answered(question));
    const user = mountPart(question);
    await user.click(screen.getByTestId('save-approval-decline'));
    expect(answer.mock.calls[0]![1]).toEqual([{ id: 'onay', value: 'Kaydetme' }]);
  });

  it('asks once more before approving, then sends one answer with an idempotency key', async () => {
    seedDraft(agentDraft('draft-agent', { iteration: 2 }));
    const question = approvalQuestion('agent');
    let release!: (value: ReturnType<typeof answered>) => void;
    const answer = vi.spyOn(questionsApi, 'answer').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const user = mountPart(question);
    // An agent definition makes its tool list permanent: said before the decision.
    expect(screen.getByTestId('save-approval-tools')).toBeTruthy();
    await user.click(screen.getByTestId('save-approval-approve'));
    expect(answer).not.toHaveBeenCalled();
    const confirm = screen.getByTestId('save-approval-confirm');
    expect(confirm.textContent).toContain(
      t('questions.saveApproval.confirm.title', { name: 'ornek-ajan' }),
    );
    // While the confirmation is open the two buttons are locked.
    expect((screen.getByTestId('save-approval-decline') as HTMLButtonElement).disabled).toBe(true);
    await user.dblClick(within(confirm).getByTestId('save-approval-confirm-accept'));
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(
      'q-save',
      [{ id: 'onay', value: 'Kaydet' }],
      expect.stringMatching(REQUEST_ID),
    );
    release(answered(question));
    await waitFor(() =>
      expect(screen.getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    expect(screen.queryByTestId('save-approval-approve')).toBeNull();
  });

  it('declines without a second question, and Esc on the confirmation sends nothing', async () => {
    seedDraft(skillDraft());
    const question = approvalQuestion();
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue(answered(question));
    const user = mountPart(question);
    await user.click(screen.getByTestId('save-approval-approve'));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('save-approval-confirm')).toBeNull();
    expect(answer).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('save-approval-decline'));
    expect(answer).toHaveBeenCalledWith(
      'q-save',
      [{ id: 'onay', value: 'Kaydetme' }],
      expect.stringMatching(REQUEST_ID),
    );
  });

  it('sends a repeated answer with the same key and shows why the first one failed', async () => {
    seedDraft(skillDraft());
    const question = approvalQuestion();
    const answer = vi
      .spyOn(questionsApi, 'answer')
      .mockRejectedValueOnce(new ApiClientError('network', 'Bağlantı yok'))
      .mockResolvedValue(answered(question));
    const user = mountPart(question);
    await user.click(screen.getByTestId('save-approval-decline'));
    expect((await screen.findByTestId('question-error')).textContent).toBe(
      t('questions.saveApproval.unreachable'),
    );
    await user.click(screen.getByTestId('save-approval-decline'));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
    expect(answer.mock.calls[1]![2]).toBe(answer.mock.calls[0]![2]);
  });

  it('warns when the draft moved on after the question was asked', () => {
    seedDraft(skillDraft('draft-skill', { iteration: 4 }));
    mountPart(approvalQuestion());
    expect(screen.getByTestId('save-approval').dataset.stale).toBe('true');
    expect(screen.getByTestId('save-approval-stale').textContent).toBe(
      t('questions.saveApproval.stale', { asked: 2, current: 4 }),
    );
  });

  it('opens the draft in the workspace', async () => {
    seedDraft(skillDraft());
    const user = mountPart(approvalQuestion());
    await user.click(screen.getByTestId('save-approval-open-draft'));
    expect(
      useWorkspace.getState().layout.panels.some((panel) => panel.target.draftId === 'draft-skill'),
    ).toBe(true);
  });

  it('locks both buttons while the conversation is answering', () => {
    seedDraft(skillDraft());
    seedConversation([userMessage('u1', 'Merhaba')], { activeMessageId: 'a9' });
    queryClient.setQueryData(definitionKeys.question('q-save'), approvalQuestion());
    render(
      <TooltipProvider>
        <QuestionPart part={{ type: 'question', questionId: 'q-save' }} />
      </TooltipProvider>,
    );
    expect((screen.getByTestId('save-approval-approve') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('save-approval-decline') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('question-busy')).toBeTruthy();
  });
});

describe('save approval outcome', () => {
  const closed = (decision?: 'approve' | 'reject', over = {}) => {
    const base = approvalQuestion('skill', { status: 'answered', answerMessageId: 'u2', ...over });
    return {
      ...base,
      questions: [
        {
          ...base.questions[0]!,
          approval: { ...base.questions[0]!.approval!, ...(decision ? { decision } : {}) },
        },
      ],
    };
  };

  it('says approved and, once the server saved the draft, the revision', () => {
    seedDraft(skillDraft('draft-skill', { status: 'saved', savedRevision: 6, baseRevision: 5 }));
    mountPart(closed('approve'), [userMessage('u2', 'Kaydet')]);
    const outcome = screen.getByTestId('save-approval-outcome');
    expect(outcome.dataset.decision).toBe('approved');
    expect(outcome.textContent).toBe(t('questions.saveApproval.outcome.saved', { revision: 6 }));
    expect(screen.getByTestId('save-approval-version').textContent).toBe(
      t('questions.saveApproval.versionSavedUpdate', { base: 5, saved: 6 }),
    );
    expect(screen.queryByTestId('save-approval-approve')).toBeNull();
  });

  it('does not claim a save that the draft does not show', () => {
    seedDraft(skillDraft());
    mountPart(closed('approve'), [userMessage('u2', 'Kaydet')]);
    expect(screen.getByTestId('save-approval-outcome').textContent).toBe(
      t('questions.saveApproval.outcome.approved'),
    );
  });

  it("reads the decision from the server's field, never from the answer's text (K-179)", () => {
    seedDraft(skillDraft());
    // The message says "Kaydet"; the server stored a refusal: the refusal is shown.
    mountPart(closed('reject'), [userMessage('u2', 'Kaydet')]);
    const outcome = screen.getByTestId('save-approval-outcome');
    expect(outcome.dataset.decision).toBe('declined');
    expect(outcome.textContent).toBe(t('questions.saveApproval.outcome.declined'));
  });

  it('makes up no decision for an answer stored without one (before FAZ 7.2)', () => {
    seedDraft(skillDraft());
    mountPart(closed(), [userMessage('u2', 'Kaydet')]);
    const outcome = screen.getByTestId('save-approval-outcome');
    expect(outcome.dataset.decision).toBe('unknown');
    expect(outcome.textContent).toBe(t('questions.saveApproval.outcome.answered'));
  });

  it('stops repeating the decision when the answer message is gone (edited and resent)', () => {
    seedDraft(skillDraft());
    mountPart(closed('approve'));
    const outcome = screen.getByTestId('save-approval-outcome');
    expect(outcome.dataset.decision).toBe('unknown');
    expect(outcome.dataset.withdrawn).toBe('true');
    expect(outcome.textContent).toBe(t('questions.saveApproval.outcome.answered'));
  });

  it('says "Karar geçersiz kaldı" with the time when the server superseded the decision (K-189)', () => {
    const supersededAt = '2026-12-20T09:30:00.000Z';
    seedDraft(skillDraft('draft-skill', { status: 'saved', savedRevision: 6, baseRevision: 5 }));
    const question = closed('approve');
    const withMark = {
      ...question,
      questions: [
        {
          ...question.questions[0]!,
          approval: { ...question.questions[0]!.approval!, decisionSupersededAt: supersededAt },
        },
      ],
    };
    // The answer message is still listed: the server's mark alone decides, not the list.
    mountPart(withMark, [userMessage('u2', 'Kaydet')]);
    const outcome = screen.getByTestId('save-approval-outcome');
    expect(outcome.dataset.decision).toBe('superseded');
    expect(screen.getByTestId('save-approval-superseded').textContent).toBe(
      t('questions.saveApproval.outcome.supersededTitle'),
    );
    expect(outcome.textContent).toContain('Karar geçersiz kaldı');
    const time = outcome.querySelector('time')!;
    expect(time.getAttribute('datetime')).toBe(supersededAt);
    expect(time.textContent).toBe(formatDateTime(supersededAt));
    // The stored "approve" is not repeated; what the draft itself shows still is.
    expect(outcome.textContent).not.toContain(t('questions.saveApproval.outcome.approved'));
    expect(outcome.textContent).not.toContain(
      t('questions.saveApproval.outcome.saved', { revision: 6 }),
    );
    expect(outcome.textContent).toContain(
      t('questions.saveApproval.outcome.savedOtherwise', { revision: 6 }),
    );
    expect(screen.queryByTestId('save-approval-approve')).toBeNull();
  });

  it('keeps the decision while `decisionSupersededAt` is null or absent', () => {
    seedDraft(skillDraft());
    const question = closed('reject');
    mountPart(
      {
        ...question,
        questions: [
          {
            ...question.questions[0]!,
            approval: { ...question.questions[0]!.approval!, decisionSupersededAt: null },
          },
        ],
      },
      [userMessage('u2', 'Kaydetme')],
    );
    expect(screen.getByTestId('save-approval-outcome').dataset.decision).toBe('declined');
    expect(screen.queryByTestId('save-approval-superseded')).toBeNull();
  });

  it('shows a dismissed approval as closed without an answer', () => {
    seedDraft(skillDraft());
    mountPart(closed(undefined, { status: 'dismissed', answerMessageId: null }));
    expect(screen.getByTestId('save-approval-outcome').textContent).toBe(
      t('questions.dismissedNote'),
    );
  });
});
