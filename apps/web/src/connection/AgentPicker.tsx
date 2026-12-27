import { Select as Base } from '@base-ui/react/select';
import type { AgentListResponse, AgentSummary } from '@studio/contracts';
import { Bot, Check, ChevronsUpDown } from 'lucide-react';
import { useId } from 'react';
import { popupClass } from '../ds/popup';
import { t } from '../i18n';
import { cx } from '../lib/cx';

/** The listbox value of "no agent"; agent ids are never empty. */
const NONE = '';

/**
 * Only enabled agents can run a conversation; the agent new conversations start with (the
 * server names it: `AgentListResponse.defaultAgentId`) comes first.
 */
export function selectableAgents(
  agents: readonly AgentSummary[] | undefined,
  defaultAgentId: string | null = null,
): AgentSummary[] {
  return (agents ?? [])
    .filter((agent) => agent.status === 'enabled')
    .sort(
      (a, b) =>
        Number(b.id === defaultAgentId) - Number(a.id === defaultAgentId) ||
        a.name.localeCompare(b.name, 'tr'),
    );
}

/**
 * The agent a new conversation starts with when the user picks nothing, exactly as the server
 * states it. null: a plain chat without an agent (no router agent, or the provider cannot use
 * tools). `undefined`: the list has not been read yet.
 */
export function defaultAgentId(
  list: Pick<AgentListResponse, 'defaultAgentId'> | undefined,
): string | null | undefined {
  return list?.defaultAgentId;
}

export interface AgentPickerProps {
  /** Agents as the server listed them (`GET /api/agents`); `undefined` while unknown. */
  agents: readonly AgentSummary[] | undefined;
  /** The agent the server gives a new conversation (`defaultAgentId` of the list); marked. */
  defaultAgentId?: string | null;
  /** The list could not be read. */
  loadFailed?: boolean;
  /**
   * The agent that runs (or will run) the conversation. null: plain chat without an agent.
   * `undefined`: nothing chosen and no known default; the server decides.
   */
  value: string | null | undefined;
  onChange(agentId: string | null): void;
  /** Caller-side lock: a reply is in progress. */
  disabled?: boolean;
  /** Why the caller disabled it; shown next to the control. */
  disabledReason?: string;
  className?: string;
  'data-testid'?: string;
}

/**
 * Agent selector of the composer: who answers this conversation. Lists the enabled agents by
 * name and role, plus "no agent". Same listbox behaviour as the model picker.
 */
export function AgentPicker({
  agents,
  defaultAgentId: defaultId = null,
  loadFailed = false,
  value,
  onChange,
  disabled = false,
  disabledReason,
  className,
  'data-testid': testId = 'agent-picker',
}: AgentPickerProps) {
  const reasonId = useId();
  const options = selectableAgents(agents, defaultId);
  const current = value ? agents?.find((agent) => agent.id === value) : undefined;
  // The conversation's agent stays visible when it can no longer be picked (disabled since).
  const stale = typeof value === 'string' && !options.some((agent) => agent.id === value);
  const unknown = agents === undefined;
  const reason = unknown
    ? loadFailed
      ? t('chat.agent.loadError')
      : t('chat.agent.loading')
    : disabled
      ? (disabledReason ?? null)
      : null;
  const selected = value === undefined ? null : (value ?? NONE);
  const triggerText =
    value === null
      ? t('chat.agent.none')
      : value === undefined
        ? t('chat.agent.serverDefault')
        : (current?.name ?? value);

  return (
    <span className={cx('inline-flex min-w-0 items-center gap-2', className)}>
      <Base.Root
        value={selected}
        onValueChange={(next) => {
          if (next === null || next === selected) return;
          onChange(next === NONE ? null : next);
        }}
        disabled={disabled || unknown}
      >
        <Base.Trigger
          aria-label={t('chat.agent.label')}
          aria-describedby={reason ? reasonId : undefined}
          data-testid={testId}
          data-agent={value ?? ''}
          className={cx(
            'inline-flex h-7 max-w-56 min-w-0 items-center gap-1.5 rounded-sm border border-line bg-panel pr-1.5 pl-2 text-xs text-fg',
            'transition-colors motion-fast hover:border-line-strong hover:bg-hover data-popup-open:bg-raised',
            'data-disabled:cursor-not-allowed data-disabled:border-line-subtle data-disabled:bg-canvas data-disabled:text-fg-muted',
            'pointer-coarse:h-10',
          )}
        >
          <Bot
            className={cx('size-3.5 shrink-0', value ? 'text-ai' : 'text-fg-muted')}
            aria-hidden="true"
          />
          <span className="truncate">{triggerText}</span>
          {stale ? (
            <span className="shrink-0 text-fg-muted">· {t('chat.agent.notEnabled')}</span>
          ) : null}
          <ChevronsUpDown className="size-3 shrink-0 text-fg-muted" aria-hidden="true" />
        </Base.Trigger>
        <Base.Portal>
          <Base.Positioner
            className="z-popup"
            sideOffset={4}
            align="start"
            alignItemWithTrigger={false}
          >
            <Base.Popup className={cx(popupClass, 'max-w-88 min-w-(--anchor-width)')}>
              {options.map((agent) => (
                <Base.Item
                  key={agent.id}
                  value={agent.id}
                  data-testid={`${testId}-option`}
                  data-agent={agent.id}
                  className={itemClass}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="flex items-baseline gap-2">
                      <Base.ItemText className="truncate">{agent.name}</Base.ItemText>
                      {agent.id === defaultId ? (
                        <span className="shrink-0 text-xs text-fg-muted">
                          {t('chat.agent.defaultMark')}
                        </span>
                      ) : null}
                    </span>
                    <span className="truncate text-xs text-fg-muted">{agent.role}</span>
                  </span>
                  <Indicator />
                </Base.Item>
              ))}
              <Base.Item
                value={NONE}
                data-testid={`${testId}-option`}
                data-agent=""
                className={itemClass}
              >
                <span className="flex min-w-0 flex-col">
                  <Base.ItemText className="truncate">{t('chat.agent.none')}</Base.ItemText>
                  <span className="truncate text-xs text-fg-muted">{t('chat.agent.noneBody')}</span>
                </span>
                <Indicator />
              </Base.Item>
            </Base.Popup>
          </Base.Positioner>
        </Base.Portal>
      </Base.Root>
      {reason ? (
        <span
          id={reasonId}
          data-testid={`${testId}-reason`}
          className="truncate text-xs text-fg-muted"
        >
          {reason}
        </span>
      ) : null}
    </span>
  );
}

const itemClass =
  'grid cursor-pointer grid-cols-[1fr_auto] items-center gap-3 rounded-xs px-2 py-1.5 text-sm text-fg-body outline-none select-none data-highlighted:bg-hover data-highlighted:text-fg';

function Indicator() {
  return (
    <Base.ItemIndicator className="flex text-fg">
      <Check className="size-3.5" aria-hidden="true" />
    </Base.ItemIndicator>
  );
}
