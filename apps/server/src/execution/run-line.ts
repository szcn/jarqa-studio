/**
 * K-466: what a conversation's test waits for: a run slot or memory (K-415, K-419: the execution
 * engine) or a device its owner's other test has (the device bridge; also a test that has begun
 * and goes on with the other platform). One answer for every reader (`of`), and a `run.queue`
 * event when somebody's place changes.
 */
import type { ExecutionEvent, RunQueueState } from '@studio/contracts';
import { runQueueText } from '@studio/contracts';

/** Something a test may wait for. */
export interface LineSource {
  /** Where this conversation's test stands; null: it does not wait here. */
  queueOf(conversationId: string): RunQueueState | null;
  /** The conversations whose test waits here. */
  waitingConversations(): string[];
  /** Called whenever the line may have changed; returns the remover. */
  onLine(listener: () => void): () => void;
}

/**
 * What somebody else than the conversation's owner gets (an administrator, whoever opens a signed
 * link): the place and the sentence, without the computer and the other conversation.
 */
export const forOthers = (queue: RunQueueState | null): RunQueueState | null => {
  if (queue?.device === undefined) return queue;
  const { device: _own, ...rest } = queue;
  return rest;
};

/** An event as it goes to a reader: `own` says whether the conversation is that reader's. */
export const queueEventFor = (
  event: ExecutionEvent,
  own: (conversationId: string) => boolean,
): ExecutionEvent =>
  event.type !== 'run.queue' ||
  event.payload.queue?.device === undefined ||
  own(event.payload.conversationId)
    ? event
    : { ...event, payload: { ...event.payload, queue: forOthers(event.payload.queue) } };

export class RunLine {
  readonly #sources: LineSource[] = [];
  readonly #publish: (conversationId: string, queue: RunQueueState | null) => void;
  /** What each waiting conversation was told last. */
  readonly #told = new Map<string, string>();
  #due = false;

  constructor(publish: (conversationId: string, queue: RunQueueState | null) => void) {
    this.#publish = publish;
  }

  add(source: LineSource): void {
    this.#sources.push(source);
    source.onLine(() => this.#changed());
  }

  of(conversationId: string): RunQueueState | null {
    for (const source of this.#sources) {
      const queue = source.queueOf(conversationId);
      if (queue !== null) return { ...queue, message: queue.message ?? runQueueText(queue) };
    }
    return null;
  }

  /** The same for one reader: `own`, is it that reader's conversation? */
  shown(conversationId: string, own: boolean): RunQueueState | null {
    const queue = this.of(conversationId);
    return own ? queue : forOthers(queue);
  }

  /** A run that leaves and the one that takes its place are one change, told once. */
  #changed(): void {
    if (this.#due) return;
    this.#due = true;
    queueMicrotask(() => {
      this.#due = false;
      this.#tell();
    });
  }

  #tell(): void {
    const waiting = new Set(this.#sources.flatMap((source) => source.waitingConversations()));
    for (const conversationId of new Set([...this.#told.keys(), ...waiting])) {
      const queue = this.of(conversationId);
      const text = queue === null ? undefined : JSON.stringify(queue);
      if (text === this.#told.get(conversationId)) continue;
      if (text === undefined) this.#told.delete(conversationId);
      else this.#told.set(conversationId, text);
      this.#publish(conversationId, queue);
    }
  }
}
