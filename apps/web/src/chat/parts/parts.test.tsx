import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../../api/client';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { questionsApi } from '../../api/questions';
import { TooltipProvider } from '../../ds';
import { t } from '../../i18n';
import {
  assistantMessage,
  message,
  mockChatActions,
  resetChat,
  seedConversation,
  userMessage,
} from '../../test/chat';
import {
  agentQuestion,
  agentRun,
  agentSummary,
  conversationWorkspace,
  planDraft,
  selectionDraft,
  skillDraft,
} from '../../test/definitions';
import { useWorkspace } from '../../workspace/store';
import { MessageItem } from '../MessageItem';
import { draftAnchor, MessageList, standaloneDrafts } from '../MessageList';
import { chatError, selectHandoffReason, selectReferencedDraftIds, useChat } from '../store';
import { excerpt, plainText, runStatusLabel } from './AgentRunPart';
import { answerText, isComplete } from './QuestionPart';

/*
 * The parts read what they refer to through the app's query cache. The connection is not up
 * in these tests, so nothing is fetched: each test puts into the cache what the server would
 * have answered.
 */
const seedDraft = (draft: ReturnType<typeof skillDraft>) =>
  queryClient.setQueryData(definitionKeys.draft(draft.id), draft);
const seedQuestion = (question: ReturnType<typeof agentQuestion>) =>
  queryClient.setQueryData(definitionKeys.question(question.id), question);
const seedRun = (run: ReturnType<typeof agentRun>) =>
  queryClient.setQueryData(definitionKeys.run(run.id), run);
const seedAgents = () =>
  queryClient.setQueryData(definitionKeys.agentList(null), {
    items: [
      agentSummary('qa-orchestrator', { name: 'QA Orchestrator' }),
      agentSummary('skill-architect', { name: 'Skill Architect' }),
    ],
    tools: [],
    defaultAgentId: 'qa-orchestrator',
  });

const u1 = userMessage('u1', 'Merhaba');
const panels = () => useWorkspace.getState().layout.panels;

function mountMessage(messageId: string) {
  render(
    <TooltipProvider>
      <ol>
        <MessageItem messageId={messageId} isLast />
      </ol>
    </TooltipProvider>,
  );
  return { user: userEvent.setup(), item: screen.getAllByTestId('message').at(-1)! };
}

function mountList() {
  render(
    <TooltipProvider>
      <MessageList conversationId="c1" onRetryPending={() => {}} onDiscardPending={() => {}} />
    </TooltipProvider>,
  );
  return { user: userEvent.setup() };
}

afterEach(() => {
  resetChat();
  queryClient.clear();
  useWorkspace.getState().reset();
  vi.restoreAllMocks();
});

describe('draft reference', () => {
  const part = { type: 'draft_ref', draftId: 'd1', kind: 'skill', iteration: 1 } as const;

  it('shows the draft kind, name and state, and opens its panel once', async () => {
    seedDraft(skillDraft('d1', { title: 'Giriş denetimleri', name: 'login-checks' }));
    seedConversation([u1, assistantMessage('a1', 'Taslak hazır', { parts: [part] })]);
    const { user, item } = mountMessage('a1');
    const card = within(item).getByTestId('draft-ref');
    expect(card.getAttribute('data-kind')).toBe('skill');
    expect(card.textContent).toContain(t('chat.parts.draft.kind.skill'));
    expect(within(card).getByTestId('draft-ref-title').textContent).toBe('Giriş denetimleri');
    expect(card.textContent).toContain('login-checks');
    expect(within(card).getByTestId('draft-ref-status').textContent).toBe(
      t('chat.parts.draft.status.draft'),
    );
    expect(card.textContent).toContain(t('chat.parts.draft.valid'));

    await user.click(within(card).getByTestId('draft-ref-open'));
    expect(panels()).toMatchObject([{ kind: 'skill_editor', target: { draftId: 'd1' } }]);
    expect(useWorkspace.getState().layout.mode).toBe('split');
    // Opening it again brings the same panel forward.
    await user.click(within(card).getByTestId('draft-ref-open'));
    expect(panels()).toHaveLength(1);
  });

  it('opens each kind of draft in the panel that draws it', async () => {
    seedDraft(planDraft('d2'));
    seedConversation([
      assistantMessage('a1', '', {
        parts: [{ type: 'draft_ref', draftId: 'd2', kind: 'plan', iteration: 1 }],
      }),
    ]);
    const { user } = mountMessage('a1');
    await user.click(screen.getByTestId('draft-ref-open'));
    expect(panels()).toMatchObject([{ kind: 'test_plan', target: { draftId: 'd2' } }]);
  });

  it('B71-15: names a draft without a title of its own once, not "Test planı / Test planı"', () => {
    seedDraft(planDraft('d2', { title: t('chat.parts.draft.kind.plan') }));
    seedConversation([
      assistantMessage('a1', '', {
        parts: [{ type: 'draft_ref', draftId: 'd2', kind: 'plan', iteration: 1 }],
      }),
    ]);
    const { item } = mountMessage('a1');
    const card = within(item).getByTestId('draft-ref');
    const label = t('chat.parts.draft.kind.plan');
    expect(within(card).getByTestId('draft-ref-title').textContent).toBe(label);
    expect(card.textContent!.split(label)).toHaveLength(2);
  });

  it('says when the draft is invalid, saved, or was changed after this reply', async () => {
    seedDraft(
      skillDraft('d1', {
        valid: false,
        iteration: 3,
        issues: [
          { severity: 'error', code: 'frontmatter.missing_description', message: 'Açıklama yok' },
          { severity: 'warning', code: 'workflow.short', message: 'Tek adım' },
        ],
      }),
    );
    seedConversation([assistantMessage('a1', '', { parts: [part] })]);
    const { item } = mountMessage('a1');
    expect(within(item).getByTestId('draft-ref-errors').textContent).toBe(
      t('chat.parts.draft.errors', { count: 1 }),
    );
    expect(item.textContent).toContain(t('chat.parts.draft.warnings', { count: 1 }));
    expect(item.textContent).toContain(t('chat.parts.draft.iteration', { n: 1 }));
    expect(item.textContent).toContain(t('chat.parts.draft.newer', { n: 3 }));

    act(() => void seedDraft(skillDraft('d1', { status: 'saved', savedRevision: 4 })));
    await waitFor(() =>
      expect(within(item).getByTestId('draft-ref').getAttribute('data-status')).toBe('saved'),
    );
    expect(item.textContent).toContain(t('chat.parts.draft.savedRevision', { n: 4 }));
  });

  it('reports the panel limit instead of failing silently', async () => {
    for (let index = 0; index < 12; index += 1) useWorkspace.getState().addPanel('agent_activity');
    seedDraft(skillDraft('d1'));
    seedConversation([assistantMessage('a1', '', { parts: [part] })]);
    const { user, item } = mountMessage('a1');
    await user.click(within(item).getByTestId('draft-ref-open'));
    expect(within(item).getByRole('alert').textContent).toBe(t('chat.parts.panelLimit'));
    expect(panels()).toHaveLength(12);
  });
});

describe('agent question', () => {
  const part = { type: 'question', questionId: 'q1' } as const;
  const reply = assistantMessage('a1', 'Bir sorum var', {
    parts: [{ type: 'text', text: 'Bir sorum var' }, part],
  });
  const sent = {
    ok: true as const,
    conversationId: 'c1',
    userMessageId: 'u2',
    assistantMessageId: 'a2',
  };

  it('builds an answer that reads on its own', () => {
    const question = agentQuestion('q1');
    expect(isComplete(question, { kapsam: ['Test'] })).toBe(false);
    expect(isComplete(question, { kapsam: ['Test'], not: '   ' })).toBe(false);
    const answers = { kapsam: ['Test'], not: ' Yalnız giriş ' };
    expect(isComplete(question, answers)).toBe(true);
    expect(answerText(question, answers)).toBe(
      'Soru: Hangi ortam test edilecek?\nYanıt: Test\n\nSoru: Eklemek istediğin bir şey var mı?\nYanıt: Yalnız giriş',
    );
    // A single question is answered with the answer alone; several choices are listed.
    const single = agentQuestion('q2', {
      questions: [
        { id: 'a', text: 'Hangileri?', options: ['X', 'Y', 'Z'], multiple: true, kind: 'text' },
      ],
    });
    expect(answerText(single, { a: ['X', 'Z'] })).toBe('X, Z');
  });

  it('answers through a message tied to the question', async () => {
    seedAgents();
    seedQuestion(agentQuestion('q1', { agentId: 'qa-orchestrator' }));
    seedConversation([u1, reply]);
    const { send } = mockChatActions({ send: async () => sent });
    render(
      <TooltipProvider>
        <MessageList conversationId="c1" onRetryPending={() => {}} onDiscardPending={() => {}} />
      </TooltipProvider>,
    );
    const user = userEvent.setup();
    const card = await screen.findByTestId('question');
    expect(card.getAttribute('data-status')).toBe('open');
    expect(card.textContent).toContain(t('questions.titleFrom', { agent: 'QA Orchestrator' }));

    // Nothing is sent until every question has an answer.
    await user.click(within(card).getByTestId('question-answer'));
    expect(within(card).getByTestId('question-error').textContent).toBe(t('questions.incomplete'));
    expect(send).not.toHaveBeenCalled();

    await user.click(within(card).getByRole('radio', { name: 'Ön üretim' }));
    await user.type(within(card).getByTestId('question-free'), 'Hayır');
    await user.click(within(card).getByTestId('question-answer'));
    expect(send).toHaveBeenCalledWith({
      text: 'Soru: Hangi ortam test edilecek?\nYanıt: Ön üretim\n\nSoru: Eklemek istediğin bir şey var mı?\nYanıt: Hayır',
      conversationId: 'c1',
      questionId: 'q1',
    });
  });

  it('cannot be answered while a reply is running, and says why', () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, { ...reply, status: 'streaming' }], { activeMessageId: 'a1' });
    const { item } = mountMessage('a1');
    expect(within(item).getByTestId('question-answer')).toHaveProperty('disabled', true);
    expect(within(item).getByTestId('question-busy').textContent).toBe(t('questions.busy'));
  });

  it('shows why an answer was refused', async () => {
    seedQuestion(agentQuestion('q1', { questions: [agentQuestion().questions[0]!] }));
    seedConversation([u1, reply]);
    mockChatActions({ send: async () => ({ ok: false as const, error: chatError('rejected') }) });
    const { user, item } = mountMessage('a1');
    await user.click(within(item).getByRole('radio', { name: 'Test' }));
    await user.click(within(item).getByTestId('question-answer'));
    expect((await within(item).findByTestId('question-error')).textContent).toBe(
      t('chat.errors.rejected'),
    );
  });

  it('a graph task question is answered by the card alone, never by a chat message', async () => {
    const graphQuestion = agentQuestion('q1', {
      graphId: 'g1',
      graphTaskId: 'req-analysis',
      askedByAgentRunId: 'ar-1',
    });
    seedQuestion(graphQuestion);
    // A reply is running (the orchestrator follows the graph): the card is not held back.
    seedConversation([u1, { ...reply, status: 'streaming' }], { activeMessageId: 'a1' });
    const { send } = mockChatActions({ send: async () => sent });
    const answer = vi.spyOn(questionsApi, 'answer').mockResolvedValue({
      question: { ...graphQuestion, status: 'answered' },
      userMessageId: null,
      assistantMessageId: null,
    });
    const { user, item } = mountMessage('a1');
    expect(within(item).getByTestId('question-graph-note').textContent).toBe(
      t('questions.graph.note', { task: 'req-analysis' }),
    );
    expect(within(item).queryByTestId('question-busy')).toBeNull();
    await user.click(within(item).getByRole('radio', { name: 'Ön üretim' }));
    await user.type(within(item).getByTestId('question-free'), ' Hayır ');
    await user.click(within(item).getByTestId('question-answer'));
    await waitFor(() =>
      expect(within(item).getByTestId('question').getAttribute('data-status')).toBe('answered'),
    );
    expect(send).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledTimes(1);
    const [id, given, key] = answer.mock.calls[0]!;
    expect(id).toBe('q1');
    expect(given).toEqual([
      { id: 'kapsam', value: 'Ön üretim' },
      { id: 'not', value: 'Hayır' },
    ]);
    expect(typeof key).toBe('string');
    // No user message was written: the card says where the answer went.
    expect(item.textContent).toContain(t('questions.graph.answeredNote'));
  });

  it('a graph task question that no longer waits shows the server’s 409 in words', async () => {
    seedQuestion(
      agentQuestion('q1', {
        graphId: 'g1',
        graphTaskId: 'ui',
        questions: [agentQuestion().questions[0]!],
      }),
    );
    seedConversation([u1, reply]);
    const { send } = mockChatActions({ send: async () => sent });
    vi.spyOn(questionsApi, 'answer').mockRejectedValue(
      new ApiClientError('api', 'Bu görev artık yanıt beklemiyor', {
        status: 409,
        code: 'conflict',
      }),
    );
    const { user, item } = mountMessage('a1');
    await user.click(within(item).getByRole('radio', { name: 'Test' }));
    await user.click(within(item).getByTestId('question-answer'));
    const error = await within(item).findByTestId('question-error');
    expect(error.textContent).toBe(
      `${t('questions.answerFailed')} Bu görev artık yanıt beklemiyor`,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('closes without an answer, and reports a failed close', async () => {
    seedQuestion(agentQuestion('q1'));
    seedConversation([u1, reply]);
    const dismiss = vi
      .spyOn(questionsApi, 'dismiss')
      .mockRejectedValueOnce(new ApiClientError('network', 'Server unreachable'))
      .mockResolvedValueOnce(agentQuestion('q1', { status: 'dismissed' }));
    const { user, item } = mountMessage('a1');
    await user.click(within(item).getByTestId('question-dismiss'));
    expect((await within(item).findByTestId('question-error')).textContent).toContain(
      t('questions.dismissFailed'),
    );
    await user.click(within(item).getByTestId('question-dismiss'));
    await waitFor(() =>
      expect(within(item).getByTestId('question').getAttribute('data-status')).toBe('dismissed'),
    );
    expect(dismiss).toHaveBeenCalledWith('q1');
    expect(within(item).queryByTestId('question-answer')).toBeNull();
    expect(item.textContent).toContain(t('questions.dismissedNote'));
  });

  it('asks before closing a question a run waits for; one click ends nothing', async () => {
    seedQuestion(agentQuestion('q1', { testRunId: 'run-1' }));
    seedConversation([u1, reply]);
    const dismiss = vi
      .spyOn(questionsApi, 'dismiss')
      .mockResolvedValue(agentQuestion('q1', { status: 'dismissed', testRunId: 'run-1' }));
    const { user, item } = mountMessage('a1');
    await user.click(within(item).getByTestId('question-dismiss'));
    const confirm = within(item).getByTestId('question-dismiss-confirm');
    expect(confirm.textContent).toContain(t('questions.dismissConfirm.title'));
    expect(confirm.textContent).toContain(t('questions.dismissConfirm.body'));
    expect(dismiss).not.toHaveBeenCalled();
    // Esc and "Vazgeç" take it back.
    await user.keyboard('{Escape}');
    expect(within(item).queryByTestId('question-dismiss-confirm')).toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    expect(within(item).getByTestId('question').getAttribute('data-status')).toBe('open');

    await user.click(within(item).getByTestId('question-dismiss'));
    await user.click(within(item).getByTestId('question-dismiss-confirm-accept'));
    await waitFor(() =>
      expect(within(item).getByTestId('question').getAttribute('data-status')).toBe('dismissed'),
    );
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('draws an answered question from the server state, as after a reload', () => {
    seedQuestion(agentQuestion('q1', { status: 'answered', answerMessageId: 'u2' }));
    seedConversation([u1, reply]);
    const { item } = mountMessage('a1');
    const card = within(item).getByTestId('question');
    expect(card.getAttribute('data-status')).toBe('answered');
    expect(within(card).getByTestId('question-status').textContent).toBe(
      t('questions.status.answered'),
    );
    // An answer was given; nothing was measured as passed, so the mark is neutral, not green.
    expect(within(card).getByTestId('question-status').querySelector('.bg-neutral')).not.toBeNull();
    expect(card.querySelector('.bg-success')).toBeNull();
    expect(card.textContent).toContain('Hangi ortam test edilecek?');
    expect(within(card).queryByRole('radio')).toBeNull();
    expect(within(card).queryByTestId('question-answer')).toBeNull();
  });
});

describe('agent run', () => {
  const part = { type: 'agent_run', runId: 'r1', agentId: 'ui-test-expert' } as const;
  const reply = assistantMessage('a1', '', { parts: [part] });

  it('labels how a delegated run ended', () => {
    expect(runStatusLabel(agentRun('r', { status: 'interrupted' }))).toBe(
      t('chat.parts.run.status.interrupted'),
    );
    const timeout = { code: 'timeout', message: 'Süre doldu', retryable: true } as const;
    expect(runStatusLabel(agentRun('r', { status: 'failed', error: timeout }))).toBe(
      `${t('chat.parts.run.status.failed')} · ${t('chat.parts.run.timedOut')}`,
    );
    const network = { ...timeout, code: 'network' } as const;
    expect(runStatusLabel(agentRun('r', { status: 'failed', error: network }))).toBe(
      t('chat.parts.run.status.failed'),
    );
    expect(excerpt('a\n\n  b   c')).toBe('a b c');
    expect(excerpt('x'.repeat(400)).length).toBe(281);
    // Düzeltme 8: the preview is plain words, not Markdown signs.
    expect(excerpt(plainText('## Sonuç\n\n**Geçti:** 5 / 5 adım\n- _Not_ ekle: `tamam`'))).toBe(
      'Sonuç Geçti: 5 / 5 adım Not ekle: tamam',
    );
    expect(plainText('[rapor](https://x.example/r/1) hazır; 2 * 3 = 6, a_b_c')).toBe(
      'rapor hazır; 2 * 3 = 6, a_b_c',
    );
  });

  it('shows the agent, the state, an excerpt of the result and the denied tool calls', async () => {
    seedRun(
      agentRun('r1', {
        agentId: 'ui-test-expert',
        agentName: 'UI Test Expert',
        status: 'completed',
        input: 'Giriş formu senaryoları',
        output: 'Üç senaryo tasarlandı.',
        toolCalls: [
          {
            id: 't1',
            tool: 'skill.read',
            status: 'completed',
            summary: 'form-validation',
            detail: null,
            startedAt: '2026-12-19T08:00:00.000Z',
            finishedAt: '2026-12-19T08:00:01.000Z',
          },
          {
            id: 't2',
            tool: 'skill.save',
            status: 'denied',
            summary: 'login-checks',
            detail: 'izin yok',
            startedAt: '2026-12-19T08:00:01.000Z',
            finishedAt: '2026-12-19T08:00:01.000Z',
          },
        ],
      }),
    );
    seedConversation([u1, reply]);
    const { user, item } = mountMessage('a1');
    const card = within(item).getByTestId('agent-run');
    expect(card.getAttribute('data-status')).toBe('completed');
    expect(card.textContent).toContain(t('chat.parts.run.title', { agent: 'UI Test Expert' }));
    expect(within(card).getByTestId('agent-run-status').textContent).toBe(
      t('chat.parts.run.status.completed'),
    );
    expect(card.textContent).toContain('Giriş formu senaryoları');
    expect(within(card).getByTestId('agent-run-result').textContent).toBe('Üç senaryo tasarlandı.');
    const denied = within(card).getByTestId('agent-run-denied');
    expect(denied.textContent).toContain('skill.save');
    expect(denied.textContent).not.toContain('skill.read');
    expect(denied.textContent).toContain(t('chat.parts.run.deniedNote'));

    await user.click(within(card).getByTestId('agent-run-open'));
    expect(panels()).toMatchObject([{ kind: 'agent_activity', target: { runId: 'r1' } }]);
  });

  it('never presents an interrupted or timed-out run as a result', async () => {
    seedRun(agentRun('r1', { status: 'interrupted', output: null }));
    seedConversation([u1, reply]);
    const first = mountMessage('a1');
    expect(within(first.item).getByTestId('agent-run-status').textContent).toBe(
      t('chat.parts.run.status.interrupted'),
    );
    expect(within(first.item).getByTestId('agent-run-result').textContent).toBe(
      t('chat.parts.run.interruptedNote'),
    );

    act(
      () =>
        void seedRun(
          agentRun('r1', {
            status: 'failed',
            error: { code: 'timeout', message: 'Süre sınırı: 600 sn', retryable: true },
          }),
        ),
    );
    await waitFor(() =>
      expect(within(first.item).getByTestId('agent-run-status').textContent).toContain(
        t('chat.parts.run.timedOut'),
      ),
    );
    const result = within(first.item).getByTestId('agent-run-result').textContent;
    expect(result).toContain(t('chat.messageError.timeout'));
    expect(result).toContain('Süre sınırı: 600 sn');
  });

  it('#653: a run refused for the usage limit says when the limit resets', async () => {
    const today = new Date();
    today.setHours(17, 30, 0, 0);
    seedRun(
      agentRun('r1', {
        status: 'failed',
        error: {
          code: 'rate_limited',
          message: 'Kullanım sınırı doldu.',
          retryable: true,
          usageLimit: { resetsAt: today.toISOString() },
        },
      }),
    );
    seedConversation([u1, reply]);
    const { item } = mountMessage('a1');
    await waitFor(() =>
      expect(within(item).getByTestId('agent-run-usage-limit').textContent).toBe(
        'Claude kullanım sınırın 17:30’da sıfırlanıyor.',
      ),
    );
    const result = within(item).getByTestId('agent-run-result').textContent;
    expect(result).toContain(t('chat.messageError.rate_limited'));
    expect(result).toContain('Kullanım sınırı doldu.');
  });

  it('shows no result line while the run is still going', () => {
    seedRun(agentRun('r1', { status: 'running' }));
    seedConversation([u1, reply]);
    const { item } = mountMessage('a1');
    expect(within(item).getByTestId('agent-run-status').textContent).toBe(
      t('chat.parts.run.status.running'),
    );
    expect(within(item).queryByTestId('agent-run-result')).toBeNull();
  });
});

describe('who replied, denied tools and handoff', () => {
  it('names the agent that wrote a reply; a plain reply has no label', () => {
    seedAgents();
    seedConversation([
      u1,
      assistantMessage('a1', 'Ajan yanıtı', { agentId: 'skill-architect' }),
      assistantMessage('a2', 'Düz yanıt'),
    ]);
    mountList();
    const labels = screen.getAllByTestId('message-agent');
    expect(labels).toHaveLength(1);
    expect(labels[0]!.textContent).toBe('Skill Architect');
    expect(labels[0]!.getAttribute('data-agent-id')).toBe('skill-architect');
  });

  it('falls back to the agent id when the agent is not in the list', () => {
    seedConversation([u1, assistantMessage('a1', 'Yanıt', { agentId: 'silinmis-ajan' })]);
    const { item } = mountMessage('a1');
    expect(within(item).getByTestId('message-agent').textContent).toBe('silinmis-ajan');
  });

  it('marks a denied tool call and says that nothing ran', () => {
    seedConversation([
      u1,
      assistantMessage('a1', '', {
        parts: [
          { type: 'tool_activity', toolUseId: 't1', tool: 'Bash', summary: 'ls', status: 'denied' },
          {
            type: 'tool_activity',
            toolUseId: 't2',
            tool: 'skill.read',
            summary: 'x',
            status: 'running',
          },
        ],
      }),
    ]);
    const { item } = mountMessage('a1');
    const [denied, running] = within(item).getAllByTestId('tool-activity');
    expect(denied!.getAttribute('data-status')).toBe('denied');
    expect(denied!.textContent).toContain(t('chat.tool.denied'));
    expect(within(denied!).getByTestId('tool-denied-note').textContent).toBe(
      t('chat.parts.toolDenied'),
    );
    expect(within(running!).queryByTestId('tool-denied-note')).toBeNull();
  });

  it('notes where the conversation changed hands, with the reason while it is known', () => {
    seedAgents();
    seedConversation(
      [
        u1,
        assistantMessage('a1', 'Devrediyorum', { agentId: 'qa-orchestrator' }),
        userMessage('u2', 'Devam', { createdAt: '2026-12-19T08:00:02.000Z' }),
        assistantMessage('a2', 'Buradayım', {
          agentId: 'skill-architect',
          createdAt: '2026-12-19T08:00:03.000Z',
        }),
      ],
      { agentId: null },
      {
        handoffs: {
          c1: {
            fromAgentId: 'skill-architect',
            toAgentId: null,
            reason: 'Kullanıcı istedi',
            at: '2026-12-19T08:00:04.000Z',
          },
        },
      },
    );
    mountList();
    const notes = screen.getAllByTestId('handoff-note');
    expect(notes.map((note) => note.getAttribute('data-agent-id'))).toEqual([
      'skill-architect',
      '',
    ]);
    // The earlier change is read from the stored replies: no reason travels with those.
    expect(notes[0]!.textContent).toBe(t('chat.agent.handoff', { agent: 'Skill Architect' }));
    expect(notes[1]!.textContent).toContain(t('chat.agent.handoffNone'));
    expect(within(notes[1]!).getByTestId('handoff-reason').textContent).toBe(
      t('chat.agent.handoffReason', { reason: 'Kullanıcı istedi' }),
    );
    // In reading order: right after the reply of the agent that gave the conversation away.
    const order = [
      ...document.querySelectorAll('[data-testid="message"],[data-testid="handoff-note"]'),
    ];
    expect(order.indexOf(notes[0]!)).toBe(2);
  });

  it('reads the reason from the stored handoff part of the reply, not from the live event', () => {
    seedAgents();
    seedConversation(
      [
        u1,
        message('a1', {
          agentId: 'qa-orchestrator',
          parts: [
            { type: 'text', text: 'Devrediyorum' },
            {
              type: 'handoff',
              fromAgentId: 'qa-orchestrator',
              toAgentId: 'skill-architect',
              reason: 'Skill yazımı onun işi',
            },
          ],
        }),
      ],
      { agentId: 'skill-architect' },
      {
        // A live event that says something else never wins over what the server stored.
        handoffs: {
          c1: {
            fromAgentId: 'qa-orchestrator',
            toAgentId: 'skill-architect',
            reason: 'Canlı olayın metni',
            at: '2026-12-19T08:00:04.000Z',
          },
        },
      },
    );
    mountList();
    const note = screen.getByTestId('handoff-note');
    expect(note.getAttribute('data-agent-id')).toBe('skill-architect');
    expect(note.getAttribute('data-reason-source')).toBe('part');
    expect(within(note).getByTestId('handoff-reason').textContent).toBe(
      t('chat.agent.handoffReason', { reason: 'Skill yazımı onun işi' }),
    );
    // The part itself is not drawn inside the reply: the note is its only view.
    expect(screen.getAllByTestId('handoff-reason')).toHaveLength(1);
  });

  it('shows no reason for a stored handoff without one, and ignores a part to another agent', () => {
    seedAgents();
    const handoff = (toAgentId: string, reason: string | null) =>
      ({ type: 'handoff', fromAgentId: 'qa-orchestrator', toAgentId, reason }) as const;
    seedConversation(
      [
        u1,
        message('a1', {
          agentId: 'qa-orchestrator',
          parts: [{ type: 'text', text: 'Devir' }, handoff('skill-architect', null)],
        }),
      ],
      { agentId: 'skill-architect' },
    );
    expect(selectHandoffReason('a1', 'skill-architect')(useChat.getState())).toBeNull();
    // The user picked a third agent afterwards: that change is not this part's.
    expect(selectHandoffReason('a1', 'ui-test-expert')(useChat.getState())).toBeUndefined();
    expect(selectHandoffReason('yok', 'skill-architect')(useChat.getState())).toBeUndefined();
    mountList();
    expect(screen.getByTestId('handoff-note').hasAttribute('data-reason-source')).toBe(true);
    expect(screen.queryByTestId('handoff-reason')).toBeNull();
  });
});

describe('task selection in the conversation', () => {
  it('places the selection card after the last message that existed when it was made', () => {
    const created: Record<string, string> = {
      m1: '2026-12-19T08:00:00.000Z',
      m2: '2026-12-19T08:00:10.000Z',
      m3: '2026-12-19T08:00:20.000Z',
    };
    const anchor = (updatedAt: string) =>
      draftAnchor({ updatedAt }, ['m1', 'm2', 'm3'], (id) => created[id]);
    expect(anchor('2026-12-19T08:00:15.000Z')).toBe('m2');
    expect(anchor('2026-12-19T09:00:00.000Z')).toBe('m3');
    expect(anchor('2026-12-19T07:00:00.000Z')).toBeNull();
  });

  it('places a draft after the message that wrote it; without one, by its time', () => {
    const created: Record<string, string> = {
      m1: '2026-12-19T08:00:00.000Z',
      m2: '2026-12-19T08:00:10.000Z',
      m3: '2026-12-19T08:00:20.000Z',
    };
    const ids = ['m1', 'm2', 'm3'];
    const late = '2026-12-19T09:00:00.000Z';
    const anchor = (messageId: string | null) =>
      draftAnchor({ updatedAt: late, messageId }, ids, (id) => created[id]);
    // Edited by hand an hour later: it still stands under the reply that wrote it.
    expect(anchor('m1')).toBe('m1');
    expect(anchor(null)).toBe('m3');
    // The message is gone (replaced by a retry): the time decides.
    expect(anchor('silinmis')).toBe('m3');

    const cards = (drafts: Parameters<typeof standaloneDrafts>[0], hasMore = false) =>
      Object.fromEntries(
        [
          ...standaloneDrafts(drafts, ids, new Set(['gosterilen']), (id) => created[id], hasMore),
        ].map(([after, list]) => [after, list.map((entry) => entry.id)]),
      );
    expect(
      cards([
        selectionDraft('secim', { updatedAt: '2026-12-19T08:00:15.000Z' }),
        skillDraft('gosterilen', { messageId: 'm1', updatedAt: late }),
        skillDraft('bagli', { messageId: 'm1', updatedAt: late }),
        planDraft('atilmis', { status: 'discarded', updatedAt: late }),
        planDraft('erken', { updatedAt: '2026-12-19T07:00:00.000Z' }),
      ]),
    ).toEqual({ m2: ['secim'], m1: ['bagli'], '': ['erken'] });
    // Its message is on an older page that is not loaded: it waits for that page.
    expect(
      cards([skillDraft('eski', { messageId: 'onceki-sayfa', updatedAt: late })], true),
    ).toEqual({});
    expect(cards([skillDraft('eski', { messageId: 'onceki-sayfa', updatedAt: late })])).toEqual({
      m3: ['eski'],
    });
  });

  it('shows the waiting state while the model call runs, then the failure with a way on', async () => {
    seedConversation(
      [u1],
      {},
      {
        selections: {
          c1: {
            task: 'Favorileri test et',
            startedAt: new Date().toISOString(),
            status: 'running',
            error: null,
          },
        },
      },
    );
    const { selectForTask } = mockChatActions({ selectForTask: async () => ({ ok: true }) });
    const { user } = mountList();
    const status = screen.getByTestId('selection-status');
    expect(status.getAttribute('data-status')).toBe('running');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent).toContain(t('chat.parts.selection.running'));
    expect(status.textContent).toContain(t('chat.parts.selection.runningBody'));
    expect(status.textContent).toContain('Favorileri test et');

    act(() =>
      useChat.setState({
        selections: {
          c1: {
            task: 'Favorileri test et',
            startedAt: new Date().toISOString(),
            status: 'failed',
            error: chatError('select_capacity', 'Sınır dolu'),
          },
        },
      }),
    );
    const failed = screen.getByTestId('selection-status');
    expect(failed.getAttribute('data-reason')).toBe('select_capacity');
    expect(failed.textContent).toContain(t('chat.errors.selectCapacity'));
    expect(failed.textContent).toContain('Sınır dolu');
    await user.click(within(failed).getByTestId('selection-retry'));
    expect(selectForTask).toHaveBeenCalledWith('c1', 'Favorileri test et');
    await user.click(within(failed).getByTestId('selection-dismiss'));
    expect(screen.queryByTestId('selection-status')).toBeNull();
  });

  it('shows the conversation selection draft as a card that opens its panel', async () => {
    const draft = selectionDraft('sel-1', { title: 'UI uzmanı ve form doğrulama' });
    queryClient.setQueryData(
      definitionKeys.conversationWorkspace('c1'),
      conversationWorkspace({ drafts: [draft, skillDraft('d1')] }),
    );
    seedDraft(draft);
    seedDraft(skillDraft('d1'));
    seedConversation([
      u1,
      message('a1', {
        parts: [
          { type: 'text', text: 'Yanıt' },
          { type: 'draft_ref', draftId: 'd1', kind: 'skill', iteration: 1 },
        ],
      }),
    ]);
    const { user } = mountList();
    const card = within(screen.getByTestId('selection-draft')).getByTestId('draft-ref');
    expect(card.getAttribute('data-kind')).toBe('selection');
    expect(card.textContent).toContain('UI uzmanı ve form doğrulama');
    // Only the selection is a card of the conversation; other drafts belong to their replies.
    expect(screen.getAllByTestId('draft-ref')).toHaveLength(2);
    expect(screen.queryByTestId('standalone-draft')).toBeNull();
    expect(selectReferencedDraftIds(useChat.getState())).toBe('d1');
    await user.click(within(card).getByTestId('draft-ref-open'));
    expect(panels()).toMatchObject([{ kind: 'task_selection', target: { draftId: 'sel-1' } }]);
  });
});
