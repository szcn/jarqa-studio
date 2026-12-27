import type { ComponentType } from 'react';
import type { AgentQuestion } from '@studio/contracts';
import { EnvironmentApprovalCard } from './EnvironmentApprovalCard';
import { SaveApprovalCard } from './SaveApprovalCard';
import { SecretQuestionCard } from './SecretQuestionCard';
import { questionCardKind, type QuestionCardProps } from './shared';

export { EnvironmentApprovalCard } from './EnvironmentApprovalCard';
export { SaveApprovalCard } from './SaveApprovalCard';
export { SecretQuestionCard } from './SecretQuestionCard';
export { questionCardKind, type QuestionCardProps } from './shared';

/**
 * The card of a question that has its own form: a secret input, an environment approval or a
 * save approval (K-146). Null for a question of text and choices only.
 */
export function questionCardFor(question: AgentQuestion): ComponentType<QuestionCardProps> | null {
  const kind = questionCardKind(question);
  if (kind === 'environment') return EnvironmentApprovalCard;
  if (kind === 'save_approval') return SaveApprovalCard;
  return kind === 'structured' ? SecretQuestionCard : null;
}
