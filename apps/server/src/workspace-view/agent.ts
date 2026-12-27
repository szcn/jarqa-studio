/**
 * FAZ 8 §10 (K-249, K-256): the Workspace Agent. Deterministic code, no model call.
 *
 * It listens to the event path, keeps a small fold of each active conversation (`rules.ts`) and,
 * when the derived view changes, announces it with `workspace.view.suggested`. The announcement
 * is ephemeral: not in the log, never replayed (a replayed suggestion is stale anyway). The
 * suggestion itself is held in memory and read over REST
 * (`GET /api/conversations/:id/workspace-view`).
 *
 * Lifetime: `expiresAt = createdAt + WORKSPACE_VIEW_SUGGESTION_TTL_MS` (2 s). `basedOnSequence` is
 * the bus's last sequence when the view was derived: every event up to it is reflected. A held
 * suggestion is never served once expired or once a later fold event touched the conversation;
 * a fresh one is derived instead.
 */
import { randomUUID } from 'node:crypto';
import { WORKSPACE_VIEW_SUGGESTION_TTL_MS } from '@studio/contracts';
import type { ExecutionEvent, WorkspaceViewSuggestion } from '@studio/contracts';
import type { EventBus, EventDelivery } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import type { ConversationEvents, GraphReader, RunSource } from './ports.ts';
import {
  deriveView,
  emptyFacts,
  FOLD_EVENT_TYPES,
  FOLD_LOG_LIMIT,
  foldEvent,
  viewSignature,
} from './rules.ts';
import type { DerivedView, ViewFacts } from './rules.ts';

const FOLDED: ReadonlySet<string> = new Set(FOLD_EVENT_TYPES);
/** Conversations whose facts stay in memory; older ones are read from the log again. */
const DEFAULT_MAX_CONVERSATIONS = 100;
const MAX_STEP_KINDS = 64;

export interface WorkspaceAgentOptions {
  bus: EventBus;
  events: ConversationEvents;
  runs: RunSource;
  graphs: () => GraphReader;
  logger: Logger;
  now?: () => number;
  maxConversations?: number;
}

interface Held {
  suggestion: WorkspaceViewSuggestion;
  signature: string;
}

export class WorkspaceAgent {
  readonly #o: WorkspaceAgentOptions;
  readonly #now: () => number;
  readonly #max: number;
  readonly #facts = new Map<string, ViewFacts>();
  readonly #held = new Map<string, Held>();
  /** Signature of the last announced suggestion, per conversation. */
  readonly #announced = new Map<string, string>();
  /** Newest browser / http step kind seen per test run (a change re-derives the view). */
  readonly #stepKinds = new Map<string, string>();
  readonly #dirty = new Set<string>();
  #scheduled = false;
  #closed = false;
  readonly #unsubscribe: () => void;

  constructor(options: WorkspaceAgentOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#max = options.maxConversations ?? DEFAULT_MAX_CONVERSATIONS;
    this.#unsubscribe = options.bus.subscribe((event, delivery) => this.#onEvent(event, delivery));
  }

  /** The current suggestion for a conversation (the held one while still valid). */
  suggestion(conversationId: string): WorkspaceViewSuggestion {
    const facts = this.#factsFor(conversationId);
    const derived = this.#derive(facts);
    const signature = viewSignature(derived);
    const held = this.#held.get(conversationId);
    if (
      held &&
      held.signature === signature &&
      held.suggestion.basedOnSequence >= facts.folded &&
      this.#now() < Date.parse(held.suggestion.expiresAt)
    )
      return held.suggestion;
    return this.#hold(conversationId, derived, signature).suggestion;
  }

  /** Stops listening; a pending derivation is dropped. */
  dispose(): void {
    this.#closed = true;
    this.#unsubscribe();
    this.#dirty.clear();
  }

  #onEvent(event: ExecutionEvent, delivery: EventDelivery): void {
    if (this.#closed || delivery.ephemeral) return;
    const conversationId = event.sessionId;
    if (conversationId === null) return;
    if (event.type === 'run.step.updated') {
      const kind = event.payload.kind;
      if (kind !== 'browser' && kind !== 'http') return;
      if (this.#stepKinds.get(event.payload.runId) === kind) return;
      this.#stepKinds.delete(event.payload.runId);
      this.#stepKinds.set(event.payload.runId, kind);
      if (this.#stepKinds.size > MAX_STEP_KINDS)
        this.#stepKinds.delete(this.#stepKinds.keys().next().value!);
    } else if (event.type === 'run.assertion.recorded') {
      if (event.payload.status !== 'failed') return;
    } else if (FOLDED.has(event.type)) {
      // Not in memory: the log already holds this event and is read on the next derivation.
      const facts = this.#facts.get(conversationId);
      if (facts) foldEvent(facts, event);
    } else return;
    this.#dirty.add(conversationId);
    this.#schedule();
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    // After the publisher's synchronous work: a burst of events costs one derivation.
    setImmediate(() => {
      this.#scheduled = false;
      this.#flush();
    });
  }

  #flush(): void {
    if (this.#closed) return;
    const dirty = [...this.#dirty];
    this.#dirty.clear();
    for (const conversationId of dirty) {
      try {
        const derived = this.#derive(this.#factsFor(conversationId));
        const signature = viewSignature(derived);
        if (this.#announced.get(conversationId) === signature) continue;
        const { suggestion } = this.#hold(conversationId, derived, signature);
        this.#announced.set(conversationId, signature);
        this.#o.bus.publishEphemeral({
          type: 'workspace.view.suggested',
          sessionId: conversationId,
          payload: {
            conversationId,
            suggestionId: suggestion.id,
            view: suggestion.view,
            source: suggestion.source,
            reason: suggestion.reason,
            basedOnSequence: suggestion.basedOnSequence,
          },
        });
      } catch (err) {
        this.#o.logger.warn({ err, conversationId }, 'workspace view could not be derived');
      }
    }
  }

  #derive(facts: ViewFacts): DerivedView {
    return deriveView({
      facts,
      graph: this.#o.graphs().latestForConversation(facts.conversationId),
      signals: (testRunId) => this.#o.runs.signals(testRunId),
    });
  }

  #hold(conversationId: string, derived: DerivedView, signature: string): Held {
    const now = this.#now();
    const suggestion: WorkspaceViewSuggestion = {
      id: randomUUID(),
      conversationId,
      view: derived.view,
      panels: derived.panels,
      activePanelId: derived.panels[0]?.id ?? null,
      source: derived.source,
      reason: derived.reason,
      basedOnSequence: this.#o.bus.lastSequence,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + WORKSPACE_VIEW_SUGGESTION_TTL_MS).toISOString(),
    };
    const held = { suggestion, signature };
    this.#held.set(conversationId, held);
    return held;
  }

  #factsFor(conversationId: string): ViewFacts {
    let facts = this.#facts.get(conversationId);
    if (facts) {
      // Most recently used last.
      this.#facts.delete(conversationId);
    } else {
      facts = emptyFacts(conversationId);
      for (const event of this.#o.events.latest(conversationId, FOLD_EVENT_TYPES, FOLD_LOG_LIMIT))
        foldEvent(facts, event);
    }
    this.#facts.set(conversationId, facts);
    while (this.#facts.size > this.#max) {
      const oldest = this.#facts.keys().next().value!;
      this.#facts.delete(oldest);
      this.#held.delete(oldest);
      this.#announced.delete(oldest);
    }
    return facts;
  }
}
