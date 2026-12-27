/**
 * E-04 (K-146): `skill.save` / `agent.save` save only what the user approved, and the approval
 * is read from what the server stored, never from the model's words:
 *
 * - **Approval question** (`user.ask` with `approvesSave`): the server sets the options
 *   (`Kaydet` / `Kaydetme`) and ties the question to the draft and its iteration. When it is
 *   answered the server stores `approval.decision` from the option chosen (K-179); `approve`
 *   approves exactly that iteration; a later rewrite of the draft needs a new approval.
 * - **The user's own request this turn**: the message the answer replies to is the user's, and
 *   its text (for a question answer: only the answer values, not the agent's question) asks to
 *   save ("kaydet", "kaydedebilirsin", "save") without a refusal ("kaydetme", "hayır").
 *
 * An agent draft that adds tools to the saved definition (a new agent: every tool) is only
 * saved on an approval given AFTER its last write: the user saw the tool list.
 */
import type { AgentQuestion, WorkspaceDraft } from '@studio/contracts';
import type { TurnRequest } from './ports.ts';

export const APPROVE_OPTION = 'Kaydet';
export const DECLINE_OPTION = 'Kaydetme';

const SAVE_WORD = /(?<![\p{L}\p{N}])(?:kaydet|kayded|save(?!\p{L}))/iu;
/**
 * Refusals, "not yet", and words about a save rather than asking for one ("kaydedildi mi?"):
 * a text with any of these never approves. Failing closed only costs one approval question.
 */
const REFUSAL =
  /(?<![\p{L}\p{N}])(?:kaydetme\p{L}*|kaydetmi\p{L}*|kaydedil\p{L}*|kaydetti\p{L}*|kaydediyor\p{L}*|hayır|hayir|vazgeç\p{L}*|vazgec\p{L}*|iptal|istemiyorum|henüz|henuz|bekle|don'?t|do not|not yet|never|asla)(?![\p{L}\p{N}])/iu;

/** Does this text, written by the user, ask to save? */
export function asksToSave(text: string): boolean {
  return SAVE_WORD.test(text) && !REFUSAL.test(text);
}

/**
 * What the user wrote in a message. A question card's answer carries the agent's question text
 * (`question\n→ value` per item); that text is the agent's, so it is taken out.
 */
export function userWords(text: string, answersQuestion: AgentQuestion | undefined): string {
  if (!answersQuestion || answersQuestion.questions.length <= 1) return text;
  let out = text;
  for (const item of answersQuestion.questions) out = out.split(item.text).join('\n');
  return out;
}

export type SaveApproval =
  | { approved: true; via: 'question' | 'request' }
  | { approved: false; reason: 'none' | 'declined' | 'stale' | 'before_draft' };

export type ApprovalDecision = 'approve' | 'reject';

/**
 * K-179: which of the two server-set options an approval answer is. The answer must BE one of
 * them (case and surrounding space aside); anything else is null and the caller refuses it.
 * Nothing is read out of free text.
 */
export function approvalChoice(value: string): ApprovalDecision | null {
  const chosen = value.trim().toLocaleLowerCase('tr');
  if (chosen === APPROVE_OPTION.toLocaleLowerCase('tr')) return 'approve';
  if (chosen === DECLINE_OPTION.toLocaleLowerCase('tr')) return 'reject';
  return null;
}

/**
 * The decision of one answered approval question about this draft, if it has one: the
 * `decision` the server stored when the question was answered (K-179). An answer whose message
 * was since replaced (edit, K-144) no longer decides, whether seen through the message
 * (`isCurrent`) or the stored `decisionSupersededAt`; neither does an answer stored before K-179
 * (no `decision`).
 */
function questionDecision(
  question: AgentQuestion,
  draft: WorkspaceDraft,
  isCurrent: (messageId: string) => boolean,
): SaveApproval | null {
  if (question.status !== 'answered' || question.answerMessageId === null) return null;
  for (const item of question.questions) {
    if (item.approval?.draftId !== draft.id) continue;
    if (
      !isCurrent(question.answerMessageId) ||
      item.approval.decision === undefined ||
      // FAZ 7.3: the server marked the decision superseded (its answer message was replaced).
      (item.approval.decisionSupersededAt ?? null) !== null
    )
      return null;
    if (item.approval.decision === 'reject') return { approved: false, reason: 'declined' };
    if (item.approval.iteration !== draft.iteration) return { approved: false, reason: 'stale' };
    return { approved: true, via: 'question' };
  }
  return null;
}

export function saveApproval(input: {
  draft: WorkspaceDraft;
  /** The conversation's questions, oldest first. */
  questions: readonly AgentQuestion[];
  /** Is this stored user message (a question's answer) still current (not superseded)? */
  isCurrent(messageId: string): boolean;
  /** What this turn answers; null when unknown. */
  request: TurnRequest | null;
  /** The approval must come after the draft's last write (an agent draft that adds tools). */
  afterDraft: boolean;
}): SaveApproval {
  const { draft, request } = input;
  // The newest user action first: the message this turn answers.
  if (request !== null && request.role === 'user') {
    const answered = input.questions.find(
      (question) => question.answerMessageId === request.messageId,
    );
    const decided = answered ? questionDecision(answered, draft, input.isCurrent) : null;
    if (decided) return decided;
    // K-179: the answer to an approval question (of any draft) is its option, not a request;
    // "Kaydet" chosen for one draft never approves another by its wording.
    const approvalAnswer = answered?.questions.some((item) => item.approval !== undefined);
    if (!approvalAnswer) {
      const words = userWords(request.text, answered);
      if (asksToSave(words)) {
        if (!input.afterDraft || request.createdAt > draft.updatedAt)
          return { approved: true, via: 'request' };
        return { approved: false, reason: 'before_draft' };
      }
      if (SAVE_WORD.test(words)) return { approved: false, reason: 'declined' };
    }
  }
  // Otherwise the latest approval question about this draft decides.
  for (const question of [...input.questions].reverse()) {
    const decided = questionDecision(question, draft, input.isCurrent);
    if (decided) return decided;
  }
  return { approved: false, reason: 'none' };
}
