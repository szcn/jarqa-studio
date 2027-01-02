import type { JiraOpenQuestion, JiraQuestionAnswer } from '@studio/contracts';
import { MessageCircleQuestion, PanelRightOpen } from 'lucide-react';
import { useState } from 'react';
import { useConversationJira } from '../../api/jiraQueries';
import { Badge, Button } from '../../ds';
import { t } from '../../i18n';
import { answerCounts, QuestionAnswer } from '../../jira/QuestionAnswer';
import { partCardClass } from '../parts/DraftRefPart';
import { openJiraPanel } from './panel';

/** One open question with the panel's answer control (`jira/QuestionAnswer`). */
function QuestionRow({
  conversationId,
  question,
  answers,
  testId,
}: {
  conversationId: string;
  question: JiraOpenQuestion;
  /** The conversation's answers as the server lists them; the control picks this question's. */
  answers: readonly JiraQuestionAnswer[];
  /** `jira-chat` (the agent's questions) or `jira-rule` (the rule's). */
  testId: 'jira-chat' | 'jira-rule';
}) {
  return (
    <li
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2"
      data-testid={`${testId}-question`}
      data-question-id={question.id}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge tone={question.kind === 'conflict' ? 'warning' : 'neutral'}>
          {t(`jira.panel.questions.kind.${question.kind}`)}
        </Badge>
        <span className="font-mono text-xs text-fg-muted">{question.id}</span>
      </div>
      {/* Plain text, whoever wrote it (the agent, or the rule from the issue): never markup. */}
      <p className="min-w-0 text-sm break-words whitespace-pre-wrap text-fg-body">
        {question.text}
      </p>
      <QuestionAnswer
        conversationId={conversationId}
        question={question}
        answers={answers}
        testId={`${testId}-answer`}
      />
    </li>
  );
}

/**
 * #192: the open questions the server's rule found in the focus issue (`origin: server`), in
 * the focus read's card of the conversation. They were answerable only in the Jira panel
 * (K-150); here the same control answers them where the issue is read. Closed by default: the
 * card is about the issue, the questions are one click away and say how many wait.
 */
export function JiraRuleQuestions({ conversationId }: { conversationId: string }) {
  const { data: context } = useConversationJira(conversationId);
  if (!context || context.focus === null) return null;
  const questions = context.questions.filter((question) => question.origin === 'server');
  if (questions.length === 0) return null;
  // K-428: a possible conflict is measured and reported; only the other questions wait.
  const waiting = questions.filter((question) => question.kind !== 'conflict');
  // K-180: only an answer that is not superseded answers a question.
  const { open } = answerCounts(waiting, context.answers);
  const { superseded } = answerCounts(questions, context.answers);
  return (
    <details
      className="min-w-0"
      data-testid="jira-rule-questions"
      data-open={open}
      data-superseded={superseded}
    >
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 py-1 text-xs text-fg-secondary hover:text-fg">
        <span>
          {t(
            waiting.length === 0
              ? 'jira.chat.ruleQuestions.conflicts'
              : 'jira.chat.ruleQuestions.title',
            { count: questions.length },
          )}
        </span>
        {open > 0 ? (
          <Badge tone="warning">{t('jira.chat.ruleQuestions.open', { count: open })}</Badge>
        ) : null}
      </summary>
      <div className="mt-1.5 flex min-w-0 flex-col gap-2">
        <p className="text-xs text-pretty text-fg-secondary">{t('jira.chat.ruleQuestions.body')}</p>
        <ul className="flex min-w-0 flex-col gap-2">
          {questions.map((question) => (
            <QuestionRow
              key={question.id}
              conversationId={conversationId}
              question={question}
              answers={context.answers}
              testId="jira-rule"
            />
          ))}
        </ul>
      </div>
    </details>
  );
}

/**
 * E-02 (K-150): the open questions the agent stored with `jira.criteria.propose` for the
 * conversation's focus issue. Storing a question is not asking it, so the conversation says so
 * where it happened and lets the user answer each one; the answer goes to the agent as the
 * user's message. Nothing here is answered until the server has kept the answer.
 */
export function JiraQuestionsNotice({ conversationId }: { conversationId: string }) {
  const { data: context } = useConversationJira(conversationId);
  const [limit, setLimit] = useState(false);
  if (!context || context.focus === null) return null;
  const questions = context.questions.filter((question) => question.origin === 'agent');
  if (questions.length === 0) return null;
  // K-180: an answer whose message was edited away no longer answers the question; such a
  // question waits again, and the card says that some of the waiting ones had an answer.
  const { open, superseded: stale } = answerCounts(questions, context.answers);
  const key = context.focus.issueKey;
  const read = context.read;

  return (
    <section
      className={partCardClass}
      aria-label={t('jira.questions.chat.title', { key })}
      data-testid="jira-chat-questions"
      data-open={open}
      data-superseded={stale}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <MessageCircleQuestion className="size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
        <span className="min-w-0 flex-1 basis-48 font-medium text-fg">
          {t('jira.questions.chat.title', { key })}
        </span>
        {open > 0 ? (
          <Badge tone="warning">{t('jira.questions.chat.open', { count: open })}</Badge>
        ) : null}
        {read !== null ? (
          <Button
            size="sm"
            className="shrink-0 pointer-coarse:h-10"
            icon={<PanelRightOpen className="size-3.5" aria-hidden="true" />}
            onClick={() => setLimit(openJiraPanel(read) === null)}
          >
            {t('jira.questions.chat.openPanel')}
          </Button>
        ) : null}
      </div>
      <p className="text-sm text-pretty text-fg-secondary">
        {open > 0 ? t('jira.questions.chat.body') : t('jira.questions.chat.allAnswered')}
      </p>
      {stale > 0 ? (
        <p className="text-xs text-pretty text-warning" data-testid="jira-chat-questions-stale">
          {t('jira.chat.answerSuperseded.someSuperseded', { count: stale })}
        </p>
      ) : null}
      <ul className="flex min-w-0 flex-col gap-2">
        {questions.map((question) => (
          <QuestionRow
            key={question.id}
            conversationId={conversationId}
            question={question}
            answers={context.answers}
            testId="jira-chat"
          />
        ))}
      </ul>
      {limit ? (
        <p className="text-xs text-warning" role="alert">
          {t('chat.parts.panelLimit')}
        </p>
      ) : null}
    </section>
  );
}
