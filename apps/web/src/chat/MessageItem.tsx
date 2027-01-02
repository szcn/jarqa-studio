import { MESSAGE_TEXT_MAX, messageText, type Message, type MessagePart } from '@studio/contracts';
import {
  Bot,
  Check,
  ChevronRight,
  CircleSlash,
  Copy,
  Info,
  Network,
  Pencil,
  RotateCcw,
  ShieldOff,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useConnection } from '../connection/monitor';
import { Button, IconButton, Textarea } from '../ds';
import { t, type MessageKey } from '../i18n';
import { brandCase } from '../lib/brandCase';
import { cx } from '../lib/cx';
import { useAgentNames } from './agentNames';
import { chatErrorText as errorText } from './errorText';
import { revealPanel, useWorkspace } from '../workspace/store';
import { ToolFailureReason } from './jira/toolErrors';
import { MessageUsageSummary } from './MessageUsage';
import { AgentRunPart } from './parts/AgentRunPart';
import { AccountAcquireOutcome } from './parts/AccountAcquireOutcome';
import { AppAcquireOutcome } from './parts/AppAcquireOutcome';
import { TestRunPart } from './parts/TestRunPart';
import { DraftRefPart } from './parts/DraftRefPart';
import { QuestionPart } from './parts/QuestionPart';
import { QueuedTest } from './QueuedTest';
import {
  selectContextRebuilt,
  selectMessageRetry,
  selectRunQueue,
  selectSendBlock,
  useChat,
} from './store';
import { usageLimitText } from './usageLimit';
import { useThrottledMessage } from './useThrottledMessage';

// The Markdown renderer (parser, GFM, highlighter) is its own chunk. Until it has loaded, and
// if it never does, the text is shown as it is.
const Markdown = lazy(() => import('./Markdown').then((module) => ({ default: module.Markdown })));

function PlainText({ text }: { text: string }) {
  return <p className="text-base break-words whitespace-pre-wrap text-fg-body">{text}</p>;
}

/** A small centred line between messages: something the system did, not something said. */
export function SystemNote({
  children,
  testId,
  info = false,
}: {
  children: ReactNode;
  testId?: string;
  /** Marks the note as information about what happened (never a warning). */
  info?: boolean;
}) {
  return (
    <p
      data-testid={testId}
      className="mx-auto flex max-w-full items-center gap-2 text-center text-xs text-fg-muted before:h-px before:w-6 before:bg-line after:h-px after:w-6 after:bg-line"
    >
      {info ? <Info className="size-3.5 shrink-0 text-running" aria-hidden="true" /> : null}
      {children}
    </p>
  );
}

const TOOL_STATUS: Record<Extract<MessagePart, { type: 'tool_activity' }>['status'], MessageKey> = {
  running: 'chat.tool.running',
  succeeded: 'chat.tool.succeeded',
  failed: 'chat.tool.failed',
  denied: 'chat.tool.denied',
};

/** The pill's dot: the state in colour, beside the word that says it. */
const TOOL_DOT: Record<Extract<MessagePart, { type: 'tool_activity' }>['status'], string> = {
  running: 'bg-running',
  succeeded: 'bg-success',
  failed: 'bg-failure',
  denied: 'bg-warning',
};

/**
 * One tool call: a single line (name, state) that opens to show what the tool was asked. A
 * denied call (the agent has no permission for the tool) is marked as such and says, without
 * being opened, that nothing ran.
 */
/**
 * FAZ 8: the task graph a `graph.submit` call wrote, in the workspace (`multi_agent` on the
 * conversation's newest graph; the panel says so when there is none, e.g. a refused graph).
 */
function openGraphPanel(conversationId: string): void {
  const state = useWorkspace.getState();
  // A tab of the conversation's newest graph (`{graphId}`, e.g. the parallel view's) is the same.
  const existing = state.findPanel('multi_agent', { conversationId });
  if (existing) {
    state.focusPanel(existing.id, { by: 'user' });
    revealPanel(useWorkspace);
    return;
  }
  const id = state.openPanel({ kind: 'multi_agent', target: { conversationId } }, { by: 'user' });
  if (id !== null) revealPanel(useWorkspace);
}

function ToolActivity({
  part,
  runId,
  conversationId,
}: {
  part: Extract<MessagePart, { type: 'tool_activity' }>;
  /** The reply's agent run: its record of this call says why it failed, when the tool said. */
  runId: string | null;
  conversationId: string;
}) {
  const denied = part.status === 'denied';
  const graph = part.tool === 'graph.submit' && !denied;
  const finished = part.status === 'succeeded' || part.status === 'failed';
  // K-333: an account acquisition shows its code, user name and vault entry under the call.
  const account = part.tool === 'account.acquire' && finished;
  // A mobile test build: what was installed, or why not, and the candidates of a question.
  const appBuild = part.tool === 'app.acquire' && finished;
  const failed = part.status === 'failed';
  // K-451 (design 11): a call is a dotted pill, name and state; nothing the data does not carry
  // (no duration). It still opens to what the tool was asked. A failed call keeps the full line:
  // its reason is a sentence.
  const details = (
    <details
      className={cx(
        'group/tool min-w-0 text-xs open:basis-full',
        failed
          ? 'basis-full rounded-md border border-line-subtle bg-panel'
          : 'max-w-full open:rounded-md open:border open:border-line-subtle open:bg-panel',
      )}
      data-testid="tool-activity"
      data-status={part.status}
    >
      <summary
        className={cx(
          'flex min-h-7 max-w-full cursor-pointer list-none items-center gap-x-2 text-fg-secondary hover:text-fg pointer-coarse:min-h-10 [&::-webkit-details-marker]:hidden',
          failed
            ? 'flex-wrap rounded-md px-2.5 py-1'
            : 'w-fit rounded-full bg-raised px-2.5 group-open/tool:w-full group-open/tool:rounded-md group-open/tool:bg-transparent',
        )}
      >
        <span
          aria-hidden="true"
          className={cx(
            'size-1.5 shrink-0 rounded-full',
            TOOL_DOT[part.status],
            part.status === 'running' && 'animate-[ds-pulse_1.4s_ease-in-out_infinite]',
          )}
        />
        <span className={cx('min-w-0 truncate font-mono text-fg', failed && 'flex-1')}>
          {part.tool}
        </span>
        <span
          className={cx(
            'flex items-center gap-1.5',
            // A reason can be a sentence: it wraps beside the tool's name, never out of the line.
            failed ? 'ml-auto shrink-[9999] text-failure' : 'shrink-0',
            failed ? '' : denied ? 'text-warning' : 'text-fg-secondary',
          )}
        >
          {denied ? <ShieldOff className="size-3.5" aria-hidden="true" /> : null}
          {t(TOOL_STATUS[part.status])}
        </span>
        <ChevronRight
          className="size-3 shrink-0 text-fg-muted transition-transform motion-fast group-open/tool:rotate-90"
          aria-hidden="true"
        />
        {/* The reason has a line of its own under the name: a long sentence wraps, the name stays. */}
        {part.status === 'failed' ? (
          <ToolFailureReason runId={runId} toolUseId={part.toolUseId} />
        ) : null}
      </summary>
      {part.summary ? (
        <p className="border-t border-line-subtle px-2.5 py-2 break-words whitespace-pre-wrap text-fg-body">
          {part.summary}
        </p>
      ) : null}
      {denied ? (
        <p
          className="border-t border-line-subtle px-2.5 py-2 text-fg-secondary"
          data-testid="tool-denied-note"
        >
          {t('chat.parts.toolDenied')}
        </p>
      ) : null}
    </details>
  );
  if (account)
    return (
      <div className="flex min-w-0 basis-full flex-col items-start gap-1.5">
        {details}
        <AccountAcquireOutcome runId={runId} toolUseId={part.toolUseId} />
      </div>
    );
  if (appBuild)
    return (
      <div className="flex min-w-0 basis-full flex-col items-start gap-1.5">
        {details}
        <AppAcquireOutcome runId={runId} toolUseId={part.toolUseId} />
      </div>
    );
  if (!graph) return details;
  return (
    <div className="flex min-w-0 basis-full flex-col items-start gap-1.5">
      {details}
      <Button size="sm" onClick={() => openGraphPanel(conversationId)} data-testid="open-graph">
        <Network className="size-3.5" aria-hidden="true" />
        {t('graph.open')}
      </Button>
    </div>
  );
}

type ToolPart = Extract<MessagePart, { type: 'tool_activity' }>;

/** The parts in their order, with each run of consecutive tool calls as one group. */
export function groupParts(parts: readonly MessagePart[]): (MessagePart | ToolPart[])[] {
  const out: (MessagePart | ToolPart[])[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (part.type !== 'tool_activity') out.push(part);
    else if (Array.isArray(last)) last.push(part);
    else out.push([part]);
  }
  return out;
}

type CopyState = 'idle' | 'copied' | 'failed';

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let next: CopyState = 'copied';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      next = 'failed';
    }
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 1600);
  }

  return (
    <>
      <IconButton
        size="sm"
        label={t('chat.actions.copy')}
        tooltipSide="bottom"
        onClick={() => void copy()}
        data-testid="message-copy"
        className="pointer-coarse:size-10"
      >
        {state === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </IconButton>
      <span role="status" className="sr-only">
        {state === 'copied'
          ? t('chat.actions.copied')
          : state === 'failed'
            ? t('chat.actions.copyFailed')
            : ''}
      </span>
    </>
  );
}

/**
 * Actions of a message. They take no room in the reading flow: visible while the pointer is
 * over the message or focus is inside it, and always on touch screens.
 */
function Actions({ align, children }: { align: 'start' | 'end'; children: ReactNode }) {
  return (
    <div
      role="group"
      aria-label={t('chat.actions.label')}
      data-testid="message-actions"
      className={cx(
        'flex h-7 items-center gap-0.5 opacity-0 transition-opacity motion-fast',
        'group-focus-within/message:opacity-100 group-hover/message:opacity-100 pointer-coarse:h-10 pointer-coarse:opacity-100',
        align === 'end' ? 'justify-end' : '-ml-1.5',
      )}
    >
      {children}
    </div>
  );
}

function UserMessage({
  message,
  blocked,
  label,
}: {
  message: Message;
  blocked: boolean;
  /** Who wrote it ("Sen"): the bubble's kicker, and what a reader hears before the text. */
  label: string;
}) {
  const text = messageText(message);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!editing) return;
    const element = editor.current;
    element?.focus();
    element?.setSelectionRange(element.value.length, element.value.length);
  }, [editing]);

  function open() {
    setDraft(text);
    setError(null);
    setEditing(true);
  }
  function close() {
    setEditing(false);
    // The edit control is rendered again after this update; give it the focus back.
    requestAnimationFrame(() => editButton.current?.focus());
  }
  async function submit() {
    if (saving) return;
    if (draft.trim() === text.trim()) return close();
    setSaving(true);
    setError(null);
    const result = await useChat.getState().editMessage(message.id, draft);
    setSaving(false);
    // On success this message is replaced by the new one and the component goes away.
    if (!result.ok) setError(errorText(result.error));
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  if (editing) {
    return (
      <div className="flex flex-col gap-2" data-testid="message-editor">
        <span className="sr-only">{label}: </span>
        <Textarea
          ref={editor}
          aria-label={t('chat.actions.editLabel')}
          value={draft}
          maxLength={MESSAGE_TEXT_MAX}
          maxHeight={320}
          hint={t('chat.actions.editHint')}
          error={error ?? undefined}
          disabled={saving}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          data-testid="message-editor-input"
          className="rounded-lg"
        />
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={close} disabled={saving}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            disabled={draft.trim() === ''}
            onClick={() => void submit()}
            data-testid="message-editor-send"
          >
            {t('chat.actions.editSend')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* K-451 (design 11): a bubble on the right with a small kicker that says whose it is. */}
      <div className="ml-auto flex max-w-[86%] flex-col rounded-lg border border-line bg-raised px-3.5 py-2">
        <span className="kicker" data-testid="message-kicker">
          {label}
          <span className="sr-only">: </span>
        </span>
        <span
          className="text-base break-words whitespace-pre-wrap text-fg"
          data-testid="message-text"
        >
          {text}
        </span>
      </div>
      <Actions align="end">
        <CopyButton text={text} />
        <IconButton
          ref={editButton}
          size="sm"
          label={t('chat.actions.edit')}
          disabled={blocked}
          onClick={open}
          data-testid="message-edit"
          className="pointer-coarse:size-10"
        >
          <Pencil aria-hidden="true" />
        </IconButton>
      </Actions>
    </>
  );
}

/** Which agent wrote the reply. Replies of a plain chat (no agent) carry no label. */
function AgentLabel({ agentId }: { agentId: string }) {
  const names = useAgentNames();
  return (
    // K-451 (design 11): the agent's name as a kicker in the AI colour (6.9:1 on the page).
    <p
      className="kicker flex min-w-0 items-center gap-1.5 text-ai!"
      data-testid="message-agent"
      data-agent-id={agentId}
    >
      <Bot className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="truncate">{brandCase(names.name(agentId))}</span>
    </p>
  );
}

const ENDED_KEY = {
  cancelled: 'chat.status.cancelled',
  failed: 'chat.status.failed',
  interrupted: 'chat.status.interrupted',
} as const satisfies Partial<Record<Message['status'], MessageKey>>;

/** How an unfinished reply ended, why, and the way forward. Part of the message itself. */
function EndedStrip({
  message,
  canRetry,
  retrying,
  onRetry,
  error,
}: {
  message: Message;
  canRetry: boolean;
  retrying: boolean;
  onRetry(): void;
  error: string | null;
}) {
  const status = message.status as keyof typeof ENDED_KEY;
  const failed = status === 'failed';
  const Icon = failed ? TriangleAlert : CircleSlash;
  const reason = message.error ? t(`chat.messageError.${message.error.code}` as MessageKey) : null;
  const usageLimit = usageLimitText(message.error);
  return (
    <div
      data-testid="message-ended"
      data-status={status}
      className={cx(
        'flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border px-3 py-2 text-sm',
        failed ? 'border-line bg-failure-soft' : 'border-line-subtle bg-panel',
      )}
    >
      <Icon
        className={cx('size-4 shrink-0', failed ? 'text-failure' : 'text-fg-muted')}
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium text-fg">
          {t(ENDED_KEY[status])}
          {reason ? <span className="font-normal text-fg-body">: {reason}</span> : null}
        </span>
        {usageLimit !== null ? (
          // #653: the usage limit is used up; when it resets, in the browser's time.
          <span className="text-fg-body" data-testid="message-usage-limit">
            {usageLimit}
          </span>
        ) : null}
        {message.error?.message ? (
          <span className="font-mono text-xs break-words text-fg-secondary">
            {message.error.message}
          </span>
        ) : null}
        {error ? <span className="text-xs text-failure">{error}</span> : null}
      </div>
      {canRetry ? (
        <Button
          size="sm"
          icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
          loading={retrying}
          onClick={onRetry}
          data-testid="message-retry"
        >
          {t('common.retry')}
        </Button>
      ) : null}
    </div>
  );
}

function AssistantMessage({
  message,
  isLast,
  blocked,
}: {
  message: Message;
  isLast: boolean;
  blocked: boolean;
}) {
  const rebuilt = useChat(selectContextRebuilt(message.id));
  const waitingRetry = useChat(selectMessageRetry(message.id));
  const queue = useChat(selectRunQueue(message.conversationId));
  // A dropped channel, not one that is still opening on page load.
  const disconnected = useConnection(
    (state) => state.health === 'failed' || state.socket === 'closed',
  );
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  const streaming = message.status === 'streaming';
  const ended = message.status !== 'streaming' && message.status !== 'completed';
  const text = messageText(message);
  const hasContent = message.parts.some((part) => part.type !== 'text' || part.text !== '');
  // Only the last reply can be replaced, and a refusal is not worth asking for again.
  const retryable = isLast && !streaming && message.error?.retryable !== false;

  async function retry() {
    if (retrying) return;
    setRetrying(true);
    setRetryError(null);
    const result = await useChat.getState().retryMessage(message.id);
    setRetrying(false);
    if (!result.ok) setRetryError(errorText(result.error));
  }

  return (
    <>
      {rebuilt ? (
        // Usual after a stopped, failed or interrupted reply: information, not a warning.
        <SystemNote testId="context-rebuilt" info>
          {t('chat.contextRebuilt')}
        </SystemNote>
      ) : null}
      {message.agentId ? <AgentLabel agentId={message.agentId} /> : null}
      <div className={cx('flex min-w-0 flex-col gap-3', streaming && 'chat-streaming')}>
        {groupParts(message.parts).map((part, index) =>
          Array.isArray(part) ? (
            // K-451: calls that follow each other stand side by side as pills.
            <div
              key={part[0]!.toolUseId}
              className="flex min-w-0 flex-wrap items-start gap-1.5"
              data-testid="tool-activities"
            >
              {part.map((call) => (
                <ToolActivity
                  key={call.toolUseId}
                  part={call}
                  runId={message.agentRunId}
                  conversationId={message.conversationId}
                />
              ))}
            </div>
          ) : part.type === 'text' ? (
            part.text === '' ? null : (
              <Suspense key={index} fallback={<PlainText text={part.text} />}>
                <Markdown text={part.text} />
              </Suspense>
            )
          ) : part.type === 'draft_ref' ? (
            <DraftRefPart key={`draft:${part.draftId}`} part={part} />
          ) : part.type === 'question' ? (
            <QuestionPart key={`question:${part.questionId}`} part={part} />
          ) : part.type === 'agent_run' ? (
            <AgentRunPart key={`run:${part.runId}`} part={part} />
          ) : part.type === 'test_run' ? (
            <TestRunPart key={`test-run:${part.testRunId}`} part={part} />
          ) : null,
        )}
        {streaming && waitingRetry !== undefined ? (
          // #653: the provider waits before it tries a throttled call again; the reply is alive.
          <p
            className="flex items-center gap-2 text-sm text-fg-muted"
            role="status"
            data-testid="message-retrying"
          >
            <span className="chat-cursor" aria-hidden="true" />
            {t('chat.status.retrying', { k: waitingRetry.attempt, n: waitingRetry.maxAttempts })}
          </p>
        ) : streaming && queue?.message !== undefined ? (
          <QueuedTest message={queue.message} device={queue.device} />
        ) : streaming && !hasContent ? (
          <p
            className="flex items-center gap-2 text-sm text-fg-muted"
            data-testid="message-waiting"
          >
            <span className="chat-cursor" aria-hidden="true" />
            {t('chat.status.streaming')}
          </p>
        ) : null}
      </div>
      {streaming && disconnected ? (
        <p
          className="flex items-center gap-2 text-xs text-warning"
          data-testid="message-disconnected"
        >
          <Unplug className="size-3.5 shrink-0" aria-hidden="true" />
          {t('chat.status.disconnected')}
        </p>
      ) : null}
      {ended ? (
        <EndedStrip
          message={message}
          canRetry={retryable}
          retrying={retrying}
          onRetry={() => void retry()}
          error={retryError}
        />
      ) : null}
      {streaming ? null : (
        <Actions align="start">
          {text === '' ? null : <CopyButton text={text} />}
          {retryable && !ended ? (
            <IconButton
              size="sm"
              label={t('chat.actions.retry')}
              disabled={blocked}
              loading={retrying}
              onClick={() => void retry()}
              data-testid="message-retry-action"
              className="pointer-coarse:size-10"
            >
              <RotateCcw aria-hidden="true" />
            </IconButton>
          ) : null}
          {message.model ? (
            <span className="ml-1.5 truncate font-mono text-2xs text-fg-muted">
              {message.model}
            </span>
          ) : null}
          {!ended && retryError ? (
            <span className="ml-1.5 text-xs text-failure" role="alert">
              {retryError}
            </span>
          ) : null}
        </Actions>
      )}
      {/* #174: what the reply spent; opens to the delegated runs when there were any. */}
      {!streaming && message.usage ? <MessageUsageSummary usage={message.usage} /> : null}
    </>
  );
}

const ROLE_LABEL: Partial<Record<Message['role'], MessageKey>> = {
  user: 'chat.roleUser',
  assistant: 'chat.roleAssistant',
};

export interface MessageItemProps {
  messageId: string;
  /** The last message of the conversation: the only reply that can be asked for again. */
  isLast: boolean;
}

/**
 * One message. It subscribes to its own message only, so a token of a streaming reply
 * re-renders that reply and nothing else in the list.
 */
export const MessageItem = memo(function MessageItem({ messageId, isLast }: MessageItemProps) {
  const message = useThrottledMessage(messageId);
  const blocked = useChat(
    (state) => message !== undefined && selectSendBlock(message.conversationId)(state) !== null,
  );
  if (message === undefined) return null;

  if (message.role === 'system') {
    // The task one agent wrote for the next when it handed the conversation over. Nobody
    // typed it: it is shown as a small labelled card, never as the reader's own message.
    const text = messageText(message);
    return text === '' ? null : (
      <li data-testid="message" data-role="system" data-message-id={message.id}>
        <div
          data-testid="handoff-task"
          className="mx-auto flex max-w-prose flex-col gap-1 rounded-md border border-line-subtle bg-panel px-3 py-2"
        >
          <span className="kicker">{t('chat.handoffTask')}</span>
          <p className="text-sm break-words whitespace-pre-wrap text-fg-secondary">{text}</p>
        </div>
      </li>
    );
  }

  if (message.role !== 'user' && message.role !== 'assistant') {
    // Other roles (tool, agent, decision) are not produced yet; if one arrives, its text is
    // shown as a note rather than dropped or dressed up.
    const text = messageText(message);
    return text === '' ? null : (
      <li data-testid="message" data-role={message.role} data-message-id={message.id}>
        <span className="sr-only">{t('chat.roleSystem')}: </span>
        <SystemNote>{text}</SystemNote>
      </li>
    );
  }

  return (
    <li
      data-testid="message"
      data-role={message.role}
      data-status={message.status}
      data-message-id={message.id}
      className="group/message flex min-w-0 flex-col gap-1.5"
    >
      {message.role === 'user' ? (
        <UserMessage message={message} blocked={blocked} label={t(ROLE_LABEL.user!)} />
      ) : (
        <>
          {message.agentId ? (
            // The agent's own name is the visible kicker (below); the role is read out.
            <span className="sr-only">{t(ROLE_LABEL.assistant!)}: </span>
          ) : (
            // K-451: a reply without an agent carries the "agent" kicker itself.
            <span className="kicker text-ai!" data-testid="message-kicker">
              {t(ROLE_LABEL.assistant!)}
              <span className="sr-only">: </span>
            </span>
          )}
          <AssistantMessage message={message} isLast={isLast} blocked={blocked} />
        </>
      )}
    </li>
  );
});
