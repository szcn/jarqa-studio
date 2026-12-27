/**
 * #406 (K-281), #409 (K-294): a plain-text question that asks for a credential. Its answer would
 * be written in plain text where secrets never go: a restarted sub-task's input (the model,
 * `agent_runs.input`) or a conversation message. Neither a sub-task (`task.needs_input`) nor the
 * top-level agent (`user.ask` `kind: 'text'`) asks one; the top-level agent asks with
 * `kind: 'secret'` (the live run's vault). Heuristic: Turkish suffixes are allowed (`parolası`,
 * `şifreyi`); a secret asked in other words passes, an innocent "token alanı" question is refused.
 */
export const SECRET_ASK =
  /(?<![\p{L}\p{N}_])(?:parola|şifre|sifre|password|passwd|passcode|secret|gizli anahtar|api[-_ ]?(?:key|anahtar)|access[-_ ]?token|erişim belirteci|belirteç|token|otp|cvv)/iu;

/** True when the question's text or one of its options asks for a credential. */
export function asksForSecret(text: string, options: readonly string[] = []): boolean {
  return [text, ...options].some((item) => SECRET_ASK.test(item));
}
