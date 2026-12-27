import { ChartGantt, ChevronDown, ChevronUp } from 'lucide-react';
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useStore } from 'zustand';
import { ActivityFeed } from '../chat/ActivityFeed';
import { useConversationAgents, useWatchedActivity } from '../chat/agentWatch';
import { AgentWatchBar } from '../chat/AgentWatchBar';
import { Button, IconButton } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import {
  clampTimelineSize,
  revealPanel,
  TIMELINE_MAX_PX,
  TIMELINE_MIN_PX,
  TIMELINE_STEP_PX,
  type WorkspaceStoreApi,
} from './store';

export interface TimelineDockProps {
  store: WorkspaceStoreApi;
  conversationId: string;
  /**
   * `dock`: the collapsible strip under the main panel, with a height the user sets.
   * `view`: the whole area (narrow screens, where the timeline is a view of its own).
   */
  variant?: 'dock' | 'view';
}

/**
 * The time flow of the conversation: what its agents visibly did, as the view model's short
 * sentences (`ActivityFeed`), with the agents at work when there is more than one. Collapsed it
 * is one line with the newest sentence; it never takes focus or scrolls anything by itself.
 */
export function TimelineDock({ store, conversationId, variant = 'dock' }: TimelineDockProps) {
  const timeline = useStore(store, (state) => state.timeline);
  const { setTimelineOpen, setTimelineSize } = store.getState();
  const lines = useWatchedActivity(conversationId, 1);
  const agents = useConversationAgents(conversationId);
  const newest = lines.at(-1);
  const runId = newest?.runId ?? null;
  const isView = variant === 'view';
  const open = isView || timeline.open;
  const drag = useRef<{ y: number; size: number } | null>(null);
  // While dragging the height lives here: the stored workspace (local storage, then the
  // server) is written once, when the drag ends, not on every pointer move.
  const [dragSize, setDragSize] = useState<number | null>(null);
  const size = dragSize ?? timeline.size;
  const bodyId = `timeline-body-${variant}`;

  function onResizeKey(event: KeyboardEvent<HTMLDivElement>) {
    const next =
      event.key === 'ArrowUp'
        ? timeline.size + TIMELINE_STEP_PX
        : event.key === 'ArrowDown'
          ? timeline.size - TIMELINE_STEP_PX
          : event.key === 'Home'
            ? TIMELINE_MIN_PX
            : event.key === 'End'
              ? TIMELINE_MAX_PX
              : null;
    if (next === null) return;
    event.preventDefault();
    setTimelineSize(next);
  }
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    drag.current = { y: event.clientY, size: timeline.size };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (drag.current === null) return;
    setDragSize(clampTimelineSize(drag.current.size + (drag.current.y - event.clientY)));
  }
  function endDrag() {
    drag.current = null;
    if (dragSize !== null) setTimelineSize(dragSize);
    setDragSize(null);
  }

  /** The FAZ 4 timeline panel of the run the newest line belongs to. */
  function openRunTimeline(runId: string) {
    const { layout, focusPanel, openPanel } = store.getState();
    const existing = layout.panels.find(
      (panel) => panel.kind === 'execution_timeline' && panel.target.runId === runId,
    );
    if (existing) focusPanel(existing.id);
    else if (openPanel({ kind: 'execution_timeline', target: { runId } }) === null) return;
    revealPanel(store);
  }

  return (
    <section
      aria-label={t('layout.timeline.label')}
      data-testid="workspace-timeline"
      data-open={open ? 'true' : 'false'}
      className={cx(
        '@container flex min-h-0 min-w-0 flex-col bg-panel',
        isView ? 'h-full' : 'shrink-0 border-t border-line',
      )}
    >
      {!isView && open ? (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('layout.timeline.resize')}
          aria-valuenow={size}
          aria-valuemin={TIMELINE_MIN_PX}
          aria-valuemax={TIMELINE_MAX_PX}
          tabIndex={0}
          data-testid="timeline-resize-handle"
          onKeyDown={onResizeKey}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className="relative -mt-px h-px shrink-0 cursor-row-resize touch-none bg-line outline-none transition-colors motion-fast before:absolute before:inset-x-0 before:-top-1.5 before:h-3 before:content-[''] hover:bg-line-strong focus-visible:bg-focus focus-visible:outline-2 focus-visible:outline-focus"
        />
      ) : null}
      <div className="flex h-8 shrink-0 items-center gap-2 pr-1.5 pl-3">
        <h2 className="kicker shrink-0">{t('layout.timeline.title')}</h2>
        <p
          className="min-w-0 flex-1 truncate text-xs text-fg-secondary"
          data-testid="timeline-latest"
        >
          {open ? null : (newest?.text ?? t('layout.timeline.idle'))}
        </p>
        {runId !== null ? (
          <Button
            size="sm"
            variant="ghost"
            icon={<ChartGantt className="size-3.5" aria-hidden="true" />}
            onClick={() => openRunTimeline(runId)}
            data-testid="timeline-open-run"
            className="hidden @md:inline-flex"
          >
            {t('layout.timeline.openRunTimeline')}
          </Button>
        ) : null}
        {isView ? null : (
          <IconButton
            size="sm"
            label={open ? t('layout.timeline.collapse') : t('layout.timeline.expand')}
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => setTimelineOpen(!open)}
            data-testid="timeline-toggle"
            className="pointer-coarse:size-10"
          >
            {open ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
          </IconButton>
        )}
      </div>
      {open ? (
        <div
          id={bodyId}
          data-testid="timeline-body"
          style={isView ? undefined : { height: size }}
          className={cx(
            'flex min-h-0 flex-col gap-3 overflow-y-auto border-t border-line-subtle px-3 py-2',
            isView && 'flex-1',
          )}
        >
          {agents.length > 1 ? (
            <section aria-label={t('layout.timeline.agents')}>
              <AgentWatchBar conversationId={conversationId} />
            </section>
          ) : null}
          <ActivityFeed conversationId={conversationId} />
        </div>
      ) : null}
    </section>
  );
}
