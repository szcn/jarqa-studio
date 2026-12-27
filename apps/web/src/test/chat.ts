import type { Conversation, Message } from '@studio/contracts';
import { vi } from 'vitest';
import { useChat, type ChatActions, type ChatState } from '../chat/store';

/** Test fixtures only: conversations and messages as the server would return them. */

const T0 = Date.parse('2026-12-19T08:00:00.000Z');
export const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

export function conversation(id: string, over: Partial<Conversation> = {}): Conversation {
  return {
    id,
    title: `Sohbet ${id}`,
    titleSource: 'auto',
    providerKind: 'claude-local',
    model: null,
    agentId: null,
    activeMessageId: null,
    messageCount: 0,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    ...over,
  };
}

export function message(id: string, over: Partial<Message> = {}): Message {
  return {
    id,
    conversationId: 'c1',
    role: 'assistant',
    status: 'completed',
    parts: [{ type: 'text', text: '' }],
    replyTo: null,
    model: null,
    error: null,
    stopReason: null,
    usage: null,
    supersededAt: null,
    sessionMode: null,
    agentId: null,
    agentRunId: null,
    createdAt: at(0),
    completedAt: null,
    ...over,
  };
}

export const userMessage = (id: string, text: string, over: Partial<Message> = {}) =>
  message(id, { role: 'user', parts: [{ type: 'text', text }], ...over });
export const assistantMessage = (id: string, text: string, over: Partial<Message> = {}) =>
  message(id, { parts: [{ type: 'text', text }], ...over });

const initial = useChat.getInitialState();

/** Puts the app's chat store back to its first state, real actions included. */
export function resetChat(): void {
  useChat.setState(initial, true);
}

/**
 * Opens conversation `c1` in the app's chat store with these messages, as if it had been read
 * from the server. Nothing is fetched.
 */
export function seedConversation(
  messages: Message[],
  over: Partial<Conversation> = {},
  state: Partial<ChatState> = {},
): void {
  const open = conversation('c1', over);
  useChat.setState({
    conversations: { ...useChat.getState().conversations, c1: open },
    activeId: 'c1',
    detail: { status: 'ready', hasMore: false, loadingOlder: false, error: null },
    messageIds: messages.map((entry) => entry.id),
    messages: Object.fromEntries(messages.map((entry) => [entry.id, entry])),
    ...state,
  });
}

/** Replaces store actions with spies, so a component test never reaches the network. */
export function mockChatActions<K extends keyof ChatActions>(actions: {
  [P in K]: ChatActions[P];
}): { [P in K]: ReturnType<typeof vi.fn<ChatActions[P]>> } {
  const spies = Object.fromEntries(
    Object.entries(actions).map(([name, implementation]) => [
      name,
      vi.fn(implementation as (...args: never[]) => unknown),
    ]),
  );
  useChat.setState(spies as Partial<ChatState>);
  return spies as { [P in K]: ReturnType<typeof vi.fn<ChatActions[P]>> };
}

export const OK = { ok: true } as const;
