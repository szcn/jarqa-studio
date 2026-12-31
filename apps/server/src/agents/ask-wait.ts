/**
 * K-352: a question whose asker waits for the answer INSIDE its tool call.
 *
 * Skill mode gives a run a browser of its own (a child process of the model turn). A question
 * that ends the turn or the run ends that browser too: the page, the login and a one-time code's
 * form are gone when the answer arrives. So in skill mode `user.ask` and `task.needs_input` keep
 * their tool call open for a while; an answer in that time comes back as the tool's result and the
 * run goes on where it was. No answer in time = the behaviour before (the question stays open).
 */

export type AskOutcome =
  /** `declined`: the names of the secrets the user does not have. */
  | { kind: 'answered'; lines: readonly string[]; declined?: readonly string[] }
  /** Closed without an answer. */
  | { kind: 'dismissed' }
  /** Nobody answered in time; the question is still open. */
  | { kind: 'timeout' }
  /** The run was stopped. */
  | { kind: 'aborted' };

/** An answer being applied: the wait cannot time out meanwhile. */
export interface AskClaim {
  deliver(outcome: AskOutcome): void;
  /** The answer was refused: the wait goes on (or ends, when its time passed meanwhile). */
  release(): void;
}

interface Waiter {
  deadline: number;
  timer: NodeJS.Timeout | null;
  claimed: boolean;
  settle(outcome: AskOutcome): void;
}

export class AskWaiters {
  readonly #open = new Map<string, Waiter>();

  /** True while the question's asker waits in its tool call. */
  has(questionId: string): boolean {
    return this.#open.has(questionId);
  }

  /** When the wait ends by itself (epoch ms); null when nobody waits. */
  deadline(questionId: string): number | null {
    return this.#open.get(questionId)?.deadline ?? null;
  }

  /** Resolves once: with the answer, a dismissal, the timeout or the run's stop. Never rejects. */
  wait(questionId: string, ms: number, signal: AbortSignal): Promise<AskOutcome> {
    return new Promise((resolve) => {
      const onAbort = (): void => waiter.settle({ kind: 'aborted' });
      const waiter: Waiter = {
        deadline: Date.now() + ms,
        timer: null,
        claimed: false,
        settle: (outcome) => {
          if (this.#open.get(questionId) !== waiter) return;
          this.#open.delete(questionId);
          if (waiter.timer !== null) clearTimeout(waiter.timer);
          signal.removeEventListener('abort', onAbort);
          resolve(outcome);
        },
      };
      this.#open.set(questionId, waiter);
      this.#arm(waiter);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #arm(waiter: Waiter): void {
    waiter.timer = setTimeout(
      () => waiter.settle({ kind: 'timeout' }),
      Math.max(0, waiter.deadline - Date.now()),
    );
    waiter.timer.unref();
  }

  /** Takes the wait for an answer that is being applied; null when nobody waits (or one does). */
  claim(questionId: string): AskClaim | null {
    const waiter = this.#open.get(questionId);
    if (!waiter || waiter.claimed) return null;
    waiter.claimed = true;
    if (waiter.timer !== null) clearTimeout(waiter.timer);
    waiter.timer = null;
    return {
      deliver: (outcome) => waiter.settle(outcome),
      release: () => {
        if (this.#open.get(questionId) !== waiter) return;
        waiter.claimed = false;
        this.#arm(waiter);
      },
    };
  }

  /** Ends the wait from outside (a dismissal); false when nobody waited. */
  settle(questionId: string, outcome: AskOutcome): boolean {
    const waiter = this.#open.get(questionId);
    if (!waiter) return false;
    waiter.settle(outcome);
    return true;
  }
}

/** The text a waiting tool call returns with the user's answer. */
export function answeredText(lines: readonly string[]): string {
  return [
    'Kullanıcı yanıtladı (çalıştırma kesilmedi; tarayıcı, sayfa ve oturum yerinde):',
    ...lines,
    '',
    'Kaldığın yerden sür; aynı soruyu yeniden sorma.',
  ].join('\n');
}
