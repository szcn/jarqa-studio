import { messageText, type ProviderStatus } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Puzzle, Split } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode, type Ref } from 'react';
import { ApiClientError } from '../api/client';
import { compositionsApi } from '../api/compositions';
import { useAgents } from '../api/definitionQueries';
import { readFailureText } from '../api/readFailure';
import { useDeployment, useProviders } from '../api/queries';
import { Composer, type ComposerBlock, type ComposerHandle } from '../composer/Composer';
import { KnowledgeControl } from '../composer/KnowledgeControl';
import { AgentPicker, defaultAgentId } from '../connection/AgentPicker';
import { ModelPicker } from '../connection/ModelPicker';
import { isProviderUsable, providerStateInfo } from '../connection/providerState';
import { StatusIndicator, type MenuEntry } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { useSynced } from '../sync/resources';
import type { SyncedValue } from '../sync/syncedValue';
import { revealPanel, useWorkspace } from '../workspace/store';
import { DeviceChoiceControl, useDeviceChoice } from './DeviceChoice';
import { chatErrorText as errorText } from './errorText';
import { JiraMentionBar } from './jira/JiraMentionBar';
import { selectActiveMessageId, selectConversation, selectSendBlock, useChat } from './store';

/** The task a selection is made for: what is being typed, else the last thing the user said. */
function selectionTask(typed: string): string {
  if (typed.trim() !== '') return typed.trim();
  const { messageIds, messages } = useChat.getState();
  for (let index = messageIds.length - 1; index >= 0; index -= 1) {
    const message = messages[messageIds[index]!];
    if (message?.role === 'user') return messageText(message).trim();
  }
  return '';
}

/**
 * FAZ 10 (#565): in a pod with no personal Claude token, the upfront reason a run cannot start —
 * shown above the composer even with an empty box, so the person adds their token before typing
 * instead of finding out on the first send. Links to Settings, not Connections.
 */
function TokenNotice() {
  return (
    <div
      role="status"
      data-testid="token-notice"
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line bg-panel px-3 py-2 text-xs text-fg-secondary"
    >
      <StatusIndicator
        tone="warning"
        label={t('chat.token.label')}
        className="font-medium text-fg"
      />
      <span className="min-w-0 flex-1 basis-48">{t('chat.token.body')}</span>
      <Link
        to="/settings"
        className="shrink-0 text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
      >
        {t('common.openSettings')}
      </Link>
    </div>
  );
}

/** What the provider's state means for this conversation, above the composer. */
function ProviderNotice({ provider }: { provider: ProviderStatus }) {
  if (provider.state === 'connected') return null;
  const info = providerStateInfo[provider.state];
  const label = t(info.labelKey);
  const resetsAt = provider.rateLimit?.resetsAt ?? null;
  return (
    <div
      role="status"
      data-testid="provider-notice"
      data-state={provider.state}
      className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line bg-panel px-3 py-2 text-xs text-fg-secondary"
    >
      <StatusIndicator tone={info.tone} label={label} className="font-medium text-fg" />
      <span className="min-w-0 flex-1 basis-48">
        {provider.state === 'rate_limited' ? (
          <>
            {t('chat.provider.rateLimited')}
            {resetsAt ? (
              <> {t('chat.provider.rateLimitResets', { time: formatDateTime(resetsAt) })}</>
            ) : null}
          </>
        ) : (
          t(info.bodyKey)
        )}
      </span>
      <Link
        to="/connections"
        className="shrink-0 text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
      >
        {t('common.openConnections')}
      </Link>
    </div>
  );
}

export interface ChatComposerProps {
  /** The open conversation; null composes the first message of a new one. */
  conversationId: string | null;
  /** The draft of that conversation (or of the landing page). */
  draft: SyncedValue<string>;
  /** A send that opened a new conversation was accepted. */
  onOpened(conversationId: string): void;
  templates?: readonly string[];
  autoFocus?: boolean;
  /** K-451: drawn right above the text field, after the notices (the open question's card). */
  above?: ReactNode;
  /**
   * K-452: more controls for the row inside the composer's card (the new-chat screen's "Jira
   * kaydı ekle"). With it the device choice of a new conversation stands in that row too.
   */
  footer?: ReactNode;
  ref?: Ref<ComposerHandle>;
}

/**
 * The composer wired to real state: the provider the server reports, the conversation's model,
 * the reply in progress. Must render inside `ServerFactsProvider`.
 */
export function ChatComposer({
  conversationId,
  draft,
  onOpened,
  templates,
  autoFocus,
  above,
  footer,
  ref,
}: ChatComposerProps) {
  const { value, status } = useSynced(draft);
  const { query } = useProviders();
  const deployment = useDeployment();
  const conversation = useChat(selectConversation(conversationId));
  const sendBlock = useChat(selectSendBlock(conversationId));
  const streaming = useChat(selectActiveMessageId(conversationId)) !== null;
  /** Model for a conversation that does not exist yet; null is the provider's default. */
  const [newModel, setNewModel] = useState<string | null>(null);
  const agents = useAgents();
  /**
   * Agent picked for a conversation that does not exist yet. Null: nothing picked; the picker
   * shows the default the server states (`defaultAgentId`) and the server applies it.
   */
  const [newAgent, setNewAgent] = useState<{ id: string | null } | null>(null);
  /** K-391: the manual device choice of a conversation that does not exist yet. */
  const deviceChoice = useDeviceChoice(conversationId === null);
  /** Text to show under the field, already translated. */
  const [error, setError] = useState<string | null>(null);
  /**
   * Stop was asked for. The server answers only once the provider process is gone (seconds),
   * and nothing is shown as stopped before `message.cancelled` says so: until the reply is
   * no longer the conversation's active one, the control waits.
   */
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!streaming) setStopping(false);
  }, [streaming, conversationId]);

  useEffect(() => setError(null), [conversationId]);

  const kind = conversation?.providerKind ?? query.data?.defaultKind;
  const provider = query.data?.providers.find((entry) => entry.kind === kind);

  const facts = deployment.query.data;
  // FAZ 10 (#565): in a pod a run goes with the person's own Claude token. With none, the real
  // reason is "add your token", not the provider's `authentication_required`.
  const tokenMissing =
    facts?.provider.tokenRequired === true && facts.provider.tokenPresent === false;
  const block = useMemo((): ComposerBlock | null => {
    // This takes precedence over the provider block and points at Settings → "Claude hesabım",
    // not Connections.
    if (tokenMissing) {
      return { reason: 'token', message: t('composer.blockedToken'), settingsLink: true };
    }
    if (provider !== undefined && !isProviderUsable(provider)) {
      return {
        reason: 'provider',
        message: t('composer.blockedProvider', {
          state: t(providerStateInfo[provider.state].labelKey),
        }),
        connectionsLink: true,
      };
    }
    if (sendBlock === 'busy') return { reason: 'busy', message: t('chat.errors.busy') };
    if (sendBlock === 'sending') return { reason: 'sending', message: t('chat.errors.sending') };
    return null;
  }, [tokenMissing, provider, sendBlock]);

  async function send(text: string) {
    setError(null);
    // The text leaves the composer at once and is shown as a pending message. If the send is
    // refused before that, it comes back.
    draft.set('');
    const result = await useChat.getState().send({
      text,
      conversationId,
      ...(conversationId === null && newModel !== null ? { model: newModel } : {}),
      ...(conversationId === null && kind !== undefined ? { providerKind: kind } : {}),
      ...(conversationId === null && newAgent !== null ? { agentId: newAgent.id } : {}),
      ...(conversationId === null && deviceChoice.choice !== undefined
        ? { device: deviceChoice.choice }
        : {}),
    });
    if (result.ok) {
      // The choice was for this send only.
      deviceChoice.clear();
      if (conversationId === null) onOpened(result.conversationId);
      return;
    }
    const kept = useChat.getState().pending[conversationId ?? ''];
    if (kept === undefined) {
      if (draft.value === '') draft.set(text);
      setError(errorText(result.error));
    }
  }

  async function stop() {
    if (stopping || conversationId === null) return;
    setStopping(true);
    setError(null);
    const result = await useChat.getState().cancel(conversationId);
    if (!result.ok) {
      setStopping(false);
      setError(errorText(result.error));
    }
  }

  async function changeModel(model: string) {
    setError(null);
    if (conversationId === null) {
      setNewModel(model);
      return;
    }
    const result = await useChat.getState().setModel(conversationId, model);
    if (!result.ok) setError(t('composer.modelChangeFailed'));
  }

  async function changeAgent(agentId: string | null) {
    setError(null);
    if (conversationId === null) {
      setNewAgent({ id: agentId });
      return;
    }
    const result = await useChat.getState().setAgent(conversationId, agentId);
    if (result.ok) return;
    // While a reply runs the agent cannot change; say that rather than a generic refusal.
    setError(
      result.error.reason === 'busy' || result.error.reason === 'sending'
        ? t('chat.agent.busy')
        : [t('chat.agent.changeFailed'), result.error.detail].filter(Boolean).join(' '),
    );
  }

  async function select() {
    if (conversationId === null) return;
    setError(null);
    const task = selectionTask(value);
    if (task === '') return setError(t('chat.parts.selection.noTask'));
    const result = await useChat.getState().selectForTask(conversationId, task);
    // A call that ran and failed is shown in the conversation, with its own retry.
    if (!result.ok && useChat.getState().selections[conversationId]?.status !== 'failed') {
      setError(errorText(result.error));
    }
  }

  /**
   * FAZ 8 §7 (#374): a task-specific skill composed for the task (`POST /api/compositions`,
   * 202). The composition panel opens on it and fills as the server's stages go; its SKILL.md
   * is an ordinary draft, saved only with the user's approval.
   */
  async function compose() {
    if (conversationId === null) return;
    setError(null);
    const task = selectionTask(value);
    if (task === '') return setError(t('composition.start.noTask'));
    try {
      const composition = await compositionsApi.start({ conversationId, task });
      const state = useWorkspace.getState();
      const id = state.openPanel(
        { kind: 'skill_editor', target: { compositionId: composition.id, conversationId } },
        { by: 'user' },
      );
      if (id !== null) revealPanel(useWorkspace);
      if (value.trim() === task) draft.set('');
    } catch (cause) {
      const busy = cause instanceof ApiClientError && cause.code === 'conversation_busy';
      setError(
        busy
          ? t('composition.start.busy')
          : [t('composition.start.failed'), readFailureText(cause).summary].join(' '),
      );
    }
  }

  // Selection belongs to a conversation (its result is that conversation's draft).
  const actions: MenuEntry[] = [
    {
      id: 'select',
      icon: <Split aria-hidden="true" />,
      label:
        conversationId === null
          ? t('chat.parts.selection.actionNoConversation')
          : t('chat.parts.selection.action'),
      disabled: conversationId === null,
      onSelect: () => void select(),
    },
    {
      id: 'compose',
      icon: <Puzzle aria-hidden="true" />,
      label:
        conversationId === null
          ? t('composition.start.actionNoConversation')
          : t('composition.start.action'),
      disabled: conversationId === null,
      onSelect: () => void compose(),
    },
  ];

  return (
    <>
      {/* #565: with no personal token, show the token notice (→ Settings) upfront instead of the
          provider banner (→ Connections), which would only confuse. */}
      {tokenMissing ? <TokenNotice /> : provider ? <ProviderNotice provider={provider} /> : null}
      <JiraMentionBar conversationId={conversationId} text={value} />
      {conversationId === null && footer === undefined ? (
        <DeviceChoiceControl state={deviceChoice} />
      ) : null}
      {above}
      <Composer
        ref={ref}
        value={value}
        onChange={(text) => draft.set(text)}
        draftStatus={status}
        onSend={(text) => void send(text)}
        block={block}
        streaming={streaming}
        onStop={() => void stop()}
        stopping={stopping}
        error={error}
        actions={actions}
        compact={conversationId !== null}
        templates={templates}
        autoFocus={autoFocus}
        footer={
          footer === undefined ? undefined : (
            <>
              {conversationId === null ? (
                <DeviceChoiceControl state={deviceChoice} className="" />
              ) : null}
              {footer}
            </>
          )
        }
        toolbar={
          <>
            <AgentPicker
              agents={agents.data?.items}
              defaultAgentId={agents.data?.defaultAgentId ?? null}
              loadFailed={agents.isError}
              value={
                conversationId === null
                  ? newAgent === null
                    ? defaultAgentId(agents.data)
                    : newAgent.id
                  : (conversation?.agentId ?? null)
              }
              onChange={(agentId) => void changeAgent(agentId)}
              // The reason is announced with the control; the notice above already shows why
              // nothing can be sent.
              className="[&>[data-testid=agent-picker-reason]]:sr-only"
            />
            <ModelPicker
              provider={provider}
              value={conversationId === null ? newModel : (conversation?.model ?? null)}
              onChange={(model) => void changeModel(model)}
              // The notice above the composer already says why no model can be picked; the
              // picker's own copy of the reason stays for screen readers only.
              // #443: on a phone-wide column a short model name stays whole; the agent's
              // longer name is the one cut.
              className="@max-[400px]:max-w-32 @max-[400px]:shrink-0 [&>[data-testid=model-picker-reason]]:sr-only"
            />
            <KnowledgeControl conversationId={conversationId} />
          </>
        }
      />
    </>
  );
}
