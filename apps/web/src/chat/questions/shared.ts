import type { AgentQuestion } from '@studio/contracts';
import { ApiClientError } from '../../api/client';
import { definitionKeys } from '../../api/definitionQueries';
import { queryClient } from '../../api/queries';
import { t } from '../../i18n';

export type QuestionItem = AgentQuestion['questions'][number];

/** What every question card is given; the card reads and answers the question on its own. */
export interface QuestionCardProps {
  question: AgentQuestion;
}

/**
 * Which card answers a question:
 * - `environment`: the question is one environment approval; three buttons decide it.
 * - `save_approval`: the question is one save approval of a skill or agent draft (K-146, #175).
 * - `structured`: it has a secret input (or an approval next to other items); one form.
 * - `null`: text and choices only. The chat answers those with a message, as before FAZ 4.
 */
export function questionCardKind(
  question: AgentQuestion,
): 'environment' | 'save_approval' | 'structured' | null {
  const [first] = question.questions;
  if (question.questions.length === 1 && first?.kind === 'text' && first.approval)
    return 'save_approval';
  if (question.questions.length === 1 && first?.kind === 'environment' && first.environment)
    return 'environment';
  return question.questions.some((item) => item.kind !== 'text') ? 'structured' : null;
}

/** Folds the server's answer into the cache; `question.answered` says the same a moment later. */
export function applyQuestion(question: AgentQuestion): void {
  queryClient.setQueryData(definitionKeys.question(question.id), question);
  void queryClient.invalidateQueries({
    queryKey: definitionKeys.conversationWorkspace(question.conversationId),
  });
}

/** The question changed under us (409, 404): read what the server says. */
export function rereadQuestion(question: AgentQuestion): void {
  void queryClient.invalidateQueries({ queryKey: definitionKeys.question(question.id) });
  void queryClient.invalidateQueries({
    queryKey: definitionKeys.conversationWorkspace(question.conversationId),
  });
}

/**
 * Why an answer (or a dismissal) failed, as text for the card. The server's own reason is
 * added only when it is safe: a text that contains one of `secrets` is dropped whole, so a
 * value the user typed can never come back inside an error message.
 */
export function questionFailureText(
  cause: unknown,
  texts: { failed: string; unreachable: string },
  secrets: readonly string[] = [],
): string {
  const fallback = texts.failed;
  if (!(cause instanceof ApiClientError)) return fallback;
  if (cause.isUnreachable) return texts.unreachable;
  if (cause.status === 404 || cause.code === 'not_found') return t('questions.missing');
  const detail =
    cause.kind === 'api' &&
    !secrets.some((secret) => secret !== '' && cause.message.includes(secret))
      ? cause.message
      : '';
  if (cause.code === 'environment_forbidden')
    return detail
      ? t('questions.environment.forbidden', { reason: detail })
      : t('questions.environment.forbiddenPlain');
  return [fallback, detail].filter(Boolean).join(' ');
}
